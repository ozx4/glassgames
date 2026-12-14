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

/// <summary>What <c>ggd engine status --json</c> says.</summary>
public sealed record EngineStatus(bool Installed, string? Version, string? Latest, bool UpdateAvailable, bool Mcp)
{
    public static EngineStatus? Parse(string text)
    {
        var i = text.IndexOf('{');
        if (i < 0) return null;
        try
        {
            using var doc = JsonDocument.Parse(text[i..]);
            var o = doc.RootElement;
            if (o.ValueKind != JsonValueKind.Object) return null;
            string? S(string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            bool B(string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.True;
            return new EngineStatus(B("installed"), S("version"), S("latest"), B("updateAvailable"), B("mcp"));
        }
        catch (JsonException) { return null; }
    }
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

    /// <summary>install or update. The failure text, or null on success.</summary>
    public static async Task<string?> RunAsync(string verb, Action<string> line)
    {
        var r = await Runner.RunAsync(Ggd.Exe, ["engine", verb, "--yes", "--json"], line: line, env: StoreEnv(), timeout: TimeSpan.FromMinutes(15));
        return Result(r.Out, r.Err);
    }

    public static string? Result(string stdout, string stderr)
    {
        var i = stdout.LastIndexOf('{');
        if (i >= 0)
        {
            try
            {
                using var doc = JsonDocument.Parse(stdout[i..]);
                var o = doc.RootElement;
                if (o.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True) return null;
                if (o.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String) return m.GetString();
            }
            catch (JsonException) { }
        }
        return "ggd didn't answer" + (stderr.Trim().Split('\n').LastOrDefault() is { Length: > 0 } l ? $" ({l.Trim()})" : ".");
    }

    public static async Task<string?> RegisterAsync() =>
        Result((await Runner.RunAsync(Ggd.Exe, ["engine", "register", "--yes", "--json"], timeout: TimeSpan.FromMinutes(1))).Out, "");
}
