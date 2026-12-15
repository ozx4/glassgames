using GlassGames.Engine;
using GlassGames.Shell;
using GlassGames.ViewModels;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;

namespace GlassGames.App;

/// <summary>GlassGames Studio Manager for Windows: the setup window, and once setup is complete, the Manage studio window as the app's home.</summary>
public partial class App : Application
{
    public static SnapshotSpec? Snapshot { get; } = SnapshotSpec.FromEnvironment(GgEnv.Get);
    public static AppSettings Settings { get; } = Mode.Fake ? AppSettings.Memory() : new AppSettings(AppSettings.DefaultFile);
    public static SetupModel Setup { get; } = new(Settings);
    public static ManageModel Manage { get; } = new();
    public static UpgradeModel Upgrade { get; } = new(Settings);
    /// <summary>ggd verifies the MSI and starts the installer; this app only quits so it can replace its files.</summary>
    public static GlassGames.Updates.UpdateModel Updates { get; } = new(new GlassGames.Updates.UpdateEngine(), () => Environment.Exit(0));

    private readonly string? _link;
    private MainWindow? _window;

    public App(string? link = null)
    {
        _link = link;
        InitializeComponent();
        UnhandledException += (_, e) =>
        {
            // A snapshot run says why it failed; an ordinary one carries on where it can.
            Console.Error.WriteLine($"unhandled: {e.Exception}");
            if (Mode.Snapshot) { e.Handled = true; Environment.Exit(3); }
        };
    }

    /// <summary>
    /// The stock control styles, merged once the app has started and before any window or control exists. In App.xaml they
    /// threw E_UNEXPECTED during InitializeComponent on Windows 10 (the build PC, 19045), and without them text boxes, dropdowns,
    /// switches and checkboxes are square and unstyled and progress rings and bars crash. A failure is said on stderr, and a
    /// snapshot run stops on it, so a picture can never silently lack the styles.
    /// </summary>
    private bool LoadStockStyles()
    {
        try { Resources.MergedDictionaries.Add(new Microsoft.UI.Xaml.Controls.XamlControlsResources()); return true; }
        catch (Exception e) when (e is System.Runtime.InteropServices.COMException or InvalidOperationException)
        {
            Console.Error.WriteLine($"stock control styles failed to load: 0x{e.HResult:X8} {e.Message}");
            return false;
        }
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        if (!LoadStockStyles() && Mode.Snapshot) { Environment.ExitCode = 4; Exit(); return; }
        var queue = DispatcherQueue.GetForCurrentThread();
        Ui.Post = a => { if (queue.HasThreadAccess) a(); else queue.TryEnqueue(() => a()); };
        _window = new MainWindow();
        _window.Activate();
        if (!Mode.Snapshot)
        {
            if (Environment.ProcessPath is { } exe) Protocol.Register(exe);
            SingleInstance.Listen(m => queue.TryEnqueue(() => _window?.Receive(m)), why => queue.TryEnqueue(() => _window?.LinkChannelFailed(why)));
            if (_link is not null) _window.Receive(_link);
        }
    }
}
