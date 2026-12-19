using GlassGames.Engine;
using GlassGames.Shell;
using GlassGames.ViewModels;
using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Graphics;

namespace GlassGames.App;

/// <summary>
/// The one window: nothing until the first look at setup is done, then the Manage studio at home or the setup flow. The
/// purchase panel and the key card live inside Manage, so the window never changes for a purchase. The views are drawn again from
/// their models when those change (a short wait folds a burst into one); the purchase panel lives outside that, so its web page
/// is never rebuilt.
/// </summary>
internal sealed class MainWindow : Window
{
    private readonly SetupModel _setup = App.Setup;
    private readonly ManageModel _manage = App.Manage;
    private readonly UpgradeModel _upgrade = App.Upgrade;
    private readonly GlassGames.Updates.UpdateModel _updates = App.Updates;
    private readonly Grid _root = new();
    private readonly Grid _host = new();
    private readonly PurchaseHost _purchase;
    private readonly EngineFoot _foot;
    private readonly ManageView _manageView;
    private readonly SetupView _setupView;
    private readonly DispatcherQueueTimer _redraw;
    private readonly IntPtr _hwnd;
    private bool _wasHome;
    private bool _sized;
    private int _surface;
    private int _saved;

    public MainWindow()
    {
        Title = "GlassGames";
        if (Path.Combine(AppContext.BaseDirectory, "Assets", "GlassGames.ico") is var icon && File.Exists(icon)) AppWindow.SetIcon(icon);
        _hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
        _purchase = new PurchaseHost(_upgrade);
        _foot = new EngineFoot(_upgrade);
        _manageView = new ManageView(_manage, _setup, _upgrade, _foot, _updates);
        _setupView = new SetupView(_setup);
        _foot.OpenEngine = () => _manageView.Select(Section.Engine);

        ExtendsContentIntoTitleBar = true;
        var drag = new Border { Height = 32, VerticalAlignment = VerticalAlignment.Top, Background = G.Clear };
        _root.Children.Add(Parts.Ground());
        _root.Children.Add(_host);
        _purchase.Element.Margin = new Thickness(217, 32, 0, 0);
        _root.Children.Add(_purchase.Element);
        var overlay = new Grid { IsHitTestVisible = false };
        _root.Children.Add(overlay);
        EngineFoot.Overlay = overlay;
        _root.Children.Add(drag);
        _root.RequestedTheme = ElementTheme.Dark;
        Content = _root;
        SetTitleBar(drag);

        var bar = AppWindow.TitleBar;
        bar.ButtonBackgroundColor = Colors.Transparent;
        bar.ButtonInactiveBackgroundColor = Colors.Transparent;
        bar.ButtonForegroundColor = G.C(0xa3a2ac);
        bar.ButtonInactiveForegroundColor = G.C(0x74737d);
        bar.ButtonHoverBackgroundColor = G.C(0xffffff, 0.08);
        bar.ButtonHoverForegroundColor = G.C(0xe6e5ea);
        bar.ButtonPressedBackgroundColor = G.C(0xffffff, 0.14);

        MinimumSize.Apply(_hwnd, _root);
        AppWindow.Closing += (_, _) => _purchase.Shutdown();

        _redraw = DispatcherQueue.GetForCurrentThread().CreateTimer();
        _redraw.Interval = TimeSpan.FromMilliseconds(30);
        _redraw.IsRepeating = false;
        _redraw.Tick += (_, _) => Render();
        _setup.Changed += Schedule;
        _setup.Edited += () => _setupView.Live();
        _manage.Changed += Schedule;
        _updates.Changed += Schedule;
        _upgrade.Changed += () => { _purchase.Update(); Schedule(); };
        _setup.ChooseFolder = ChooseFolderAsync;
        _manage.ChooseFile = ChooseFileAsync;
        _manage.OpenLink = u => _ = Windows.System.Launcher.LaunchUriAsync(new Uri(u));

        // Coming forward checks the saved licenses again, renews a membership near its end, and asks about a purchase still waiting on its key.
        Activated += (_, e) =>
        {
            if (e.WindowActivationState != WindowActivationState.Deactivated) _ = _upgrade.SyncAsync();
        };
        _root.Loaded += async (_, _) => await StartAsync();
    }

    private void Schedule()
    {
        if (!_redraw.IsRunning) _redraw.Start();
    }

    private async Task StartAsync()
    {
        if (Mode.Fake) Demo.Seed(_setup);
        else await _setup.LaunchAsync();
        _setup.Launching = false;
        Render();
        _purchase.Update();
        if (Mode.Fake && !Mode.Snapshot || Mode.Snapshot) await _setup.ArriveAsync();
        else await _setup.ArriveAsync();
        if (!Mode.Fake) _ = _upgrade.MaintainAsync(CancellationToken.None);
        if (Mode.Fake) _updates.Seed(GgEnv.NonEmpty("GG_UPDATE")); else _ = MaintainUpdatesAsync();
        if (App.Snapshot is { } spec) await TakeAsync(spec);
    }

    /// <summary>At launch and every six hours: look (ggd keeps it to once a day, and none when the setting is off), and install by itself only when the person asked and nobody is connected.</summary>
    private async Task MaintainUpdatesAsync()
    {
        await _updates.LoadSettingsAsync();
        while (true)
        {
            await _updates.LookAsync(false);
            if (_updates.State == GlassGames.Updates.UpdateState.Available && _updates.Settings is { AutoCheck: true, AutoInstall: true })
                await _updates.UpdateAsync(CantSelfUpdate(), auto: true);
            await Task.Delay(TimeSpan.FromHours(6));
        }
    }

