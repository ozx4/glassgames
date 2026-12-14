using System.Text;
using GlassGames.Licensing;

namespace GlassGames.Tests;

internal static class Licenses
{
    private static byte[] Hex(string h) => Convert.FromHexString(h);

    public static void Run()
    {
        // Ed25519 itself, on RFC 8032's own vectors (section 7.1), and then on licenses Node signed.
        var k1 = PublicKey.FromRaw(Hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"))!;
        var s1 = Hex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b");
        T.Check(k1.IsValidSignature(s1, []), "RFC 8032 vector 1 (empty message) verifies");
        T.Check(!k1.IsValidSignature(s1, [0]), "RFC 8032 vector 1 refuses another message");
        var k2 = PublicKey.FromRaw(Hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"))!;
        var s2 = Hex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00");
        T.Check(k2.IsValidSignature(s2, [0x72]), "RFC 8032 vector 2 verifies");
        var bad = (byte[])s2.Clone();
        bad[0] ^= 1;
        T.Check(!k2.IsValidSignature(bad, [0x72]) && !k2.IsValidSignature(s2[..63], [0x72]), "a flipped or short signature is refused");

        var pk = PublicKey.FromText(Vectors.PublicKey)!;
        var other = PublicKey.FromText(Vectors.OtherPublicKey)!;
        T.Check(PublicKey.FromText("") is null && PublicKey.FromText("AAAA") is null, "no key, or a short one, is no key");
        T.Check(pk.Raw.Length == 32 && B64Url.Encode(pk.Raw) == Vectors.PublicKey, "a public key reads from base64url and writes back");

        // The engine license (gge1.).
        var p = EngineLicense.Verify(Vectors.Engine, pk);
        T.Check(p is { Purchase: "0123456789abcdef", Iat: 1765540000, Sku: "engine" }, "a license Node signed verifies, and its payload reads");
        T.Check(EngineLicense.Verify($"  {Vectors.Engine}\n", pk) is not null, "a pasted license with spaces around it verifies");
        var parts = Vectors.Engine.Split('.');
        var evil = B64Url.Encode(Encoding.UTF8.GetBytes(Vectors.EnginePayloadJson.Replace("0123456789abcdef", "fedcba9876543210")));
        T.Check(EngineLicense.Verify($"gge1.{evil}.{parts[2]}", pk) is null, "a tampered payload is refused");
        T.Check(EngineLicense.Verify(Vectors.Engine[..^8], pk) is null, "a truncated signature is refused");
        T.Check(EngineLicense.Verify(Vectors.Engine + "AAAA", pk) is null, "a lengthened signature is refused");
        T.Check(EngineLicense.Verify(Vectors.Engine.Replace("gge1.", "gge2."), pk) is null, "a wrong prefix is refused");
        T.Check(EngineLicense.Verify(Vectors.EngineByOtherKey, pk) is null && EngineLicense.Verify(Vectors.EngineByOtherKey, other) is not null, "a license signed by another key is refused (and verifies under that key)");
        T.Check(EngineLicense.Verify(Vectors.EngineBadProduct, pk) is null, "the wrong product is refused, even when signed");
        T.Check(EngineLicense.Verify(Vectors.EngineBadSku, pk) is null, "the wrong sku is refused, even when signed");
        T.Check(EngineLicense.Verify(Vectors.EngineBadPurchase, pk) is null, "a purchase id that isn't 16 hex characters is refused");
        T.Check(EngineLicense.Verify(Vectors.EngineExtraKey, pk) is not null, "an extra payload key is ignored (the signature covers it)");
        T.Check(EngineLicense.Verify(Vectors.EngineMissingIat, pk) is null, "a payload with no iat is refused");
        T.Check(EngineLicense.Verify(Vectors.EngineUnderMemberPrefix, pk) is null, "an engine payload under the membership prefix is no engine license");
        T.Check(EngineLicense.Verify(Vectors.MembershipPayloadAsEngine, pk) is null, "a membership payload signed as an engine license is refused");
        T.Check(EngineLicense.Verify("", pk) is null && EngineLicense.Verify("gge1.", pk) is null && EngineLicense.Verify("gge1.a.b.c", pk) is null, "empty and malformed text is refused");

        // The membership license (ggm1.): valid only while now < exp.
        var inTerm = DateTimeOffset.FromUnixTimeSeconds(1_780_000_000);
        var afterEnd = DateTimeOffset.FromUnixTimeSeconds(1_797_076_000);
        var m = Membership.Verify(Vectors.Member, pk, inTerm);
        T.Check(m is { Plan: "annual", Member: "0123456789abcdef", Exp: 1797076000 }, "a membership license verifies, and its payload reads");
        T.Check(Membership.Verify(Vectors.Member, pk, afterEnd) is null && Membership.Verify(Vectors.Member, pk, afterEnd.AddDays(1)) is null, "a membership past its exp is refused (valid only while now < exp)");
        T.Check(Membership.Verify(Vectors.Member, pk, afterEnd.AddSeconds(-1)) is not null, "a membership one second before exp is still good");
        T.Check(Membership.Read(Vectors.Member, pk) is not null, "an expired membership still reads, so the app can say it ended");
        T.Check(Membership.Verify(Vectors.Engine, pk, inTerm) is null, "an engine license is refused where a membership is expected");
        T.Check(EngineLicense.Verify(Vectors.Member, pk) is null, "a membership license is refused where an engine license is expected");
        T.Check(Membership.Verify(Vectors.EnginePayloadAsMember, pk, inTerm) is null, "an engine payload under the membership prefix is refused");
        T.Check(Membership.Verify(Vectors.MemberByOtherKey, pk, inTerm) is null, "a membership signed by another key is refused");
        T.Check(Membership.Verify(Vectors.MemberUnknownPlan, pk, inTerm) is null, "an unknown plan is refused, even when signed");
        T.Check(Membership.Verify(Vectors.MemberMonthly, pk, inTerm)?.Plan == "monthly", "the monthly plan is accepted");
        T.Check(Membership.Verify(Vectors.MemberBadProduct, pk, inTerm) is null, "the wrong product is refused, even when signed");
        T.Check(Membership.Verify(Vectors.MemberBadId, pk, inTerm) is null, "a member id that isn't 16 lowercase hex is refused");
        T.Check(Membership.Verify(Vectors.MemberExpBeforeIat, pk, inTerm) is null, "an exp that isn't after iat is refused");
        var mp = Vectors.Member.Split('.');
        var mEvil = B64Url.Encode(Encoding.UTF8.GetBytes(Vectors.MemberPayloadJson.Replace("1797076000", "1999999999")));
        T.Check(Membership.Verify($"ggm1.{mEvil}.{mp[2]}", pk, inTerm) is null, "a tampered membership (a later exp) is refused");
        T.Check(Membership.Verify(Vectors.Member[..^8], pk, inTerm) is null && Membership.Verify("ggm1.a.b.c", pk, inTerm) is null && Membership.Verify("", pk, inTerm) is null, "a truncated or malformed membership is refused");

        // base64url.
        var round = true;
        var blob = Enumerable.Range(0, 256).Select(i => (byte)i).ToArray();
        for (var n = 1; n < blob.Length; n++) round &= B64Url.Decode(B64Url.Encode(blob.AsSpan(0, n)))!.SequenceEqual(blob.Take(n));
        T.Check(round, "base64url without padding round-trips, for every length");
        T.Check(B64Url.Encode([0xfb, 0xff, 0xfe]) == "-__-", "base64url uses - and _, with no padding");
        T.Check(B64Url.Decode("ab==") is null && B64Url.Decode("a+b/") is null && B64Url.Decode("a b") is null, "base64 with padding or + and / is not base64url");

        // The refresh window: within 7 days of exp (or past it), and at most once a day.
        const long exp = 1_797_076_000;
        DateTimeOffset At(double days) => DateTimeOffset.FromUnixTimeSeconds(exp - (long)(days * 86_400));
        T.Check(!Membership.RefreshDue(exp, null, At(8)), "no refresh 8 days before the end");
        T.Check(Membership.RefreshDue(exp, null, At(6.9)), "a refresh is due within 7 days of the end, never asked before");
        T.Check(Membership.RefreshDue(exp, null, At(-3)), "a refresh is due after the end too");
        T.Check(!Membership.RefreshDue(exp, At(6.5), At(6)), "asked 12 hours ago: not again yet");
        T.Check(Membership.RefreshDue(exp, At(6.5), At(5.4)), "asked over a day ago: due again");

        // Which key and which store: the baked ones win; the environment only fills in when nothing is baked.
        T.Check(EngineLicense.KeyText("BAKED") == "BAKED", "with a baked key, the environment's is ignored (even if set)");
        var env = new Dictionary<string, string> { ["GG_LICENSE_PUBKEY"] = "FROMENV", ["GG_STORE_URL"] = "https://evil.example:9" };
        var old = GgEnv.Get;
        GgEnv.Get = n => env.GetValueOrDefault(n);
        T.Check(EngineLicense.KeyText("BAKED") == "BAKED" && EngineLicense.KeyText("") == "FROMENV", "with no baked key, GG_LICENSE_PUBKEY stands in");
        T.Check(EngineLicense.Pick("https://glassgames.dev", "GG_STORE_URL", EngineLicense.DevStore).Host == "glassgames.dev", "a baked store wins over GG_STORE_URL");
        T.Check(EngineLicense.Pick("", "GG_STORE_URL", EngineLicense.DevStore).Host == "evil.example", "with none baked, GG_STORE_URL applies");
        env.Remove("GG_STORE_URL");
        T.Check(EngineLicense.Pick("", "GG_STORE_URL", EngineLicense.DevStore).AbsoluteUri == "http://127.0.0.1:8795/", "with none baked and no override, the development store");
        T.Check(EngineLicense.Pick("ftp://x", "GG_STORE_URL", EngineLicense.DevSite).AbsoluteUri == "http://127.0.0.1:4334/", "a baked address that isn't http(s) is no address");
        GgEnv.Get = old;

        // The unlock link: the exact scheme, either host, the path /unlock and a license; nothing else.
        static string? Link(string s) => EngineLicense.LicenseFromUnlock(s);
        T.Check(Link($"glassgames://engine/unlock?license={Vectors.Engine}") == Vectors.Engine, "the engine unlock link gives its license");
        T.Check(Link($"glassgames://membership/unlock?license={Vectors.Member}") == Vectors.Member, "the membership unlock link gives its license");
        T.Check(Link($"glassgames://engine/unlock?license={Vectors.Member}") == Vectors.Member && Link($"glassgames://membership/unlock?license={Vectors.Engine}") == Vectors.Engine, "either license kind is carried under either host (the signature decides)");
        T.Check(Link("glassgames://engine/unlock?license=gge1.a%2Bb") is null, "a percent-encoded license is refused (a license has no such characters)");
        foreach (var badLink in new[]
        {
            "http://engine/unlock?license=x", "glassgames2://engine/unlock?license=x", "glassgames://store/unlock?license=x", "glassgames://engine/unlock/x?license=x",
            "glassgames://engine/other?license=x", "glassgames://engine/unlock", "glassgames://engine/unlock?license=", "glassgames://engine/unlock?key=x",
            "glassgames://engine.evil/unlock?license=x", "glassgames://user@engine/unlock?license=x", "glassgames://user:pw@membership/unlock?license=x",
            "glassgames://engine:80/unlock?license=x", "GLASSGAMES2://engine/unlock?license=x", "Glassgames://engine/unlock?license=x", "glassgames://engine/unlock/?license=x",
            "glassgames://engine//unlock?license=x", "glassgames://engine/Unlock?license=x", "not a url",
        })
            T.Check(Link(badLink) is null, $"refused: {badLink}");
    }
}
