namespace GlassGames.Engine;

/// <summary>The programs GlassGames works with, found the way a terminal would find them.</summary>
public sealed record Tool(string Id, string Name, Tool.Needs Need, string Does, bool Found, string? Get)
{
    public enum Needs { Required, Host, Optional }

    public string NeedText => Need switch { Needs.Required => "Needed", Needs.Host => "To host", _ => "Optional" };
}

public static class Tools
{
    /// <summary>The program on the PATH (with .exe, .cmd or .bat), else at one of <paramref name="also"/> (full paths).</summary>
    public static string? Which(string name, string pathText, IEnumerable<string>? also = null, Func<string, bool>? exists = null)
    {
        exists ??= File.Exists;
        // Only drive-rooted entries: a relative one would find a program in whatever folder the app happens to be in.
        foreach (var d in pathText.Split(';', StringSplitOptions.RemoveEmptyEntries).Select(x => x.Trim().Trim('"'))
        .Where(x => x.Length > 2 && char.IsAsciiLetter(x[0]) && x[1] == ':' && x[2] == '\\'))
            foreach (var ext in new[] { ".exe", ".cmd", ".bat" })
            {
                var p = Path.Combine(d, name + ext);
                if (exists(p)) return p;
            }
        return also?.FirstOrDefault(exists);
    }

    private static string Pf(string rest) => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), rest);

    private static string Local(string rest) => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), rest);

    public static string? Git(string path, Func<string, bool>? exists = null) =>
        Which("git", path, [Path.Combine(Installer.BinDir, "git", "cmd", "git.exe"), Pf(@"Git\cmd\git.exe")], exists);

    public static string? Tailscale(string path, Func<string, bool>? exists = null) =>
        Which("tailscale", path, [Pf(@"Tailscale\tailscale.exe")], exists);

    public static string? Docker(string path, Func<string, bool>? exists = null) =>
        Which("docker", path, [Pf(@"Docker\Docker\resources\bin\docker.exe")], exists);

    /// <summary>
    /// The GitHub CLI. The installer carries it (gh\bin\gh.exe beside ggd.exe, pinned in packaging/windows/build-msi.sh), so that copy
    /// comes first, as it does for ggd (src/save.ts ghBin); a gh the person has is the fallback, so a damaged install still works.
    /// </summary>
    public static string? Gh(string path, Func<string, bool>? exists = null)
    {
        exists ??= File.Exists;
        var bundled = Path.Combine(Installer.BinDir, "gh", "bin", "gh.exe");
        return exists(bundled) ? bundled : Which("gh", path, [Pf(@"GitHub CLI\gh.exe")], exists);
    }

    public static string? Claude(string path, Func<string, bool>? exists = null) =>
        Which("claude", path, [Path.Combine(GgEnv.Home, @".claude\local\claude.exe"), Path.Combine(GgEnv.Home, @".local\bin\claude.exe"), Local(@"Programs\claude\claude.exe")], exists);

    public static bool ClaudeInstalled => Claude(WinPath.Current()) is not null;

    public static IReadOnlyList<Tool> Look(Setup.Side? side, string? path = null, Func<string, bool>? exists = null)
    {
        path ??= WinPath.Current();
        var tools = new List<Tool>
        {
            new("git", "Git", Tool.Needs.Required, "reads and clones the game's repo", Git(path, exists) is not null, "https://git-scm.com/download/win"),
            new("tailscale", "Tailscale", Tool.Needs.Required, "your team's private network", Tailscale(path, exists) is not null, "https://tailscale.com/download/windows"),
            new("docker", "Docker", Tool.Needs.Host, "runs the shared studio", Docker(path, exists) is not null, "https://www.docker.com/products/docker-desktop/"),
            new("claude", "Claude Code", Tool.Needs.Optional, "the agent beside the studio", Claude(path, exists) is not null, "https://claude.com/product/claude-code"),
        };
        // The GitHub CLI isn't in this list: it comes with GlassGames (Gh above), so there is nothing for the person to get.
        return side == Setup.Side.Join ? tools.Where(t => t.Need != Tool.Needs.Host).ToList() : tools;
    }
}

/// <summary>Docker for a host's studio: started when it's installed but not running, so setup doesn't stop at "Docker isn't running" (Docker Desktop).</summary>
public static class DockerEngine
{
    public static string? Cli => Tools.Docker(WinPath.Current());

    public static async Task<bool> RunningAsync() =>
        Cli is { } d && (await Runner.RunAsync(d, ["info", "--format", "{{.ServerVersion}}"], timeout: TimeSpan.FromSeconds(20))).Code == 0;

    /// <summary>Opens the app that runs it, in the background: Docker Desktop.</summary>
    public static void Start() => Opener.Start(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Docker\Docker\Docker Desktop.exe"));
}
