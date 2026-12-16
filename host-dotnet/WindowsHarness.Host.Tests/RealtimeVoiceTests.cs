using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Text.Json;
using WindowsHarness.Contracts;
using WindowsHarness.Host.Hotkeys;
using WindowsHarness.Host.Http;
using WindowsHarness.Host.Voice;

namespace WindowsHarness.Host.Tests;

public sealed class RealtimeVoiceTests
{
    private sealed class FixtureHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => respond(request, cancellationToken);
    }

    private sealed class FakeVoiceBridge : IVoiceRuntimeBridge
    {
        private readonly object _postedLock = new();
        private readonly List<JsonElement> _posted = [];

        public Func<CancellationToken, Task>? EnsureReadyOverride { get; set; }
        public Func<object, CancellationToken, Task>? PostMessageOverride { get; set; }

        public IReadOnlyList<JsonElement> Posted
        {
            get
            {
                lock (_postedLock) return [.. _posted];
            }
        }

        public event Action<JsonElement>? MessageReceived;
        public event Action<string>? RuntimeCrashed;

        public Task EnsureReadyAsync(CancellationToken cancellationToken = default)
            => EnsureReadyOverride is not null ? EnsureReadyOverride(cancellationToken) : Task.CompletedTask;

        public async Task PostMessageAsync(object message, CancellationToken cancellationToken = default)
        {
            if (PostMessageOverride is not null)
            {
                await PostMessageOverride(message, cancellationToken);
            }
            var json = JsonSerializer.Serialize(message, ContractsJson.Options);
            using var doc = JsonDocument.Parse(json);
            lock (_postedLock)
            {
                _posted.Add(doc.RootElement.Clone());
            }
        }

        public void EmitFromJs(object payload)
        {
            var json = JsonSerializer.Serialize(payload, ContractsJson.Options);
            using var doc = JsonDocument.Parse(json);
            MessageReceived?.Invoke(doc.RootElement.Clone());
        }

        public void TriggerCrash(string reason) => RuntimeCrashed?.Invoke(reason);
        public void Dispose() { }
    }

    private sealed class FakeLockMonitor : ISystemLockMonitor
    {
        public event Action<string>? SessionLocked;
        public void TriggerLock() => SessionLocked?.Invoke("SessionLock");
        public void Dispose() { }
    }

    /// <summary>
    /// Simulates a blocked single-threaded WPF Dispatcher SynchronizationContext:
    /// any callback posted to this context while the owning thread is blocked
    /// will never run, proving that shutdown paths do not depend on UI-thread continuations.
    /// </summary>
    private sealed class NonPumpingSingleThreadSyncContext : SynchronizationContext
    {
        private readonly ConcurrentQueue<(SendOrPostCallback Callback, object? State)> _queue = new();

        public int QueuedPostCount => _queue.Count;

        public override void Post(SendOrPostCallback d, object? state)
        {
            _queue.Enqueue((d, state));
        }

        public override void Send(SendOrPostCallback d, object? state)
        {
            throw new InvalidOperationException("Synchronous Send to blocked single-threaded SynchronizationContext would deadlock.");
        }
    }

    private static DesktopContextSnapshot MakeSnapshot(string id = "ctx-snap-1") => new()
    {
        Id = id,
        CapturedAt = DateTimeOffset.UtcNow,
        Cursor = new Point2D { X = 10, Y = 10 },
        Monitors = [],
    };

    [Fact]
    public void VoiceDefaultHotkeyIsCtrlAltV()
    {
        var voice = HotkeyOptions.VoiceDefault();
        Assert.Equal(["Ctrl", "Alt"], voice.Modifiers);
        Assert.Equal((ushort)'V', voice.VirtualKey);
    }

    [Fact]
    public async Task NodeInvokerStreamsSseDelegationEvents()
    {
        var sseBody =
            "data: {\"type\":\"activity\",\"activity\":\"cua_run_code\"}\n\n" +
            "data: {\"type\":\"delta\",\"channel\":\"commentary\",\"delta\":\"[PENDING] checking\"}\n\n" +
            "data: {\"type\":\"done\",\"text\":\"All set.\"}\n\n";

        using var handler = new FixtureHandler((request, _) =>
        {
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal("/realtime-voice/delegations", request.RequestUri!.AbsolutePath);
            Assert.Equal("fixture-token", request.Headers.GetValues("X-Harness-Token").Single());
            var response = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(sseBody, Encoding.UTF8, "text/event-stream"),
            };
            return Task.FromResult(response);
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var events = new List<RealtimeVoiceSseEvent>();

        await invoker.StreamRealtimeVoiceDelegationAsync(
            "call-1", "item-1", "open notepad", 1, DateTimeOffset.UtcNow.ToString("O"),
            events.Add, CancellationToken.None);

        // Older harnesses may still send intermediate text. Keep it out of the bridge.
        Assert.Equal(2, events.Count);
        Assert.Equal("activity", events[0].Type);
        Assert.Equal("cua_run_code", events[0].Activity);
        Assert.Equal("done", events[1].Type);
        Assert.Equal("All set.", events[1].Text);
    }

    [Fact]
    public async Task ControllerHandlesSetupDelegationMuteAndLockAutoStop()
    {
        var stopCalledWith = new List<string>();
        bool? sawIncludeScreenshot = null;
        string? sawContextId = null;

        using var handler = new FixtureHandler(async (request, ct) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);

            if (path == "/realtime-voice/calls")
            {
                using var doc = JsonDocument.Parse(body);
                sawContextId = doc.RootElement.GetProperty("contextId").GetString();
                sawIncludeScreenshot = doc.RootElement.GetProperty("includeScreenshot").GetBoolean();
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"callId\":\"call-99\",\"invocationId\":\"voice-1\",\"sdp\":\"v=0\\r\\nm=application 9\"}",
                        Encoding.UTF8, "application/json"),
                };
            }
            if (path == "/realtime-voice/delegations")
            {
                var sse =
                    "data: {\"type\":\"activity\",\"activity\":\"cua_run_code\"}\n\n" +
                    "data: {\"type\":\"delta\",\"channel\":\"commentary\",\"delta\":\"[PENDING] running\"}\n\n" +
                    "data: {\"type\":\"done\",\"text\":\"Opened Notepad.\"}\n\n";
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(sse, Encoding.UTF8, "text/event-stream"),
                };
            }
            if (path == "/realtime-voice/stop")
            {
                using var doc = JsonDocument.Parse(body);
                stopCalledWith.Add(doc.RootElement.GetProperty("callId").GetString() ?? "");
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
                };
            }

            throw new InvalidOperationException($"Unexpected request: {path}");
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var bridge = new FakeVoiceBridge();
        var lockMonitor = new FakeLockMonitor();
        var snapshot = new DesktopContextSnapshot
        {
            Id = "ctx-snap-1",
            CapturedAt = DateTimeOffset.UtcNow,
            Cursor = new Point2D { X = 10, Y = 10 },
            Monitors = [],
        };

        var states = new List<VoiceStateSnapshot>();
        using var controller = new RealtimeVoiceSessionController(
            invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(snapshot), lockMonitor);
        controller.StateChanged += states.Add;

        await controller.StartAsync();
        Assert.Contains(bridge.Posted, m => m.GetProperty("type").GetString() == "start");

        // Runtime sends SDP offer -> controller calls POST /realtime-voice/calls with includeScreenshot=true
        bridge.EmitFromJs(new { type = "setupCall", requestId = "req-1", sdp = "v=0\r\nm=audio 9" });
        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "setupCallResult"));

        Assert.Equal("ctx-snap-1", sawContextId);
        Assert.Equal(true, sawIncludeScreenshot);

        // Runtime reports listening
        bridge.EmitFromJs(new { type = "state", status = "listening", callId = "call-99", muted = false });
        Assert.Equal(VoiceSessionState.Listening, controller.CurrentState.State);

        // Runtime dispatches delegation -> controller streams SSE and forwards delta + done
        bridge.EmitFromJs(new
        {
            type = "startDelegation",
            callId = "call-99",
            itemId = "del-1",
            input = "Open Notepad",
            providerEventSequence = 1,
            providerEventReceivedAt = DateTimeOffset.UtcNow.ToString("O"),
        });
        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "delegationDone"));

        Assert.DoesNotContain(bridge.Posted, m => m.GetProperty("type").GetString() == "delegationDelta");
        Assert.Contains(states, s => s.State == VoiceSessionState.Working && s.Activity == "cua_run_code…");
        Assert.Equal(VoiceSessionState.Listening, controller.CurrentState.State);

        // Mute toggle
        await controller.ToggleMuteAsync();
        Assert.Equal(VoiceSessionState.Muted, controller.CurrentState.State);
        Assert.True(controller.CurrentState.Muted);

        // OS workstation lock automatically stops call and revokes it on harness
        lockMonitor.TriggerLock();
        await WaitUntilAsync(() => controller.CurrentState.State == VoiceSessionState.Off);
        Assert.Contains("call-99", stopCalledWith);
    }

    [Fact]
    public async Task LateSetupCallWhileOffIsRejectedWithoutCallingNode()
    {
        var callsPostCount = 0;
        using var handler = new FixtureHandler((request, _) =>
        {
            if (request.RequestUri!.AbsolutePath == "/realtime-voice/calls")
            {
                Interlocked.Increment(ref callsPostCount);
            }
            throw new InvalidOperationException($"Unexpected request: {request.RequestUri!.AbsolutePath}");
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var bridge = new FakeVoiceBridge();
        var lockMonitor = new FakeLockMonitor();
        using var controller = new RealtimeVoiceSessionController(
            invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(MakeSnapshot()), lockMonitor);

        Assert.Equal(VoiceSessionState.Off, controller.CurrentState.State);

        bridge.EmitFromJs(new { type = "setupCall", requestId = "req-late", sdp = "v=0\r\nm=audio 9" });
        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "setupCallResult"));

        var reply = bridge.Posted.Last(m => m.GetProperty("type").GetString() == "setupCallResult");
        Assert.Equal("req-late", reply.GetProperty("requestId").GetString());
        Assert.False(reply.GetProperty("ok").GetBoolean());
        Assert.Equal(0, callsPostCount);
    }

    [Fact]
    public async Task SetupCallCompletingAfterStopRevokesOrphanedServerCall()
    {
        var setupEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseSetup = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stopCalledWith = new ConcurrentBag<string>();

        using var handler = new FixtureHandler(async (request, ct) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);

            if (path == "/realtime-voice/calls")
            {
                setupEntered.TrySetResult();
                await releaseSetup.Task.WaitAsync(ct);
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"callId\":\"call-orphan\",\"invocationId\":\"voice-1\",\"sdp\":\"v=0\\r\\nm=application 9\"}",
                        Encoding.UTF8, "application/json"),
                };
            }
            if (path == "/realtime-voice/stop")
            {
                using var doc = JsonDocument.Parse(body);
                stopCalledWith.Add(doc.RootElement.GetProperty("callId").GetString() ?? "");
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
                };
            }
            throw new InvalidOperationException($"Unexpected request: {path}");
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var bridge = new FakeVoiceBridge();
        var lockMonitor = new FakeLockMonitor();
        using var controller = new RealtimeVoiceSessionController(
            invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(MakeSnapshot()), lockMonitor);

        await controller.StartAsync();
        bridge.EmitFromJs(new { type = "setupCall", requestId = "req-1", sdp = "v=0\r\nm=audio 9" });
        await setupEntered.Task.WaitAsync(TimeSpan.FromSeconds(3));

        // Stop while /realtime-voice/calls is still in flight
        await controller.StopAsync("user_stop");
        Assert.Equal(VoiceSessionState.Off, controller.CurrentState.State);

        // Now /realtime-voice/calls resolves with an orphaned callId -> must be revoked on Node
        releaseSetup.TrySetResult();
        await WaitUntilAsync(() => stopCalledWith.Contains("call-orphan"));

        Assert.Equal(VoiceSessionState.Off, controller.CurrentState.State);
        Assert.DoesNotContain(bridge.Posted, m =>
            m.GetProperty("type").GetString() == "setupCallResult"
            && m.GetProperty("ok").GetBoolean());
    }

    [Fact]
    public async Task MuteDuringConnectingPreservesStateAndReconcilesListeningAck()
    {
        var readyGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var handler = new FixtureHandler((request, _) =>
        {
            if (request.RequestUri!.AbsolutePath == "/realtime-voice/calls")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"callId\":\"call-mute\",\"invocationId\":\"voice-1\",\"sdp\":\"v=0\\r\\nm=application 9\"}",
                        Encoding.UTF8, "application/json"),
                });
            }
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
            });
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var bridge = new FakeVoiceBridge { EnsureReadyOverride = _ => readyGate.Task };
        var lockMonitor = new FakeLockMonitor();
        using var controller = new RealtimeVoiceSessionController(
            invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(MakeSnapshot()), lockMonitor);

        var startTask = controller.StartAsync();
        await WaitUntilAsync(() => controller.CurrentState.State == VoiceSessionState.Connecting);

        // Toggle mute while still Connecting (before WebView2 finishes EnsureReadyAsync)
        await controller.ToggleMuteAsync();
        Assert.Equal(VoiceSessionState.Connecting, controller.CurrentState.State);
        Assert.True(controller.CurrentState.Muted);

        // Release WebView2 warmup -> start message must carry initial muted=true
        readyGate.TrySetResult();
        await startTask;

        var startMsg = bridge.Posted.Last(m => m.GetProperty("type").GetString() == "start");
        Assert.True(startMsg.GetProperty("muted").GetBoolean());

        // Complete setupCall
        bridge.EmitFromJs(new { type = "setupCall", requestId = "req-1", sdp = "v=0\r\nm=audio 9" });
        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "setupCallResult"));

        var setMutedCountBeforeAck = bridge.Posted.Count(m => m.GetProperty("type").GetString() == "setMuted");

        // JS erroneously reports listening with muted: false -> C# keeps authoritative muted=true and reconciles
        bridge.EmitFromJs(new { type = "state", status = "listening", callId = "call-mute", muted = false });

        Assert.Equal(VoiceSessionState.Muted, controller.CurrentState.State);
        Assert.True(controller.CurrentState.Muted);
        await WaitUntilAsync(() => bridge.Posted.Count(m => m.GetProperty("type").GetString() == "setMuted") > setMutedCountBeforeAck);
        var reconcileMsg = bridge.Posted.Last(m => m.GetProperty("type").GetString() == "setMuted");
        Assert.True(reconcileMsg.GetProperty("muted").GetBoolean());
    }

    [Fact]
    public async Task ConcurrentStopAsyncCallsDoNotDuplicateStopOrStompSubsequentStart()
    {
        var stopEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseStop = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stopHttpCount = 0;

        using var handler = new FixtureHandler(async (request, ct) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/realtime-voice/calls")
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"callId\":\"call-1\",\"invocationId\":\"voice-1\",\"sdp\":\"v=0\\r\\nm=application 9\"}",
                        Encoding.UTF8, "application/json"),
                };
            }
            if (path == "/realtime-voice/stop")
            {
                Interlocked.Increment(ref stopHttpCount);
                stopEntered.TrySetResult();
                await releaseStop.Task.WaitAsync(ct);
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
                };
            }
            throw new InvalidOperationException($"Unexpected request: {path}");
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var bridge = new FakeVoiceBridge();
        var lockMonitor = new FakeLockMonitor();
        using var controller = new RealtimeVoiceSessionController(
            invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(MakeSnapshot()), lockMonitor);

        await controller.StartAsync();
        bridge.EmitFromJs(new { type = "setupCall", requestId = "req-1", sdp = "v=0\r\nm=audio 9" });
        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "setupCallResult"));
        bridge.EmitFromJs(new { type = "state", status = "listening", callId = "call-1", muted = false });

        // Launch two concurrent StopAsync calls
        var stop1 = controller.StopAsync("stop_one");
        await stopEntered.Task.WaitAsync(TimeSpan.FromSeconds(3));
        var stop2 = controller.StopAsync("stop_two");

        // Immediately start a new session as soon as Off fires on StateChanged
        Task? restartTask = null;
        controller.StateChanged += state =>
        {
            if (state.State == VoiceSessionState.Off && restartTask is null)
            {
                restartTask = controller.StartAsync();
            }
        };

        releaseStop.TrySetResult();
        await Task.WhenAll(stop1, stop2);
        Assert.NotNull(restartTask);
        await restartTask!;

        Assert.Equal(1, stopHttpCount);
        Assert.Equal(1, bridge.Posted.Count(m => m.GetProperty("type").GetString() == "stop"));
        Assert.Equal(VoiceSessionState.Connecting, controller.CurrentState.State);
    }

    [Fact]
    public async Task UnexpectedSseEofEmitsSyntheticErrorAndPostsDelegationError()
    {
        const string truncatedSse = "data: {\"type\":\"activity\",\"activity\":\"thinking\"}\n\n";

        using var handler = new FixtureHandler((request, _) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/realtime-voice/calls")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"callId\":\"call-eof\",\"invocationId\":\"voice-1\",\"sdp\":\"v=0\\r\\nm=application 9\"}",
                        Encoding.UTF8, "application/json"),
                });
            }
            if (path == "/realtime-voice/delegations")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(truncatedSse, Encoding.UTF8, "text/event-stream"),
                });
            }
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
            });
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);

        // Direct NodeInvoker assertion: EOF without done/error emits synthetic error event
        var directEvents = new List<RealtimeVoiceSseEvent>();
        await invoker.StreamRealtimeVoiceDelegationAsync(
            "call-eof", "item-direct", "do something", 1, DateTimeOffset.UtcNow.ToString("O"),
            directEvents.Add, CancellationToken.None);

        Assert.Equal(2, directEvents.Count);
        Assert.Equal("activity", directEvents[0].Type);
        Assert.Equal("error", directEvents[1].Type);
        Assert.Contains("ended unexpectedly", directEvents[1].Message, StringComparison.OrdinalIgnoreCase);

        // Controller assertion: posts delegationError to JS and returns to Listening
        var bridge = new FakeVoiceBridge();
        var lockMonitor = new FakeLockMonitor();
        using var controller = new RealtimeVoiceSessionController(
            invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(MakeSnapshot()), lockMonitor);

        await controller.StartAsync();
        bridge.EmitFromJs(new { type = "setupCall", requestId = "req-1", sdp = "v=0\r\nm=audio 9" });
        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "setupCallResult"));
        bridge.EmitFromJs(new { type = "state", status = "listening", callId = "call-eof", muted = false });

        bridge.EmitFromJs(new
        {
            type = "startDelegation",
            callId = "call-eof",
            itemId = "del-eof-1",
            input = "Check status",
            providerEventSequence = 1,
            providerEventReceivedAt = DateTimeOffset.UtcNow.ToString("O"),
        });

        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "delegationError"));
        var errMsg = bridge.Posted.Last(m => m.GetProperty("type").GetString() == "delegationError");
        Assert.Equal("del-eof-1", errMsg.GetProperty("itemId").GetString());
        Assert.Contains("ended unexpectedly", errMsg.GetProperty("message").GetString(), StringComparison.OrdinalIgnoreCase);
        await WaitUntilAsync(() => controller.CurrentState.State == VoiceSessionState.Listening);
    }

    [Fact]
    public async Task ProviderEventStale409TerminatesActiveCallAndPostsStop()
    {
        var errors = new ConcurrentBag<string>();
        using var handler = new FixtureHandler((request, _) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/realtime-voice/calls")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"callId\":\"call-stale\",\"invocationId\":\"voice-1\",\"sdp\":\"v=0\\r\\nm=application 9\"}",
                        Encoding.UTF8, "application/json"),
                });
            }
            if (path == "/realtime-voice/provider-events")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.Conflict)
                {
                    Content = new StringContent(
                        "{\"error\":{\"code\":\"voice_call_stale\",\"message\":\"Realtime voice call expired.\"}}",
                        Encoding.UTF8, "application/json"),
                });
            }
            if (path == "/realtime-voice/stop")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
                });
            }
            throw new InvalidOperationException($"Unexpected request: {path}");
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var bridge = new FakeVoiceBridge();
        var lockMonitor = new FakeLockMonitor();
        using var controller = new RealtimeVoiceSessionController(
            invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(MakeSnapshot()), lockMonitor);
        controller.ErrorOccurred += errors.Add;

        await controller.StartAsync();
        bridge.EmitFromJs(new { type = "setupCall", requestId = "req-1", sdp = "v=0\r\nm=audio 9" });
        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "setupCallResult"));
        bridge.EmitFromJs(new { type = "state", status = "listening", callId = "call-stale", muted = false });

        bridge.EmitFromJs(new
        {
            type = "providerEvent",
            callId = "call-stale",
            providerEventSequence = 2,
            providerEventReceivedAt = DateTimeOffset.UtcNow.ToString("O"),
            @event = new { type = "session.updated" },
        });

        await WaitUntilAsync(() => controller.CurrentState.State == VoiceSessionState.Off);
        Assert.Contains(bridge.Posted, m => m.GetProperty("type").GetString() == "stop");
        Assert.Contains(errors, e => e.Contains("expired", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void StopForHostExitOnSingleThreadedSyncContextDoesNotDeadlockAndDeliversStops()
    {
        Exception? threadFailure = null;
        var stopCalledWith = new ConcurrentBag<string>();
        var stopPostedOnOwnerThread = false;

        var uiThread = new Thread(() =>
        {
            var ownerThreadId = Environment.CurrentManagedThreadId;
            var enforceNonPumpingUiThread = false;
            var syncContext = new NonPumpingSingleThreadSyncContext();

            try
            {
                using var handler = new FixtureHandler(async (request, ct) =>
                {
                    var path = request.RequestUri!.AbsolutePath;
                    var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);

                    if (path == "/realtime-voice/calls")
                    {
                        return new HttpResponseMessage(HttpStatusCode.OK)
                        {
                            Content = new StringContent(
                                "{\"callId\":\"call-exit\",\"invocationId\":\"voice-1\",\"sdp\":\"v=0\\r\\nm=application 9\"}",
                                Encoding.UTF8, "application/json"),
                        };
                    }
                    if (path == "/realtime-voice/stop")
                    {
                        // Deliberately await without ConfigureAwait(false) to prove HTTP runs off the UI SynchronizationContext.
                        await Task.Delay(25, ct);
                        using var doc = JsonDocument.Parse(body);
                        stopCalledWith.Add(doc.RootElement.GetProperty("callId").GetString() ?? "");
                        return new HttpResponseMessage(HttpStatusCode.OK)
                        {
                            Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
                        };
                    }
                    throw new InvalidOperationException($"Unexpected request: {path}");
                });

                using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
                var invoker = new NodeInvoker("fixture-token", client);
                var bridge = new FakeVoiceBridge
                {
                    PostMessageOverride = (msg, _) =>
                    {
                        if (!enforceNonPumpingUiThread)
                        {
                            return Task.CompletedTask;
                        }

                        // Mirrors WebView2VoiceEngine.PostMessageAsync: CheckAccess() executes synchronously on owner thread;
                        // off-thread calls would marshal via SynchronizationContext and deadlock while UI thread is blocked.
                        if (Environment.CurrentManagedThreadId == ownerThreadId)
                        {
                            var json = JsonSerializer.Serialize(msg, ContractsJson.Options);
                            if (json.Contains("\"type\":\"stop\"", StringComparison.Ordinal))
                            {
                                stopPostedOnOwnerThread = true;
                            }
                            return Task.CompletedTask;
                        }

                        var tcs = new TaskCompletionSource();
                        syncContext.Post(_ => tcs.TrySetResult(), null);
                        return tcs.Task;
                    },
                };
                var lockMonitor = new FakeLockMonitor();
                using var controller = new RealtimeVoiceSessionController(
                    invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(MakeSnapshot()), lockMonitor);

                // Bring session to active state with a live callId
                Task.Run(async () =>
                {
                    await controller.StartAsync();
                    bridge.EmitFromJs(new { type = "setupCall", requestId = "req-1", sdp = "v=0\r\nm=audio 9" });
                    await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "setupCallResult"));
                    bridge.EmitFromJs(new { type = "state", status = "listening", callId = "call-exit", muted = false });
                }).GetAwaiter().GetResult();

                // Now simulate App.OnExit running synchronously on the WPF UI thread while the message loop is blocked
                SynchronizationContext.SetSynchronizationContext(syncContext);
                enforceNonPumpingUiThread = true;

                var sw = Stopwatch.StartNew();
                controller.StopForHostExit(TimeSpan.FromSeconds(2));
                sw.Stop();

                Assert.True(sw.Elapsed < TimeSpan.FromSeconds(1), $"StopForHostExit took {sw.ElapsedMilliseconds}ms (expected immediate completion without deadlock).");
                Assert.Equal(0, syncContext.QueuedPostCount);
                Assert.True(stopPostedOnOwnerThread);
                Assert.Contains(bridge.Posted, m => m.GetProperty("type").GetString() == "stop");
                Assert.Contains("call-exit", stopCalledWith);
                Assert.Equal(VoiceSessionState.Off, controller.CurrentState.State);
            }
            catch (Exception ex)
            {
                threadFailure = ex;
            }
        });

        uiThread.Start();
        Assert.True(uiThread.Join(TimeSpan.FromSeconds(5)), "UI thread deadlocked during StopForHostExit.");
        if (threadFailure is not null)
        {
            ExceptionDispatchInfo.Capture(threadFailure).Throw();
        }
    }

    [Fact]
    public async Task StateChangedFiresOutsideControllerLockAndAllowsReentry()
    {
        using var handler = new FixtureHandler((request, _) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/realtime-voice/calls")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        "{\"callId\":\"call-reentry\",\"invocationId\":\"voice-1\",\"sdp\":\"v=0\\r\\nm=application 9\"}",
                        Encoding.UTF8, "application/json"),
                });
            }
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
            });
        });

        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var bridge = new FakeVoiceBridge();
        var lockMonitor = new FakeLockMonitor();
        using var controller = new RealtimeVoiceSessionController(
            invoker, bridge, () => Task.FromResult<DesktopContextSnapshot?>(MakeSnapshot()), lockMonitor);

        var crossThreadReadSucceeded = true;
        var stopTriggeredFromHandler = false;

        controller.StateChanged += state =>
        {
            // A different thread reading CurrentState MUST acquire _gate immediately;
            // if StateChanged fired inside lock (_gate), this would deadlock!
            var readTask = Task.Run(() => controller.CurrentState);
            if (!readTask.Wait(TimeSpan.FromSeconds(1)))
            {
                crossThreadReadSucceeded = false;
            }

            if (state.State == VoiceSessionState.Listening && !stopTriggeredFromHandler)
            {
                stopTriggeredFromHandler = true;
                _ = controller.StopAsync("reentrant_stop");
            }
        };

        await controller.StartAsync();
        bridge.EmitFromJs(new { type = "setupCall", requestId = "req-1", sdp = "v=0\r\nm=audio 9" });
        await WaitUntilAsync(() => bridge.Posted.Any(m => m.GetProperty("type").GetString() == "setupCallResult"));

        bridge.EmitFromJs(new { type = "state", status = "listening", callId = "call-reentry", muted = false });

        await WaitUntilAsync(() => controller.CurrentState.State == VoiceSessionState.Off);
        Assert.True(crossThreadReadSucceeded, "StateChanged fired while holding _gate.");
        Assert.True(stopTriggeredFromHandler);
    }

    [Fact]
    public async Task StartAsyncOverlapsCaptureAndEnsureReady()
    {
        var captureStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var readyStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseBoth = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        using var handler = new FixtureHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)));
        using var client = new HttpClient(handler) { BaseAddress = new Uri("http://fixture.invalid") };
        var invoker = new NodeInvoker("fixture-token", client);
        var bridge = new FakeVoiceBridge
        {
            EnsureReadyOverride = async _ =>
            {
                readyStarted.TrySetResult();
                await releaseBoth.Task;
            },
        };
        var lockMonitor = new FakeLockMonitor();
        using var controller = new RealtimeVoiceSessionController(
            invoker,
            bridge,
            async () =>
            {
                captureStarted.TrySetResult();
                await releaseBoth.Task;
                return MakeSnapshot();
            },
            lockMonitor);

        var startTask = controller.StartAsync();

        // Both CaptureAsync and EnsureReadyAsync must start before either finishes!
        await Task.WhenAll(captureStarted.Task, readyStarted.Task).WaitAsync(TimeSpan.FromSeconds(2));

        releaseBoth.TrySetResult();
        await startTask.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Contains(bridge.Posted, m => m.GetProperty("type").GetString() == "start");
    }

    private static async Task WaitUntilAsync(Func<bool> predicate, int timeoutMs = 3000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!predicate())
        {
            if (DateTime.UtcNow > deadline)
            {
                throw new TimeoutException("Timed out waiting for condition.");
            }
            await Task.Delay(15);
        }
    }
}
