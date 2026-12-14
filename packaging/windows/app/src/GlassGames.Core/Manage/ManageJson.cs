using System.Text.Json;
using System.Text.RegularExpressions;
using GlassGames.Engine;

namespace GlassGames.Manage;

public sealed record Invite(string Id, string? Code, string? Line, string? Prompt, string Role, double? Created, double Expires, bool? Used);

public sealed record JoinRequest(string Id, string Kind, string? Login, string? Name, string? Machine, IReadOnlyList<string>? Tags,
    string? Os, string? Role, string? Check, double At)
{
    public bool IsMachine => Kind == "machine";

    /// <summary>Who is asking: a person's login, else a machine's name.</summary>
    public string Who => Login ?? Machine ?? Name ?? Id;
}

public sealed record People(IReadOnlyDictionary<string, string> Map, IReadOnlyDictionary<string, string> Devices)
{
    public static People Empty { get; } = new(new Dictionary<string, string>(), new Dictionary<string, string>());
}

public sealed record StudioSettings(string? Layout = null, string? Window = null, string? Agent = null, bool? Bypass = null, bool? OwnWindows = null);

public sealed record StatusLine(string Text, bool Warn);

/// <summary>
/// What <c>ggd … --json</c> returns for the Manage window. Every call exits 0 with an object, or nonzero with
/// <c>{"error":"message"}</c> on stdout.
/// </summary>
public static class ManageJson
{
    /// <summary>What a run that hit its time limit says (never passed to the GitHub error mapper).</summary>
    public const string TookTooLong = "ggd took too long to answer, so it was stopped.";

    private const string Unreadable = "ggd gave an answer this app can't read";

    /// <summary>The object a call gave: its own message when it failed (kept plain, with anything that looks like a token removed).</summary>
    public static JsonElement Object(int code, string stdout, string stderr)
    {
        // The answer is the last stdout line that begins with "{", whole (GgdAnswer): a progress line before it never breaks the parse.
        var parsed = Licensing.GgdAnswer.Object(stdout);
        if (code == 124) throw new GgdException(TookTooLong);
        if (code != 0)
        {
            if (parsed is { } p && p.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String && e.GetString() is { Length: > 0 } msg)
                throw new GgdException(Text.Plain(msg));
            var line = stderr.Split('\n').Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0);
            throw new GgdException(Text.Plain(line ?? $"ggd stopped with code {code}"));
        }
        return parsed ?? throw new GgdException(Unreadable);
    }

    private static JsonElement Of(JsonElement o, string? key) =>
        key is not null && o.TryGetProperty(key, out var v) ? v : o;

    private static string? S(JsonElement o, string k) => o.TryGetProperty(k, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
    private static double? N(JsonElement o, string k) => o.TryGetProperty(k, out var p) && p.ValueKind == JsonValueKind.Number && p.TryGetDouble(out var d) ? d : null;
    private static bool? B(JsonElement o, string k) => o.TryGetProperty(k, out var p) && p.ValueKind is JsonValueKind.True or JsonValueKind.False ? p.GetBoolean() : null;

    private static Invite ReadInvite(JsonElement e)
    {
        if (e.ValueKind != JsonValueKind.Object || S(e, "id") is not { } id || S(e, "role") is not { } role || N(e, "expires") is not { } exp) throw new GgdException(Unreadable);
        return new Invite(id, S(e, "code"), S(e, "line"), S(e, "prompt"), role, N(e, "created"), exp, B(e, "used"));
    }

    /// <summary>The invite a make call returns, under "invite".</summary>
    public static Invite DecodeInvite(JsonElement o, string? key = "invite") => ReadInvite(Of(o, key));

    public static IReadOnlyList<Invite> DecodeInvites(JsonElement o, string? key = "invites")
    {
        var a = Of(o, key);
        if (a.ValueKind != JsonValueKind.Array) throw new GgdException(Unreadable);
        return a.EnumerateArray().Select(ReadInvite).ToList();
    }

    public static IReadOnlyList<JoinRequest> DecodeRequests(JsonElement o, string? key = "requests")
    {
        var a = Of(o, key);
        if (a.ValueKind != JsonValueKind.Array) throw new GgdException(Unreadable);
        var list = new List<JoinRequest>();
        foreach (var e in a.EnumerateArray())
        {
            if (e.ValueKind != JsonValueKind.Object || S(e, "id") is not { } id || S(e, "kind") is not { } kind || N(e, "at") is not { } at) throw new GgdException(Unreadable);
            IReadOnlyList<string>? tags = e.TryGetProperty("tags", out var t) && t.ValueKind == JsonValueKind.Array
                ? t.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList() : null;
            list.Add(new JoinRequest(id, kind, S(e, "login"), S(e, "name"), S(e, "machine"), tags, S(e, "os"), S(e, "role"), S(e, "check"), at));
        }
        return list;
    }

    private static Dictionary<string, string> StringMap(JsonElement e)
    {
        if (e.ValueKind != JsonValueKind.Object) throw new GgdException(Unreadable);
        var d = new Dictionary<string, string>();
        foreach (var p in e.EnumerateObject())
        {
            if (p.Value.ValueKind != JsonValueKind.String) throw new GgdException(Unreadable);
            d[p.Name] = p.Value.GetString()!;
        }
        return d;
    }

    public static People DecodePeople(JsonElement o)
    {
        if (!o.TryGetProperty("people", out var p)) throw new GgdException(Unreadable);
        var devices = o.TryGetProperty("devices", out var d) && d.ValueKind == JsonValueKind.Object ? StringMap(d) : new Dictionary<string, string>();
        return new People(StringMap(p), devices);
    }

    public static StudioSettings DecodeSettings(JsonElement o) =>
        new(S(o, "layout"), S(o, "window"), S(o, "agent"), B(o, "bypass"), B(o, "ownWindows"));

    // MARK: Status lines

    /// <summary><c>ggd host status --json</c> as plain lines: the keys this window knows first, any others after.</summary>
    public static IReadOnlyList<StatusLine> Lines(JsonElement o)
    {
        var outp = new List<StatusLine>();
        void Add(string t, bool warn = false) => outp.Add(new StatusLine(Text.Plain(t), warn));
        if (B(o, "ok") is { } ok) Add(ok ? "The studio is running." : "The studio isn't ready.", !ok);
        if (S(o, "todo") is { Length: > 0 } todo) Add($"To do: {todo}", true);
        if (o.TryGetProperty("container", out var c) && c.ValueKind == JsonValueKind.Object)
        {
            var state = S(c, "state") ?? "unknown";
            Add($"Container: {state}" + (S(c, "version") is { } v ? $", version {v}" : "") + (B(c, "stale") == true ? ", out of date" : ""));
        }
        if (o.TryGetProperty("tailscale", out var t) && t.ValueKind == JsonValueKind.Object)
        {
            var online = B(t, "online") == true;
            Add("Tailscale: " + (online ? "online" : B(t, "loginNeeded") == true ? "needs sign-in" : "offline") + (S(t, "dnsName") is { } dns ? $" as {dns}" : ""), !online);
        }
        else if (o.TryGetProperty("tailscale", out _)) Add("Tailscale: not found", true);
        if (o.TryGetProperty("people", out var p)) Add("Who may join: " + Describe(p, true));
        var known = new HashSet<string> { "ok", "todo", "container", "tailscale", "people" };
        foreach (var prop in o.EnumerateObject().OrderBy(x => x.Name, StringComparer.Ordinal))
        {
            if (known.Contains(prop.Name) || prop.Value.ValueKind == JsonValueKind.Null) continue;
            Add($"{char.ToUpperInvariant(prop.Name[0])}{prop.Name[1..]}: {Describe(prop.Value, false)}");
        }
        return outp;
    }

    private static string Describe(JsonElement v, bool people) => v.ValueKind switch
    {
        JsonValueKind.True => "yes",
        JsonValueKind.False => "no",
        JsonValueKind.Number => people ? $"{v.GetRawText()} {(v.TryGetInt32(out var n) && n == 1 ? "person" : "people")}" : v.GetRawText(),
        JsonValueKind.String => v.GetString() ?? "",
        JsonValueKind.Array => v.GetArrayLength() == 0 ? "nobody" : string.Join(", ", v.EnumerateArray().Select(x => Describe(x, false))),
        JsonValueKind.Object when !v.EnumerateObject().Any() => people ? "nobody" : "none",
        JsonValueKind.Object => string.Join(", ", v.EnumerateObject().OrderBy(x => x.Name, StringComparer.Ordinal)
            .Select(x => people ? $"{x.Name} ({Describe(x.Value, false)})" : $"{x.Name} {Describe(x.Value, false)}")),
        _ => v.GetRawText(),
    };
}

