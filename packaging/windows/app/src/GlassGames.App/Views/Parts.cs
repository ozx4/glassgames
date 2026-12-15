using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.UI;

namespace GlassGames.App;

/// <summary>The parts more than one screen uses: the ground, the wordmark, pips, status marks, wells with commands, pickers.</summary>
internal static class Parts
{
    /// <summary>The ground: graphite, a soft light from above, darker toward the foot.</summary>
    public static Grid Ground()
    {
        var g = new Grid { Background = G.Page };
        g.Children.Add(new Border { VerticalAlignment = VerticalAlignment.Top, Height = 420, IsHitTestVisible = false, Background = G.Down((G.C(0xffffff, 0.085), 0), (G.C(0xffffff, 0.03), 0.5), (G.C(0xffffff, 0), 1)) });
        g.Children.Add(new Border { VerticalAlignment = VerticalAlignment.Bottom, Height = 300, IsHitTestVisible = false, Background = G.Down((G.C(0x08080a, 0), 0), (G.C(0x08080a, 0.85), 1)) });
        return g;
    }

    public static FrameworkElement MarkTile(double size = 104)
    {
        var r = size * 0.235;
        var img = new Image { Width = size * 0.7, Height = size * 0.7, Stretch = Stretch.Uniform, Source = new SvgImageSource(new Uri("ms-appx:///Assets/mark-sage.svg")) };
        var face = new Border
        {
            Width = size, Height = size, CornerRadius = new CornerRadius(r), Background = G.Silver(), BorderThickness = new Thickness(1),
            BorderBrush = G.Down((G.C(0xffffff), 0), (G.C(0x9a9ea9), 1)), Child = img,
        };
        return G.Raised(face, r);
    }

    public static TextBlock Wordmark(double size = 44) => new()
    {
        Text = "GLASSGAMES", FontSize = size, FontFamily = (FontFamily)Application.Current.Resources["GgWordmarkFont"], CharacterSpacing = 60,
        Foreground = G.SilverText(), HorizontalAlignment = HorizontalAlignment.Center, FontWeight = FontWeights.Bold,
    };

    /// <summary>Where the person is: a silver bar for this step, graphite pips for the rest.</summary>
    public static FrameworkElement Pips(int count, int at)
    {
        var s = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        for (var i = 0; i < count; i++)
            s.Children.Add(new Border
            {
                Width = i == at ? 22 : 7, Height = 7, CornerRadius = new CornerRadius(4),
                Background = i == at ? G.Silver() : i < at ? G.Ink3 : G.Br(0x2e2f35), BorderBrush = G.Br(0x000000, 0.6), BorderThickness = new Thickness(0.5),
            });
        return s;
    }

    /// <summary>A step's state, as a mark: done in sage, waiting on you in amber, not yet as an empty ring, left out as a dash.</summary>
    public static FrameworkElement StatusMark(string status, bool busy = false)
    {
        var box = new Grid { Width = 20, Height = 20, VerticalAlignment = VerticalAlignment.Center };
        if (busy) box.Children.Add(new ProgressRing { Width = 16, Height = 16, IsActive = true, Foreground = G.Ink2 });
        else
        {
            var (glyph, brush) = status switch
            {
                "done" => ("", G.Sage),
                "blocked" => ("", G.Amber),
                "skipped" => ("", G.Ink3),
                _ => ("", G.Ink3),
            };
            var i = G.Icon(glyph, 16, brush);
            i.HorizontalAlignment = HorizontalAlignment.Center;
            box.Children.Add(i);
        }
        return box;
    }

    /// <summary>A command as it is typed, in a well, with a key that copies it.</summary>
    public static FrameworkElement CommandWell(string text)
    {
        var g = new Grid { ColumnSpacing = 10 };
        g.ColumnDefinitions.Add(new ColumnDefinition());
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var t = G.Text(text, 12, G.Sage, wrap: true, mono: true);
        t.IsTextSelectionEnabled = true;
        g.Children.Add(t);
        var k = G.CopyKey("Copy", () => text);
        k.VerticalAlignment = VerticalAlignment.Top;
        Grid.SetColumn(k, 1);
        g.Children.Add(k);
        return G.Well(g, 10, new Thickness(12));
    }

