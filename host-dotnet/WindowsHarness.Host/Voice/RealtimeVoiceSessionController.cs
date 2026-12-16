using System.Text.Json;
using WindowsHarness.Contracts;
using WindowsHarness.Host.Diagnostics;
using WindowsHarness.Host.Http;

namespace WindowsHarness.Host.Voice;

/// <summary>
/// Coordinates one active Windows Realtime Voice session across the hidden
/// WebView2 WebRTC bridge, NodeInvoker HTTP/SSE endpoints, OS lock watcher,
/// and native VoicePill UI.
///
/// Voice mode is purely interactive: no Reader/text follow-up window opens.
/// Initial desktop context + screenshot is always captured at call start and
/// forwarded to the harness for the first voice delegation.
/// </summary>
public sealed class RealtimeVoiceSessionController : IDisposable
{
    private readonly NodeInvoker _invoker;
    private readonly IVoiceRuntimeBridge _bridge;
    private readonly Func<Task<DesktopContextSnapshot?>> _captureSnapshot;
    private readonly ISystemLockMonitor _lockMonitor;
    private readonly object _gate = new();

    private VoiceStateSnapshot _current = new(VoiceSessionState.Off);
    private DesktopContextSnapshot? _activeSnapshot;
    private string? _callId;
    private bool _muted;
    private long _generation;
    private CancellationTokenSource? _delegationCts;
    private string? _activeDelegationItemId;
    private Task? _activeStopTask;
    private bool _disposed;

    public event Action<VoiceStateSnapshot>? StateChanged;
    public event Action<DesktopContextSnapshot?>? SessionStarted;
    public event Action<string>? ErrorOccurred;

    public VoiceStateSnapshot CurrentState
    {
        get
        {
            lock (_gate) return _current;
        }
    }

    public bool IsActive
    {
        get
        {
            lock (_gate) return IsActiveLocked();
        }
    }

    public RealtimeVoiceSessionController(
        NodeInvoker invoker,
        IVoiceRuntimeBridge bridge,
        Func<Task<DesktopContextSnapshot?>> captureSnapshot,
        ISystemLockMonitor? lockMonitor = null)
    {
        _invoker = invoker;
        _bridge = bridge;
        _captureSnapshot = captureSnapshot;
        _lockMonitor = lockMonitor ?? new WindowsSystemLockMonitor();

        _bridge.MessageReceived += OnBridgeMessage;
        _bridge.RuntimeCrashed += OnRuntimeCrashed;
        _lockMonitor.SessionLocked += OnSessionLocked;
    }

    public Task ToggleAsync()
    {
        return IsActive
            ? StopAsync("user_toggle")
            : StartAsync();
    }

