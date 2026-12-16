using WindowsHarness.Host.Http;

namespace WindowsHarness.Host.Tests;

public sealed class AppCapturePolicyTests
{
    [Fact]
    public void ShouldCaptureInitialScreenshotReturnsTrueForNull()
    {
        Assert.True(App.ShouldCaptureInitialScreenshot(null));
    }

    [Theory]
    [InlineData("host", "root", true)]
    [InlineData("cua-repl", "pinned-window", true)]
    [InlineData("cua-repl", "root", true)]
    public void ShouldCaptureInitialScreenshotStaysEnabledAcrossBackendsAndScopes(
        string backend, string scope, bool expected)
    {
        var settings = new ComputerUseSettingsData(
            Backend: backend,
            Scope: scope,
            ConsentMode: "allow",
            Allowlist: [],
            AllowSystemInput: true,
            InputGapEnabled: true);

        Assert.Equal(expected, App.ShouldCaptureInitialScreenshot(settings));
    }
}