/// <summary>Plain words: one short line, nothing that looks like a secret, times as a person says them.</summary>
public static class Text
{
    /// <summary>One short plain line: no control characters, anything that looks like a token replaced, cut at 160 characters.</summary>
    public static string Plain(string s)
    {
        var t = new string(s.Select(c => c < 32 || c == 127 ? ' ' : c).ToArray()).Trim(' ', '\t');
        t = Redact(t);
        return t.Length > 160 ? t[..157] + "…" : t;
    }

    private static readonly Regex[] Secrets =
    [
        new(@"(?i)bearer\s+\S+"),
        new(@"\b(?:tskey|ghp|gho|ghs|ghu|ghr|github_pat|sk|xox[a-z])[-_][A-Za-z0-9_-]{8,}"),
        new(@"\b[A-Fa-f0-9]{32,}\b"),
        new(@"[A-Za-z0-9_\-+/=]{28,}"),
        new(@"(?i)(token|secret|password|key)\s*[=:]\s*\S+"),
    ];

    /// <summary>Replaces what looks like a secret: a known key prefix, a bearer value, or a long run of key characters.</summary>
    public static string Redact(string s) => Secrets.Aggregate(s, (t, re) => re.Replace(t, "[hidden]"));

    /// <summary>A time as a person says it: "in 23 hours", "2 minutes ago".</summary>
    public static string When(double unix, DateTimeOffset now)
    {
        var secs = (long)(unix - now.ToUnixTimeSeconds());
        var n = Math.Abs(secs);
        if (n < 45) return secs >= 0 ? "in a moment" : "just now";
        var (v, unit) = n < 5400 ? (Math.Max(1, (n + 30) / 60), "minute") : n < 129_600 ? ((n + 1800) / 3600, "hour") : ((n + 43_200) / 86_400, "day");
        var span = $"{v} {unit}{(v == 1 ? "" : "s")}";
        return secs >= 0 ? $"in {span}" : $"{span} ago";
    }

    public static string RoleName(string r) => r.Length == 0 ? r : char.ToUpperInvariant(r[0]) + r[1..];

    public static string? OsName(string? s) => string.IsNullOrEmpty(s) ? null : s.ToLowerInvariant() switch
    {
        "macos" or "darwin" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        _ => s,
    };
}
