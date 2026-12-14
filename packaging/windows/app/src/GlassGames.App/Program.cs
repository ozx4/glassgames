using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;

namespace GlassGames.App;

/// <summary>
/// The entry point, written out so a second launch can hand its glassgames:// link to the first and quit (the generated one
/// would start a second window). A snapshot run never joins or replaces the person's own window.
/// </summary>
public static class Program
{
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern int MessageBoxW(IntPtr hWnd, string text, string caption, uint type);

    [STAThread]
    private static int Main(string[] args)
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();
        var link = args.FirstOrDefault(a => a.StartsWith("glassgames://", StringComparison.Ordinal));
        if (!GlassGames.ViewModels.Mode.Snapshot)
        {
            var role = SingleInstance.Become(link, LinkLog.Write);
            LinkLog.Write($"launch: {role}{(link is null ? "" : " (with a link)")}");
            if (role == SingleInstance.Role.Refused)
            {
                // The pipe isn't GlassGames's own: nothing was sent to it. Say so (a development run only writes the log).
                if (GlassGames.GgEnv.NonEmpty("GG_LINK_LOG") is null)
                    MessageBoxW(IntPtr.Zero, "GlassGames couldn't pass your link to the window that is already open, because the channel to it isn't GlassGames's own. Nothing was sent. Close the other program using it, or paste your license under \"I have a license\".", "GlassGames", 0x10);
                return 2;
            }
            if (role == SingleInstance.Role.HandedOff) return 0;
        }
        Application.Start(callback =>
        {
            SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            var app = new App(link);
            GC.KeepAlive(app);
        });
        return Environment.ExitCode;
    }
}
