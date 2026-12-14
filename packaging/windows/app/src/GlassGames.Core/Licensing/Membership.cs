namespace GlassGames.Licensing;

/// <summary>
/// The membership's license: <c>ggm1.</c> + base64url(JSON payload) + <c>.</c> + base64url(Ed25519 signature over
/// <c>ggm1.</c> + base64url(payload)), signed with the engine license's key. It is good only while now &lt; exp, and a
/// valid one also counts as the engine being unlocked. The app asks the store for a fresh one when exp is near.
/// </summary>
public static class Membership
{
    public const string Prefix = "ggm1.";
    public static readonly string[] Plans = ["monthly", "annual"];

    /// <summary>A license within this long of its end is refreshed, at most once a day.</summary>
    public static readonly TimeSpan RefreshWindow = TimeSpan.FromDays(7);
    public static readonly TimeSpan RefreshEvery = TimeSpan.FromDays(1);

    public sealed record Payload(int V, string Product, string Plan, string Member, long Iat, long Exp)
    {
        public DateTimeOffset Ends => DateTimeOffset.FromUnixTimeSeconds(Exp);
    }

    /// <summary>The payload when the text is a well formed membership license signed by <paramref name="key"/>, expired or not.</summary>
    public static Payload? Read(string license, PublicKey key)
    {
        if (EngineLicense.Open(license, Prefix, key) is not { } body || !Json.TryObject(body, out var o)) return null;
        if (!Json.Int(o, "v", out var v) || !Json.Str(o, "product", out var product) || !Json.Str(o, "plan", out var plan) ||
            !Json.Str(o, "member", out var member) || !Json.Long(o, "iat", out var iat) || !Json.Long(o, "exp", out var exp)) return null;
        if (v != 1 || product != "glassgames-membership" || !Plans.Contains(plan) || !EngineLicense.IsPurchaseId(member) ||
            iat <= 0 || exp <= iat) return null;
        return new Payload(v, product, plan, member, iat, exp);
    }

    /// <summary>Valid only while now &lt; exp.</summary>
    public static Payload? Verify(string license, PublicKey key, DateTimeOffset now) =>
        Read(license, key) is { } p && now.ToUnixTimeSeconds() < p.Exp ? p : null;

    /// <summary>Whether to ask the store for a fresh license: exp is within the window (or past), and the last ask was a day ago or never.</summary>
    public static bool RefreshDue(long exp, DateTimeOffset? lastAsked, DateTimeOffset now)
    {
        if (exp - now.ToUnixTimeSeconds() > RefreshWindow.TotalSeconds) return false;
        return lastAsked is not { } last || now - last >= RefreshEvery;
    }

    public static string File => GgEnv.NonEmpty("GG_MEMBERSHIP_FILE") ?? System.IO.Path.Combine(GgEnv.DataDir, "membership-license");
}
