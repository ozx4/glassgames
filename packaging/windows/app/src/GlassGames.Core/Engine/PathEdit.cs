using Microsoft.Win32;

namespace GlassGames.Engine;

/// <summary>PATH text edits (pure) and the Windows PATH as a new program would get it (the registry's, not the one this process started with).</summary>
public static class PathEdit
{
    /// <summary>Whether <paramref name="dir"/> is one of the semicolon-separated entries (case-insensitive, trailing slash ignored).</summary>
    public static bool Has(string path, string dir) =>
        path.Split(';', StringSplitOptions.RemoveEmptyEntries).Any(p => Same(p, dir));

    private static bool Same(string a, string b) =>
        string.Equals(a.Trim().TrimEnd('\\', '/'), b.Trim().TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase);

    /// <summary>The path with <paramref name="dir"/> added at the end, once; null when it is there already.</summary>
    public static string? With(string path, string dir) =>
        Has(path, dir) ? null : (path.Length == 0 || path.EndsWith(';') ? path : path + ";") + dir;

    /// <summary>
    /// The PATH a child gets: the person's own first (their git, their tools), then ggd's folder and its own git and GitHub CLI at the end, so
    /// nothing in ggd's folder can stand in for a program the person installed, and ggd's git and gh are still reachable.
    /// </summary>
    public static string ForChild(string path, string binDir)
    {
        var last = new List<string> { binDir, Path.Combine(binDir, "git", "cmd"), Path.Combine(binDir, "gh", "bin") };
        var rest = path.Split(';', StringSplitOptions.RemoveEmptyEntries).Where(p => !last.Any(f => Same(f, p)));
        return string.Join(';', rest.Concat(last));
    }
}

public static class WinPath
{
    /// <summary>
    /// Machine and user PATH from the registry, then this process's: a program installed while the app runs (Tailscale,
    /// Docker) is found without restarting it. Off Windows, this process's PATH.
    /// </summary>
    public static string Current()
    {
        var proc = Environment.GetEnvironmentVariable("PATH") ?? "";
        if (!OperatingSystem.IsWindows()) return proc;
        var parts = new List<string>();
        foreach (var (root, sub) in new[] { (Registry.LocalMachine, @"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"), (Registry.CurrentUser, "Environment") })
        {
            try
            {
                using var k = root.OpenSubKey(sub);
                if (k?.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames) is string s) parts.Add(Environment.ExpandEnvironmentVariables(s));
            }
            catch (Exception e) when (e is System.Security.SecurityException or UnauthorizedAccessException or IOException) { }
        }
        parts.Add(proc);
        return string.Join(';', parts.SelectMany(p => p.Split(';', StringSplitOptions.RemoveEmptyEntries)).Distinct(StringComparer.OrdinalIgnoreCase));
    }

    private const uint WM_SETTINGCHANGE = 0x001A, SMTO_ABORTIFHUNG = 0x0002;

    /// <summary>Tells running programs (Explorer, new terminals) that the environment changed.</summary>
    private static void Broadcast() =>
        SendMessageTimeout((IntPtr)0xffff, WM_SETTINGCHANGE, UIntPtr.Zero, "Environment", SMTO_ABORTIFHUNG, 2000, out _);

    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);

    /// <summary>Adds a folder to the user's PATH (HKCU\Environment), once. Returns whether it changed anything.</summary>
    public static bool AddToUserPath(string dir)
    {
        if (!OperatingSystem.IsWindows()) return false;
        using var k = Registry.CurrentUser.CreateSubKey("Environment", writable: true);
        var old = k.GetValue("Path", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string ?? "";
        if (PathEdit.With(old, dir) is not { } next) return false;
        // A missing value is made as the system makes it, REG_EXPAND_SZ (the existing value keeps its own kind).
        var kind = old.Length > 0 && k.GetValueKind("Path") is RegistryValueKind.String ? RegistryValueKind.String : RegistryValueKind.ExpandString;
        k.SetValue("Path", next, kind);
        Broadcast();
        return true;
    }
}
