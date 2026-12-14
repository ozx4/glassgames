using System.Text.Json;

namespace GlassGames.Licensing;

/// <summary>
/// The purchase runs on the site's own page (<c>{SITE}/engine/checkout/?plan=…&amp;embed=app</c>, Stripe Embedded Checkout),
/// in a web view inside the Manage window. The page tells the app it is done with one message; everything that crosses
/// from the page is checked here, and the license itself is always fetched from the store, never taken from the page.
/// (The Mac's StoreLink, rule for rule.)
/// </summary>
public static class StoreLink
{
    public static readonly string[] Plans = ["engine", "monthly", "annual"];

    /// <summary>A Stripe Checkout session id: cs_test_… or cs_live_…</summary>
    public static bool IsSession(string s)
    {
        if (!(s.StartsWith("cs_test_", StringComparison.Ordinal) || s.StartsWith("cs_live_", StringComparison.Ordinal)) || s.Length > 200) return false;
        var rest = s[8..];
        return rest.Length >= 8 && rest.All(c => c is (>= '0' and <= '9') or (>= 'A' and <= 'Z') or (>= 'a' and <= 'z'));
    }

    /// <summary>The page's address for a plan.</summary>
    public static Uri? CheckoutPage(string plan, Uri? site = null)
    {
        if (!Plans.Contains(plan)) return null;
        var b = new UriBuilder(site ?? EngineLicense.SiteUrl) { Path = "/engine/checkout/", Query = $"plan={plan}&embed=app", Fragment = "" };
        return b.Uri;
    }

    /// <summary>Scheme, host and port as one origin (the default port filled in), or null for anything but http(s).</summary>
    private static string? Origin(string? scheme, string? host, int port)
    {
        var s = scheme?.ToLowerInvariant();
        if (s is not ("https" or "http") || string.IsNullOrEmpty(host)) return null;
        var p = port > 0 ? port : s == "https" ? 443 : 80;
        return $"{s}://{host.ToLowerInvariant()}:{p}";
    }

    /// <summary>The frame's origin (scheme, host, port; 0 or less for the default) is the site's.</summary>
    public static bool SameOrigin(string? scheme, string? host, int port, Uri site)
    {
        var a = Origin(scheme, host, port);
        var b = Origin(site.Scheme, site.Host, site.IsDefaultPort ? 0 : site.Port);
        return a is not null && a == b;
    }

    /// <summary>The same, from a URL's own text (a WebView2 message's Source).</summary>
    public static bool SameOrigin(string source, Uri site) =>
        Uri.TryCreate(source, UriKind.Absolute, out var u) && SameOrigin(u.Scheme, u.Host, u.IsDefaultPort ? 0 : u.Port, site);

    public sealed record Complete(string SessionId, string Plan);

    /// <summary>
    /// The page's one message: <c>{event:"complete", sessionId:"cs_...", plan:"engine"|"monthly"|"annual"}</c>, from a
    /// frame whose origin is the site's. Any other origin, extra or missing key, unknown event or plan, or malformed session
    /// id is ignored. <paramref name="expecting"/> is the plan the app asked the page for. <paramref name="messageJson"/> is
    /// the message as JSON text (WebView2's WebMessageAsJson), so a body that isn't an exact object never gets through.
    /// </summary>
    public static Complete? Completion(string? messageJson, string? sourceScheme, string? sourceHost, int sourcePort, Uri? site = null, string? expecting = null)
    {
        site ??= EngineLicense.SiteUrl;
        if (!SameOrigin(sourceScheme, sourceHost, sourcePort, site) || messageJson is null) return null;
        try
        {
            using var doc = JsonDocument.Parse(messageJson);
            var o = doc.RootElement;
            if (o.ValueKind != JsonValueKind.Object || o.EnumerateObject().Count() != 3) return null;
            if (!Json.Str(o, "event", out var ev) || ev != "complete") return null;
            if (!Json.Str(o, "sessionId", out var id) || !IsSession(id)) return null;
            if (!Json.Str(o, "plan", out var plan) || !Plans.Contains(plan) || (expecting is not null && expecting != plan)) return null;
            return new Complete(id, plan);
        }
        catch (JsonException) { return null; }
    }

    /// <summary>The same, with the frame's origin as the message's source URL.</summary>
    public static Complete? Completion(string? messageJson, string? source, Uri? site = null, string? expecting = null)
    {
        if (source is null || !Uri.TryCreate(source, UriKind.Absolute, out var u)) return null;
        return Completion(messageJson, u.Scheme, u.Host, u.IsDefaultPort ? 0 : u.Port, site, expecting);
    }

    /// <summary>
    /// Where the checkout view may go. The main frame: the site, and Stripe's own https domains (*.stripe.com,
    /// *.stripe.network). A frame the page makes (3-D Secure, a bank's page) may load any https address, so live cards work.
    /// An address with userinfo is refused everywhere. about:blank, and blob: or data: only inside the page, are fine; scripts,
    /// files and app links never.
    /// </summary>
    public static bool AllowsNavigation(string url, Uri? site = null, bool mainFrame = true)
    {
        site ??= EngineLicense.SiteUrl;
        var colon = url.IndexOf(':');
        if (colon <= 0) return false;
        var scheme = url[..colon].ToLowerInvariant();
        if (scheme == "about") return url == "about:blank";
        if (scheme is "blob" or "data") return !mainFrame;
        if (scheme is not ("https" or "http")) return false;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || u.UserInfo.Length > 0 || url.Contains('@', StringComparison.Ordinal) && HasUserInfo(url)) return false;
        if (SameOrigin(u.Scheme, u.Host, u.IsDefaultPort ? 0 : u.Port, site)) return true;
        if (scheme != "https") return false;
        if (!mainFrame) return true;
        // Stripe's pages are on the default port: another one is somebody else's.
        if (!u.IsDefaultPort) return false;
        var h = u.Host.ToLowerInvariant();
        return new[] { "stripe.com", "stripe.network" }.Any(d => h == d || h.EndsWith("." + d, StringComparison.Ordinal));
    }

    private static bool HasUserInfo(string url)
    {
        var rest = url[(url.IndexOf("://", StringComparison.Ordinal) + 3)..];
        return rest.Split('/', '?', '#')[0].Contains('@');
    }
}

/// <summary>What a plan is, and which store route fetches its license.</summary>
public enum Plan { Engine, Monthly, Annual }

public static class Plans
{
    public static string Id(this Plan p) => p.ToString().ToLowerInvariant();
    public static bool IsMembership(this Plan p) => p != Plan.Engine;
    public static string LicensePath(this Plan p) => p == Plan.Engine ? "api/engine/license" : "api/membership/license";
    public static Plan? Parse(string s) => Enum.TryParse<Plan>(s, ignoreCase: true, out var p) && Enum.IsDefined(p) ? p : null;
}
