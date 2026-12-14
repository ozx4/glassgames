using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;

namespace GlassGames.App;

/// <summary>
/// The entry point, written out so a second launch can hand its glassgames:// link to the first and quit (the generated one
/// would start a second window). A snapshot run never joins or replaces the person's own window.
/// </summary>
public static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();
        var link = args.FirstOrDefault(a => a.StartsWith("glassgames://", StringComparison.Ordinal));
        if (!GlassGames.ViewModels.Mode.Snapshot && !SingleInstance.TryBecomePrimary(link)) return 0;
        Application.Start(callback =>
        {
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            var app = new App(link);
            GC.KeepAlive(app);
        });
        return Environment.ExitCode;
    }
}
