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

    /// <summary>
    /// A baked address is the only one used: when it is no good (a build error says so first) the development address stands
    /// in, never the environment's. With none baked, the environment's, then the development address.
    /// </summary>
    public static Uri Pick(string baked, string envName, string dev) =>
        baked.Length > 0 ? Valid(baked) ?? new Uri(dev) : Valid(GgEnv.NonEmpty(envName)) ?? new Uri(dev);

    /// <summary>
    /// An origin and nothing more: https, or http only on 127.0.0.1 or localhost; no userinfo, path, query or fragment
    /// (the Mac's origin() rules).
    /// </summary>
    public static Uri? Valid(string? s)
    {
        if (string.IsNullOrEmpty(s) || s.Any(c => c is '?' or '#' or '@' or '\\' or ' ' || c < 33) || !Uri.TryCreate(s, UriKind.Absolute, out var u)) return null;
        if (u.UserInfo.Length > 0 || u.AbsolutePath != "/" || u.Query.Length > 0 || u.Fragment.Length > 0 || string.IsNullOrEmpty(u.Host)) return null;
        var rest = s[(s.IndexOf("://", StringComparison.Ordinal) + 3)..].TrimEnd('/');
        if (rest.Contains('/')) return null;
        var local = u.Host is "127.0.0.1" or "localhost";
        return u.Scheme == "https" || (u.Scheme == "http" && local) ? u : null;
    }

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
    /// The license in <c>glassgames://engine/unlock?license=…</c> or <c>glassgames://membership/unlock?license=…</c>, and nothing
    /// else, read from the link's own text: the scheme in lower case, the host exactly <c>engine</c> or <c>membership</c>, the
    /// path exactly <c>/unlock</c> (no dot segments, no percent-encoding), no userinfo, port or fragment, and a license made only of
    /// the characters a license has (letters, digits, <c>.</c>, <c>-</c>, <c>_</c>) and under 4096 of them. The signature decides the rest.
    /// </summary>
    public static string? LicenseFromUnlock(string link)
    {
        const string head = Scheme + "://";
        if (!link.StartsWith(head, StringComparison.Ordinal)) return null;
        var rest = link[head.Length..];
        var q = rest.IndexOf('?');
        if (q < 0 || rest[..q] is not ("engine/unlock" or "membership/unlock")) return null;
        string? value = null;
        foreach (var pair in rest[(q + 1)..].Split('&'))
        {
            if (!pair.StartsWith("license=", StringComparison.Ordinal)) continue;
            if (value is not null) return null;
            value = pair["license=".Length..];
        }
        if (string.IsNullOrEmpty(value) || value.Length >= 4096 || !value.All(c => c is (>= '0' and <= '9') or (>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or '.' or '-' or '_')) return null;
        return value;
    }

    /// <summary>
    /// What the second launch may hand the first (through the pipe): "activate", or a glassgames:// link whose license part
    /// passes <see cref="LicenseFromUnlock"/>. Anything else is dropped before it reaches anything.
    /// </summary>
    public static string? Handoff(string line) =>
        line == "activate" ? line : line.StartsWith("glassgames://", StringComparison.Ordinal) && LicenseFromUnlock(line) is not null ? line : null;

    // MARK: Storage

    public static string File => GgEnv.NonEmpty("GG_LICENSE_FILE") ?? System.IO.Path.Combine(GgEnv.DataDir, "engine-license");

    /// <summary>Writes the license where only this person's account can read it (the user's profile folder: its ACL).</summary>
    public static void Save(string license, string? path = null)
    {
        path ??= File;
        var dir = System.IO.Path.GetDirectoryName(path)!;
        Directory.CreateDirectory(dir);
        var tmp = System.IO.Path.Combine(dir, ".engine-license." + Guid.NewGuid().ToString("N"));
        try
        {
            System.IO.File.WriteAllText(tmp, license.Trim(), new UTF8Encoding(false));
            System.IO.File.Move(tmp, path, overwrite: true);
        }
        catch
        {
            try { System.IO.File.Delete(tmp); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            throw;
        }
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