    /// <summary>A text box with no chrome of its own, to sit in a well.</summary>
    public static TextBox Field(string value, string placeholder, Action<string> changed, bool mono = false, double size = 14, Brush? fg = null, bool multiline = false)
    {
        var t = new TextBox
        {
            Text = value, PlaceholderText = placeholder, FontSize = size, Foreground = fg ?? G.Ink, Background = G.Clear, BorderThickness = new Thickness(0),
            Padding = new Thickness(0), AcceptsReturn = multiline, TextWrapping = multiline ? TextWrapping.Wrap : TextWrapping.NoWrap, VerticalAlignment = VerticalAlignment.Center,
            MinHeight = 0,
        };
        if (mono) t.FontFamily = new FontFamily("Cascadia Mono, Consolas");
        foreach (var k in new[] { "TextControlBackground", "TextControlBackgroundPointerOver", "TextControlBackgroundFocused", "TextControlBorderBrush", "TextControlBorderBrushPointerOver", "TextControlBorderBrushFocused" })
            t.Resources[k] = G.Clear;
        t.Resources["TextControlBorderThemeThicknessFocused"] = new Thickness(0);
        t.Resources["TextControlPlaceholderForeground"] = G.Br(0x74737d, 0.7);
        t.Resources["TextControlPlaceholderForegroundFocused"] = G.Br(0x74737d, 0.7);
        t.Resources["TextControlForegroundFocused"] = fg ?? G.Ink;
        t.Resources["TextControlForegroundPointerOver"] = fg ?? G.Ink;
        t.TextChanged += (_, _) => changed(t.Text);
        return t;
    }

    public static ComboBox Picker(IReadOnlyList<(string Id, string Label)> options, string selected, Action<string> changed, double width = 96)
    {
        var c = new ComboBox { Width = width, MinHeight = 32, FontSize = 13 };
        foreach (var (_, label) in options) c.Items.Add(label);
        c.SelectedIndex = Math.Max(0, options.ToList().FindIndex(o => o.Id == selected));
        c.SelectionChanged += (_, _) => { if (c.SelectedIndex >= 0 && options[c.SelectedIndex].Id != selected) changed(options[c.SelectedIndex].Id); };
        return c;
    }

    /// <summary>Two or three keys cut into one well, the chosen one lit.</summary>
    public static FrameworkElement Segmented(IReadOnlyList<(string Id, string Label)> options, string selected, Action<string> changed, double width = 250)
    {
        var g = new Grid { ColumnSpacing = 3, MaxWidth = width, MinWidth = Math.Min(width, 230) };   // never wider than the room it is given
        for (var i = 0; i < options.Count; i++)
        {
            g.ColumnDefinitions.Add(new ColumnDefinition());
            var on = options[i].Id == selected;
            var label = G.Text(options[i].Label, 12, on ? G.Ink : G.Ink3, semibold: on);
            label.HorizontalAlignment = HorizontalAlignment.Center;
            var cell = new Border
            {
                CornerRadius = new CornerRadius(7), Padding = new Thickness(0, 6, 0, 6), Child = label,
                Background = on ? G.Down((G.C(0x232428), 0), (G.C(0x1b1c1f), 1)) : G.Clear, BorderThickness = new Thickness(on ? 1 : 0), BorderBrush = G.Br(0xffffff, 0.12),
            };
            var id = options[i].Id;
            var b = G.Bare(cell, () => { if (id != selected) changed(id); }, 7);
            b.HorizontalAlignment = HorizontalAlignment.Stretch;
            Grid.SetColumn(b, i);
            g.Children.Add(b);
        }
        return G.Well(g, 9, new Thickness(3));
    }

    public static FrameworkElement Empty(string glyph, string text)
    {
        var s = new StackPanel { Spacing = 10, HorizontalAlignment = HorizontalAlignment.Center };
        var i = G.Icon(glyph, 22, G.Ink3);
        i.HorizontalAlignment = HorizontalAlignment.Center;
        s.Children.Add(i);
        var t = G.Text(text, 13, G.Ink2, wrap: true);
        t.TextAlignment = TextAlignment.Center;
        s.Children.Add(t);
        return G.Well(s, 12, new Thickness(20, 30, 20, 30));
    }

    public static FrameworkElement Warn(string text, double size = 12.5)
    {
        var g = new Grid { ColumnSpacing = 8 };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        g.ColumnDefinitions.Add(new ColumnDefinition());
        var i = G.Icon("", size + 1, G.Amber);
        i.VerticalAlignment = VerticalAlignment.Top;
        i.Margin = new Thickness(0, 2, 0, 0);
        g.Children.Add(i);
        var t = G.Text(text, size, G.Amber, wrap: true);
        t.MaxLines = 3;
        Grid.SetColumn(t, 1);
        g.Children.Add(t);
        return g;
    }

    public static StackPanel VStack(double spacing = 0, params UIElement[] kids)
    {
        var s = new StackPanel { Spacing = spacing };
        foreach (var k in kids) s.Children.Add(k);
        return s;
    }

    public static Grid Cols(string widths, params UIElement[] kids)
    {
        var g = new Grid();
        foreach (var w in widths.Split(' ', StringSplitOptions.RemoveEmptyEntries))
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = w == "*" ? new GridLength(1, GridUnitType.Star) : w == "auto" ? GridLength.Auto : new GridLength(double.Parse(w, System.Globalization.CultureInfo.InvariantCulture)) });
        for (var i = 0; i < kids.Length; i++) { Grid.SetColumn((FrameworkElement)kids[i], i); g.Children.Add(kids[i]); }
        return g;
    }
}
