using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Threading;
using Windows.Win32;
using Windows.Win32.Foundation;
using WindowsHarness.Host.Diagnostics;
using WindowsHarness.Host.Overlay;
using PhysRect = WindowsHarness.Contracts.Rect;

namespace WindowsHarness.Host.Voice;

/// <summary>
/// Compact non-focus-stealing Voice Pill matching OverlayWindow's Variant A
/// Pulse Dot capsule aesthetic. Shows live Realtime Voice state (Listening,
/// Working/Tool, Muted, Connecting) with hover-revealed Mute and Stop buttons.
/// </summary>
public partial class VoicePillWindow : Window
{
    private const string MicIcon = "M5,1.5 V6 M3,4.5 A2,2 0 0,0 7,4.5 M5,6.5 V8.5";
    private const string MicMutedIcon = "M5,1.5 V6 M3,4.5 A2,2 0 0,0 7,4.5 M1.5,1.5 L8.5,8.5";

    private static readonly Color ListeningColor = Color.FromRgb(0x4A, 0xDE, 0x80);
    private static readonly Color WorkingColor = Color.FromRgb(0x4C, 0xC2, 0xFF);
    private static readonly Color ToolColor = Color.FromRgb(0xA7, 0x8B, 0xFA);
    private static readonly Color MutedColor = Color.FromRgb(0xFB, 0xBF, 0x24);
    private static readonly Color ErrorColor = Color.FromRgb(0xF8, 0x71, 0x71);

    private static readonly SolidColorBrush ListeningBrush = CreateFrozenBrush(ListeningColor);
    private static readonly SolidColorBrush WorkingBrush = CreateFrozenBrush(WorkingColor);
    private static readonly SolidColorBrush ToolBrush = CreateFrozenBrush(ToolColor);
    private static readonly SolidColorBrush MutedBrush = CreateFrozenBrush(MutedColor);
    private static readonly SolidColorBrush ErrorBrush = CreateFrozenBrush(ErrorColor);

    private static readonly LinearGradientBrush WorkingHairlineBrush = CreateFrozenHairlineBrush(WorkingColor);
    private static readonly LinearGradientBrush ToolHairlineBrush = CreateFrozenHairlineBrush(ToolColor);

    private static readonly TimeSpan WorkingLabelDebounceInterval = TimeSpan.FromMilliseconds(120);

    private readonly HWND _hwnd;
    private readonly PhysRect _anchorBounds;
    private readonly PhysRect? _workArea;
    private readonly double _capturedDpiScale;
    private readonly DateTime _startedAt = DateTime.UtcNow;
    private DispatcherTimer? _elapsedTimer;
    private DispatcherTimer? _workingDebounceTimer;
    private VoiceStateSnapshot? _pendingWorkingSnapshot;
    private (VoiceSessionState State, string Label, bool Muted, string? Error)? _lastVisualState;
    private bool _pulseRunning;
    private bool _hairlineRunning;

