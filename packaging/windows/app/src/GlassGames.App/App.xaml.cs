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
    public static GlassGames.Updates.UpdateModel Updates { get; } = new(new GlassGames.Updates.UpdateEngine(), StartInstaller);

    /// <summary>Runs the verified MSI as a quiet per-user major upgrade (no UAC), then reopens this app, and gets out of its way.</summary>
    private static bool StartInstaller(string msi)
    {
        var sys = Environment.SystemDirectory;
        var line = GlassGames.Updates.UpdateInstaller.UpgradeLine(Path.Combine(sys, "cmd.exe"), Path.Combine(sys, "msiexec.exe"), msi, Environment.ProcessPath ?? "", Installer.Bundled ?? Installer.Installed);
        if (line is null) return false;
        try
        {
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(line.Value.File, line.Value.Arguments) { UseShellExecute = false, CreateNoWindow = true });
        }
        catch (System.ComponentModel.Win32Exception) { return false; }
        Environment.Exit(0);
        return true;
    }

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

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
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
