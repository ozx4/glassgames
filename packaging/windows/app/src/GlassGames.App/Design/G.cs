using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Markup;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using Windows.UI;

namespace GlassGames.App;

/// <summary>
/// GlassGames' materials (the Mac's Design.swift), as small builders: a matte graphite ground lit from above, raised graphite
/// panels, commands in a well in the mark's sage, one silver key, and one gold accent for the engine and membership.
/// </summary>
internal static class G
{
    public static Color C(uint hex, double a = 1) =>
        Color.FromArgb((byte)Math.Round(a * 255), (byte)((hex >> 16) & 0xff), (byte)((hex >> 8) & 0xff), (byte)(hex & 0xff));

    public static SolidColorBrush Br(uint hex, double a = 1) => new(C(hex, a));

    public static readonly Brush Page = Br(0x0e0f11), Edge = Br(0x08080a), Ink = Br(0xe6e5ea), Ink2 = Br(0xa3a2ac), Ink3 = Br(0x74737d),
        Sage = Br(0xa9c8bc), Amber = Br(0xd9b56c), Gold = Br(0xf0c15c), WellFill = Br(0x0a0a0c), Engraved = Br(0x131316), Clear = new SolidColorBrush(Colors.Transparent);

    public static LinearGradientBrush Gradient(double x0, double y0, double x1, double y1, params (Color Color, double At)[] stops)
    {
        var b = new LinearGradientBrush { StartPoint = new(x0, y0), EndPoint = new(x1, y1) };
        foreach (var (c, at) in stops) b.GradientStops.Add(new GradientStop { Color = c, Offset = at });
        return b;
    }

    public static LinearGradientBrush Down(params (Color, double)[] stops) => Gradient(0, 0, 0, 1, stops);

    public static LinearGradientBrush Silver() => Down((C(0xf8f9fb), 0), (C(0xe3e5ec), 0.44), (C(0xc3c7d2), 0.56), (C(0xd6d9e2), 1));

    public static LinearGradientBrush SilverText() => Down((C(0xffffff), 0), (C(0xe2e5ee), 0.40), (C(0x9da3b3), 0.64), (C(0xcfd3de), 1));

    public static LinearGradientBrush GoldFace() => Down((C(0xfbe3a0), 0), (C(0xf0c15c), 0.45), (C(0xc4953a), 0.56), (C(0xe2b455), 1));

    /// <summary>
    /// Segoe Fluent Icons is a Windows 11 font; Windows 10 has only Segoe MDL2 Assets. Every glyph the app draws is a code point
    /// that both fonts carry AND draw the same thing for (checked on a Windows 10 PC; test/windows_glyphs.test.ts keeps the list):
    /// a code point only Fluent knows, or one MDL2 draws differently, shows as a wrong or empty box on Windows 10. E8B7, the folder
    /// in the Fluent set, is a plain tall box in MDL2 (the empty box in the 0.3.0 review), so the folder is F12B, the horizontal folder, which Windows 10's MDL2 draws and which Windows 11 draws from the same font when Fluent lacks it (the font list falls back per glyph).
    /// </summary>
    public const string IconFont = "Segoe Fluent Icons, Segoe MDL2 Assets";

    // MARK: Text and icons

    public static TextBlock Text(string s, double size = 13, Brush? fg = null, bool semibold = false, bool wrap = false, bool mono = false, bool bold = false, double? lineHeight = null)
    {
        var t = new TextBlock { Text = s, FontSize = size, Foreground = fg ?? Ink };
        if (bold) t.FontWeight = FontWeights.Bold; else if (semibold) t.FontWeight = FontWeights.SemiBold;
        if (wrap) t.TextWrapping = TextWrapping.Wrap;
        if (mono) t.FontFamily = new FontFamily("Cascadia Mono, Consolas");
        if (lineHeight is { } lh) t.LineHeight = lh;
        return t;
    }

