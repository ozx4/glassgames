using System.Text.Json;
using GlassGames.Engine;

namespace GlassGames.Licensing;

/// <summary>
/// Manage billing: the store (<c>POST {store}/api/billing/portal</c>, <c>Authorization: License …</c>) makes a Stripe Billing
/// Portal session for the license's customer, and the app shows its address (https billing.stripe.com) in the purchase panel's
/// WebView2. (The Mac's BillingLink, rule for rule.)
/// </summary>
public static class BillingLink
{
    /// <summary>Stripe's portal address: https, the portal's host, no userinfo, the default port.</summary>
    public static bool IsPortalUrl(string s) =>
        Uri.TryCreate(s, UriKind.Absolute, out var u) && u.Scheme == Uri.UriSchemeHttps && u.Host.Equals("billing.stripe.com", StringComparison.OrdinalIgnoreCase) &&
        u.UserInfo.Length == 0 && u.IsDefaultPort && !s.Contains('@', StringComparison.Ordinal);

    /// <summary>The page Stripe sends the person back to ({site}/membership/?billing=done): the panel's cue to close.</summary>
    public static bool IsReturn(string url, Uri? site = null)
    {
        site ??= EngineLicense.SiteUrl;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || !StoreLink.SameOrigin(u.Scheme, u.Host, u.IsDefaultPort ? 0 : u.Port, site)) return false;
        return u.AbsolutePath.StartsWith("/membership", StringComparison.Ordinal) && u.Query.TrimStart('?').Split('&').Contains("billing=done");
    }

    /// <summary>The license to authorize with: the membership first, then the engine's.</summary>
    public static string? License() => EngineLicense.Stored(Membership.File) ?? EngineLicense.Stored();

    private static async Task<(int Code, string Body)> SendAsync(HttpMethod method, string license, Uri? store)
    {
        var b = new UriBuilder(store ?? EngineLicense.StoreUrl);
        b.Path = b.Path.TrimEnd('/') + "/api/billing/portal";
        using var req = new HttpRequestMessage(method, b.Uri);
        req.Headers.TryAddWithoutValidation("Authorization", "License " + license);
        try
        {
            using var resp = await StoreClient.Http.SendAsync(req);
            return ((int)resp.StatusCode, await resp.Content.ReadAsStringAsync());
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or OperationCanceledException)
        {
            return (0, "");
        }
    }

    /// <summary>Whether the store has a billing account for this license (a membership always; an engine purchase only with a customer).</summary>
    public static async Task<bool> AvailableAsync(string license, Uri? store = null) => (await SendAsync(HttpMethod.Get, license, store)).Code == 200;

    public static async Task<string> PortalUrlAsync(string license, Uri? store = null)
    {
        var (code, body) = await SendAsync(HttpMethod.Post, license, store);
        return ParsePortal(code, body);
    }

    /// <summary>The portal address from the store's answer, or a StoreException saying plainly what went wrong.</summary>
    public static string ParsePortal(int code, string body)
    {
        switch (code)
        {
            case 200:
                try
                {
                    using var doc = JsonDocument.Parse(body);
                    if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("url", out var u) && u.ValueKind == JsonValueKind.String && u.GetString() is { } s && IsPortalUrl(s)) return s;
                }
                catch (JsonException) { }
                throw new StoreException("The store's answer wasn't a billing page.", 200);
            case 0: throw new StoreException("Couldn't reach the store.");
            case 401: throw new StoreException("The store doesn't accept this license.", 401);
            case 404: throw new StoreException("There's no billing account for this purchase.", 404);
            case 429: throw new StoreException("Too many tries: wait a minute.", 429);
            default: throw new StoreException($"The store answered {code}.", code);
        }
    }
}

/// <summary>
/// ggd's <c>--json</c> answer: one JSON object on one line on stdout (its progress goes to stderr). The last stdout line that begins
/// with <c>{</c> is parsed whole. Never search for the last <c>{</c> character: the answers nest objects (<c>mcpConfig</c>), and a
/// parse from the innermost one fails ("ggd didn't answer" after Claude Code had in fact been connected; found live, 2026-12-14).
/// </summary>
public static class GgdAnswer
{
    /// <summary>The answer object, or null when stdout has none.</summary>
    public static JsonElement? Object(string stdout)
    {
        var line = stdout.Split('\n').Select(l => l.Trim()).LastOrDefault(l => l.StartsWith('{'));
        if (line is null) return null;
        try
        {
            using var doc = JsonDocument.Parse(line);
            return doc.RootElement.ValueKind == JsonValueKind.Object ? doc.RootElement.Clone() : null;
        }
        catch (JsonException) { return null; }
    }
}

