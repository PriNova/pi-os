using System.Text.Json;
using Microsoft.Win32;

namespace WindowsHarness.Host.Voice;

public enum VoiceSessionState
{
    Off,
    Connecting,
    Listening,
    Working,
    Muted,
    Stopping,
    Error,
}

public sealed record VoiceStateSnapshot(
    VoiceSessionState State,
    string? Activity = null,
    string? ErrorMessage = null,
    bool Muted = false);

/// <summary>
/// Abstraction over the hidden WebView2 voice runtime so the controller can
/// be unit-tested without launching Chromium.
/// </summary>
public interface IVoiceRuntimeBridge : IDisposable
{
    event Action<JsonElement>? MessageReceived;
    event Action<string>? RuntimeCrashed;

    Task EnsureReadyAsync(CancellationToken cancellationToken = default);
    Task PostMessageAsync(object message, CancellationToken cancellationToken = default);
}

/// <summary>
/// Abstraction over OS workstation lock notifications so lock-screen auto-stop
/// is unit-testable.
/// </summary>
public interface ISystemLockMonitor : IDisposable
{
    event Action<string>? SessionLocked;
}

internal sealed class WindowsSystemLockMonitor : ISystemLockMonitor
{
    private bool _disposed;

    public event Action<string>? SessionLocked;

    public WindowsSystemLockMonitor()
    {
        SystemEvents.SessionSwitch += OnSessionSwitch;
    }

    private void OnSessionSwitch(object? sender, SessionSwitchEventArgs e)
    {
        if (e.Reason is SessionSwitchReason.SessionLock or SessionSwitchReason.SessionLogoff)
        {
            SessionLocked?.Invoke(e.Reason.ToString());
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        SystemEvents.SessionSwitch -= OnSessionSwitch;
    }
}
