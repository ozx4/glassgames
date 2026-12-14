namespace GlassGames.Engine;

/// <summary>Puts ggd where the install script and the MSI do (%LOCALAPPDATA%\Programs\ggd, packaging/install.ps1), never with administrator rights.</summary>
public static class Installer
{
    /// <summary>The folder ggd.exe lives in. GG_PREFIX names another for a test.</summary>
    public static string BinDir => GgEnv.NonEmpty("GG_PREFIX") ??
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "ggd");

    public static string Installed => Path.Combine(BinDir, "ggd.exe");

    /// <summary>The ggd this app carries (ggd.exe beside the app); GG_GGD names another for a test.</summary>
    public static string? Bundled
    {
        get
        {
            if (GgEnv.NonEmpty("GG_GGD") is { } p) return p;
            var beside = Path.Combine(AppContext.BaseDirectory, "ggd.exe");
            return File.Exists(beside) ? beside : null;
        }
    }

    public static bool SamePath(string a, string b) =>
        string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);

    public static async Task<string?> BundledVersionAsync() =>
        Bundled is { } b && File.Exists(b) ? Named(await Runner.RunAsync(b, ["--version"])) : null;

    /// <summary>Copies ggd in beside the old one and swaps it in, so a running ggd is never half-written.</summary>
    public static void Install()
    {
        var src = Bundled ?? throw new GgdException("This copy of GlassGames carries no ggd to install.");
        if (SamePath(src, Installed)) return;
        Directory.CreateDirectory(BinDir);
        var tmp = Path.Combine(BinDir, $".ggd.{Guid.NewGuid():N}.installing.exe");
        try
        {
            File.Copy(src, tmp, overwrite: false);
            File.Move(tmp, Installed, overwrite: true);
        }
        catch
        {
            try { File.Delete(tmp); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            throw;
        }
    }

    public static bool OnPath => PathEdit.Has(WinPath.Current(), BinDir);

    /// <summary>Adds ggd's folder to the user's PATH, once (new terminals see it).</summary>
    public static void AddToPath() => WinPath.AddToUserPath(BinDir);

    /// <summary><c>ggd --version</c> prints the number alone: shown as "ggd 0.1.0".</summary>
    public static string? Named(RunResult r)
    {
        var v = r.Out.Trim();
        if (r.Code != 0 || v.Length == 0) return null;
        return v.StartsWith("ggd", StringComparison.Ordinal) ? v : $"ggd {v}";
    }
}
