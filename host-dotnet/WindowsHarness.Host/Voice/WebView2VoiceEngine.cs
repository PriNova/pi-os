using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using WindowsHarness.Contracts;
using WindowsHarness.Host.Diagnostics;

namespace WindowsHarness.Host.Voice;

/// <summary>
/// Hidden, off-screen WebView2 host for the Realtime Voice WebRTC runtime.
///
/// Serves static runtime files from https://pi-os-voice.local via
/// SetVirtualHostNameToFolderMapping so getUserMedia runs in a secure context
/// without TLS certificates or exposing harness auth tokens to JavaScript.
/// </summary>
internal sealed class WebView2VoiceEngine : IVoiceRuntimeBridge
{
    private const string VirtualHostName = "pi-os-voice.local";
    private const string RuntimeOrigin = "https://pi-os-voice.local/";
    private const string RuntimeUrl = "https://pi-os-voice.local/voice-runtime.html";

    private readonly Dispatcher _dispatcher;
    private readonly SemaphoreSlim _initLock = new(1, 1);

    private Window? _hostWindow;
    private WebView2? _webView;
    private TaskCompletionSource? _readyTcs;
    private bool _initialized;
    private int _disposed;

    private bool IsDisposed => Volatile.Read(ref _disposed) != 0;

    public event Action<JsonElement>? MessageReceived;
    public event Action<string>? RuntimeCrashed;

    public WebView2VoiceEngine(Dispatcher dispatcher)
    {
        _dispatcher = dispatcher;
    }

    public async Task EnsureReadyAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(IsDisposed, this);
        if (_initialized && _webView?.CoreWebView2 is not null)
        {
            return;
        }

        await _initLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(IsDisposed, this);
            if (_initialized && _webView?.CoreWebView2 is not null)
            {
                return;
            }

            try
            {
                var version = CoreWebView2Environment.GetAvailableBrowserVersionString();
                if (string.IsNullOrWhiteSpace(version))
                {
                    throw new InvalidOperationException(
                        "Microsoft Edge WebView2 Runtime is required for Realtime Voice.");
                }
            }
            catch (WebView2RuntimeNotFoundException)
            {
                throw new InvalidOperationException(
                    "Microsoft Edge WebView2 Runtime is required for Realtime Voice. Install the Evergreen WebView2 Runtime and try again.");
            }

            var runtimeDir = ResolveRuntimeDirectory();
            if (runtimeDir is null)
            {
                throw new InvalidOperationException(
                    "Realtime voice runtime assets (Voice\\Runtime\\voice-runtime.html) were not found.");
            }