    private static string? CantSelfUpdate() => GlassGames.Updates.UpdateInstaller.CantSelfUpdate(Environment.ProcessPath ?? "", Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData));

    private async Task TakeAsync(SnapshotSpec spec)
    {
        await Task.Delay(TimeSpan.FromSeconds(spec.Delay));
        Render();
        await Task.Delay(300);
        await Snapshot.CaptureAsync(_root, spec);
    }

    /// <summary>A glassgames:// link, or a request to come forward, from another launch.</summary>
    public void Receive(string message)
    {
        LinkLog.Write(message == "activate" ? "received: activate" : "received: a link");
        if (message != "activate")
        {
            _upgrade.Handle(message);
            LinkLog.Write($"link handled: engine={_upgrade.Engine is not null} member={_upgrade.Member is not null}");
        }
        Activate();
        Bring();
    }

    /// <summary>The link channel couldn't be made (something else has its name): said plainly, once, and never retried in a loop.</summary>
    public void LinkChannelFailed(string why)
    {
        LinkLog.Write($"link channel failed: {why}");
        if (GgEnv.NonEmpty("GG_LINK_LOG") is not null) return;
        async void Say()
        {
            var d = new ContentDialog
            {
                XamlRoot = _root.XamlRoot, Title = "Links from your browser can't reach this window",
                Content = "Another program has the channel GlassGames uses to receive them, so GlassGames did not use it. Buying and unlocking still work here: paste your license under \"I have a license\" if a link doesn't open it.",
                CloseButtonText = "OK", RequestedTheme = ElementTheme.Dark,
            };
            await d.ShowAsync();
        }
        if (_root.XamlRoot is not null) Say(); else _root.Loaded += (_, _) => Say();
    }

    private void Bring()
    {
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } p) p.Restore();
        AppWindow.Show();
        SetForegroundWindow(_hwnd);
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);

    private async Task<string?> ChooseFileAsync(string message)
    {
        var picker = new Windows.Storage.Pickers.FileOpenPicker { SuggestedStartLocation = Windows.Storage.Pickers.PickerLocationId.DocumentsLibrary, CommitButtonText = "Choose" };
        picker.FileTypeFilter.Add("*");
        WinRT.Interop.InitializeWithWindow.Initialize(picker, _hwnd);
        return (await picker.PickSingleFileAsync())?.Path;
    }

    private async Task<string?> ChooseFolderAsync(string message, string start)
    {
        var picker = new Windows.Storage.Pickers.FolderPicker { SuggestedStartLocation = Windows.Storage.Pickers.PickerLocationId.DocumentsLibrary, CommitButtonText = "Choose" };
        picker.FileTypeFilter.Add("*");
        WinRT.Interop.InitializeWithWindow.Initialize(picker, _hwnd);
        return (await picker.PickSingleFolderAsync())?.Path;
    }

    // MARK: Drawing

    private void Render()
    {
        if (_upgrade.Surface != _surface)
        {
            _surface = _upgrade.Surface;
            Activate();
            Bring();
        }
        var home = _setup.Home && !_setup.Launching;
        // A license was newly saved (a purchase, the unlock link, a pasted key): the Engine tab, where the install has started by itself.
        if (_upgrade.Saved != _saved && home) { _saved = _upgrade.Saved; _manage.Section = Section.Engine; }
        Title = home ? (_setup.A.Side == Setup.Side.Join ? "Your studio" : "Manage studio") : "GlassGames";
        if (home != _wasHome || !_sized) Size(home);
        _purchase.Element.Visibility = home ? _purchase.Element.Visibility : Visibility.Collapsed;
        if (home && !_wasHome) _manageView.Enter();
        _wasHome = home;
        _host.Children.Clear();
        if (_setup.Launching) return;
        _host.Children.Add(home ? _manageView.Build(_root.XamlRoot) : _setupView.Build());
        if (home) _purchase.Update();
    }

    private void Size(bool home)
    {
        _sized = true;
        var spec = App.Snapshot;
        var (w, h) = spec is { Width: { } sw, Height: { } sh } ? (sw, sh) : home ? (WindowSize.ManageWidth, WindowSize.ManageHeight) : (WindowSize.SetupWidth, WindowSize.SetupHeight);
        // The title bar is part of the content here (as the Mac's hidden one), so the client is that much shorter.
        var bar = AppWindow.TitleBar.ExtendsContentIntoTitleBar ? AppWindow.TitleBar.Height : 0;
        AppWindow.ResizeClient(new SizeInt32((int)Math.Round(w * Dpi()), (int)Math.Round(h * Dpi()) - bar));
        if (!Mode.Snapshot) CenterOnScreen();
    }

    private double Dpi() => GetDpiForWindow(_hwnd) / 96.0;

    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr hwnd);

    private void CenterOnScreen()
    {
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        var s = AppWindow.Size;
        AppWindow.Move(new PointInt32(area.X + Math.Max(0, (area.Width - s.Width) / 2), area.Y + Math.Max(0, (area.Height - s.Height) / 2)));
    }
}
