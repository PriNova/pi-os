using WindowsHarness.Host.Canvas;

namespace WindowsHarness.Host.Tests;

public sealed class SvgSceneTests
{
    [Fact]
    public void FrozenSvgPaintsAtExpectedPixelsOnTransparentBackground()
    {
        var scene = SvgScene.Parse("<rect x='10' y='12' width='8' height='8' fill='#ff0000'/>");
        var pixels = new byte[32 * 32 * 4];
        Exception? error = null;
        var thread = new Thread(() =>
        {
            try
            {
                var visual = new System.Windows.Media.DrawingVisual();
                using (var dc = visual.RenderOpen()) dc.DrawDrawing(scene);
                var bitmap = new System.Windows.Media.Imaging.RenderTargetBitmap(32, 32, 96, 96,
                    System.Windows.Media.PixelFormats.Pbgra32);
                bitmap.Render(visual);
                bitmap.CopyPixels(pixels, 32 * 4, 0);
            }
            catch (Exception ex) { error = ex; }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        Assert.True(thread.Join(TimeSpan.FromSeconds(10)));
        Assert.Null(error);
        Assert.Equal(0, pixels[3]);
        var offset = (14 * 32 + 12) * 4;
        Assert.Equal(255, pixels[offset + 2]);
        Assert.Equal(255, pixels[offset + 3]);
    }

    [Fact]
    public void ScreenshotPixelsAndInheritedStrokeArePreserved()
    {
        var scene = SvgScene.Parse("<g fill='none' stroke='#ff6800' stroke-width='4'><circle cx='940' cy='180' r='28'/></g>");
        Assert.True(scene.IsFrozen);
        Assert.Equal(910, scene.Bounds.Left);
        Assert.Equal(150, scene.Bounds.Top);
        Assert.Equal(60, scene.Bounds.Width);
    }

    [Theory]
    [InlineData("<path d='M10 60 Q50 50 90 10' fill='none' stroke='red' marker-end='url(#arrow)'/>")]
    [InlineData("<line x1='0' x2='100' stroke='blue' marker-end='url(#arrow)'/>")]
    [InlineData("<text x='20' y='50' font-size='22' font-weight='bold' text-anchor='middle'>A &amp; B</text>")]
    [InlineData("<rect width='80' height='20' rx='4'/><ellipse rx='25' ry='10'/>")]
    [InlineData("<polygon points='10,10 20,30 50,5'/><polyline points='1,2 3,4' stroke='#abc'/>")]
    public void SupportsCommonFragments(string svg) => Assert.True(SvgScene.Parse(svg).IsFrozen);

    [Theory]
    [InlineData("<script/>")]
    [InlineData("<image href='file:///test'/>")]
    [InlineData("<rect onclick='run()'/>")]
    [InlineData("<circle r='NaN'/>")]
    [InlineData("<circle r='1' fill='url(http://example.com)'/>")]
    [InlineData("<path d='M0 0 L1 2' stroke='red' marker-end='url(#other)'/>")]
    [InlineData("<text>&bad;</text>")]
    [InlineData("<!DOCTYPE svg><rect/>")]
    [InlineData("<g><g><g><g><g><g><g><g><g/></g></g></g></g></g></g></g></g>")]
    public void RejectsUnsupportedMarkup(string svg) => Assert.Throws<ArgumentException>(() => SvgScene.Parse(svg));

    [Fact]
    public void LimitsSceneSize()
    {
        Assert.Throws<ArgumentException>(() => SvgScene.Parse(string.Concat(Enumerable.Repeat("<circle r='1'/>", 129))));
        Assert.Throws<ArgumentException>(() => SvgScene.Parse(new string('x', 16385)));
    }
}