/// <summary>What <c>ggd engine status --json</c> says.</summary>
public sealed record EngineStatus(bool Installed, string? Version, string? Latest, bool UpdateAvailable, bool Mcp, string? Path = null)
{
    public static EngineStatus? Parse(string text)
    {
        if (GgdAnswer.Object(text) is not { } o) return null;
        string? S(string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        bool B(string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.True;
        return new EngineStatus(B("installed"), S("version"), S("latest"), B("updateAvailable"), B("mcp"), S("path"));
    }
}

/// <summary>
/// What <c>ggd engine install|update|register --json</c> answered. <see cref="Mcp"/> is the link to the coding agent: "registered",
/// "no-agent" (Claude Code isn't on this PC: <see cref="McpConfig"/> is the server to add by hand), "failed", "declined" or "not-asked".
/// </summary>
public sealed record EngineAnswer(bool Answered, bool Ok, string? Message, string? Mcp, string? McpConfig)
{
    /// <summary>The install's own failure, in one plain line; null when it worked, or when the answer is about the coding agent (<see cref="Mcp"/>).</summary>
    public string? Failure => Ok || Mcp is not null ? null : Message;
}

/// <summary>
/// Install the engine through ggd: <c>ggd engine install --yes --json</c> (src/engine_install.ts) fetches what the license entitles,
/// verifies it against the release-signed manifest, and puts <c>ggengine</c> on the PATH. The press is the person's yes. The app
/// never downloads or trusts the engine itself.
/// </summary>
public static class EngineInstall
{
    /// <summary>"Downloading 40%" on ggd's stderr.</summary>
    public static int? Percent(string line) =>
        line.StartsWith("Downloading ", StringComparison.Ordinal) && line.EndsWith('%') && int.TryParse(line.AsSpan(12, line.Length - 13), out var n) ? n : null;

    /// <summary>
    /// A build whose store is on this PC (a test build) tells ggd so: GGD_ENGINE_STORE changes only where ggd asks; ggd still trusts only
    /// the release key and Drycraf's platform signature.
    /// </summary>
    private static IReadOnlyDictionary<string, string>? StoreEnv()
    {
        var s = EngineLicense.StoreUrl;
        if (s.Scheme != Uri.UriSchemeHttp || !(s.Host is "127.0.0.1" or "localhost")) return null;
        var e = new Dictionary<string, string>(ChildEnv.Build()) { ["GGD_ENGINE_STORE"] = s.GetLeftPart(UriPartial.Authority) };
        return e;
    }

    public static async Task<EngineStatus?> StatusAsync() =>
        File.Exists(Ggd.Exe) ? EngineStatus.Parse((await Runner.RunAsync(Ggd.Exe, ["engine", "status", "--json"], env: StoreEnv(), timeout: TimeSpan.FromMinutes(1))).Out) : null;

    /// <summary>
    /// install or update (<paramref name="mcp"/>: and connect it to Claude Code, which the person's purchase or unlock already said yes to).
    /// </summary>
    public static async Task<EngineAnswer> RunAsync(string verb, Action<string> line, bool mcp = false)
    {
        if (!File.Exists(Ggd.Exe)) return new EngineAnswer(false, false, "ggd isn't installed on this PC. Run GlassGames Setup first.", null, null);
        string[] args = mcp ? ["engine", verb, "--yes", "--mcp", "--json"] : ["engine", verb, "--yes", "--json"];
        var r = await Runner.RunAsync(Ggd.Exe, args, line: line, env: StoreEnv(), timeout: TimeSpan.FromMinutes(15));
        return Parse(r.Out, r.Err);
    }

    public static EngineAnswer Parse(string stdout, string stderr)
    {
        if (GgdAnswer.Object(stdout) is { } o)
        {
            string? S(string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            var ok = o.TryGetProperty("ok", out var okv) && okv.ValueKind == JsonValueKind.True;
            var config = o.TryGetProperty("mcpConfig", out var c) && c.ValueKind == JsonValueKind.Object ? JsonSerializer.Serialize(c, Indented) : null;
            return new EngineAnswer(true, ok, S("message"), S("mcp"), config);
        }
        return new EngineAnswer(false, false, "ggd didn't answer" + (stderr.Trim().Split('\n').LastOrDefault() is { Length: > 0 } l ? $" ({l.Trim()})" : "."), null, null);
    }

    private static readonly JsonSerializerOptions Indented = new() { WriteIndented = true };

    /// <summary>The failure text, or null on success (an answer with ok true).</summary>
    public static string? Result(string stdout, string stderr) => Parse(stdout, stderr) is { Ok: false } a ? a.Message ?? "ggd didn't say why." : null;

    /// <summary>Connect the installed engine to Claude Code (the person's press is the yes).</summary>
    public static async Task<EngineAnswer> RegisterAsync()
    {
        if (!File.Exists(Ggd.Exe)) return new EngineAnswer(false, false, "ggd isn't installed on this PC. Run GlassGames Setup first.", null, null);
        var r = await Runner.RunAsync(Ggd.Exe, ["engine", "register", "--yes", "--json"], env: StoreEnv(), timeout: TimeSpan.FromMinutes(1));
        return Parse(r.Out, r.Err);
    }
}
