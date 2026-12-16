using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using WindowsHarness.Contracts;
using WindowsHarness.Host.Diagnostics;

namespace WindowsHarness.Host.Http;

/// <summary>Parsed snapshot of one invocation record (protocol.md GET /invocations/{id}).</summary>
public sealed record InvocationStatus(string State, string? Activity, string? ResponseText, string? FailureMessage,
    bool FollowupAvailable = false)
{
    public bool IsTerminal => State is "completed" or "failed" or "aborted" or "timed_out";
}

/// <summary>One model entry of the harness catalog (protocol.md GET /models).</summary>
public sealed record ModelInfo(
    string Provider, string Id, string Name, bool Reasoning, IReadOnlyList<string> ThinkingLevels,
    bool SupportsImages = false);

/// <summary>Currently stored model preference; null when pi picks its default.</summary>
public sealed record ModelSelectionStatus(string Provider, string ModelId, string ThinkingLevel);

/// <summary>GET /models response.</summary>
public sealed record ModelCatalog(IReadOnlyList<ModelInfo> Models, ModelSelectionStatus? Current);

/// <summary>A catalog response or a failure with its retry classification.</summary>
public sealed record ModelCatalogResult(ModelCatalog? Catalog, string? Error = null, bool CanRetry = false);

/// <summary>Computer-use prototype settings (GET/POST /settings/computer-use).</summary>
public sealed record ComputerUseSettingsData(
    string Backend,
    string Scope,
    string ConsentMode,
    IReadOnlyList<string> Allowlist,
    bool AllowSystemInput,
    bool InputGapEnabled);

/// <summary>Envelope returned by GET/POST /settings/computer-use.</summary>
public sealed record ComputerUseSettingsEnvelope(ComputerUseSettingsData Current);

/// <summary>Realtime voice settings (GET/POST /settings/realtime-voice).</summary>
public sealed record RealtimeVoiceSettingsData(
    string Voice,
    string SystemPrompt,
    bool HotkeyEnabled,
    IReadOnlyList<string>? SupportedVoices = null,
    string? DefaultPrompt = null);

/// <summary>Envelope returned by GET /settings/realtime-voice.</summary>
public sealed record RealtimeVoiceSettingsEnvelope(
    RealtimeVoiceSettingsData Current,
    bool AuthConfigured = false);

/// <summary>Result of POST /realtime-voice/calls.</summary>
public sealed record RealtimeVoiceCallResult(
    bool Ok,
    string? CallId = null,
    string? InvocationId = null,
    string? Sdp = null,
    string? ErrorCode = null,
    string? ErrorMessage = null);

/// <summary>One SSE event from POST /realtime-voice/delegations.</summary>
public sealed record RealtimeVoiceSseEvent(
    string Type,
    string? Activity = null,
    string? Text = null,
    string? Message = null);

/// <summary>
/// Sends hotkey invocations to the local TypeScript agent harness
/// (protocol.md: POST /invoke on the node service), then polls the
/// invocation record until a terminal state so the overlay pill can show
/// live progress and the final result (ux-design-notes.md). Transport
/// failures are logged and reported as status values, never thrown into
/// the UI.
/// </summary>
public sealed partial class NodeInvoker
{
    public const string TokenEnvironmentVariable = "PI_OS_TOKEN";

    private static readonly TimeSpan PollInterval = TimeSpan.FromMilliseconds(700);
    private const int MaxConsecutivePollErrors = 5;

    private readonly HttpClient _client;
    private readonly HttpClient _streamClient;
    private readonly string? _token;

    /// <param name="token">Shared harness auth token. In production the
    /// supervisor passes its per-session token here; when omitted the host
    /// process environment (PI_OS_TOKEN) is consulted.</param>
    public NodeInvoker(string? token = null, HttpClient? client = null)
    {
        _token = string.IsNullOrEmpty(token)
            ? Environment.GetEnvironmentVariable(TokenEnvironmentVariable)
            : token;
        if (string.IsNullOrEmpty(_token))
        {
            Log.Warn("NodeInvoker has no auth token; the harness will reject invocations with HTTP 401.");
        }

        var baseUrl = Environment.GetEnvironmentVariable("PI_OS_NODE_URL")
            ?? "http://127.0.0.1:17832";
        _client = client ?? new HttpClient { BaseAddress = new Uri(baseUrl) };
        _streamClient = client ?? new HttpClient
        {
            BaseAddress = new Uri(baseUrl),
            Timeout = Timeout.InfiniteTimeSpan,
        };
    }