            var userDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "pi-os",
                "webview2-voice");
            Directory.CreateDirectory(userDataDir);

            _readyTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            await _dispatcher.InvokeAsync(async () =>
            {
                var webView = new WebView2();
                var window = new Window
                {
                    Title = "pi-os voice runtime",
                    Width = 0,
                    Height = 0,
                    Left = -32000,
                    Top = -32000,
                    WindowStyle = WindowStyle.None,
                    ShowInTaskbar = false,
                    ShowActivated = false,
                    Visibility = Visibility.Hidden,
                    Content = webView,
                };
                // Realize the HWND off-screen without showing or activating.
                window.Show();
                window.Hide();

                var env = await CoreWebView2Environment.CreateAsync(userDataFolder: userDataDir);
                await webView.EnsureCoreWebView2Async(env);

                var core = webView.CoreWebView2;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = false;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = false;

                core.SetVirtualHostNameToFolderMapping(
                    VirtualHostName,
                    runtimeDir,
                    CoreWebView2HostResourceAccessKind.Deny);

                core.PermissionRequested += OnPermissionRequested;
                core.WebMessageReceived += OnWebMessageReceived;
                core.ProcessFailed += OnProcessFailed;

                _hostWindow = window;
                _webView = webView;
                core.Navigate(RuntimeUrl);
            }).Task.Unwrap().ConfigureAwait(false);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(15));
            await _readyTcs.Task.WaitAsync(timeoutCts.Token).ConfigureAwait(false);
            ObjectDisposedException.ThrowIf(IsDisposed, this);
            _initialized = true;
            Log.Info("Hidden WebView2 voice runtime initialized");
        }
        catch
        {
            await ResetEngineLockedAsync().ConfigureAwait(false);
            throw;
        }
        finally
        {
            _initLock.Release();
        }
    }

    public async Task PostMessageAsync(object message, CancellationToken cancellationToken = default)
    {
        if (IsDisposed || _dispatcher.HasShutdownStarted || _dispatcher.HasShutdownFinished)
        {
            return;
        }

        var json = JsonSerializer.Serialize(message, ContractsJson.Options);
        if (_dispatcher.CheckAccess())
        {
            _webView?.CoreWebView2?.PostWebMessageAsJson(json);
            return;
        }

        try
        {
            await _dispatcher.InvokeAsync(
                () =>
                {
                    if (IsDisposed) return;
                    _webView?.CoreWebView2?.PostWebMessageAsJson(json);
                },
                DispatcherPriority.Normal,
                cancellationToken).Task.ConfigureAwait(false);
        }
        catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested
            && (IsDisposed || _dispatcher.HasShutdownStarted || _dispatcher.HasShutdownFinished))
        {
            // Dispatcher shut down while posting.
        }
    }

    private void OnPermissionRequested(object? sender, CoreWebView2PermissionRequestedEventArgs e)
    {
        if (e.PermissionKind == CoreWebView2PermissionKind.Microphone
            && e.Uri.StartsWith(RuntimeOrigin, StringComparison.OrdinalIgnoreCase))
        {
            e.State = CoreWebView2PermissionState.Allow;
            return;
        }

        e.State = CoreWebView2PermissionState.Deny;
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement.Clone();
            if (root.TryGetProperty("type", out var typeEl)
                && typeEl.ValueKind == JsonValueKind.String
                && string.Equals(typeEl.GetString(), "ready", StringComparison.Ordinal))
            {
                _readyTcs?.TrySetResult();
                return;
            }

            MessageReceived?.Invoke(root);
        }
        catch (Exception ex)
        {
            Log.Warn($"Ignoring invalid message from voice WebView2 runtime: {ex.Message}");
        }
    }

    private void OnProcessFailed(object? sender, CoreWebView2ProcessFailedEventArgs e)
    {
        Log.Error($"Voice WebView2 process failed: {e.ProcessFailedKind}");
        _readyTcs?.TrySetException(new InvalidOperationException($"Voice runtime crashed ({e.ProcessFailedKind})."));
        _ = HandleProcessFailedAsync(e.ProcessFailedKind);
    }

    private async Task HandleProcessFailedAsync(CoreWebView2ProcessFailedKind kind)
    {
        try
        {
            await ResetEngineAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            Log.Warn($"Voice WebView2 reset after crash failed: {ex.Message}");
        }

        if (!IsDisposed)
        {
            RuntimeCrashed?.Invoke($"Voice runtime crashed ({kind}).");
        }
    }

    private async Task ResetEngineAsync()
    {
        await _initLock.WaitAsync().ConfigureAwait(false);
        try
        {
            await ResetEngineLockedAsync().ConfigureAwait(false);
        }
        finally
        {
            _initLock.Release();
        }
    }

    private async Task ResetEngineLockedAsync()
    {
        _initialized = false;
        if (_dispatcher.HasShutdownStarted || _dispatcher.HasShutdownFinished) return;
        try
        {
            if (_dispatcher.CheckAccess())
            {
                CleanupWebViewOnDispatcher();
                return;
            }

            await _dispatcher.InvokeAsync(CleanupWebViewOnDispatcher).Task.ConfigureAwait(false);
        }
        catch
        {
            // best-effort teardown
        }
    }

    private void CleanupWebViewOnDispatcher()
    {
        if (_webView?.CoreWebView2 is { } core)
        {
            core.PermissionRequested -= OnPermissionRequested;
            core.WebMessageReceived -= OnWebMessageReceived;
            core.ProcessFailed -= OnProcessFailed;
        }
        _webView?.Dispose();
        _webView = null;
        _hostWindow?.Close();
        _hostWindow = null;
    }

    private static string? ResolveRuntimeDirectory()
    {
        var candidate = Path.Combine(AppContext.BaseDirectory, "Voice", "Runtime");
        if (File.Exists(Path.Combine(candidate, "voice-runtime.html")))
        {
            return candidate;
        }

        var dir = new DirectoryInfo(AppContext.BaseDirectory).Parent;
        while (dir is not null)
        {
            var devCandidate = Path.Combine(dir.FullName, "host-dotnet", "WindowsHarness.Host", "Voice", "Runtime");
            if (File.Exists(Path.Combine(devCandidate, "voice-runtime.html")))
            {
                return devCandidate;
            }
            dir = dir.Parent;
        }

        return null;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        _readyTcs?.TrySetCanceled();

        // Coordinate cleanup through _initLock without disposing the semaphore
        // while EnsureReadyAsync/ResetEngineAsync may still be mid-flight.
        if (_initLock.Wait(0))
        {
            try
            {
                _initialized = false;
                if (!_dispatcher.HasShutdownStarted && !_dispatcher.HasShutdownFinished)
                {
                    if (_dispatcher.CheckAccess())
                    {
                        CleanupWebViewOnDispatcher();
                    }
                    else
                    {
                        _ = _dispatcher.BeginInvoke(CleanupWebViewOnDispatcher);
                    }
                }
            }
            catch
            {
                // best-effort teardown
            }
            finally
            {
                _initLock.Release();
            }
        }
        else
        {
            _ = ResetEngineAsync();
        }
    }
}