    /// <summary>Two tones in one line: the lead in ink and the accent in gold ("GlassGames " + "Engine").</summary>
    public static TextBlock TwoTone(string lead, string accent, double size, bool semibold = true, string? before = null)
    {
        var t = new TextBlock { FontSize = size, FontWeight = semibold ? FontWeights.SemiBold : FontWeights.Normal, TextTrimming = TextTrimming.CharacterEllipsis };
        if (before is not null) t.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = before, Foreground = Ink });
        t.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = lead, Foreground = Ink });
        t.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = accent, Foreground = Gold });
        return t;
    }

    public static FontIcon Icon(string glyph, double size = 14, Brush? fg = null) =>
        new() { Glyph = glyph, FontSize = size, FontFamily = new FontFamily(IconFont), Foreground = fg ?? Ink2, VerticalAlignment = VerticalAlignment.Center };

    public static Geometry Geo(string data) => (Geometry)XamlBindingHelper.ConvertValue(typeof(Geometry), data);

    /// <summary>A four-point sparkle (SF Symbols' "sparkles", one star).</summary>
    public static FrameworkElement Sparkle(double size, Brush fill) => new Microsoft.UI.Xaml.Shapes.Path
    {
        Data = Geo("M8,0 C8.6,4.8 11.2,7.4 16,8 C11.2,8.6 8.6,11.2 8,16 C7.4,11.2 4.8,8.6 0,8 C4.8,7.4 7.4,4.8 8,0 Z"),
        Fill = fill, Width = size, Height = size, Stretch = Stretch.Uniform,
    };

    /// <summary>The gold seal with a check (SF Symbols' checkmark.seal.fill): two rounded squares, one turned, and the check.</summary>
    public static FrameworkElement Seal(double size, Brush? fill = null, Brush? check = null)
    {
        fill ??= Gold;
        var g = new Grid { Width = size, Height = size };
        var side = size * 0.74;
        for (var i = 0; i < 2; i++)
            g.Children.Add(new Border { Width = side, Height = side, CornerRadius = new CornerRadius(side * 0.3), Background = fill, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, RenderTransformOrigin = new(0.5, 0.5), RenderTransform = new RotateTransform { Angle = i * 45 } });
        var tick = Icon("", size * 0.5, check ?? Br(0x3a2a08));
        tick.HorizontalAlignment = HorizontalAlignment.Center;
        g.Children.Add(tick);
        return g;
    }

    // MARK: Surfaces

    /// <summary>A raised graphite panel: lit along its top edge, cut out of the ground by a dark rim. Chosen, the rim turns silver.</summary>
    public static FrameworkElement Raised(UIElement child, double radius = 14, bool chosen = false, Thickness? pad = null, bool shadow = true)
    {
        var inner = new Border
        {
            CornerRadius = new CornerRadius(radius),
            Padding = pad ?? new Thickness(0),
            Child = child,
            Background = Down((C(chosen ? 0x232429u : 0x1c1d21u), 0), (C(0x141518), 1)),
            BorderThickness = new Thickness(chosen ? 1.25 : 1),
            BorderBrush = chosen
                ? Down((C(0xffffff, 0.85), 0), (C(0xc3c7d2, 0.5), 0.5), (C(0xffffff, 0.35), 1))
                : Down((C(0xffffff, 0.11), 0), (C(0xffffff, 0.025), 0.5), (C(0x000000, 0.3), 1)),
        };
        var rim = new Border { CornerRadius = new CornerRadius(radius + 1), Background = Edge, Padding = new Thickness(1), Child = inner };
        if (!shadow) return rim;
        var g = new Grid();
        for (var i = 3; i >= 1; i--)
            g.Children.Add(new Border { CornerRadius = new CornerRadius(radius + 2 + i * 3), Background = Br(0x000000, 0.10), Margin = new Thickness(-i * 2, 3 + i * 3, -i * 2, -(6 + i * 4)), IsHitTestVisible = false });
        g.Children.Add(rim);
        return g;
    }

    /// <summary>A well cut into the panel: where commands and typed answers go.</summary>
    public static Border Well(UIElement child, double radius = 10, Thickness? pad = null) => new()
    {
        CornerRadius = new CornerRadius(radius),
        Padding = pad ?? new Thickness(0),
        Child = child,
        Background = Down((C(0x050506), 0), (C(0x0a0a0c), 0.18), (C(0x0a0a0c), 1)),
        BorderThickness = new Thickness(1),
        BorderBrush = Down((C(0x000000, 0.5), 0), (C(0xffffff, 0.06), 1)),
    };

    /// <summary>A soft light behind something: a few faint rings, as XAML has no blur.</summary>
    public static FrameworkElement Glow(UIElement child, Color color, double radius, double reach, double strength)
    {
        var g = new Grid();
        const int steps = 5;
        for (var i = steps; i >= 1; i--)
        {
            var d = reach * i / steps;
            g.Children.Add(new Border { CornerRadius = new CornerRadius(radius + d), Background = new SolidColorBrush(Color.FromArgb((byte)(strength * 255 / steps * (steps - i + 1) / 2), color.R, color.G, color.B)), Margin = new Thickness(-d), IsHitTestVisible = false });
        }
        g.Children.Add(child);
        return g;
    }

    // MARK: Keys

    public enum KeyKind { Silver, Graphite, Compact, Quiet }

    public static Button Key(string text, Action click, KeyKind kind = KeyKind.Graphite, bool enabled = true)
    {
        var b = new Button { Content = text, Style = (Style)Application.Current.Resources[StyleName(kind)], IsEnabled = enabled };
        b.Click += (_, _) => click();
        return b;
    }

    public static Button Key(UIElement content, Action click, KeyKind kind = KeyKind.Graphite, bool enabled = true)
    {
        var b = new Button { Content = content, Style = (Style)Application.Current.Resources[StyleName(kind)], IsEnabled = enabled };
        b.Click += (_, _) => click();
        return b;
    }

    private static string StyleName(KeyKind k) => k switch { KeyKind.Silver => "GgSilverKey", KeyKind.Compact => "GgCompactKey", KeyKind.Quiet => "GgQuietKey", _ => "GgGraphiteKey" };

    public static Button Bare(UIElement content, Action click, double radius = 0)
    {
        var b = new Button { Content = content, Style = (Style)Application.Current.Resources["GgBareButton"], CornerRadius = new CornerRadius(radius), HorizontalAlignment = HorizontalAlignment.Stretch };
        b.Click += (_, _) => click();
        return b;
    }

    /// <summary>A key that copies text and says so for a moment.</summary>
    public static Button CopyKey(string label, Func<string> text, KeyKind kind = KeyKind.Compact)
    {
        var b = Key(label, () => { }, kind);
        b.Click += (_, _) =>
        {
            var p = new Windows.ApplicationModel.DataTransfer.DataPackage();
            p.SetText(text());
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(p);
            b.Content = "Copied";
            var t = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1.6) };
            t.Tick += (_, _) => { b.Content = label; t.Stop(); };
            t.Start();
        };
        return b;
    }

    /// <summary>Silver struck into a rounded tile, the step's symbol engraved in it.</summary>
    public static FrameworkElement MetalTile(string glyph, double size = 58) => MetalTile(Icon(glyph, size * 0.4, Br(0x2f3238)), size);

    public static FrameworkElement MetalTile(FrameworkElement inner, double size)
    {
        var r = size * 0.26;
        inner.HorizontalAlignment = HorizontalAlignment.Center;
        var face = new Border
        {
            Width = size, Height = size, CornerRadius = new CornerRadius(r), Background = Silver(), BorderThickness = new Thickness(1),
            BorderBrush = Down((C(0xffffff), 0), (C(0x9a9ea9), 1)),
            Child = new Grid { Children = { inner } },
        };
        return Raised(face, r, shadow: false);
    }

    public static FrameworkElement Divider(double a = 0.06) => new Border { Height = 1, Background = Br(0xffffff, a), HorizontalAlignment = HorizontalAlignment.Stretch };

    public static Border Capsule(string text, Brush fg, Brush? fill, Brush? stroke = null, double size = 10.5, bool semibold = true) => new()
    {
        CornerRadius = new CornerRadius(20), Padding = new Thickness(7, 1.5, 7, 2), Background = fill, BorderBrush = stroke, BorderThickness = new Thickness(stroke is null ? 0 : 1),
        Child = Text(text, size, fg, semibold: semibold), VerticalAlignment = VerticalAlignment.Center,
    };

    // MARK: Motion

    public static bool ReduceMotion => !new Windows.UI.ViewManagement.UISettings().AnimationsEnabled;

    public static void Animate(DependencyObject target, string property, double from, double to, double ms, EasingFunctionBase? ease = null, Action? done = null)
    {
        var a = new DoubleAnimation { From = from, To = to, Duration = TimeSpan.FromMilliseconds(ms), EasingFunction = ease ?? new CubicEase { EasingMode = EasingMode.EaseOut }, EnableDependentAnimation = true };
        Storyboard.SetTarget(a, target);
        Storyboard.SetTargetProperty(a, property);
        var sb = new Storyboard();
        sb.Children.Add(a);
        if (done is not null) sb.Completed += (_, _) => done();
        sb.Begin();
    }

    public static void FadeIn(UIElement e, double ms = 260)
    {
        if (ReduceMotion || GlassGames.ViewModels.Mode.Snapshot) return;
        e.Opacity = 0;
        Animate(e, "Opacity", 0, 1, ms);
    }

}
