using System.Diagnostics;

namespace GlassGames.Engine;

/// <summary>Opens a link in the default browser, a program, or a terminal window. Tests replace the actions.</summary>
public static class Opener
{
    public static Action<string> Url { get; set; } = u =>
    {
        // Only web links: a purchase page's link out is never a file or an app link.
        if (!Uri.TryCreate(u, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); } catch (System.ComponentModel.Win32Exception) { }
    };

    public static void Start(string exe)
    {
        if (!File.Exists(exe)) return;
        try { Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true }); } catch (System.ComponentModel.Win32Exception) { }
    }

    /// <summary>A command in a new PowerShell window that stays open, with ggd and its git on its PATH.</summary>
    public static Action<IReadOnlyList<string>, string> Terminal { get; set; } = (argv, title) =>
    {
        static string Q(string s) => "'" + s.Replace("'", "''") + "'";
        var cmd = $"$Host.UI.RawUI.WindowTitle = {Q(title)}; $env:Path = {Q(PathEdit.ForChild(WinPath.Current(), Installer.BinDir))}; & {string.Join(' ', argv.Select(Q))}";
        var psi = new ProcessStartInfo("powershell.exe") { UseShellExecute = true, WorkingDirectory = GgEnv.Home };
        psi.ArgumentList.Add("-NoExit");
        psi.ArgumentList.Add("-NoLogo");
        psi.ArgumentList.Add("-Command");
        psi.ArgumentList.Add(cmd);
        try { Process.Start(psi); } catch (System.ComponentModel.Win32Exception) { }
    };
}
