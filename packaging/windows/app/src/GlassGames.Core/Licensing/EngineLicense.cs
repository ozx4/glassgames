using System.Reflection;
using System.Text;
using System.Text.Json;

namespace GlassGames.Licensing;

/// <summary>
/// The Game Engine license: <c>gge1.</c> + base64url(JSON payload) + <c>.</c> + base64url(Ed25519 signature over the ASCII
/// text <c>gge1.</c> + base64url(payload)). The store signs it; this app only checks it, with a public key it carries.
/// Nothing the store says at run time decides whether a license is good. The rules are the Mac's (Engine.swift).
/// </summary>
public static class EngineLicense
{
    public const string ProductionStore = "https://glassgames.dev";
    public const string ProductionSite = "https://glassgames.dev";
    public const string DevStore = "http://127.0.0.1:8795";
    public const string DevSite = "http://127.0.0.1:4334";
    public const string Prefix = "gge1.";
    public const string Scheme = "glassgames", Host = "engine", Path = "/unlock";

    /// <summary>
    /// The production key, baked in at build time (the GGLicenseKey build property becomes assembly metadata). Empty in a
    /// build without one.
    /// </summary>
    public static string ProductionKey { get; } = typeof(EngineLicense).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
        .FirstOrDefault(a => a.Key == "GGLicenseKey")?.Value ?? "";

    public sealed record Payload(int V, string Product, string Sku, string Purchase, long Iat)
    {
        public DateTimeOffset Date => DateTimeOffset.FromUnixTimeSeconds(Iat);
    }

    public enum Failure { NoKey, Invalid }

    public sealed class LicenseException(Failure failure) : Exception(Words(failure))
    {
        public Failure Failure { get; } = failure;

        public static string Words(Failure f) => f switch
        {
            Failure.NoKey => "This app isn't set up to check licenses yet.",
            _ => "That license doesn't check out.",
        };
    }

    // MARK: Keys and the store

    private static string Baked(string key) => typeof(EngineLicense).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
        .FirstOrDefault(a => a.Key == key)?.Value ?? "";

    /// <summary>The store: the address baked in at build time; only when nothing was baked, GG_STORE_URL, else the development store.</summary>
    public static Uri StoreUrl => Pick(Baked("GGStoreUrl"), "GG_STORE_URL", DevStore);

    /// <summary>The site origin, picked the same way (GG_SITE_URL, else the development site). The checkout page's messages are accepted only from it.</summary>
    public static Uri SiteUrl => Pick(Baked("GGSiteUrl"), "GG_SITE_URL", DevSite);

    /// <summary>A baked address wins and the environment is ignored; with none baked, the environment, then the development address.</summary>
    public static Uri Pick(string baked, string envName, string dev) =>
        Valid(baked) ?? Valid(GgEnv.NonEmpty(envName)) ?? new Uri(dev);

    private static Uri? Valid(string? s) =>
        !string.IsNullOrEmpty(s) && Uri.TryCreate(s, UriKind.Absolute, out var u) && !string.IsNullOrEmpty(u.Host) && u.Scheme is "http" or "https" && u.UserInfo.Length == 0 ? u : null;

    /// <summary>
    /// The key text in use. A build with the store's real key trusts only that key: the environment can stand in for it
    /// only in a development build that has none (found in review on the Mac: anyone who could set the app's environment
    /// could have made a release trust a key of their own).
    /// </summary>
    public static string KeyText(string productionKey) =>
        productionKey.Length > 0 ? productionKey : GgEnv.NonEmpty("GG_LICENSE_PUBKEY") ?? productionKey;

    public static string KeyText() => KeyText(ProductionKey);

    public static PublicKey? Key(string? text = null) => PublicKey.FromText(text ?? KeyText());

    // MARK: Checking

    /// <summary>The signed body of a license with this prefix: well formed and signed by <paramref name="key"/>. Nothing is read from it here.</summary>
    public static byte[]? Open(string license, string prefix, PublicKey key)
    {
        var text = license.Trim();
        if (!text.StartsWith(prefix, StringComparison.Ordinal)) return null;
        var parts = text[prefix.Length..].Split('.');
        if (parts.Length != 2) return null;
        var body = B64Url.Decode(parts[0]);
        var sig = B64Url.Decode(parts[1]);
        if (body is null || sig is not { Length: 64 }) return null;
        return key.IsValidSignature(sig, Encoding.ASCII.GetBytes(prefix + parts[0])) ? body : null;
    }

