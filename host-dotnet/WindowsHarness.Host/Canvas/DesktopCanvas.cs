using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Windows.Win32;
using WindowsHarness.Contracts;
using WindowsHarness.Host.Automation;
using WindowsHarness.Host.Context;
using Rect = WindowsHarness.Contracts.Rect;

namespace WindowsHarness.Host.Canvas;

// All mutable state belongs to the WPF dispatcher. One foreground scene at a time.
internal static class DesktopCanvas
{
    private static readonly Dictionary<string, (DrawingGroup Drawing, long Until)> Items = new();
    private static readonly List<Surface> Surfaces = new();
    private static readonly DispatcherTimer Timer = new() { Interval = TimeSpan.FromMilliseconds(100) };
    private static WindowContext? target;
    private static string? owner, frame;
    private static long deadline;
    private static readonly WinEventCallback ScrollCallback = OnScroll;
    private static nint scrollStart, contentScrolled;
    internal static long Generation { get; private set; }

    static DesktopCanvas()
    {
        Timer.Tick += (_, _) =>
        {
            if (target == null || !Current(target)) { Clear(); return; }
            foreach (var key in Items.Where(p => p.Value.Until <= Environment.TickCount64).Select(p => p.Key).ToArray())
                Remove(key);
            if (Items.Count == 0 && Environment.TickCount64 >= deadline) Clear();
        };
        Microsoft.Win32.SystemEvents.SessionSwitch += (_, e) =>
        {
            if (e.Reason == Microsoft.Win32.SessionSwitchReason.SessionLock) Timer.Dispatcher.BeginInvoke(Clear);
        };
        Microsoft.Win32.SystemEvents.DisplaySettingsChanged += (_, _) => Timer.Dispatcher.BeginInvoke(Clear);
    }

    private static bool Current(WindowContext window)
    {
        var hwnd = WindowInfoService.ParseHwndSafe(window.Hwnd);
        var b = window.Bounds;
        return hwnd != null && PInvoke.GetForegroundWindow() == hwnd.Value && PInvoke.GetWindowRect(hwnd.Value, out var r)
            && r.left == b.X && r.top == b.Y && r.right - r.left == b.Width && r.bottom - r.top == b.Height
            && ComputerUseService.TargetStillValid(window);
    }

    private static ComputerUseException Stale() => new("stale_frame", "Bring the pinned window forward and call canvas_observe again.");

