using GlassGames.Licensing;
using GlassGames.ViewModels;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Windows.UI;

namespace GlassGames.App;

/// <summary>
/// The foot of the sidebar (the Mac's EngineFoot): the "Buy GlassGames Engine" pill with "Or become a member" under it, or the
/// badge once something is bought. The pill has a sparkle, gold, a glow and a shimmer (Reduce Motion stops it), and its × opens
/// the pitch with No Thanks (away for 7 days) and Never ask again.
/// </summary>
internal sealed class EngineFoot(UpgradeModel um)
{
    /// <summary>Pressing the badge opens the Engine tab (docs/studio-manager.md, "The sidebar's foot").</summary>
    public Action? OpenEngine { get; set; }

    private DispatcherTimer? _timer;

    /// <summary>A snapshot can't draw a flyout, so the pitch and the badge's status are drawn here, over the whole window.</summary>
    public static Grid? Overlay { get; set; }
    private DateTimeOffset? _unlockT0;

    public FrameworkElement Build()
    {
        _timer?.Stop();
        _timer = null;
        Overlay?.Children.Clear();
        if (um.Unlocking is null) _unlockT0 = null; else _unlockT0 ??= DateTimeOffset.UtcNow;
        var s = new StackPanel { Spacing = 7 };
        if (um.Member is not null) { s.Children.Add(Badge("Member", false)); RenewNote(s); }
        else if (um.Engine is not null) s.Children.Add(Badge("Engine", false));
        else if (um.Ended is not null) { s.Children.Add(Badge("Member", true)); RenewNote(s); }
        else if (um.PillVisible)
        {
            s.Children.Add(Pill());
            var more = G.Key("Or become a member", () => um.Open(Plan.Annual), G.KeyKind.Quiet);
            more.FontSize = 11.5;
            more.HorizontalAlignment = HorizontalAlignment.Center;
            s.Children.Add(more);
        }
        return s;
    }

    /// <summary>
    /// The one calm line about a membership that is renewing slowly, under its badge (the Mac's RenewNote). This is what the
    /// "badge status popover" of the 0.3.0 snapshots (GG_POPOVER=1) turned into: neither app draws a popover for the badge any more.
    /// </summary>
    private void RenewNote(StackPanel s)
    {
        if (um.RenewalNote is not { } note) return;
        var t = G.Text(note, 11, G.Ink3, wrap: true);
        t.Margin = new Thickness(4, 0, 4, 0);
        s.Children.Add(t);
    }

    // MARK: The pill

    private FrameworkElement Pill()
    {
        var shape = new CornerRadius(13);
        var buy = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 7, Margin = new Thickness(11, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
        buy.Children.Add(G.Sparkle(13, G.Gold));
        buy.Children.Add(G.TwoTone("GlassGames ", "Engine", 12, before: "Buy "));
        var buyKey = G.Bare(buy, () => um.Open(Plan.Engine));
        buyKey.HorizontalAlignment = HorizontalAlignment.Stretch;
        AutomationProperties(buyKey, "Buy GlassGames Engine");

        var x = new Grid { Width = 26, Height = 36, Children = { G.Icon("", 8.5, G.Ink2) } };
        ((FrameworkElement)x.Children[0]).HorizontalAlignment = HorizontalAlignment.Center;
        var xKey = G.Bare(x, () => { um.PitchOpen = !um.PitchOpen; um.Notify(); });
        AutomationProperties(xKey, "About GlassGames Engine");

        var row = Parts.Cols("* auto", buyKey, xKey);
        var shimmer = new Border
        {
            Width = 56, Height = 48, Opacity = 0, IsHitTestVisible = false, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center,
            Background = G.Gradient(0, 0, 1, 0, (G.C(0xffffff, 0), 0), (G.C(0xffffff, 0.2), 0.5), (G.C(0xffffff, 0), 1)),
            RenderTransformOrigin = new(0.5, 0.5), RenderTransform = new CompositeTransform { Rotation = 12 },
        };
        var shimmerClip = new Grid { CornerRadius = shape, IsHitTestVisible = false };
        shimmerClip.Children.Add(shimmer);
        shimmerClip.SizeChanged += (_, e) => shimmerClip.Clip = new RectangleGeometry { Rect = new Windows.Foundation.Rect(0, 0, e.NewSize.Width, e.NewSize.Height) };

        var face = new Grid { Height = 36, CornerRadius = shape };
        face.Children.Add(new Border { CornerRadius = shape, Background = G.Down((G.C(0x26232d), 0), (G.C(0x1b1a20), 1)) });
        face.Children.Add(new Border { CornerRadius = shape, Background = G.Gradient(0, 0, 1, 0, (G.C(0x8f86d6, 0.14), 0), (G.C(0xf0c15c, 0.12), 1)) });
        face.Children.Add(shimmerClip);
        face.Children.Add(new Border { CornerRadius = shape, BorderThickness = new Thickness(1), BorderBrush = G.Gradient(0, 0, 1, 0, (G.C(0xa59ce0, 0.7), 0), (G.C(0xf0c15c, 0.85), 1)), IsHitTestVisible = false });
        face.Children.Add(row);

        var pill = G.Glow(face, G.C(0xf0c15c), 13, 9, 0.30);
        pill.Height = 36;
        pill.VerticalAlignment = VerticalAlignment.Bottom;

        if (!G.ReduceMotion && !Mode.Snapshot)
        {
            // The shimmer crosses in about a second and rests for the rest of each 3.6-second turn.
            var t0 = DateTimeOffset.UtcNow;
            _timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(33) };
            _timer.Tick += (_, _) =>
            {
                var turn = ((DateTimeOffset.UtcNow - t0).TotalSeconds % 3.6) / 3.6;
                var sweep = turn * 2.4 - 0.2;
                var w = face.ActualWidth;
                shimmer.Opacity = sweep is >= -0.1 and <= 1.1 ? 1 : 0;
                ((CompositeTransform)shimmer.RenderTransform).TranslateX = sweep * (w + 56) - 56;
            };
            _timer.Start();
        }
        else if (Mode.Snapshot)
        {
            shimmer.Opacity = 1;
            face.Loaded += (_, _) => ((CompositeTransform)shimmer.RenderTransform).TranslateX = 0.5 * (face.ActualWidth + 56) - 56;
        }

        var host = new Grid();
        host.Children.Add(pill);
        if (um.PitchOpen)
        {
            var card = PitchCard();
            if (Mode.Snapshot)
            {
                card.VerticalAlignment = VerticalAlignment.Bottom;
                card.HorizontalAlignment = HorizontalAlignment.Left;
                card.Margin = new Thickness(12, 0, 0, 92);
                Overlay?.Children.Add(card);
            }
            else
            {
                var fly = new Flyout { Content = card, Placement = FlyoutPlacementMode.TopEdgeAlignedLeft, FlyoutPresenterStyle = PresenterStyle() };
                fly.Closed += (_, _) => { if (um.PitchOpen) { um.PitchOpen = false; um.Notify(); } };
                face.Loaded += (_, _) => fly.ShowAt(face);
            }
        }
        return host;
    }

