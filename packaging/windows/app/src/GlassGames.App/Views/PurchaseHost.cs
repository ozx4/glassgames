using GlassGames.Engine;
using GlassGames.Licensing;
using GlassGames.ViewModels;
using Microsoft.Web.WebView2.Core;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;

namespace GlassGames.App;

/// <summary>
/// The purchase, inline (the Mac's Upgrade.swift): an inset raised panel over the content area (the sidebar stays) that shows
/// the plans, then "Continue to payment" grows it into the site's checkout page in a WebView2, then "Finishing…". It lives
/// outside the window's redraws so the web page is never rebuilt, and closes toward the badge at the sidebar's foot.
/// </summary>
internal sealed class PurchaseHost
{
    private readonly UpgradeModel _um;
    private readonly Grid _root = new() { Visibility = Visibility.Collapsed };
    private readonly Border _dim = new() { Background = G.Br(0x000000, 0.4) };
    private readonly Border _panel = new() { CornerRadius = new CornerRadius(18), Background = G.Br(0x17171a), BorderThickness = new Thickness(1), VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Left };
    private bool _shown;
    private bool _closing;
    private Stage _stage = Stage.Offer;
    private WebView2? _web;
    private string? _profile;
    private int _webGen;
    private static string? s_live;
    private TextBox? _pasteBox;
    private ScrollViewer? _scroll;
    private double _offset;
    private bool _toEnd;

