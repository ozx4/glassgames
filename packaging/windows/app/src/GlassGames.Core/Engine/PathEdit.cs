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

    /// <summary>The PATH a child gets: ggd's folder and its own git first, then the rest.</summary>
    public static string ForChild(string path, string binDir)
    {
        var first = new List<string> { binDir, Path.Combine(binDir, "git", "cmd") };
        var rest = path.Split(';', StringSplitOptions.RemoveEmptyEntries).Where(p => !first.Any(f => Same(f, p)));
        return string.Join(';', first.Concat(rest));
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

    /// <summary>Adds a folder to the user's PATH (HKCU\Environment), once. Returns whether it changed anything.</summary>
    public static bool AddToUserPath(string dir)
    {
        if (!OperatingSystem.IsWindows()) return false;
        using var k = Registry.CurrentUser.CreateSubKey("Environment", writable: true);
        var old = k.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames) as string ?? "";
        if (PathEdit.With(old, dir) is not { } next) return false;
        k.SetValue("Path", next, k.GetValueKind("Path") is RegistryValueKind.String ? RegistryValueKind.String : RegistryValueKind.ExpandString);
        return true;
    }
}