    // Out-of-context accessibility notifications are delivered on the installing UI thread.
    // Custom-rendered applications may not publish scroll events.
    private delegate void WinEventCallback(nint hook, uint type, nint hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")]
    private static extern nint SetWinEventHook(uint first, uint last, nint module, WinEventCallback callback, uint process, uint thread, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(nint hook);

    private static void OnScroll(nint hook, uint type, nint hwnd, int obj, int child, uint thread, uint time)
    {
        if (hook != 0 && (hook == scrollStart || hook == contentScrolled)) Clear();
    }

    internal static (long Generation, WindowContext Window) Begin(string context, WindowContext window)
    {
        var hwnd = WindowInfoService.ParseHwndSafe(window.Hwnd);
        if (hwnd == null || !PInvoke.GetWindowRect(hwnd.Value, out var r)) throw Stale();
        window = window with { Bounds = new Rect { X = r.left, Y = r.top, Width = r.right - r.left, Height = r.bottom - r.top } };
        if (!Current(window)) throw Stale();
        Clear();
        owner = context;
        const uint scrollingStart = 0x0012, objectContentScrolled = 0x8015;
        scrollStart = SetWinEventHook(scrollingStart, scrollingStart, 0, ScrollCallback, (uint)window.ProcessId, 0, 0);
        contentScrolled = SetWinEventHook(objectContentScrolled, objectContentScrolled, 0, ScrollCallback, (uint)window.ProcessId, 0, 0);
        target = window;
        deadline = Environment.TickCount64 + 30000;
        Timer.Start();
        return (Generation, window);
    }

    internal static ScreenshotRef Bind(long generation, string context, WindowContext window, ScreenshotRef? shot)
    {
        if (generation != Generation || shot?.ImageId == null || shot.Bounds != window.Bounds || !Current(window)) throw Stale();
        if (owner != context) throw Stale();
        target = window;
        frame = shot.ImageId;
        deadline = Environment.TickCount64 + 30000;
        Timer.Start();
        return shot;
    }

    internal static object Draw(string context, string image, string id, DrawingGroup drawing, double ttl)
    {
        if (context != owner || image != frame || target == null || !Current(target) || Environment.TickCount64 >= deadline)
            throw Stale();
        if (id.Length is < 1 or > 64 || ttl is < 500 or > 120000 || Items.Count >= 32 && !Items.ContainsKey(id))
            throw new ArgumentException("Expected id of 1–64 characters, ttlMs 500–120000 and up to 32 annotations.");
        var b = target.Bounds;
        if (!drawing.Bounds.IntersectsWith(new System.Windows.Rect(0, 0, b.Width, b.Height)))
            throw new ArgumentException("Drawing is outside the screenshot.");
        if (Surfaces.Count == 0)
        {
            try
            {
                foreach (var screen in System.Windows.Forms.Screen.AllScreens)
                {
                    var clip = System.Drawing.Rectangle.Intersect(screen.Bounds,
                        new System.Drawing.Rectangle((int)b.X, (int)b.Y, (int)b.Width, (int)b.Height));
                    if (clip.IsEmpty || clip.Width <= 0 || clip.Height <= 0) continue;
                    var surface = new Surface(b, clip);
                    Surfaces.Add(surface);
                    surface.Open();
                }
                if (Surfaces.Count == 0) throw Stale();
            }
            catch { Clear(); throw; }
        }
        Items[id] = (drawing, Environment.TickCount64 + (long)ttl);
        foreach (var surface in Surfaces) surface.InvalidateVisual();
        return new { id, ttlMs = ttl };
    }

    internal static object Manage(string context, string operation, string? id)
    {
        if (context == owner)
        {
            if (operation == "canvas.clear") Clear();
            if (operation == "canvas.remove") Remove(id!);
        }
        return new { ids = context == owner ? Items.Keys.ToArray() : Array.Empty<string>() };
    }

    private static void Remove(string id)
    {
        Items.Remove(id);
        if (Items.Count == 0) CloseSurfaces();
        else foreach (var surface in Surfaces) surface.InvalidateVisual();
    }

    private static void CloseSurfaces()
    {
        foreach (var surface in Surfaces) surface.Close();
        Surfaces.Clear();
    }

    internal static void Clear()
    {
        Generation++;
        Timer.Stop();
        if (scrollStart != 0) UnhookWinEvent(scrollStart);
        if (contentScrolled != 0) UnhookWinEvent(contentScrolled);
        scrollStart = contentScrolled = 0;
        target = null;
        owner = frame = null;
        Items.Clear();
        CloseSurfaces();
    }

    private sealed class Surface : Window
    {
        private readonly Rect bounds;
        private readonly System.Drawing.Rectangle clip;
        internal Surface(Rect bounds, System.Drawing.Rectangle clip)
        {
            this.bounds = bounds;
            this.clip = clip;
            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.NoResize;
            AllowsTransparency = true;
            Background = System.Windows.Media.Brushes.Transparent;
            ShowInTaskbar = ShowActivated = Focusable = IsHitTestVisible = false;
            Topmost = true;
        }

        internal void Open()
        {
            var handle = new WindowInteropHelper(this).EnsureHandle();
            const int exStyle = -20, transparent = 0x20, noActivate = 0x08000000, toolWindow = 0x80;
            SetWindowLongW(handle, exStyle, GetWindowLongW(handle, exStyle) | transparent | noActivate | toolWindow);
            if ((GetWindowLongW(handle, exStyle) & (transparent | noActivate)) != (transparent | noActivate))
                throw new InvalidOperationException("Cannot enable click-through.");
            SetWindowDisplayAffinity(handle, 0x11);
            Show();
            if (!SetWindowPos(handle, -1, clip.X, clip.Y, clip.Width, clip.Height, 0x10))
                throw new InvalidOperationException("Cannot place canvas.");
        }

        protected override void OnRender(DrawingContext dc)
        {
            base.OnRender(dc);
            dc.PushTransform(new ScaleTransform(ActualWidth / clip.Width, ActualHeight / clip.Height));
            dc.PushTransform(new TranslateTransform(bounds.X - clip.X, bounds.Y - clip.Y));
            foreach (var item in Items.Values) dc.DrawDrawing(item.Drawing);
            dc.Pop();
            dc.Pop();
        }

        [DllImport("user32.dll")] private static extern int GetWindowLongW(nint hwnd, int index);
        [DllImport("user32.dll")] private static extern int SetWindowLongW(nint hwnd, int index, int value);
        [DllImport("user32.dll")] private static extern bool SetWindowDisplayAffinity(nint hwnd, uint affinity);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int w, int h, uint flags);
    }
}