    public PurchaseHost(UpgradeModel um)
    {
        _um = um;
        _panel.BorderBrush = G.Down((G.C(0xffffff, 0.13), 0), (G.C(0xffffff, 0.05), 1));
        _root.Children.Add(_dim);
        _root.Children.Add(_panel);
        _root.SizeChanged += (_, _) => { if (_shown) Fit(false); };
        // A web view's folder a quit left behind (the browser still held it) goes at the next start: only one older than a
        // day, and never this process's own (another GlassGames in another session may be using a newer one).
        _ = Task.Run(() =>
        {
            foreach (var d in Directory.EnumerateDirectories(Path.GetTempPath(), "GlassGames-web-*"))
                try { if (d != s_live && DateTime.UtcNow - Directory.GetCreationTimeUtc(d) > TimeSpan.FromDays(1)) Directory.Delete(d, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        });
    }

    public FrameworkElement Element => _root;

    private double W => _root.ActualWidth;
    private double H => _root.ActualHeight;

    private (double w, double h) Target(Stage s) => s == Stage.Offer ? (Math.Min(600, W - 36), Math.Min(H - 36, 560)) : (W - 36, H - 36);

    private void Fit(bool animate)
    {
        var (w, h) = Target(_um.Stage);
        if (w < 10 || h < 10) return;
        var left = (W - w) / 2;
        var top = (H - h) / 2;
        _panel.Margin = new Thickness(left, top, 0, 0);
        if (animate && !G.ReduceMotion && !Mode.Snapshot && _panel.Width > 0)
        {
            G.Animate(_panel, "Width", _panel.Width, w, 420, new CubicEase { EasingMode = EasingMode.EaseInOut });
            G.Animate(_panel, "Height", _panel.Height, h, 420, new CubicEase { EasingMode = EasingMode.EaseInOut });
        }
        else { _panel.Width = w; _panel.Height = h; }
    }

    /// <summary>The model changed: open, close, change stage, or just show the new error or selection.</summary>
    public void Update()
    {
        if (_um.PanelOpen && !_shown) Open();
        else if (!_um.PanelOpen && _shown && !_closing) Close();
        else if (_shown && !_closing)
        {
            if (_um.Stage != _stage) { _stage = _um.Stage; Fit(true); Content(); }
            else if (_stage != Stage.Paying && _stage != Stage.Billing) Content();
        }
    }

    private void Open()
    {
        _shown = true;
        _stage = _um.Stage;
        _toEnd = _um.ShowPaste;   // opened with the license box already out (a wrong key's panel): start where the box and its error are
        _root.Visibility = Visibility.Visible;
        _panel.Width = _panel.Height = double.NaN;
        _panel.Opacity = 1;
        _dim.Opacity = 1;
        Content();
        // The size needs the host's own: once it is laid out.
        void Go() { Fit(false); Intro(); }
        if (W > 0) Go(); else _root.Loaded += (_, _) => Go();
    }

    private void Intro()
    {
        if (G.ReduceMotion || Mode.Snapshot) return;
        _panel.RenderTransformOrigin = new(0, 1);
        var t = new ScaleTransform { ScaleX = 0.9, ScaleY = 0.9 };
        _panel.RenderTransform = t;
        G.Animate(t, "ScaleX", 0.9, 1, 450, new BackEase { Amplitude = 0.25, EasingMode = EasingMode.EaseOut });
        G.Animate(t, "ScaleY", 0.9, 1, 450, new BackEase { Amplitude = 0.25, EasingMode = EasingMode.EaseOut });
        G.Animate(_panel, "Opacity", 0, 1, 250);
        G.Animate(_dim, "Opacity", 0, 1, 250);
    }

    private void Close()
    {
        _closing = true;
        void Finish()
        {
            _shown = false;
            _closing = false;
            _root.Visibility = Visibility.Collapsed;
            _panel.Child = null;
            _panel.RenderTransform = null;
            DisposeWeb();
        }
        if (G.ReduceMotion || Mode.Snapshot) { _panel.Opacity = 0; Finish(); return; }
        _panel.RenderTransformOrigin = new(0, 1);
        var t = new ScaleTransform { ScaleX = 1, ScaleY = 1 };
        _panel.RenderTransform = t;
        G.Animate(t, "ScaleX", 1, 0.04, 480, new CubicEase { EasingMode = EasingMode.EaseIn });
        G.Animate(t, "ScaleY", 1, 0.04, 480, new CubicEase { EasingMode = EasingMode.EaseIn });
        G.Animate(_dim, "Opacity", 1, 0, 380);
        G.Animate(_panel, "Opacity", 1, 0, 480, null, Finish);
    }

    private void Content()
    {
        if (_um.Stage != Stage.Paying && _um.Stage != Stage.Billing) DisposeWeb();
        _panel.Child = _um.Stage switch { Stage.Offer => Offer(), Stage.Paying => Paying(), Stage.Billing => Billing(), _ => Finishing() };
    }

    // MARK: Pieces

    private FrameworkElement Title()
    {
        var plan = _um.Plan;
        var t = plan.IsMembership() ? G.TwoTone("Upgrade to GlassGames ", "Membership", 22) : G.TwoTone("GlassGames ", "Engine", 22, before: "Buy ");
        t.TextWrapping = TextWrapping.Wrap;
        var d = G.Text(plan.IsMembership()
            ? "Everything in the engine, and every premium pack as it arrives, for as long as you are a member."
            : "A real game engine for teams that build with coding agents: your agent drives it, start to finish.", 13, G.Ink2, wrap: true);
        return Parts.VStack(6, t, d);
    }

    private FrameworkElement ErrorLine()
    {
        // "I have a license" open: its error sits under its own box (Disclosure), not down here out of sight.
        if (_um.Error is { } e && !_um.ShowPaste) return Parts.Warn(e);
        if (_um.Hint is { } h) return G.Text(h, 11.5, G.Ink3, wrap: true);
        return new Border();
    }

    private FrameworkElement Offer()
    {
        var g = new Grid();
        g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        g.RowDefinitions.Add(new RowDefinition());
        g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var title = Title();
        title.Margin = new Thickness(28, 26, 28, 10);
        g.Children.Add(title);

        var s = new StackPanel { Spacing = 14, Margin = new Thickness(28, 16, 28, 8) };
        var plans = new StackPanel { Spacing = 8 };
        foreach (var p in _um.EngineUnlocked ? new[] { Plan.Monthly, Plan.Annual } : [Plan.Engine, Plan.Monthly, Plan.Annual]) plans.Children.Add(PlanCard(p));
        s.Children.Add(plans);
        var points = new StackPanel { Spacing = 7, Margin = new Thickness(2, 0, 0, 0) };
        foreach (var (glyph, text) in new[] { ("", "2D, isometric, hex and 3D games, in any language"), ("\uE7B8", "The GlassGames Pack: over 100 ready-made pieces"), ("", "An MCP server your coding agent drives, with screenshots"), ("", "Deterministic, with replays you can verify") })
        {
            var i = G.Icon(glyph, 12, G.Sage);
            i.HorizontalAlignment = HorizontalAlignment.Center;
            var t = G.Text(text, 12.5, G.Ink2, wrap: true);
            t.Margin = new Thickness(10, 0, 0, 0);
            points.Children.Add(Parts.Cols("18 *", i, t));
        }
        s.Children.Add(points);
        s.Children.Add(Disclosure());
        _offset = _scroll?.VerticalOffset ?? 0;
        var sv = new ScrollViewer { Content = s, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        _scroll = sv;
        // A redraw keeps the place in the list; opening "I have a license" or a wrong key brings its box and its error into view.
        // _toEnd stays up until a scroll has really been done: a redraw that comes first (the model changes twice on opening) must not lose it.
        sv.Loaded += (_, _) =>
        {
            var tries = 0;
            var t = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(120) };
            t.Tick += (_, _) =>
            {
                if (!_toEnd) { t.Stop(); sv.ChangeView(null, _offset, null, true); return; }
                if (sv.ScrollableHeight <= 0 && ++tries < 8) return;
                t.Stop();
                _toEnd = false;
                sv.ChangeView(null, sv.ScrollableHeight, null, true);
            };
            t.Start();
        };
        Grid.SetRow(sv, 1);
        g.Children.Add(sv);

        var foot = new StackPanel { Spacing = 12, Margin = new Thickness(28, 8, 28, 22) };
        foot.Children.Add(ErrorLine());
        foot.Children.Add(G.Divider(0.07));
        var cancel = G.Key("Cancel", _um.ClosePanel, G.KeyKind.Graphite);
        cancel.HorizontalAlignment = HorizontalAlignment.Left;
        var go = G.Key("Continue to payment", _um.Proceed, G.KeyKind.Silver);
        go.HorizontalAlignment = HorizontalAlignment.Right;
        foot.Children.Add(Parts.Cols("auto * auto", cancel, new Border(), go));
        Grid.SetRow(foot, 2);
        g.Children.Add(foot);
        return g;
    }

    private FrameworkElement PlanCard(Plan plan)
    {
        var on = _um.Plan == plan;
        var (title, caption, price, unit) = plan switch
        {
            Plan.Engine => ("GlassGames Engine", "The engine and the GlassGames Pack, yours to keep.", "$5", "once"),
            Plan.Monthly => ("Membership, monthly", "Includes the engine and every premium pack as they arrive.", "$20", "a month"),
            _ => ("Membership, annual", "Billed $180 a year. Includes the engine and every premium pack as they arrive.", "$15", "a month"),
        };
        var radio = new Grid { Width = 17, Height = 17, VerticalAlignment = VerticalAlignment.Center };
        radio.Children.Add(new Border { CornerRadius = new CornerRadius(9), BorderThickness = new Thickness(1.5), BorderBrush = on ? G.Gold : G.Ink3 });
        if (on) radio.Children.Add(new Border { Width = 9, Height = 9, CornerRadius = new CornerRadius(5), Background = G.Gold, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center });
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { G.Text(title, 13.5, G.Ink, semibold: true) } };
        if (plan == Plan.Annual) head.Children.Add(G.Capsule("Save 25%", G.Engraved, G.Gold, null, 10.5));
        var texts = Parts.VStack(3, head, G.Text(caption, 12, G.Ink2, wrap: true));
        texts.Margin = new Thickness(12, 0, 8, 0);
        texts.VerticalAlignment = VerticalAlignment.Center;
        var priceBlock = Parts.VStack(0, G.Text(price, 20, G.Ink, semibold: true), G.Text(unit, 11, G.Ink3));
        ((FrameworkElement)priceBlock.Children[0]).HorizontalAlignment = HorizontalAlignment.Right;
        ((FrameworkElement)priceBlock.Children[1]).HorizontalAlignment = HorizontalAlignment.Right;
        var card = G.Raised(new Border { Padding = new Thickness(14, 11, 14, 11), Child = Parts.Cols("auto * auto", radio, texts, priceBlock) }, 12, shadow: false);
        var wrap = new Grid();
        wrap.Children.Add(card);
        if (on) wrap.Children.Add(new Border { CornerRadius = new CornerRadius(12), BorderThickness = new Thickness(1.5), BorderBrush = G.Br(0xf0c15c, 0.85), IsHitTestVisible = false });
        var b = G.Bare(wrap, () => { _um.Plan = plan; _um.Notify(); }, 12);
        b.HorizontalAlignment = HorizontalAlignment.Stretch;
        return b;
    }

    private FrameworkElement Disclosure()
    {
        var chev = G.Icon(_um.ShowPaste ? "" : "", 10, G.Ink2);
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, Children = { chev, G.Text("I have a license", 12.5, G.Ink2) } };
        var s = new StackPanel();
        s.Children.Add(G.Key(head, () => { _um.ShowPaste = !_um.ShowPaste; _toEnd = _um.ShowPaste; _um.Notify(); }, G.KeyKind.Quiet));
        if (_um.ShowPaste)
        {
            _pasteBox = Parts.Field(_um.Paste, "gge1.… or ggm1.…", v => _um.Paste = v, mono: true, size: 12, fg: G.Sage, multiline: true);
            _pasteBox.MinHeight = 44;
            _pasteBox.MaxHeight = 90;
            var well = G.Well(_pasteBox, 10, new Thickness(10));
            well.Margin = new Thickness(0, 10, 0, 0);
            s.Children.Add(well);
            var unlock = G.Key("Unlock", () => { _toEnd = true; _um.Unlock(_um.Paste); }, G.KeyKind.Graphite);
            unlock.HorizontalAlignment = HorizontalAlignment.Left;
            unlock.Margin = new Thickness(0, 10, 0, 0);
            s.Children.Add(unlock);
            if (_um.Error is { } err)
            {
                var w = Parts.Warn(err);
                w.Margin = new Thickness(0, 10, 0, 0);
                s.Children.Add(w);
            }
        }
        return s;
    }

