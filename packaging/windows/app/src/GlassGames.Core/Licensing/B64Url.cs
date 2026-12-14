namespace GlassGames.Licensing;

/// <summary>base64url without padding, as the store writes licenses.</summary>
public static class B64Url
{
    public static string Encode(ReadOnlySpan<byte> data) =>
        Convert.ToBase64String(data).Replace('+', '-').Replace('/', '_').TrimEnd('=');

    /// <summary>Strict: only the base64url alphabet, no padding. Null for anything else.</summary>
    public static byte[]? Decode(string s)
    {
        if (s.Length == 0) return null;
        foreach (var c in s)
        {
            var ok = c is (>= '0' and <= '9') or (>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or '-' or '_';
            if (!ok) return null;
        }
        var t = s.Replace('-', '+').Replace('_', '/');
        t += new string('=', (4 - t.Length % 4) % 4);
        try
        {
            var bytes = Convert.FromBase64String(t);
            // Canonical only: the unused trailing bits must be zero, so one signature has one text.
            return Encode(bytes) == s ? bytes : null;
        }
        catch (FormatException) { return null; }
    }
}