    public async Task StartAsync(DesktopContextSnapshot? existingSnapshot = null)
    {
        long myGen;
        VoiceStateSnapshot connectingSnapshot;
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_current.State is VoiceSessionState.Connecting
                or VoiceSessionState.Listening
                or VoiceSessionState.Working
                or VoiceSessionState.Muted
                or VoiceSessionState.Stopping)
            {
                Log.Info("Realtime voice start ignored: call already active.");
                return;
            }
            myGen = ++_generation;
            _callId = null;
            _muted = false;
            _activeSnapshot = existingSnapshot;
            connectingSnapshot = SetStateLocked(new VoiceStateSnapshot(VoiceSessionState.Connecting, "connecting…"));
        }

        StateChanged?.Invoke(connectingSnapshot);

        try
        {
            var captureTask = existingSnapshot is not null
                ? Task.FromResult<DesktopContextSnapshot?>(existingSnapshot)
                : _captureSnapshot();
            var readyTask = _bridge.EnsureReadyAsync();

            DesktopContextSnapshot? snapshot;
            try
            {
                snapshot = await captureTask.ConfigureAwait(false);
            }
            catch
            {
                ObserveFault(readyTask);
                throw;
            }

            if (!IsCurrentGeneration(myGen))
            {
                ObserveFault(readyTask);
                return;
            }

            lock (_gate)
            {
                if (_disposed || _generation != myGen)
                {
                    ObserveFault(readyTask);
                    return;
                }
                _activeSnapshot = snapshot;
            }
            SessionStarted?.Invoke(snapshot);

            await readyTask.ConfigureAwait(false);
            if (!IsCurrentGeneration(myGen)) return;

            bool initialMuted;
            lock (_gate)
            {
                if (_disposed || _generation != myGen) return;
                initialMuted = _muted;
            }

            await _bridge.PostMessageAsync(new { type = "start", muted = initialMuted }).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            if (!IsCurrentGeneration(myGen)) return;
            Log.Error($"Realtime voice failed to start: {ex.Message}");
            await FailAndStopAsync(myGen, ex.Message).ConfigureAwait(false);
        }
    }

    public async Task ToggleMuteAsync()
    {
        bool nextMuted;
        VoiceStateSnapshot nextSnapshot;
        lock (_gate)
        {
            if (!IsActiveLocked()) return;
            nextMuted = !_muted;
            _muted = nextMuted;
            var nextState = _current.State switch
            {
                VoiceSessionState.Connecting => VoiceSessionState.Connecting,
                VoiceSessionState.Working => VoiceSessionState.Working,
                _ => nextMuted ? VoiceSessionState.Muted : VoiceSessionState.Listening,
            };
            var nextActivity = nextState switch
            {
                VoiceSessionState.Muted => "Muted",
                VoiceSessionState.Listening => "Listening",
                _ => _current.Activity,
            };
            nextSnapshot = SetStateLocked(_current with { State = nextState, Activity = nextActivity, Muted = nextMuted });
        }

        StateChanged?.Invoke(nextSnapshot);
        await SafePostMessageAsync(new { type = "setMuted", muted = nextMuted }, "setMuted").ConfigureAwait(false);
    }

    public Task StopAsync(string reason = "user_stop", CancellationToken cancellationToken = default)
    {
        long stopGen;
        string? callIdToStop;
        CancellationTokenSource? delegationCts;
        VoiceStateSnapshot stoppingSnapshot;
        TaskCompletionSource stopTcs;

        lock (_gate)
        {
            if (_current.State == VoiceSessionState.Off)
            {
                return Task.CompletedTask;
            }
            if (_current.State == VoiceSessionState.Stopping && _activeStopTask is { } existingStop)
            {
                return cancellationToken.CanBeCanceled
                    ? existingStop.WaitAsync(cancellationToken)
                    : existingStop;
            }

            stopGen = ++_generation;
            callIdToStop = _callId;
            _callId = null;
            _muted = false;
            _activeSnapshot = null;
            _activeDelegationItemId = null;
            delegationCts = _delegationCts;
            _delegationCts = null;
            stoppingSnapshot = SetStateLocked(new VoiceStateSnapshot(VoiceSessionState.Stopping, "stopping…"));
            stopTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _activeStopTask = stopTcs.Task;
        }

        return StopCoreAsync(stopGen, reason, callIdToStop, delegationCts, stoppingSnapshot, stopTcs, cancellationToken);
    }

    /// <summary>
    /// Synchronously stops an active call during WPF <c>App.OnExit</c> without deadlocking the UI thread.
    /// Delivers the WebView2 <c>stop</c> message directly on the UI thread when available and runs the
    /// harness HTTP revocation off the UI SynchronizationContext with a bounded timeout.
    /// </summary>
    public void StopForHostExit(TimeSpan timeout)
    {
        using var exitCts = new CancellationTokenSource(timeout);
        var stopTask = StopAsync("host_exit", exitCts.Token);
        try
        {
            stopTask.Wait(timeout);
        }
        catch (AggregateException)
        {
            // Best-effort host exit teardown.
        }
        catch (OperationCanceledException)
        {
            // Bounded host exit timeout reached.
        }
    }

    private async Task StopCoreAsync(
        long stopGen,
        string reason,
        string? callIdToStop,
        CancellationTokenSource? delegationCts,
        VoiceStateSnapshot stoppingSnapshot,
        TaskCompletionSource stopTcs,
        CancellationToken cancellationToken)
    {
        try
        {
            StateChanged?.Invoke(stoppingSnapshot);
            Log.Info($"Stopping realtime voice ({reason})");

            CancelCtsSafely(delegationCts);

            await SafePostMessageAsync(new { type = "stop" }, "stop", cancellationToken).ConfigureAwait(false);

            if (!string.IsNullOrEmpty(callIdToStop))
            {
                try
                {
                    await Task.Run(
                        () => _invoker.StopRealtimeVoiceCallAsync(callIdToStop, cancellationToken),
                        CancellationToken.None).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    // Bounded stop cancelled; finish local state teardown.
                }
            }
        }
        finally
        {
            VoiceStateSnapshot? offSnapshot = null;
            lock (_gate)
            {
                if (_activeStopTask == stopTcs.Task)
                {
                    _activeStopTask = null;
                }
                if (_generation == stopGen)
                {
                    offSnapshot = SetStateLocked(new VoiceStateSnapshot(VoiceSessionState.Off));
                }
            }

            if (offSnapshot is not null)
            {
                StateChanged?.Invoke(offSnapshot);
            }
            stopTcs.TrySetResult();
        }
    }

    private void OnBridgeMessage(JsonElement root)
    {
        if (!root.TryGetProperty("type", out var typeEl) || typeEl.ValueKind != JsonValueKind.String)
        {
            return;
        }

        var type = typeEl.GetString();
        switch (type)
        {
            case "setupCall":
                _ = HandleSetupCallAsync(root.Clone());
                break;
            case "startDelegation":
                _ = HandleStartDelegationAsync(root.Clone());
                break;
            case "abortDelegation":
                HandleAbortDelegation(root);
                break;
            case "providerEvent":
                _ = HandleProviderEventAsync(root.Clone());
                break;
            case "state":
                HandleRuntimeState(root);
                break;
            case "info":
                if (root.TryGetProperty("message", out var infoMsg) && infoMsg.ValueKind == JsonValueKind.String)
                {
                    Log.Info($"[voice-rt] {infoMsg.GetString()}");
                }
                break;
            case "error":
                var message = root.TryGetProperty("message", out var errMsg) && errMsg.ValueKind == JsonValueKind.String
                    ? errMsg.GetString() ?? "Realtime voice error."
                    : "Realtime voice error.";
                Log.Error($"[voice-rt] {message}");
                long gen;
                lock (_gate) gen = _generation;
                _ = FailAndStopAsync(gen, message);
                break;
        }
    }

    private async Task HandleSetupCallAsync(JsonElement msg)
    {
        var requestId = GetString(msg, "requestId");
        var sdp = GetString(msg, "sdp");
        if (string.IsNullOrEmpty(requestId) || string.IsNullOrEmpty(sdp)) return;

        long myGen;
        string? contextId;
        bool isConnecting;
        lock (_gate)
        {
            isConnecting = !_disposed && _current.State == VoiceSessionState.Connecting;
            myGen = _generation;
            contextId = _activeSnapshot?.Id;
        }

        if (!isConnecting)
        {
            await SafePostMessageAsync(new
            {
                type = "setupCallResult",
                requestId,
                ok = false,
                error = "Voice session is not connecting.",
            }, "setupCallResult(not_connecting)").ConfigureAwait(false);
            return;
        }

        var result = await _invoker.CreateRealtimeVoiceCallAsync(sdp, contextId, includeScreenshot: true)
            .ConfigureAwait(false);

        bool shouldAccept;
        lock (_gate)
        {
            shouldAccept = !_disposed && _generation == myGen && _current.State == VoiceSessionState.Connecting;
            if (shouldAccept && result.Ok && !string.IsNullOrEmpty(result.CallId) && !string.IsNullOrEmpty(result.Sdp))
            {
                _callId = result.CallId;
            }
        }

        if (!shouldAccept)
        {
            if (result.Ok && !string.IsNullOrEmpty(result.CallId))
            {
                await SafeStopCallOnServerAsync(result.CallId, "stale_setup_call").ConfigureAwait(false);
            }
            return;
        }

        if (!result.Ok || string.IsNullOrEmpty(result.CallId) || string.IsNullOrEmpty(result.Sdp))
        {
            var err = result.ErrorMessage ?? "Realtime voice call setup failed.";
            await SafePostMessageAsync(new
            {
                type = "setupCallResult",
                requestId,
                ok = false,
                error = err,
            }, "setupCallResult(failed)").ConfigureAwait(false);
            return;
        }

        await SafePostMessageAsync(new
        {
            type = "setupCallResult",
            requestId,
            ok = true,
            callId = result.CallId,
            sdp = result.Sdp,
        }, "setupCallResult(ok)").ConfigureAwait(false);
    }

    private async Task HandleStartDelegationAsync(JsonElement msg)
    {
        var callId = GetString(msg, "callId");
        var itemId = GetString(msg, "itemId");
        var input = GetString(msg, "input");
        var receivedAt = GetString(msg, "providerEventReceivedAt") ?? DateTimeOffset.UtcNow.ToString("O");
        var seq = msg.TryGetProperty("providerEventSequence", out var seqEl) && seqEl.TryGetInt32(out var s) ? s : 1;
        if (string.IsNullOrEmpty(callId) || string.IsNullOrEmpty(itemId) || string.IsNullOrEmpty(input))
        {
            return;
        }

        CancellationTokenSource cts;
        CancellationTokenSource? previousCts;
        VoiceStateSnapshot workingSnapshot;
        long myGen;
        lock (_gate)
        {
            if (_disposed || _callId != callId) return;
            myGen = _generation;
            previousCts = _delegationCts;
            cts = new CancellationTokenSource();
            _delegationCts = cts;
            _activeDelegationItemId = itemId;
            workingSnapshot = SetStateLocked(new VoiceStateSnapshot(VoiceSessionState.Working, "working…", Muted: _muted));
        }

        CancelCtsSafely(previousCts);
        StateChanged?.Invoke(workingSnapshot);

        var terminalForwarded = false;
        try
        {
            await _invoker.StreamRealtimeVoiceDelegationAsync(
                callId,
                itemId,
                input,
                seq,
                receivedAt,
                evt =>
                {
                    if (cts.IsCancellationRequested || !IsCurrentGeneration(myGen)) return;
                    switch (evt.Type)
                    {
                        case "activity":
                            VoiceStateSnapshot? activitySnapshot = null;
                            lock (_gate)
                            {
                                if (_generation == myGen && _activeDelegationItemId == itemId)
                                {
                                    var label = string.IsNullOrWhiteSpace(evt.Activity) ? "working…" : $"{evt.Activity}…";
                                    activitySnapshot = SetStateLocked(new VoiceStateSnapshot(VoiceSessionState.Working, label, Muted: _muted));
                                }
                            }
                            if (activitySnapshot is not null)
                            {
                                StateChanged?.Invoke(activitySnapshot);
                            }
                            break;
                        case "done":
                            terminalForwarded = true;
                            _ = SafePostMessageAsync(new
                            {
                                type = "delegationDone",
                                itemId,
                                text = evt.Text ?? "",
                            }, "delegationDone");
                            break;
                        case "error":
                            terminalForwarded = true;
                            _ = SafePostMessageAsync(new
                            {
                                type = "delegationError",
                                itemId,
                                message = evt.Message ?? "Delegation failed.",
                            }, "delegationError");
                            break;
                    }
                },
                cts.Token).ConfigureAwait(false);

            if (!terminalForwarded && !cts.IsCancellationRequested && IsCurrentGeneration(myGen))
            {
                terminalForwarded = true;
                await SafePostMessageAsync(new
                {
                    type = "delegationError",
                    itemId,
                    message = "Delegation stream ended unexpectedly.",
                }, "delegationError(eof)").ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException)
        {
            // Superseded or stopped.
        }
        catch (Exception ex)
        {
            if (!terminalForwarded && !cts.IsCancellationRequested && IsCurrentGeneration(myGen))
            {
                terminalForwarded = true;
                Log.Warn($"Realtime voice delegation failed: {ex.Message}");
                await SafePostMessageAsync(new
                {
                    type = "delegationError",
                    itemId,
                    message = ex.Message,
                }, "delegationError(exception)").ConfigureAwait(false);
            }
        }
        finally
        {
            VoiceStateSnapshot? idleSnapshot = null;
            lock (_gate)
            {
                if (_delegationCts == cts)
                {
                    _delegationCts = null;
                    _activeDelegationItemId = null;
                    if (_generation == myGen && _callId == callId)
                    {
                        var idleState = _muted ? VoiceSessionState.Muted : VoiceSessionState.Listening;
                        var idleLabel = _muted ? "Muted" : "Listening";
                        idleSnapshot = SetStateLocked(new VoiceStateSnapshot(idleState, idleLabel, Muted: _muted));
                    }
                }
            }
            if (idleSnapshot is not null)
            {
                StateChanged?.Invoke(idleSnapshot);
            }
            cts.Dispose();
        }
    }

    private void HandleAbortDelegation(JsonElement msg)
    {
        var itemId = GetString(msg, "itemId");
        CancellationTokenSource? ctsToCancel = null;
        lock (_gate)
        {
            if (_activeDelegationItemId is not null && (itemId is null || _activeDelegationItemId == itemId))
            {
                ctsToCancel = _delegationCts;
            }
        }
        CancelCtsSafely(ctsToCancel);
    }

    private async Task HandleProviderEventAsync(JsonElement msg)
    {
        var callId = GetString(msg, "callId");
        var receivedAt = GetString(msg, "providerEventReceivedAt");
        var seq = msg.TryGetProperty("providerEventSequence", out var seqEl) && seqEl.TryGetInt32(out var s) ? s : 0;
        if (string.IsNullOrEmpty(callId) || string.IsNullOrEmpty(receivedAt) || seq < 1
            || !msg.TryGetProperty("event", out var eventEl))
        {
            return;
        }

        long gen;
        lock (_gate)
        {
            if (_disposed || _callId != callId) return;
            gen = _generation;
        }

        try
        {
            var errorCode = await _invoker.LogRealtimeVoiceProviderEventAsync(callId, seq, receivedAt, eventEl)
                .ConfigureAwait(false);
            if (string.Equals(errorCode, "voice_call_stale", StringComparison.Ordinal)
                && IsCurrentGeneration(gen))
            {
                await FailAndStopAsync(gen, "Voice session expired on harness.").ConfigureAwait(false);
            }
        }
        catch (Exception ex)
        {
            Log.Warn($"Realtime voice provider-event handler failed: {ex.Message}");
        }
    }

    private void HandleRuntimeState(JsonElement msg)
    {
        var status = GetString(msg, "status");
        VoiceStateSnapshot? nextSnapshot = null;
        bool? reconcileMuted = null;
        string? stopReason = null;

        lock (_gate)
        {
            switch (status)
            {
                case "listening":
                case "muted":
                    if (!IsActiveLocked()) return;
                    var jsMuted = GetBool(msg, "muted") ?? string.Equals(status, "muted", StringComparison.Ordinal);
                    var authoritativeMuted = _muted;
                    if (jsMuted != authoritativeMuted)
                    {
                        reconcileMuted = authoritativeMuted;
                    }
                    if (_current.State != VoiceSessionState.Working)
                    {
                        nextSnapshot = authoritativeMuted
                            ? SetStateLocked(new VoiceStateSnapshot(VoiceSessionState.Muted, "Muted", Muted: true))
                            : SetStateLocked(new VoiceStateSnapshot(VoiceSessionState.Listening, "Listening", Muted: false));
                    }
                    break;
                case "closed":
                    stopReason = GetString(msg, "reason") ?? "peer_closed";
                    break;
            }
        }

        if (nextSnapshot is not null)
        {
            StateChanged?.Invoke(nextSnapshot);
        }

        if (reconcileMuted is bool targetMuted)
        {
            _ = SafePostMessageAsync(new { type = "setMuted", muted = targetMuted }, "reconcileMuted");
        }

        if (stopReason is not null)
        {
            _ = StopAsync(stopReason);
        }
    }

    private void OnRuntimeCrashed(string reason)
    {
        long gen;
        lock (_gate) gen = _generation;
        _ = FailAndStopAsync(gen, reason);
    }

    private void OnSessionLocked(string reason)
    {
        if (IsActive)
        {
            Log.Info($"OS session locked ({reason}); ending active realtime voice call");
            _ = StopAsync($"os_lock:{reason}");
        }
    }

    private async Task FailAndStopAsync(long gen, string message)
    {
        if (!IsCurrentGeneration(gen)) return;
        ErrorOccurred?.Invoke(message);
        await StopAsync("error").ConfigureAwait(false);
    }

    private async Task SafePostMessageAsync(
        object message,
        string context,
        CancellationToken cancellationToken = default)
    {
        try
        {
            await _bridge.PostMessageAsync(message, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // Caller cancelled (e.g. bounded host exit).
        }
        catch (Exception ex)
        {
            Log.Warn($"Voice bridge post failed ({context}): {ex.Message}");
        }
    }

    private async Task SafeStopCallOnServerAsync(string callId, string context)
    {
        try
        {
            await _invoker.StopRealtimeVoiceCallAsync(callId).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Warn($"Failed to revoke orphaned voice call ({context}): {ex.Message}");
        }
    }

    private bool IsActiveLocked() =>
        _current.State is VoiceSessionState.Connecting
            or VoiceSessionState.Listening
            or VoiceSessionState.Working
            or VoiceSessionState.Muted;

    private bool IsCurrentGeneration(long gen)
    {
        lock (_gate) return _generation == gen && !_disposed;
    }

    private VoiceStateSnapshot SetStateLocked(VoiceStateSnapshot next)
    {
        _current = next;
        return next;
    }

    private static void CancelCtsSafely(CancellationTokenSource? cts)
    {
        if (cts is null) return;
        try
        {
            cts.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Already disposed by owning delegation finally.
        }
    }

    private static void ObserveFault(Task task)
    {
        _ = task.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
    }

    private static string? GetString(JsonElement root, string name)
    {
        return root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
    }

    private static bool? GetBool(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var value)) return null;
        return value.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null,
        };
    }

    public void Dispose()
    {
        CancellationTokenSource? ctsToCancel;
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            ctsToCancel = _delegationCts;
            _delegationCts = null;
        }

        _lockMonitor.SessionLocked -= OnSessionLocked;
        _bridge.MessageReceived -= OnBridgeMessage;
        _bridge.RuntimeCrashed -= OnRuntimeCrashed;
        _lockMonitor.Dispose();
        CancelCtsSafely(ctsToCancel);
        _bridge.Dispose();
    }
}