    // MARK: Paying

    private FrameworkElement Paying()
    {
        var line = _um.Plan switch { Plan.Engine => "$5, once", Plan.Monthly => "$20 a month", _ => "$15 a month, billed $180 a year" };
        var title = _um.Plan.IsMembership() ? G.TwoTone("GlassGames ", "Membership", 14) : G.TwoTone("GlassGames ", "Engine", 14);
        var cancel = G.Bare(new Grid { Width = 28, Height = 28, Children = { new Border { CornerRadius = new CornerRadius(14), Background = G.Br(0xffffff, 0.07) }, G.Icon("", 10, G.Ink2) } }, _um.ClosePanel, 14);
        ((FrameworkElement)((Grid)((Button)cancel).Content).Children[1]).HorizontalAlignment = HorizontalAlignment.Center;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(cancel, "Cancel the purchase");
        var l = G.Text(line, 12.5, G.Ink2);
        l.VerticalAlignment = VerticalAlignment.Center;
        title.VerticalAlignment = VerticalAlignment.Center;
        var header = new Grid { Height = 52, Padding = new Thickness(20, 0, 20, 0) };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.ColumnDefinitions.Add(new ColumnDefinition());
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        l.Margin = new Thickness(10, 0, 0, 0);
        header.Children.Add(title);
        Grid.SetColumn(l, 1);
        header.Children.Add(l);
        Grid.SetColumn(cancel, 2);
        header.Children.Add(cancel);

        var g = new Grid();
        g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        g.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1) });
        g.RowDefinitions.Add(new RowDefinition());
        g.Children.Add(header);
        var rule = new Border { Background = G.Br(0xffffff, 0.07) };
        Grid.SetRow(rule, 1);
        g.Children.Add(rule);
        var body = Checkout(_um.Plan, _um.Token);
        Grid.SetRow(body, 2);
        g.Children.Add(body);
        return g;
    }

    private FrameworkElement Checkout(Plan plan, int token)
    {
        var host = new Grid { Background = G.WellFill };
        if (Mode.Snapshot && GgEnv.Get("GG_WEB_PROBE") != "1")
        {
            // A picture loads nothing from the network: a placeholder stands where the page would be.
            var s = new StackPanel { Spacing = 10, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
            var i = G.Icon("", 30, G.Ink3);
            i.HorizontalAlignment = HorizontalAlignment.Center;
            s.Children.Add(i);
            var a = G.Text("glassgames.dev checkout loads here", 13.5, G.Ink2);
            a.FontWeight = FontWeights.Medium;
            a.HorizontalAlignment = HorizontalAlignment.Center;
            s.Children.Add(a);
            var b = G.Text("Stripe Embedded Checkout, inside this panel.", 12, G.Ink3);
            b.HorizontalAlignment = HorizontalAlignment.Center;
            s.Children.Add(b);
            host.Children.Add(s);
            return host;
        }
        if (StoreLink.CheckoutPage(plan.Id()) is not { } page)
        {
            host.Children.Add(G.Text("The checkout page's address isn't valid.", 13, G.Amber));
            return host;
        }
        var wv = new WebView2 { DefaultBackgroundColor = G.C(0x0a0a0c) };
        host.Children.Add(wv);
        DisposeWeb();
        _web = wv;
        _ = StartWebAsync(wv, page, plan, token, _webGen);
        return host;
    }

    private async Task StartWebAsync(WebView2 wv, Uri page, Plan plan, int token, int gen)
    {
        try
        {
            // A runtime that isn't installed says so here, before anything is shown.
            _ = CoreWebView2Environment.GetAvailableBrowserVersionString();
            // Nothing is kept: a user data folder of its own, deleted on close, and an InPrivate controller.
            // The panel may be closed while this is still being made: then what was made is thrown away here.
            var folder = Path.Combine(Path.GetTempPath(), "GlassGames-web-" + Guid.NewGuid().ToString("N"));
            if (gen != _webGen) return;
            _profile = folder;
            s_live = folder;
            var env = await CoreWebView2Environment.CreateWithOptionsAsync(null, folder, new CoreWebView2EnvironmentOptions());
            var options = env.CreateCoreWebView2ControllerOptions();
            options.IsInPrivateModeEnabled = true;
            if (gen != _webGen) { Discard(folder); return; }
            await wv.EnsureCoreWebView2Async(env, options);
            if (gen != _webGen) { try { wv.Close(); } catch (Exception e) when (e is InvalidOperationException or System.Runtime.InteropServices.COMException) { } Discard(folder); return; }
            var core = wv.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            var site = EngineLicense.SiteUrl;
            var done = false;

            // The main frame stays on the site and Stripe's domains; a link out of the page opens in the browser.
            core.NavigationStarting += (_, e) =>
            {
                if (StoreLink.AllowsNavigation(e.Uri, site, mainFrame: true)) { Probe($"main frame allowed {e.Uri}"); return; }
                Probe($"main frame blocked {e.Uri}");
                e.Cancel = true;
                if (e.IsUserInitiated) Opener.Url(e.Uri);
            };
            // A frame the page makes (3-D Secure, a bank) may load any https page.
            core.FrameNavigationStarting += (_, e) =>
            {
                Probe($"subframe {(StoreLink.AllowsNavigation(e.Uri, site, mainFrame: false) ? "allowed" : "blocked")} {e.Uri}");
                if (!StoreLink.AllowsNavigation(e.Uri, site, mainFrame: false)) e.Cancel = true;
            };
            core.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                Probe($"new window refused {e.Uri} (user initiated: {e.IsUserInitiated})");
                if (e.IsUserInitiated) Opener.Url(e.Uri);
            };
            core.DownloadStarting += (_, e) => { Probe("download refused"); e.Cancel = true; e.Handled = true; };
            core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
            // Only the top-level document's message counts (no frame is registered for messages), from the site's origin,
            // with the exact shape.
            core.WebMessageReceived += (sender, e) =>
            {
                if (done || !StoreLink.SameOrigin(core.Source, site)) { Probe("message ignored: not the site's top-level page"); return; }
                if (StoreLink.Completion(e.WebMessageAsJson, e.Source, site, plan.Id()) is not { } c) { Probe($"message refused: {e.WebMessageAsJson}"); return; }
                Probe($"message accepted: {c.SessionId} {c.Plan}");
                done = true;
                _ = _um.CompletedAsync(c, token);
            };
            core.NavigationCompleted += (_, e) =>
            {
                if (e.IsSuccess || e.WebErrorStatus is CoreWebView2WebErrorStatus.OperationCanceled) return;
                _um.CheckoutFailed(e.WebErrorStatus.ToString().ToLowerInvariant(), token);
            };
            core.Navigate(page.AbsoluteUri);
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            var why = e is System.Runtime.InteropServices.COMException or FileNotFoundException
                ? "the Microsoft Edge WebView2 runtime isn't installed" : e.Message.Trim();
            _um.CheckoutFailed(why.Length > 0 ? char.ToLowerInvariant(why[0]) + why[1..] : why, token);
        }
    }

    /// <summary>A snapshot run with GG_WEB_PROBE=1 loads the real page and says on stderr what the guards did (a development check, never in a release's use).</summary>
    private static void Probe(string what)
    {
        if (Mode.Snapshot && GgEnv.Get("GG_WEB_PROBE") == "1") Console.Error.WriteLine("probe: " + what);
    }

    private void DisposeWeb()
    {
        var wv = _web;
        var dir = _profile;
        _web = null;
        _profile = null;
        _webGen++;
        try { wv?.Close(); } catch (Exception e) when (e is InvalidOperationException or System.Runtime.InteropServices.COMException) { }
        if (dir is not null) Discard(dir);
    }

    /// <summary>Deletes a web view's folder once the browser has let go of it (a few tries).</summary>
    private static void Discard(string dir) => _ = Task.Run(async () =>
    {
        for (var i = 0; i < 6; i++)
        {
            await Task.Delay(1500);
            try { Directory.Delete(dir, true); if (s_live == dir) s_live = null; return; } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    });

    /// <summary>Called when the window closes: the web view and its folder go.</summary>
    public void Shutdown() => DisposeWeb();

    // MARK: Billing

    /// <summary>Stripe's billing portal (cancel, switch monthly or annual, update the card) in the same panel; closing it refreshes the license.</summary>
    private FrameworkElement Billing()
    {
        var title = G.TwoTone("GlassGames ", _um.Member is not null || _um.Ended is not null ? "Membership" : "Engine", 14);
        title.VerticalAlignment = VerticalAlignment.Center;
        var close = G.Bare(new Grid { Width = 28, Height = 28, Children = { new Border { CornerRadius = new CornerRadius(14), Background = G.Br(0xffffff, 0.07) }, G.Icon("", 10, G.Ink2) } }, _um.ClosePanel, 14);
        ((FrameworkElement)((Grid)((Button)close).Content).Children[1]).HorizontalAlignment = HorizontalAlignment.Center;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(close, "Close billing");
        var l = G.Text("Billing", 12.5, G.Ink2);
        l.VerticalAlignment = VerticalAlignment.Center;
        l.Margin = new Thickness(10, 0, 0, 0);
        var header = new Grid { Height = 52, Padding = new Thickness(20, 0, 20, 0) };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.ColumnDefinitions.Add(new ColumnDefinition());
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.Children.Add(title);
        Grid.SetColumn(l, 1);
        header.Children.Add(l);
        Grid.SetColumn(close, 2);
        header.Children.Add(close);

        var g = new Grid();
        g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        g.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1) });
        g.RowDefinitions.Add(new RowDefinition());
        g.Children.Add(header);
        var rule = new Border { Background = G.Br(0xffffff, 0.07) };
        Grid.SetRow(rule, 1);
        g.Children.Add(rule);
        var host = new Grid { Background = G.WellFill };
        if (_um.Portal is { } url && BillingLink.IsPortalUrl(url) && !Mode.Snapshot)
        {
            var wv = new WebView2 { DefaultBackgroundColor = G.C(0x0a0a0c) };
            host.Children.Add(wv);
            DisposeWeb();
            _web = wv;
            _ = StartPortalAsync(wv, url, _webGen);
        }
        else host.Children.Add(G.Text("No billing page.", 13, G.Amber));
        Grid.SetRow(host, 2);
        g.Children.Add(host);
        return g;
    }

    private async Task StartPortalAsync(WebView2 wv, string url, int gen)
    {
        try
        {
            _ = CoreWebView2Environment.GetAvailableBrowserVersionString();
            var folder = Path.Combine(Path.GetTempPath(), "GlassGames-web-" + Guid.NewGuid().ToString("N"));
            if (gen != _webGen) return;
            _profile = folder;
            s_live = folder;
            var env = await CoreWebView2Environment.CreateWithOptionsAsync(null, folder, new CoreWebView2EnvironmentOptions());
            var options = env.CreateCoreWebView2ControllerOptions();
            options.IsInPrivateModeEnabled = true;
            if (gen != _webGen) { Discard(folder); return; }
            await wv.EnsureCoreWebView2Async(env, options);
            if (gen != _webGen) { try { wv.Close(); } catch (Exception e) when (e is InvalidOperationException or System.Runtime.InteropServices.COMException) { } Discard(folder); return; }
            var core = wv.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            var site = EngineLicense.SiteUrl;
            // Stripe's "Return" goes to the site: that is the cue to close. Everything else stays on Stripe's domains (the
            // purchase panel's rule); the site's own pages are not loaded here.
            core.NavigationStarting += (_, e) =>
            {
                if (BillingLink.IsReturn(e.Uri, site)) { e.Cancel = true; _um.ClosePanel(); return; }
                if (StoreLink.AllowsNavigation(e.Uri, site, mainFrame: true) && !StoreLink.SameOrigin(e.Uri, site)) return;
                e.Cancel = true;
                if (e.IsUserInitiated) Opener.Url(e.Uri);
            };
            core.FrameNavigationStarting += (_, e) => { if (!StoreLink.AllowsNavigation(e.Uri, site, mainFrame: false)) e.Cancel = true; };
            core.NewWindowRequested += (_, e) => { e.Handled = true; if (e.IsUserInitiated) Opener.Url(e.Uri); };
            core.DownloadStarting += (_, e) => { e.Cancel = true; e.Handled = true; };
            core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
            core.Navigate(url);
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            _um.BillingFailed(e is System.Runtime.InteropServices.COMException or FileNotFoundException ? "the Microsoft Edge WebView2 runtime isn't installed" : e.Message.Trim());
        }
    }

    // MARK: Finishing

    private FrameworkElement Finishing()
    {
        var s = new StackPanel { Spacing = 14, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        if (_um.Error is null)
        {
            s.Children.Add(new ProgressRing { Width = 28, Height = 28, IsActive = true, Foreground = G.Ink2 });
            var a = G.Text("Finishing…", 15, G.Ink);
            a.FontWeight = FontWeights.Medium;
            a.HorizontalAlignment = HorizontalAlignment.Center;
            s.Children.Add(a);
            var b = G.Text("Your payment went through. Getting your key.", 12.5, G.Ink2);
            b.HorizontalAlignment = HorizontalAlignment.Center;
            s.Children.Add(b);
        }
        else
        {
            var i = G.Icon("", 30, G.Sage);
            i.HorizontalAlignment = HorizontalAlignment.Center;
            s.Children.Add(i);
            var e = ErrorLine();
            e.MaxWidth = 420;
            s.Children.Add(e);
            var close = G.Key("Close", _um.ClosePanel, G.KeyKind.Graphite);
            close.HorizontalAlignment = HorizontalAlignment.Center;
            close.Margin = new Thickness(0, 4, 0, 0);
            s.Children.Add(close);
        }
        return s;
    }
}