    /// <summary>The payload, when the license is well formed, signed by <paramref name="key"/>, and for this product.</summary>
    public static Payload? Verify(string license, PublicKey key)
    {
        if (Open(license, Prefix, key) is not { } body) return null;
        if (!Json.TryObject(body, out var o)) return null;
        if (!Json.Int(o, "v", out var v) || !Json.Str(o, "product", out var product) || !Json.Str(o, "sku", out var sku) ||
            !Json.Str(o, "purchase", out var purchase) || !Json.Long(o, "iat", out var iat)) return null;
        if (v != 1 || product != "glassgames-engine" || sku != "engine" || !IsPurchaseId(purchase) || iat <= 0) return null;
        return new Payload(v, product, sku, purchase, iat);
    }

    /// <summary>Checks against the configured key; throws NoKey when there is none and Invalid when it doesn't check out.</summary>
    public static Payload Verify(string license)
    {
        var key = Key() ?? throw new LicenseException(Failure.NoKey);
        return Verify(license, key) ?? throw new LicenseException(Failure.Invalid);
    }

    public static bool IsPurchaseId(string s) =>
        s.Length == 16 && s.All(c => c is (>= '0' and <= '9') or (>= 'a' and <= 'f'));

    // MARK: The unlock link

    /// <summary>
    /// The license in <c>glassgames://engine/unlock?license=…</c> or <c>glassgames://membership/unlock?license=…</c>, and
    /// nothing else: any other scheme, host, path, user, port or key is refused. The scheme is compared case-sensitively,
    /// as the Mac does.
    /// </summary>
    public static string? LicenseFromUnlock(string link)
    {
        if (!Uri.TryCreate(link, UriKind.Absolute, out var url)) return null;
        // Uri lower-cases the scheme: the original text must have it exactly.
        if (!link.StartsWith(Scheme + "://", StringComparison.Ordinal)) return null;
        if (url.Scheme != Scheme || url.Host is not (Host or "membership") || url.AbsolutePath != Path) return null;
        if (url.UserInfo.Length > 0 || !url.IsDefaultPort || link.Contains('#')) return null;
        // The authority is exactly the host (Uri drops an empty or default port): refuse a port written out.
        var rest = link[(Scheme.Length + 3)..];
        var authority = rest.Split('/', '?')[0];
        if (authority != url.Host) return null;
        var q = url.Query;
        if (q.Length < 2) return null;
        string? value = null;
        foreach (var pair in q[1..].Split('&'))
        {
            var eq = pair.IndexOf('=');
            if (eq < 0) continue;
            if (Uri.UnescapeDataString(pair[..eq].Replace('+', ' ')) != "license") continue;
            value = Uri.UnescapeDataString(pair[(eq + 1)..].Replace("+", "%2B"));
            break;
        }
        return string.IsNullOrEmpty(value) || value.Length >= 4096 ? null : value;
    }

    // MARK: Storage

    public static string File => GgEnv.NonEmpty("GG_LICENSE_FILE") ?? System.IO.Path.Combine(GgEnv.DataDir, "engine-license");

    /// <summary>Writes the license where only this person's account can read it (the user's profile folder: its ACL).</summary>
    public static void Save(string license, string? path = null)
    {
        path ??= File;
        var dir = System.IO.Path.GetDirectoryName(path)!;
        Directory.CreateDirectory(dir);
        var tmp = System.IO.Path.Combine(dir, ".engine-license." + Guid.NewGuid().ToString("N"));
        System.IO.File.WriteAllText(tmp, license.Trim(), new UTF8Encoding(false));
        System.IO.File.Move(tmp, path, overwrite: true);
    }

    public static string? Stored(string? path = null)
    {
        try
        {
            var t = System.IO.File.ReadAllText(path ?? File).Trim();
            return t.Length == 0 ? null : t;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    public static void Remove(string? path = null)
    {
        try { System.IO.File.Delete(path ?? File); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
}

/// <summary>Small strict readers over a JSON object: a key counts only with the right kind of value.</summary>
internal static class Json
{
    public static bool TryObject(byte[] body, out JsonElement o)
    {
        o = default;
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return false;
            o = doc.RootElement.Clone();
            return true;
        }
        catch (JsonException) { return false; }
    }

    public static bool Str(JsonElement o, string key, out string value)
    {
        value = "";
        if (!o.TryGetProperty(key, out var p) || p.ValueKind != JsonValueKind.String) return false;
        value = p.GetString() ?? "";
        return true;
    }

    public static bool Long(JsonElement o, string key, out long value)
    {
        value = 0;
        return o.TryGetProperty(key, out var p) && p.ValueKind == JsonValueKind.Number && p.TryGetInt64(out value);
    }

    public static bool Int(JsonElement o, string key, out int value)
    {
        value = 0;
        return o.TryGetProperty(key, out var p) && p.ValueKind == JsonValueKind.Number && p.TryGetInt32(out value);
    }
}
