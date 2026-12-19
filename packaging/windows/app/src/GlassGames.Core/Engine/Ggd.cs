using System.Text.Json;
using GlassGames.Manage;

namespace GlassGames.Engine;

/// <summary>
/// What the app does with ggd. Setup itself is <c>ggd setup</c>, the same engine the install script ends in and the agent
/// command drives (src/setup.ts): this app is its third front door. It runs it with --yes --json, so the engine asks
/// nothing, and every step that reaches outside this PC runs only when a key here gives it its own flag.
/// </summary>
public static class Ggd
{
    public static string Exe => Installer.Installed;

    /// <summary>What an invite code says, asked of the ggd this app carries (the Invite step comes before setup installs it,
    /// and an older ggd has no --peek).</summary>
    public static async Task<(GlassGames.Setup.InvitePeek? Peek, string? Error)> PeekAsync(string code)
    {
        var exe = Installer.Bundled is { } b && File.Exists(b) ? b : Exe;
        if (!File.Exists(exe)) return (null, "GlassGames can't find ggd to read the code.");
        var r = await Runner.RunAsync(exe, ["join", code, "--peek", "--json"], timeout: TimeSpan.FromSeconds(60));
        return GlassGames.Setup.InvitePeek.Read(r.Code, r.Out, r.Err);
    }

    public static async Task<string?> VersionAsync() =>
        File.Exists(Exe) ? Installer.Named(await Runner.RunAsync(Exe, ["--version"], timeout: TimeSpan.FromSeconds(15))) : null;

    /// <summary><c>ggd setup status --json</c> for these answers (status never saves them, and runs nothing).</summary>
    public static async Task<SetupReport> StatusAsync(IEnumerable<string> answers) =>
        Decode(await Runner.RunAsync(Exe, ["setup", "status", "--json", .. answers], timeout: TimeSpan.FromMinutes(2)));

    /// <summary>
    /// <c>ggd setup --yes --json</c> with these answers and flags: it runs every step that is needed and that it may, and
    /// says the rest. Each line setup prints on stderr goes to <paramref name="line"/>.
    /// </summary>
    public static async Task<SetupReport> RunAsync(IEnumerable<string> args, Action<string> line) =>
        Decode(await Runner.RunAsync(Exe, ["setup", "--yes", "--json", .. args], line: line, timeout: TimeSpan.FromMinutes(30)));

    /// <summary>What <c>ggd deps install ID --yes --json</c> says: whether it is in place, whether it is finishing in the person's hands, and in words.</summary>
    public sealed record DepResult(bool Ok, bool Pending, string Message);

    /// <summary>
    /// Installs a program through ggd (src/deps.ts), after the person's click: on Windows only Tailscale (the vendor's signed MSI, checked
    /// against its published SHA-256, run through the one reviewed UAC step). The click is the yes, so this passes --yes.
    /// </summary>
    public static async Task<DepResult> InstallDepAsync(string id) =>
        ParseDep(await Runner.RunAsync(Exe, ["deps", "install", id, "--yes", "--json"], timeout: TimeSpan.FromMinutes(40)));

    public static DepResult ParseDep(RunResult r)
    {
        var line = r.Out.Split('\n').Select(l => l.Trim()).LastOrDefault(l => l.StartsWith('{'));
        try
        {
            if (line is not null)
            {
                using var doc = JsonDocument.Parse(line);
                var o = doc.RootElement;
                bool Flag(string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.True;
                return new DepResult(Flag("ok"), Flag("pending"), o.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString() ?? "" : "");
            }
        }
        catch (JsonException) { }
        return new DepResult(false, false, r.Err.Split('\n').Select(l => l.Trim()).LastOrDefault(l => l.Length > 0) ?? $"ggd ended with code {r.Code}");
    }

    public static SetupReport Decode(RunResult r)
    {
        // The report is the JSON on stdout; a failure before it says why on stderr.
        if (SetupReport.Parse(r.Out) is { } rep) return rep;
        var why = r.Err.Split('\n').Select(l => l.Trim()).LastOrDefault(l => l.Length > 0) ?? $"ggd setup ended with code {r.Code}";
        throw new GgdException(why.Replace("error: ", ""));
    }

    /// <summary>
    /// Runs <c>ggd ARGS --json</c> and returns its object, or throws the command's own message (60 seconds at most). A "--" in
    /// <paramref name="args"/> ends the options: ggd's parser (src/cli.ts, parseArgs) reads every word after it as plain text,
    /// so a login or an id that starts with a dash is never taken for an option. --json goes before it.
    /// </summary>
    public static List<string> CallArgs(IEnumerable<string> args)
    {
        var list = args.ToList();
        var at = list.IndexOf("--");
        list.Insert(at < 0 ? list.Count : at, "--json");
        return list;
    }

    public static Task<JsonElement> CallAsync(params string[] args) => CallAsync(TimeSpan.FromSeconds(60), args);

    /// <summary>The same with its own time limit (a clone may take 30 minutes: ggd allows it). A run that hits it is killed and says so.</summary>
    public static async Task<JsonElement> CallAsync(TimeSpan timeout, params string[] args)
    {
        var r = await Runner.RunAsync(Exe, CallArgs(args), timeout: timeout);
        return ManageJson.Object(r.Code, r.Out, r.Err);
    }
}
