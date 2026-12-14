using System.Diagnostics;

namespace GlassGames.Engine;

/// <summary>Opens a link in the default browser, a program, or a terminal window. Tests replace the actions.</summary>
public static class Opener
{
    /// <summary>Only https links: a purchase page's link out is never a file, an app link or plain http, and has no userinfo.</summary>
    public static bool Openable(string u) => Uri.TryCreate(u, UriKind.Absolute, out var uri) && uri.Scheme == "https" && uri.UserInfo.Length == 0;

    public static Action<string> Url { get; set; } = u =>
    {
        if (!Openable(u)) return;
        var uri = new Uri(u);
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); } catch (System.ComponentModel.Win32Exception) { }
    };

    public static void Start(string exe)
    {
        if (!File.Exists(exe)) return;
        try { Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true }); } catch (System.ComponentModel.Win32Exception) { }
    }

    /// <summary>
    /// What the new PowerShell window runs. It is a constant: the title, the PATH and the command (program and arguments) arrive
    /// in environment variables, so no value is ever made into PowerShell code.
    /// </summary>
    public const string TerminalScript =
        "$Host.UI.RawUI.WindowTitle = $env:GG_TERM_TITLE; $env:Path = $env:GG_TERM_PATH; " +
        "$a = $env:GG_TERM_ARGV -split [char]31; & $a[0] @($a | Select-Object -Skip 1)";

    public static string PowerShellExe => Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");

    /// <summary>The start info of the terminal window: PowerShell by its absolute path, the constant script, the values in the environment.</summary>
    public static ProcessStartInfo TerminalStart(IReadOnlyList<string> argv, string title)
    {
        var psi = new ProcessStartInfo(PowerShellExe) { UseShellExecute = false, CreateNoWindow = false, WorkingDirectory = GgEnv.Home };
        psi.ArgumentList.Add("-NoExit");
        psi.ArgumentList.Add("-NoLogo");
        psi.ArgumentList.Add("-NoProfile");
        psi.ArgumentList.Add("-EncodedCommand");
        psi.ArgumentList.Add(Convert.ToBase64String(System.Text.Encoding.Unicode.GetBytes(TerminalScript)));
        psi.Environment["GG_TERM_TITLE"] = title;
        psi.Environment["GG_TERM_PATH"] = PathEdit.ForChild(WinPath.Current(), Installer.BinDir);
        psi.Environment["GG_TERM_ARGV"] = string.Join('\u001f', argv);
        return psi;
    }

    /// <summary>A command in a new PowerShell window that stays open, with ggd and its git on its PATH.</summary>
    public static Action<IReadOnlyList<string>, string> Terminal { get; set; } = (argv, title) =>
    {
        try { Process.Start(TerminalStart(argv, title)); } catch (System.ComponentModel.Win32Exception) { }
    };
}