    public event Action? MuteToggleRequested;
    public event Action? StopRequested;

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLongW(HWND hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
    private static extern int SetWindowLongW(HWND hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", EntryPoint = "SetWindowPos")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPosEx(
        HWND hWnd, HWND hWndInsertAfter,
        int x, int y, int cx, int cy, uint uFlags);

    public VoicePillWindow(Contracts.DesktopContextSnapshot? snapshot)
    {
        InitializeComponent();

        if (snapshot is not null)
        {
            var placement = OverlayWindow.ResolvePlacement(snapshot, snapshot.TargetWindow);
            _anchorBounds = placement.AnchorBounds;
            _workArea = placement.WorkArea;
            _capturedDpiScale = placement.DpiScale;
        }
        else
        {
            var work = SystemParameters.WorkArea;
            _anchorBounds = new PhysRect { X = (int)work.Left, Y = (int)work.Top, Width = (int)work.Width, Height = (int)work.Height };
            _workArea = _anchorBounds;
            _capturedDpiScale = 1.0;
        }

        HairlineTrack.SizeChanged += (_, _) =>
        {
            if (_hairlineRunning) RestartHairline();
        };

        Closed += (_, _) =>
        {
            StopDotPulse();
            StopHairline();
            _elapsedTimer?.Stop();
            _elapsedTimer = null;
            _workingDebounceTimer?.Stop();
            _workingDebounceTimer = null;
            _pendingWorkingSnapshot = null;
        };

        _hwnd = (HWND)new WindowInteropHelper(this).EnsureHandle();
        SetNoActivate();

        DpiChanged += (_, _) => Dispatcher.BeginInvoke(
            DispatcherPriority.Loaded, new Action(ApplyPhysicalPosition));

        StartElapsedTimer();
        ApplyState(new VoiceStateSnapshot(VoiceSessionState.Connecting, "Connecting…"));
    }

    public void RevealWithoutActivation()
    {
        ResizeToContent();
        Show();
        ApplyPhysicalPosition();
    }

    public void ApplyState(VoiceStateSnapshot snapshot)
    {
        var label = FormatLabel(snapshot);
        var visual = (snapshot.State, label, snapshot.Muted, snapshot.ErrorMessage);

        if (snapshot.State == VoiceSessionState.Working
            && _lastVisualState is { State: VoiceSessionState.Working } previous
            && previous.Muted == snapshot.Muted)
        {
            if (visual == previous)
            {
                CancelPendingWorkingDebounce();
                return;
            }

            _pendingWorkingSnapshot = snapshot;
            if (_workingDebounceTimer is null)
            {
                _workingDebounceTimer = new DispatcherTimer { Interval = WorkingLabelDebounceInterval };
                _workingDebounceTimer.Tick += (_, _) =>
                {
                    _workingDebounceTimer?.Stop();
                    var pending = _pendingWorkingSnapshot;
                    _pendingWorkingSnapshot = null;
                    if (pending is not null)
                    {
                        ApplyStateImmediate(pending);
                    }
                };
            }
            _workingDebounceTimer.Stop();
            _workingDebounceTimer.Start();
            return;
        }

        CancelPendingWorkingDebounce();
        ApplyStateImmediate(snapshot);
    }

    private void ApplyStateImmediate(VoiceStateSnapshot snapshot)
    {
        var label = FormatLabel(snapshot);
        var visual = (snapshot.State, label, snapshot.Muted, snapshot.ErrorMessage);
        if (visual == _lastVisualState)
        {
            return;
        }
        _lastVisualState = visual;

        MuteButton.Content = snapshot.Muted ? MicMutedIcon : MicIcon;
        MuteButton.ToolTip = snapshot.Muted ? "Unmute microphone" : "Mute microphone";
        ActivityLabel.Text = label;

        var isTool = snapshot.State == VoiceSessionState.Working
            && !string.IsNullOrWhiteSpace(snapshot.Activity)
            && !snapshot.Activity.StartsWith("working", StringComparison.OrdinalIgnoreCase)
            && !snapshot.Activity.StartsWith("thinking", StringComparison.OrdinalIgnoreCase);

        var accentBrush = snapshot.State switch
        {
            VoiceSessionState.Listening => ListeningBrush,
            VoiceSessionState.Muted => MutedBrush,
            VoiceSessionState.Error or VoiceSessionState.Stopping => ErrorBrush,
            VoiceSessionState.Working => isTool ? ToolBrush : WorkingBrush,
            _ => WorkingBrush,
        };

        StatusDot.Fill = accentBrush;
        PulseHalo.Fill = accentBrush;

        if (snapshot.State is VoiceSessionState.Listening or VoiceSessionState.Connecting or VoiceSessionState.Working)
        {
            StartDotPulse();
        }
        else
        {
            StopDotPulse();
        }

        if (snapshot.State is VoiceSessionState.Connecting or VoiceSessionState.Working)
        {
            HairlineSweep.Fill = snapshot.State == VoiceSessionState.Working && isTool
                ? ToolHairlineBrush
                : WorkingHairlineBrush;
            HairlineSweep.Visibility = Visibility.Visible;
            StartHairline();
        }
        else
        {
            StopHairline();
            HairlineSweep.Visibility = Visibility.Collapsed;
        }

        ResizeToContent();
    }

    private void CancelPendingWorkingDebounce()
    {
        _workingDebounceTimer?.Stop();
        _pendingWorkingSnapshot = null;
    }

    private static string FormatLabel(VoiceStateSnapshot snapshot) => snapshot.State switch
    {
        VoiceSessionState.Connecting => "Connecting…",
        VoiceSessionState.Listening => "Listening",
        VoiceSessionState.Muted => "Muted",
        VoiceSessionState.Stopping => "Stopping…",
        VoiceSessionState.Error => "Voice error",
        VoiceSessionState.Working => string.IsNullOrWhiteSpace(snapshot.Activity) ? "working…" : snapshot.Activity!,
        _ => "Voice",
    };

    private static SolidColorBrush CreateFrozenBrush(Color color)
    {
        var brush = new SolidColorBrush(color);
        brush.Freeze();
        return brush;
    }

    private static LinearGradientBrush CreateFrozenHairlineBrush(Color accent)
    {
        var brush = new LinearGradientBrush(
            new GradientStopCollection
            {
                new(Colors.Transparent, 0),
                new(accent, 0.5),
                new(Colors.Transparent, 1),
            }, 0);
        brush.Freeze();
        return brush;
    }

    private void StartElapsedTimer()
    {
        _elapsedTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        _elapsedTimer.Tick += (_, _) =>
        {
            var elapsed = DateTime.UtcNow - _startedAt;
            var text = $"{(int)elapsed.TotalMinutes}:{elapsed.Seconds:D2}";
            var lengthChanged = ElapsedTimeLabel.Text.Length != text.Length;
            ElapsedTimeLabel.Text = text;
            if (lengthChanged)
            {
                ResizeToContent();
            }
        };
        _elapsedTimer.Start();
    }

    private void StartDotPulse()
    {
        if (_pulseRunning) return;
        _pulseRunning = true;
        PulseHalo.Visibility = Visibility.Visible;
        var scale = (ScaleTransform)PulseHalo.RenderTransform;
        var scaleAnim = new DoubleAnimation(1.0, 2.0, TimeSpan.FromMilliseconds(1500))
        {
            RepeatBehavior = RepeatBehavior.Forever,
            EasingFunction = new QuadraticEase { EasingMode = EasingMode.EaseOut },
        };
        var opacityAnim = new DoubleAnimation(0.55, 0.0, TimeSpan.FromMilliseconds(1500))
        {
            RepeatBehavior = RepeatBehavior.Forever,
            EasingFunction = new QuadraticEase { EasingMode = EasingMode.EaseOut },
        };
        scale.BeginAnimation(ScaleTransform.ScaleXProperty, scaleAnim);
        scale.BeginAnimation(ScaleTransform.ScaleYProperty, scaleAnim);
        PulseHalo.BeginAnimation(OpacityProperty, opacityAnim);
    }

    private void StopDotPulse()
    {
        if (!_pulseRunning) return;
        _pulseRunning = false;
        var scale = (ScaleTransform)PulseHalo.RenderTransform;
        scale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
        scale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
        PulseHalo.BeginAnimation(OpacityProperty, null);
        PulseHalo.Visibility = Visibility.Collapsed;
    }

    private void StartHairline()
    {
        if (_hairlineRunning) return;
        _hairlineRunning = true;
        RestartHairline();
    }

    private void RestartHairline()
    {
        var trackWidth = HairlineTrack.ActualWidth;
        if (trackWidth <= 0) return;
        var sweep = new DoubleAnimation(-HairlineSweep.Width, trackWidth, TimeSpan.FromMilliseconds(1500))
        {
            RepeatBehavior = RepeatBehavior.Forever,
            EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut },
        };
        HairlineX.BeginAnimation(TranslateTransform.XProperty, sweep);
    }