    private static Style PresenterStyle()
    {
        var st = new Style(typeof(FlyoutPresenter));
        st.Setters.Add(new Setter(Control.PaddingProperty, new Thickness(0)));
        st.Setters.Add(new Setter(Control.BackgroundProperty, G.Br(0x17171a)));
        st.Setters.Add(new Setter(Control.CornerRadiusProperty, new CornerRadius(12)));
        st.Setters.Add(new Setter(Control.BorderBrushProperty, G.Br(0xffffff, 0.1)));
        return st;
    }

    private static void AutomationProperties(DependencyObject d, string name) => Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(d, name);

    internal const double PitchWidth = 230;

    private FrameworkElement PitchCard()
    {
        var never = new CheckBox { Content = "Never ask again", FontSize = 12, Foreground = G.Ink2, MinWidth = 0 };
        // As wide as fits beside the content: its right edge stays inside the sidebar's reach (12 + 230 = 242, and the first
        // card's key starts at 262), so it never covers a game card's "Open in studio".
        var s = new StackPanel { Spacing = 10, Padding = new Thickness(16), Width = PitchWidth };
        s.Children.Add(G.TwoTone("GlassGames ", "Engine", 14));
        s.Children.Add(Parts.VStack(4, G.Text("A real game engine your coding agent drives, start to finish.", 12, G.Ink2, wrap: true), G.Text("With the GlassGames Pack. $5, once.", 12, G.Ink2, wrap: true)));
        var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 2, 0, 0) };
        keys.Children.Add(G.Key("Buy", () => { um.PitchOpen = false; um.Open(Plan.Engine); }, G.KeyKind.Silver));
        keys.Children.Add(G.Key("No Thanks", () => um.PutAway(never.IsChecked == true), G.KeyKind.Graphite));
        s.Children.Add(keys);
        s.Children.Add(never);
        var b = new Border { Child = s, Background = G.Br(0x1b1b20), CornerRadius = new CornerRadius(12), BorderBrush = G.Br(0xffffff, 0.1), BorderThickness = new Thickness(1) };
        return b;
    }

    // MARK: The badge

    private FrameworkElement Badge(string accent, bool ended)
    {
        var shape = new CornerRadius(13);
        var icon = new Grid { Width = 22, Height = 22 };
        if (um.Unlocking is not null && !ended) icon.Children.Add(UnlockFlip());
        else icon.Children.Add(ended ? G.Icon("", 15, G.Amber) : G.Seal(18));
        var label = ended ? G.Text("Membership ended", 12, G.Ink2, semibold: true) : G.TwoTone("GlassGames ", accent, 12);
        label.VerticalAlignment = VerticalAlignment.Center;
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(11, 0, 11, 0), VerticalAlignment = VerticalAlignment.Center, Children = { icon, label } };
        var face = new Border
        {
            Height = 36, CornerRadius = shape, Background = G.Br(0xffffff, 0.04), BorderThickness = new Thickness(1),
            BorderBrush = G.Br(0xf0c15c, ended ? 0.25 : 0.55), Child = row,
        };
        FrameworkElement view = ended ? face : G.Glow(face, G.C(0xf0c15c), 13, 6, 0.14);
        view.Height = 36;
        var btn = G.Bare(view, () => OpenEngine?.Invoke(), 13);
        btn.HorizontalAlignment = HorizontalAlignment.Stretch;
        var host = new Grid();
        host.Children.Add(btn);
        if (um.Unlocking is not null && !ended) host.Children.Add(UnlockRing());
        return host;
    }

    // MARK: The badge's own animation

    /// <summary>
    /// About 1.5 seconds, in the badge's place: the GlassGames tile turns over into the gold badge. With Reduce Motion it is a
    /// plain fade. A snapshot freezes it at a point in the turn (UnlockFrozen).
    /// </summary>
    private FrameworkElement UnlockFlip()
    {
        var silver = new Border { Width = 22, Height = 22, CornerRadius = new CornerRadius(6), Background = G.Silver(), Child = G.Icon("", 11, G.Br(0x24262b)), RenderTransformOrigin = new(0.5, 0.5), RenderTransform = new ScaleTransform { ScaleX = 1 } };
        var gold = new Border { Width = 22, Height = 22, CornerRadius = new CornerRadius(6), Background = G.GoldFace(), Child = G.Icon("", 12, G.Br(0x3a2a08)), RenderTransformOrigin = new(0.5, 0.5), RenderTransform = new ScaleTransform { ScaleX = 0.001 } };
        ((FrameworkElement)silver.Child).HorizontalAlignment = HorizontalAlignment.Center;
        ((FrameworkElement)gold.Child).HorizontalAlignment = HorizontalAlignment.Center;
        var g = new Grid { Width = 22, Height = 22, Children = { silver, gold } };
        void At(double p)
        {
            ((ScaleTransform)silver.RenderTransform).ScaleX = p < 0.5 ? Math.Max(0.001, Math.Cos(p * Math.PI)) : 0.001;
            silver.Opacity = p < 0.5 ? 1 : 0;
            ((ScaleTransform)gold.RenderTransform).ScaleX = p >= 0.5 ? Math.Max(0.001, -Math.Cos(p * Math.PI)) : 0.001;
            gold.Opacity = p >= 0.5 ? 1 : 0;
        }
        if (um.UnlockFrozen is { } frozen) At(frozen);
        else if (G.ReduceMotion) { silver.Opacity = 0; gold.Opacity = 1; ((ScaleTransform)gold.RenderTransform).ScaleX = 1; G.FadeIn(gold, 500); }
        else
        {
            var t0 = _unlockT0 ?? DateTimeOffset.UtcNow;
            var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(16) };
            timer.Tick += (_, _) =>
            {
                var p = Math.Min(1, (DateTimeOffset.UtcNow - t0).TotalSeconds / 1.1);
                var eased = p < 0.5 ? 2 * p * p : 1 - Math.Pow(-2 * p + 2, 2) / 2;
                At(eased);
                if (p >= 1) timer.Stop();
            };
            timer.Start();
            At(0);
        }
        return g;
    }

    /// <summary>A ring of light that leaves the badge as it unlocks.</summary>
    private FrameworkElement UnlockRing()
    {
        var ring = new Border { CornerRadius = new CornerRadius(13), BorderThickness = new Thickness(2), BorderBrush = G.Gold, IsHitTestVisible = false, RenderTransformOrigin = new(0.5, 0.5), RenderTransform = new ScaleTransform() };
        void At(double p)
        {
            ring.Opacity = G.ReduceMotion ? 0 : Math.Max(0, 0.8 - p * 0.8);
            ((ScaleTransform)ring.RenderTransform).ScaleX = 1 + p * 0.12;
            ((ScaleTransform)ring.RenderTransform).ScaleY = 1 + p * 0.5;
        }
        if (um.UnlockFrozen is { } f) At(f);
        else if (!G.ReduceMotion)
        {
            var t0 = _unlockT0 ?? DateTimeOffset.UtcNow;
            var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(16) };
            timer.Tick += (_, _) => { var p = Math.Min(1, (DateTimeOffset.UtcNow - t0).TotalSeconds / 1.2); At(1 - Math.Pow(1 - p, 3)); if (p >= 1) timer.Stop(); };
            timer.Start();
            At(0);
        }
        else ring.Opacity = 0;
        return ring;
    }
}
