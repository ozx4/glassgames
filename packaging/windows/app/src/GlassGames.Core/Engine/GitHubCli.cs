using System.Diagnostics;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace GlassGames.Engine;

/// <summary>One of the person's GitHub repos, as <c>gh repo list --json nameWithOwner,isPrivate,description</c> gives it (the Mac's GHRepo).</summary>
public sealed record GHRepo(string NameWithOwner, bool IsPrivate, string? Description);

/// <summary>
/// The GitHub CLI, run like every program here: by its absolute path, with its arguments as an array and never from the current
/// folder (the person's home is its working folder). It is found the way ggd finds it: GH_BIN when that names a program, else the
/// PATH (drive-rooted entries only), else where GitHub CLI installs itself.
/// </summary>
public static class GitHubCli
{
    /// <summary>Where gh is, or null. Tests replace it.</summary>
    public static Func<string?> Locate { get; set; } = () =>
        GgEnv.NonEmpty("GH_BIN") is { } b && IsAbsolute(b) && File.Exists(b) ? b : Tools.Gh(WinPath.Current());

    /// <summary>Runs gh with these arguments. Tests replace it.</summary>
    public static Func<string, IReadOnlyList<string>, Task<RunResult>> Exec { get; set; } = (gh, args) =>
        Runner.RunAsync(gh, args, timeout: TimeSpan.FromSeconds(30));

    public static string? Path => Locate();

    public static bool IsAbsolute(string p) => p.Length > 2 && char.IsAsciiLetter(p[0]) && p[1] == ':' && p[2] is '\\' or '/';

    public static async Task<bool> SignedInAsync() =>
        Path is { } g && (await Exec(g, ["auth", "status"])).Code == 0;

    public static async Task<IReadOnlyList<GHRepo>> ReposAsync()
    {
        if (Path is not { } g) return [];
        var r = await Exec(g, ["repo", "list", "--limit", "200", "--json", "nameWithOwner,isPrivate,description"]);
        return r.Code == 0 ? ParseRepos(r.Out) : [];
    }

    /// <summary>The repos in gh's JSON: only well-formed names (owner/name), and none twice. Anything else is an empty list.</summary>
    public static IReadOnlyList<GHRepo> ParseRepos(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return [];
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var list = new List<GHRepo>();
            foreach (var e in doc.RootElement.EnumerateArray())
            {
                if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty("nameWithOwner", out var n) || n.ValueKind != JsonValueKind.String) continue;
                var name = n.GetString() ?? "";
                if (!Setup.GameName.IsRepo(name) || !seen.Add(name)) continue;
                var priv = e.TryGetProperty("isPrivate", out var p) && p.ValueKind == JsonValueKind.True;
                var desc = e.TryGetProperty("description", out var d) && d.ValueKind == JsonValueKind.String ? d.GetString() : null;
                list.Add(new GHRepo(name, priv, string.IsNullOrWhiteSpace(desc) ? null : desc));
            }
            return list;
        }
        catch (JsonException) { return []; }
    }

    /// <summary>The repos that match what was typed: in the name or the description, any case. Nothing typed shows them all.</summary>
    public static IReadOnlyList<GHRepo> Filter(IEnumerable<GHRepo> repos, string query)
    {
        var q = query.Trim();
        return q.Length == 0
            ? repos.ToList()
            : repos.Where(r => r.NameWithOwner.Contains(q, StringComparison.OrdinalIgnoreCase) || (r.Description?.Contains(q, StringComparison.OrdinalIgnoreCase) ?? false)).ToList();
    }

    /// <summary>Where a new repo can go: the person's own account first, then their organizations.</summary>
    public static async Task<IReadOnlyList<string>> OwnersAsync()
    {
        if (Path is not { } g) return [];
        var me = await Exec(g, ["api", "user", "--jq", ".login"]);
        var orgs = await Exec(g, ["api", "user/orgs", "--jq", ".[].login"]);
        return Owners(me.Code == 0 ? me.Out : "", orgs.Code == 0 ? orgs.Out : "");
    }

    /// <summary>The owners from gh's lines: each a GitHub name, the person's own first, none twice.</summary>
    public static IReadOnlyList<string> Owners(string me, string orgs)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return (me.Split('\n').Concat(orgs.Split('\n'))).Select(l => l.Trim())
            .Where(l => Regex.IsMatch(l, "^[A-Za-z0-9][A-Za-z0-9-]{0,38}$") && seen.Add(l)).ToList();
    }

    /// <summary>The one-time code gh prints for its browser sign-in ("one-time code: ABCD-1234"), or null.</summary>
    public static string? LoginCode(string text) =>
        Regex.Match(text, "one-time code: *([A-Z0-9]{4}-[A-Z0-9]{4})") is { Success: true } m ? m.Groups[1].Value : null;

    /// <summary>The arguments of the browser sign-in.</summary>
    public static readonly string[] LoginArgs = ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"];

    /// <summary>
    /// <c>gh auth login --web</c>: it waits for Enter before it opens the browser, so Enter is written to its input. The code it
    /// prints goes to <c>onCode</c>.
    /// </summary>
    public sealed class Login
    {
        private Process? _process;
        private readonly object _lock = new();

        public bool Running { get { lock (_lock) return _process is { HasExited: false }; } }

        public static ProcessStartInfo Start(string gh)
        {
            var psi = new ProcessStartInfo(gh)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                WorkingDirectory = GgEnv.Home,
            };
            foreach (var a in LoginArgs) psi.ArgumentList.Add(a);
            foreach (var (k, v) in ChildEnv.Build()) psi.Environment[k] = v;
            return psi;
        }

        public void Begin(string gh, Action<string> onCode)
        {
            Process p;
            try { p = Process.Start(Start(gh)) ?? throw new InvalidOperationException(); }
            catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException) { return; }
            lock (_lock) _process = p;
            var seen = new System.Text.StringBuilder();
            var sent = false;
            void Read(StreamReader r) => Task.Run(async () =>
            {
                var buf = new char[256];
                int n;
                while ((n = await r.ReadAsync(buf)) > 0)
                {
                    string text;
                    lock (seen) { seen.Append(buf, 0, n); text = seen.ToString(); }
                    if (!sent && LoginCode(text) is { } c) { sent = true; onCode(c); }
                }
            });
            Read(p.StandardOutput);
            Read(p.StandardError);
            try { p.StandardInput.WriteLine(); p.StandardInput.Flush(); } catch (IOException) { }
        }

        public void Stop()
        {
            Process? p;
            lock (_lock) { p = _process; _process = null; }
            try { if (p is { HasExited: false }) p.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
        }
    }
}