    private void StopHairline()
    {
        if (!_hairlineRunning) return;
        _hairlineRunning = false;
        HairlineX.BeginAnimation(TranslateTransform.XProperty, null);
    }

    private void ResizeToContent()
    {
        var innerHeight = Math.Max(
            0, PillPanel.Height - PillPanel.BorderThickness.Top - PillPanel.BorderThickness.Bottom);
        PillContent.Measure(new Size(double.PositiveInfinity, innerHeight));
        var (width, height) = OverlayWindow.CalculatePillWindowSize(
            PillContent.DesiredSize.Width, PillPanel.Height, PillPanel.Margin, PillPanel.BorderThickness);
        Width = width;
        Height = height;
        UpdateLayout();
        if (IsVisible) ApplyPhysicalPosition();
    }

    private void ApplyPhysicalPosition()
    {
        const uint SWP_NOSIZE = 0x0001;
        const uint SWP_NOZORDER = 0x0004;
        const uint SWP_NOACTIVATE = 0x0010;

        for (var pass = 0; pass < 2; pass++)
        {
            var dpi = PInvoke.GetDpiForWindow(_hwnd);
            var dpiScale = dpi > 0 ? dpi / 96.0 : _capturedDpiScale;
            var (width, height) = PInvoke.GetWindowRect(_hwnd, out var rect) && rect.right > rect.left
                ? (rect.right - rect.left, rect.bottom - rect.top)
                : (ActualWidth * dpiScale, ActualHeight * dpiScale);
            var (left, top) = OverlayWindow.CalculatePhysicalPosition(
                _anchorBounds, _workArea, width, height, 24 * dpiScale);
            _ = SetWindowPosEx(_hwnd, default, left, top, 0, 0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }

    private void SetNoActivate()
    {
        const int GWL_EXSTYLE = -20;
        const int WS_EX_NOACTIVATE = 0x0800_0000;
        try
        {
            var style = GetWindowLongW(_hwnd, GWL_EXSTYLE);
            _ = SetWindowLongW(_hwnd, GWL_EXSTYLE, style | WS_EX_NOACTIVATE);
        }
        catch (Exception ex)
        {
            Log.Warn($"VoicePill WS_EX_NOACTIVATE failed: {ex.Message}");
        }
    }

    private void OnPillMouseEnter(object sender, MouseEventArgs e)
    {
        PillButtons.BeginAnimation(OpacityProperty, new DoubleAnimation(1, TimeSpan.FromMilliseconds(150)));
        PillButtons.IsHitTestVisible = true;
    }

    private void OnPillMouseLeave(object sender, MouseEventArgs e)
    {
        PillButtons.BeginAnimation(OpacityProperty, new DoubleAnimation(0, TimeSpan.FromMilliseconds(150)));
        PillButtons.IsHitTestVisible = false;
    }

    private void OnMuteClick(object sender, RoutedEventArgs e) => MuteToggleRequested?.Invoke();
    private void OnStopClick(object sender, RoutedEventArgs e) => StopRequested?.Invoke();
}