    /// <summary>Submits the invocation. Returns the invocation id on
    /// acceptance, null when the harness rejected or could not be reached.</summary>
    public async Task<string?> SendInvocationAsync(DesktopContextSnapshot snapshot, string prompt, bool includeScreenshot = true)
    {
        var payload = new
        {
            invocationId = $"inv-{Guid.NewGuid():N}",
            contextId = snapshot.Id,
            prompt,
            invokedAt = DateTimeOffset.UtcNow,
            retainSession = true,
            includeScreenshot,
        };

        using var request = new HttpRequestMessage(HttpMethod.Post, "/invoke")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);

        try
        {
            using var response = await _client.SendAsync(request);
            if (response.IsSuccessStatusCode)
            {
                Log.Info($"Invocation {payload.invocationId} accepted by harness");
                return payload.invocationId;
            }

            Log.Warn($"Harness rejected invocation: HTTP {(int)response.StatusCode}");
            return null;
        }
        catch (Exception ex)
        {
            Log.Error($"Failed to reach harness at {_client.BaseAddress}: {ex.Message}");
            return null;
        }
    }

    /// <summary>Fetches the pi model catalog for the settings page.
    /// Returns null on transport/protocol failure (reason is logged).</summary>
    public async Task<ModelCatalog?> GetModelsAsync(CancellationToken cancellationToken = default)
        => (await GetModelCatalogAsync(cancellationToken)).Catalog;

    /// <summary>Fetches the catalog and distinguishes temporary startup failures
    /// from authentication or protocol errors. Caller cancellation propagates.</summary>
    public async Task<ModelCatalogResult> GetModelCatalogAsync(CancellationToken cancellationToken = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "/models");
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                var code = (int)response.StatusCode;
                Log.Warn($"Model catalog rejected: HTTP {code}");
                var error = code is 401 or 403
                    ? "The agent harness rejected authentication. Restart pi-os to renew its connection."
                    : $"The agent harness rejected the model catalog request (HTTP {code}).";
                return new(null, error, CanRetry: code >= 500 || code is 408 or 429);
            }
            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            var catalog = await JsonSerializer.DeserializeAsync<ModelCatalog>(stream, ContractsJson.Options, cancellationToken);
            if (catalog?.Models is null)
            {
                return new(null, "The agent harness returned an invalid model catalog.");
            }
            return new(catalog);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            // Per-attempt timeout (HttpClient timeout): retryable, not a window-close.
            Log.Warn("Model catalog request timed out; harness may still be bootstrapping.");
            return new(null, "The model catalog request timed out.", CanRetry: true);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (JsonException ex)
        {
            Log.Warn($"Invalid model catalog: {ex.Message}");
            return new(null, "The agent harness returned an invalid model catalog.");
        }
        catch (Exception ex)
        {
            Log.Error($"Failed to fetch model catalog from {_client.BaseAddress}: {ex.Message}");
            return new(null, "Could not fetch the model catalog.", CanRetry: ex is HttpRequestException or IOException);
        }
    }

    /// <summary>Cheap readiness probe (GET /health, no auth required).
    /// Returns false when the harness is not listening yet; true once it
    /// answers. Silent on failure so the settings-page retry loop stays quiet.
    /// Throws <see cref="OperationCanceledException"/> only when
    /// <paramref name="cancellationToken"/> is cancelled (deadline or window closed).</summary>
    public async Task<bool> CheckHealthAsync(CancellationToken cancellationToken = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "/health");
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken);
            return response.IsSuccessStatusCode;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return false;
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception)
        {
            return false;
        }
    }

    /// <summary>Applies the settings-page model choice. Returns null on
    /// success or a user-presentable failure reason.</summary>
    public async Task<string?> SetModelAsync(string provider, string modelId, string thinkingLevel)
    {
        var payload = new { provider, modelId, thinkingLevel };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/settings/model")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request);
            if (response.IsSuccessStatusCode)
            {
                Log.Info($"Model switch accepted by harness: {provider}/{modelId} effort={thinkingLevel}");
                return null;
            }
            var body = await response.Content.ReadAsStringAsync();
            var reason = ExtractErrorMessage(body) ?? $"HTTP {(int)response.StatusCode}";
            Log.Warn($"Model switch rejected: {reason}");
            return reason;
        }
        catch (Exception ex)
        {
            Log.Error($"Model switch failed to reach harness: {ex.Message}");
            return ex.Message;
        }
    }

    /// <summary>Fetches computer-use prototype settings for the settings page.
    /// Returns null on transport/protocol failure (reason is logged).</summary>
    public async Task<ComputerUseSettingsData?> GetComputerUseSettingsAsync(CancellationToken cancellationToken = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "/settings/computer-use");
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                Log.Warn($"Computer-use settings request rejected: HTTP {(int)response.StatusCode}");
                return null;
            }
            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            var envelope = await JsonSerializer.DeserializeAsync<ComputerUseSettingsEnvelope>(
                stream, ContractsJson.Options, cancellationToken);
            if (envelope?.Current is null)
            {
                Log.Warn("Agent harness returned invalid computer-use settings.");
                return null;
            }
            return envelope.Current;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            Log.Warn("Computer-use settings request timed out.");
            return null;
        }
        catch (JsonException ex)
        {
            Log.Warn($"Invalid computer-use settings response: {ex.Message}");
            return null;
        }
        catch (Exception ex)
        {
            Log.Error($"Failed to fetch computer-use settings from {_client.BaseAddress}: {ex.Message}");
            return null;
        }
    }

    /// <summary>Applies computer-use prototype settings. Returns null on
    /// success or a user-presentable failure reason.</summary>
    public async Task<string?> SetComputerUseSettingsAsync(
        ComputerUseSettingsData settings, CancellationToken cancellationToken = default)
    {
        var payload = new
        {
            backend = settings.Backend,
            scope = settings.Scope,
            consentMode = settings.ConsentMode,
            allowlist = settings.Allowlist ?? [],
            allowSystemInput = settings.AllowSystemInput,
            inputGapEnabled = settings.InputGapEnabled,
        };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/settings/computer-use")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken);
            if (response.IsSuccessStatusCode)
            {
                Log.Info($"Computer-use settings accepted by harness: backend={settings.Backend} scope={settings.Scope} consent={settings.ConsentMode}");
                return null;
            }
            var body = await response.Content.ReadAsStringAsync(cancellationToken);
            var reason = ExtractErrorMessage(body) ?? $"HTTP {(int)response.StatusCode}";
            Log.Warn($"Computer-use settings rejected: {reason}");
            return reason;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            Log.Error($"Computer-use settings failed to reach harness: {ex.Message}");
            return ex.Message;
        }
    }

    /// <summary>Fetches realtime-voice settings and Codex OAuth status.</summary>
    public async Task<RealtimeVoiceSettingsEnvelope?> GetRealtimeVoiceSettingsAsync(CancellationToken cancellationToken = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "/settings/realtime-voice");
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                Log.Warn($"Realtime-voice settings request rejected: HTTP {(int)response.StatusCode}");
                return null;
            }
            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            var envelope = await JsonSerializer.DeserializeAsync<RealtimeVoiceSettingsEnvelope>(
                stream, ContractsJson.Options, cancellationToken);
            return envelope?.Current is null ? null : envelope;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            Log.Warn($"Failed to fetch realtime-voice settings: {ex.Message}");
            return null;
        }
    }

    /// <summary>Updates realtime-voice settings. Returns null on success or an error reason.</summary>
    public async Task<string?> SetRealtimeVoiceSettingsAsync(
        string voice, string systemPrompt, bool hotkeyEnabled, CancellationToken cancellationToken = default)
    {
        var payload = new { voice, systemPrompt, hotkeyEnabled };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/settings/realtime-voice")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken);
            if (response.IsSuccessStatusCode)
            {
                Log.Info($"Realtime-voice settings accepted: voice={voice} hotkeyEnabled={hotkeyEnabled}");
                return null;
            }
            var body = await response.Content.ReadAsStringAsync(cancellationToken);
            return ExtractErrorMessage(body) ?? $"HTTP {(int)response.StatusCode}";
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            Log.Error($"Realtime-voice settings failed to reach harness: {ex.Message}");
            return ex.Message;
        }
    }

    /// <summary>Resets realtime-voice settings to maintained defaults.</summary>
    public async Task<RealtimeVoiceSettingsData?> ResetRealtimeVoiceSettingsAsync(CancellationToken cancellationToken = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/settings/realtime-voice/reset");
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                Log.Warn($"Realtime-voice reset rejected: HTTP {(int)response.StatusCode}");
                return null;
            }
            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            var envelope = await JsonSerializer.DeserializeAsync<RealtimeVoiceSettingsEnvelope>(
                stream, ContractsJson.Options, cancellationToken);
            return envelope?.Current;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            Log.Error($"Realtime-voice reset failed: {ex.Message}");
            return null;
        }
    }

    /// <summary>Exchanges a WebRTC SDP offer with node-harness / Codex Realtime.</summary>
    public async Task<RealtimeVoiceCallResult> CreateRealtimeVoiceCallAsync(
        string sdp, string? contextId, bool includeScreenshot = true, CancellationToken cancellationToken = default)
    {
        var payload = new
        {
            sdp,
            contextId,
            includeScreenshot,
        };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/realtime-voice/calls")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken).ConfigureAwait(false);
            var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                var (code, message) = ExtractErrorCodeAndMessage(body);
                return new RealtimeVoiceCallResult(
                    Ok: false,
                    ErrorCode: code ?? "voice_error",
                    ErrorMessage: message ?? $"Realtime voice call setup failed (HTTP {(int)response.StatusCode}).");
            }
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            var callId = OptionalString(root, "callId");
            var invocationId = OptionalString(root, "invocationId");
            var answerSdp = OptionalString(root, "sdp");
            if (string.IsNullOrEmpty(callId) || string.IsNullOrEmpty(answerSdp))
            {
                return new RealtimeVoiceCallResult(false, ErrorCode: "voice_error", ErrorMessage: "Harness returned an incomplete voice call response.");
            }
            return new RealtimeVoiceCallResult(true, callId, invocationId, answerSdp);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            return new RealtimeVoiceCallResult(false, ErrorCode: "voice_error", ErrorMessage: ex.Message);
        }
    }

    /// <summary>Streams a delegated voice task over SSE from POST /realtime-voice/delegations.</summary>
    public async Task StreamRealtimeVoiceDelegationAsync(
        string callId,
        string itemId,
        string input,
        int providerEventSequence,
        string providerEventReceivedAt,
        Action<RealtimeVoiceSseEvent> onEvent,
        CancellationToken cancellationToken)
    {
        var payload = new
        {
            callId,
            itemId,
            input,
            providerEventSequence,
            providerEventReceivedAt,
        };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/realtime-voice/delegations")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);

        using var response = await _streamClient.SendAsync(
            request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
        {
            var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            var message = ExtractErrorMessage(body) ?? $"HTTP {(int)response.StatusCode}";
            onEvent(new RealtimeVoiceSseEvent("error", Message: message));
            return;
        }

        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        using var reader = new StreamReader(stream, Encoding.UTF8);
        var dataLines = new List<string>();
        var sawTerminalEvent = false;

        while (!cancellationToken.IsCancellationRequested)
        {
            var line = await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false);
            if (line is null)
            {
                if (DispatchSseData(dataLines, onEvent))
                {
                    sawTerminalEvent = true;
                }
                break;
            }
            if (line.Length == 0)
            {
                if (DispatchSseData(dataLines, onEvent))
                {
                    sawTerminalEvent = true;
                }
                continue;
            }
            if (line.StartsWith("data:", StringComparison.Ordinal))
            {
                dataLines.Add(line.Length > 5 && line[5] == ' ' ? line[6..] : line[5..]);
            }
        }

        if (!sawTerminalEvent && !cancellationToken.IsCancellationRequested)
        {
            onEvent(new RealtimeVoiceSseEvent("error", Message: "Delegation stream ended unexpectedly."));
        }
    }

    /// <summary>Forwards a filtered provider event to the server-side diagnostic JSONL log.
    /// Returns the parsed harness error code (for example "voice_call_stale") on non-2xx
    /// responses, or null on success or transport failure.</summary>
    public async Task<string?> LogRealtimeVoiceProviderEventAsync(
        string callId,
        int providerEventSequence,
        string providerEventReceivedAt,
        JsonElement eventPayload,
        CancellationToken cancellationToken = default)
    {
        var payload = new
        {
            callId,
            providerEventSequence,
            providerEventReceivedAt,
            @event = eventPayload,
        };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/realtime-voice/provider-events")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                var body = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
                var (code, message) = ExtractErrorCodeAndMessage(body);
                if (string.Equals(code, "voice_call_stale", StringComparison.Ordinal))
                {
                    Log.Warn($"Realtime voice provider-event log rejected as stale (HTTP {(int)response.StatusCode}): {message ?? code}");
                }
                else
                {
                    Log.Info($"Realtime voice provider-event log returned HTTP {(int)response.StatusCode}");
                }
                return code;
            }
            return null;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            Log.Info($"Realtime voice provider-event log failed: {ex.Message}");
            return null;
        }
    }

    /// <summary>Stops and revokes an active realtime voice call on the harness.</summary>
    public async Task StopRealtimeVoiceCallAsync(string callId, CancellationToken cancellationToken = default)
    {
        var payload = new { callId };
        using var request = new HttpRequestMessage(HttpMethod.Post, "/realtime-voice/stop")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request, cancellationToken).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                Log.Warn($"Realtime voice stop rejected: HTTP {(int)response.StatusCode}");
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            Log.Warn($"Realtime voice stop failed: {ex.Message}");
        }
    }

    private static bool DispatchSseData(List<string> dataLines, Action<RealtimeVoiceSseEvent> onEvent)
    {
        if (dataLines.Count == 0) return false;
        var raw = string.Join('\n', dataLines);
        dataLines.Clear();
        try
        {
            var evt = JsonSerializer.Deserialize<RealtimeVoiceSseEvent>(raw, ContractsJson.Options);
            if (evt?.Type is "activity" or "done" or "error")
            {
                onEvent(evt);
                return evt.Type is "done" or "error";
            }
        }
        catch (JsonException ex)
        {
            Log.Warn($"Ignoring malformed realtime-voice SSE payload: {ex.Message}");
        }
        return false;
    }

    private static (string? Code, string? Message) ExtractErrorCodeAndMessage(string body)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            if (document.RootElement.TryGetProperty("error", out var error))
            {
                return (OptionalString(error, "code"), OptionalString(error, "message"));
            }
        }
        catch (JsonException)
        {
            // non-JSON
        }
        return (null, null);
    }

    /// <summary>Pulls "error.message" out of the protocol error envelope.
    /// Responses never contain secrets or stack traces (protocol.md).</summary>
    private static string? ExtractErrorMessage(string body) => ExtractErrorCodeAndMessage(body).Message;

    /// <summary>Submits a sequential follow-up on the idle live session.
    /// Returns true when accepted (202); false when rejected or unreachable.</summary>
    public async Task<bool> SendFollowupAsync(string invocationId, string prompt)
    {
        var payload = new { prompt };
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/invocations/{invocationId}/followup")
        {
            Content = new StringContent(JsonSerializer.Serialize(payload, ContractsJson.Options),
                Encoding.UTF8, "application/json"),
        };
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request);
            if (!response.IsSuccessStatusCode)
            {
                Log.Warn($"Follow-up for {invocationId} rejected: HTTP {(int)response.StatusCode}");
            }
            return response.IsSuccessStatusCode;
        }
        catch (Exception ex)
        {
            Log.Error($"Follow-up for {invocationId} failed: {ex.Message}");
            return false;
        }
    }

    /// <summary>Disposes the live session (reader closed). Fire-and-forget.</summary>
    public async Task CloseAsync(string invocationId)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/invocations/{invocationId}/close");
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request);
            if (!response.IsSuccessStatusCode)
            {
                Log.Warn($"Close for {invocationId} rejected: HTTP {(int)response.StatusCode}");
            }
        }
        catch (Exception ex)
        {
            Log.Error($"Close for {invocationId} failed: {ex.Message}");
        }
    }

    /// <summary>Requests cancellation (pill ✕). Returns true when accepted.</summary>
    public async Task<bool> CancelAsync(string invocationId)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/invocations/{invocationId}/cancel");
        AddToken(request);
        try
        {
            using var response = await _client.SendAsync(request);
            if (!response.IsSuccessStatusCode)
            {
                Log.Warn($"Cancel for {invocationId} rejected: HTTP {(int)response.StatusCode}");
            }
            return response.IsSuccessStatusCode;
        }
        catch (Exception ex)
        {
            Log.Error($"Cancel request for {invocationId} failed: {ex.Message}");
            return false;
        }
    }

    /// <summary>Polls GET /invocations/{id} until a terminal state, calling
    /// <paramref name="onUpdate"/> for every observed change. Returns the
    /// final status; a synthetic "failed" status is returned when the harness
    /// becomes unreachable or reports the record as unknown.</summary>
    public async Task<InvocationStatus> PollUntilTerminalAsync(
        string invocationId, Action<InvocationStatus>? onUpdate, CancellationToken cancellationToken = default)
    {
        InvocationStatus last = new("queued", null, null, null);
        var errorStreak = 0;

        while (!last.IsTerminal)
        {
            cancellationToken.ThrowIfCancellationRequested();

            InvocationStatus? current = null;
            try
            {
                current = await FetchInvocationAsync(invocationId);
                errorStreak = 0;
            }
            catch (Exception ex) when (ex is HttpRequestException or InvalidOperationException or JsonException)
            {
                errorStreak += 1;
                Log.Warn($"Poll {invocationId} failed ({errorStreak}/{MaxConsecutivePollErrors}): {ex.Message}");
                if (errorStreak >= MaxConsecutivePollErrors)
                {
                    current = Failed($"harness unreachable: {ex.Message}");
                }
            }

            if (current is not null && current != last)
            {
                last = current;
                try
                {
                    onUpdate?.Invoke(last);
                }
                catch (Exception ex)
                {
                    Log.Error($"Status callback failed: {ex.Message}");
                }
            }

            if (!last.IsTerminal)
            {
                await Task.Delay(PollInterval, cancellationToken);
            }
        }

        return last;
    }

    private async Task<InvocationStatus> FetchInvocationAsync(string invocationId)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, $"/invocations/{invocationId}");
        AddToken(request);
        using var response = await _client.SendAsync(request);
        if (response.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            return Failed("unknown invocation (harness restarted?)");
        }
        if (!response.IsSuccessStatusCode)
        {
            throw new InvalidOperationException($"HTTP {(int)response.StatusCode}");
        }

        await using var stream = await response.Content.ReadAsStreamAsync();
        using var document = await JsonDocument.ParseAsync(stream);
        var root = document.RootElement;

        var state = root.TryGetProperty("state", out var stateEl) && stateEl.ValueKind == JsonValueKind.String
            ? stateEl.GetString() ?? "queued"
            : "queued";
        return new InvocationStatus(
            State: state,
            Activity: OptionalString(root, "activity"),
            ResponseText: OptionalString(root, "responseText"),
            FailureMessage: OptionalString(root, "failureMessage"),
            FollowupAvailable: root.TryGetProperty("followupAvailable", out var followup) && followup.ValueKind == JsonValueKind.True);
    }

    private static string? OptionalString(JsonElement element, string name)
    {
        return element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
    }

    private static InvocationStatus Failed(string message) => new("failed", null, null, message);

    private HttpRequestMessage AddToken(HttpRequestMessage request)
    {
        if (!string.IsNullOrEmpty(_token))
        {
            request.Headers.Add("X-Harness-Token", _token);
        }

        return request;
    }
}
