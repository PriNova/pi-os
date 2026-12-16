using System.Globalization;
using System.IO;
using System.Windows.Media;
using System.Xml;
using System.Xml.Linq;
using Point = System.Windows.Point;
using Rect = System.Windows.Rect;
using Brush = System.Windows.Media.Brush;
using Brushes = System.Windows.Media.Brushes;
using Pen = System.Windows.Media.Pen;

namespace WindowsHarness.Host.Canvas;

internal static class SvgScene
{
    // Fragments are data only. Never hand model markup to XAML or a browser.
    internal static DrawingGroup Parse(string svg)
    {
        if (string.IsNullOrWhiteSpace(svg) || svg.Length > 16384)
            throw new ArgumentException("Expected 1–16384 characters of SVG.");
        try
        {
            using var reader = XmlReader.Create(new StringReader("<g>" + svg + "</g>"),
                new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null });
            var root = XElement.Load(reader);
            var result = new DrawingGroup();
            int remaining = 129;
            using (var dc = result.Open()) Render(root, dc, 0, ref remaining);
            if (result.Bounds.IsEmpty || !double.IsFinite(result.Bounds.Width + result.Bounds.Height)
                || result.Bounds.Width > 65536 || result.Bounds.Height > 65536)
                throw new ArgumentException("Empty or excessive SVG bounds.");
            result.Freeze();
            return result;
        }
        catch (Exception ex) when (ex is XmlException or FormatException or InvalidOperationException or OverflowException or NotSupportedException)
        {
            throw new ArgumentException("Invalid SVG fragment, color or path.", ex);
        }
    }

    private static void Render(XElement e, DrawingContext dc, int depth, ref int remaining)
    {
        if (depth > 8 || --remaining < 0 || e.Name.NamespaceName != "")
            throw new ArgumentException("SVG depth, namespace or element limit.");
        var tag = e.Name.LocalName;
        var fields = tag switch
        {
            "g" => "", "rect" => "x y width height rx", "circle" => "cx cy r",
            "ellipse" => "cx cy rx ry", "line" => "x1 y1 x2 y2 marker-end",
            "path" => "d marker-end", "polygon" or "polyline" => "points",
            "text" => "x y font-size font-weight text-anchor",
            _ => throw new ArgumentException($"Unsupported SVG element {tag}.")
        };
        foreach (var a in e.Attributes())
            if (a.Name.NamespaceName != "" || !(" fill stroke stroke-width opacity " + fields + " ").Contains($" {a.Name} "))
                throw new ArgumentException($"Unsupported attribute {a.Name} on {tag}.");
        if (tag != "g" && e.HasElements || tag != "text" && e.Nodes().OfType<XText>().Any(t => !string.IsNullOrWhiteSpace(t.Value)))
            throw new ArgumentException("Only groups can contain elements. Use text for labels.");
        string? Attr(string name) => (string?)e.Attribute(name);
        string? Style(string name) => e.AncestorsAndSelf().Select(n => (string?)n.Attribute(name)).FirstOrDefault(v => v != null);
        double N(string name, double fallback = 0, double min = -32768, double max = 32768)
        {
            var raw = name == "stroke-width" ? Style(name) : Attr(name);
            if (raw is null) return fallback;
            if (!double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var n)
                || !double.IsFinite(n) || n < min || n > max) throw new ArgumentException($"Invalid {name}.");
            return n;
        }
        dc.PushOpacity(N("opacity", 1, 0, 1));
        if (tag == "g")
        {
            foreach (var child in e.Elements()) Render(child, dc, depth + 1, ref remaining);
            dc.Pop();
            return;
        }
        var fill = Paint(Style("fill") ?? "black");
        var stroke = Paint(Style("stroke") ?? "none");
        var pen = stroke == null ? null : new Pen(stroke, N("stroke-width", 1, 0, 128));
        var origin = new Point(N("x"), N("y"));
        if (tag == "text")
        {
            if (e.Value.Length is 0 or > 512 || fill == null || pen != null)
                throw new ArgumentException("Use 1–512 plain text characters with fill and no stroke.");
            var face = new Typeface(new System.Windows.Media.FontFamily("Segoe UI"), System.Windows.FontStyles.Normal,
                Attr("font-weight") switch { "bold" => System.Windows.FontWeights.Bold, null or "normal" => System.Windows.FontWeights.Normal,
                    _ => throw new ArgumentException("Use normal or bold.") }, System.Windows.FontStretches.Normal);
            var text = new FormattedText(e.Value, CultureInfo.InvariantCulture, System.Windows.FlowDirection.LeftToRight,
                face, N("font-size", 16, 1, 256), fill, 1);
            origin.X -= Attr("text-anchor") switch { "middle" => text.Width / 2, "end" => text.Width, "start" or null => 0,
                _ => throw new ArgumentException("Invalid text-anchor.") };
            origin.Y -= text.Baseline;
            dc.DrawText(text, origin);
        }
        else
        {
            var center = new Point(N("cx"), N("cy"));
            double Radius(string key) => N(key, 0, 0);
            Geometry shape = tag switch
            {
                "rect" => new RectangleGeometry(new Rect(origin.X, origin.Y, Radius("width"), Radius("height")), Radius("rx"), Radius("rx")),
                "circle" => new EllipseGeometry(center, Radius("r"), Radius("r")),
                "ellipse" => new EllipseGeometry(center, Radius("rx"), Radius("ry")),
                "line" => new LineGeometry(new Point(N("x1"), N("y1")), new Point(N("x2"), N("y2"))),
                "path" => Path(Attr("d") ?? ""),
                _ => Path("M" + Attr("points") + (tag == "polygon" ? "Z" : ""))
            };
            dc.DrawGeometry(fill, pen, shape);
            if (Attr("marker-end") is string marker)
            {
                if (marker != "url(#arrow)" || pen == null) throw new ArgumentException("Use url(#arrow) with a stroke.");
                PathGeometry.CreateFromGeometry(shape).GetPointAtFractionLength(1, out var tip, out var tangent);
                var v = new System.Windows.Vector(tangent.X, tangent.Y) * Math.Clamp(pen.Thickness * 4, 10, 64);
                var side = new System.Windows.Vector(-v.Y, v.X) * .45;
                var arrow = new StreamGeometry();
                using (var ctx = arrow.Open())
                {
                    ctx.BeginFigure(tip, true, true);
                    ctx.LineTo(tip - v + side, true, false);
                    ctx.LineTo(tip - v - side, true, false);
                }
                dc.DrawGeometry(stroke, null, arrow);
            }
        }
        dc.Pop();
    }

    private static Geometry Path(string d)
    {
        if (d.Length > 4096 || d.TrimStart().FirstOrDefault() is not ('M' or 'm')
            || d.Any(c => !"MmLlHhVvCcSsQqTtAaZz0123456789+-. ,\r\n\t".Contains(c)))
            throw new ArgumentException("Use a numeric SVG path starting with M, up to 4096 characters.");
        var geometry = Geometry.Parse("F1 " + d);
        var b = geometry.Bounds;
        if (b.IsEmpty || !double.IsFinite(b.X + b.Y + b.Width + b.Height) ||
            Math.Abs(b.X) + Math.Abs(b.Y) + b.Width + b.Height > 131072)
            throw new ArgumentException("Invalid path bounds.");
        return geometry;
    }

    private static Brush? Paint(string value)
    {
        if (value == "none") return null;
        if (value.StartsWith('#') ? value.Length is not (4 or 7) || !value.Skip(1).All(char.IsAsciiHexDigit)
            : !value.All(char.IsAsciiLetter)) throw new ArgumentException("Use named colors, #RGB, #RRGGBB or none.");
        return new SolidColorBrush((System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(value)!);
    }
}
