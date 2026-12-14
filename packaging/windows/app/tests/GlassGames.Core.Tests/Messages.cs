using GlassGames.Licensing;

namespace GlassGames.Tests;

internal static class Messages
{
    public static void Run()
    {
        // The checkout page's message: the site's origin, the exact shape, a Stripe session id, a known plan.
        var site = new Uri("https://glassgames.dev");
        const string sid = "cs_test_a1B2c3D4e5F6g7H8";
        StoreLink.Complete? Msg(string? json, string scheme = "https", string? host = "glassgames.dev", int port = 0, string? expecting = null) =>
            StoreLink.Completion(json, scheme, host, port, site, expecting);
        string Body(string ev = "complete", string id = sid, string plan = "engine") => $$"""{"event":"{{ev}}","sessionId":"{{id}}","plan":"{{plan}}"}""";

        T.Check(Msg(Body()) == new StoreLink.Complete(sid, "engine"), "the page's message is accepted from the site's origin");
        T.Check(Msg(Body(), "https", "GlassGames.dev", 443) is not null, "the default port and the host's case don't matter");
        T.Check(Msg(Body(id: "cs_live_a1B2c3D4e5F6g7H8", plan: "annual"), expecting: "annual")?.Plan == "annual" && Msg(Body(plan: "monthly"))?.Plan == "monthly", "a cs_live_ id and the membership plans are accepted");
        T.Check(Msg(Body(), "https", "evil.example") is null && Msg(Body(), "https", "glassgames.dev.evil.example") is null && Msg(Body(), "https", "js.stripe.com") is null, "a message from another origin is ignored (even Stripe's)");
        T.Check(Msg(Body(), "http", "glassgames.dev") is null && Msg(Body(), "https", "glassgames.dev", 8443) is null && Msg(Body(), "https", null) is null && Msg(Body(), "file", "glassgames.dev") is null, "another scheme or port, or no origin, is ignored");
        T.Check(Msg("""{"event":"complete","plan":"engine"}""") is null && Msg(Body(id: "")) is null && Msg("""{"event":"complete","sessionId":42,"plan":"engine"}""") is null, "a missing, empty or non-text sessionId is refused");
        foreach (var bad in new[] { "abc", "cs_test_", "cs_test_short", "cs_dev_a1B2c3D4e5F6", "cs_test_a1B2/../c3D4", "cs_test_a1B2c3D4 e5F6", "xcs_test_a1B2c3D4e5F6" })
            T.Check(Msg(Body(id: bad)) is null, $"a malformed sessionId is refused: {bad}");
        T.Check(Msg(Body("done")) is null && Msg(Body("Complete")) is null && Msg($$"""{"sessionId":"{{sid}}","plan":"engine"}""") is null, "an unknown or missing event is refused");
        T.Check(Msg(Body(plan: "lifetime")) is null && Msg($$"""{"event":"complete","sessionId":"{{sid}}"}""") is null, "an unknown or missing plan is refused");
        T.Check(Msg(Body(), expecting: "annual") is null, "a plan other than the one the app asked the page for is refused");
        T.Check(Msg($$"""{"event":"complete","sessionId":"{{sid}}","plan":"engine","extra":"x"}""") is null, "a message with an extra key is refused");
        T.Check(Msg("\"complete\"") is null && Msg($"[{Body()}]") is null && Msg("null") is null && Msg("not json") is null && Msg(null) is null, "a body that isn't the exact object is refused");
        T.Check(StoreLink.Completion(Body(), "https://glassgames.dev/engine/checkout/?plan=engine", site) is not null && StoreLink.Completion(Body(), "https://glassgames.dev.evil.example/", site) is null && StoreLink.Completion(Body(), "garbage", site) is null, "the message's source address is read for its origin");
        T.Check(StoreLink.CheckoutPage("annual", site)?.AbsoluteUri == "https://glassgames.dev/engine/checkout/?plan=annual&embed=app" && StoreLink.CheckoutPage("weekly", site) is null, "the checkout page's address, for a known plan");
        T.Check(StoreLink.CheckoutPage("engine", new Uri("http://127.0.0.1:4334"))?.AbsoluteUri == "http://127.0.0.1:4334/engine/checkout/?plan=engine&embed=app", "the checkout page on a local site");

        // Where the checkout view may go: the main frame, the site and Stripe's domains; a subframe any https page; no userinfo.
        bool Nav(string s, bool main = true) => StoreLink.AllowsNavigation(s, site, main);
        T.Check(Nav("https://glassgames.dev/engine/checkout/?plan=engine&embed=app") && Nav("https://js.stripe.com/v3/") && Nav("https://checkout.stripe.com/c/pay/x") && Nav("https://hooks.stripe.com/3d_secure/x") && Nav("https://m.stripe.network/inner.html", false) && Nav("https://stripe.com/privacy") && Nav("https://x.stripe.network/"), "the site and Stripe's domains are allowed");
        T.Check(!Nav("https://evil.example/") && !Nav("https://stripe.com.evil.example/") && !Nav("https://notstripe.com/") && !Nav("https://evilstripe.network/") && !Nav("http://js.stripe.com/") && !Nav("https://glassgames.dev.evil.example/") && !Nav("https://glassgames.dev:8443/"), "the main frame refuses other hosts, look-alikes, plain http for Stripe and another port");
        T.Check(Nav("https://bank.example/3ds/challenge", false) && Nav("https://acs.issuer.example/x?y=1", false) && Nav("https://evil.example/", false), "a subframe may load any https page (3-D Secure, a bank)");
        T.Check(!Nav("http://bank.example/3ds", false) && !Nav("ftp://bank.example/", false), "a subframe still refuses plain http and other schemes");
        T.Check(!Nav("https://user@js.stripe.com/") && !Nav("https://user:pw@bank.example/", false) && !Nav("https://glassgames.dev@evil.example/") && !Nav("https://glassgames.dev:x@evil.example/", false) && !Nav("https://user@glassgames.dev/"), "an address with userinfo is refused everywhere");
        T.Check(Nav("about:blank") && !Nav("about:srcdoc") && Nav("blob:https://js.stripe.com/abc", false) && !Nav("blob:https://js.stripe.com/abc") && !Nav("data:text/html,hi") && Nav("data:text/html,hi", false) && !Nav("javascript:alert(1)") && !Nav("javascript:alert(1)", false) && !Nav("file:///etc/passwd", false) && !Nav("glassgames://engine/unlock?license=x") && !Nav("glassgames://engine/unlock?license=x", false), "about:blank, and blob: or data: only inside the page; scripts, files and app links never");
        T.Check(StoreLink.AllowsNavigation("http://127.0.0.1:4334/engine/checkout/", new Uri("http://127.0.0.1:4334"), true) && !StoreLink.AllowsNavigation("http://127.0.0.1:4335/", new Uri("http://127.0.0.1:4334"), true), "a local site is its own origin when it is the configured one");
        T.Check(StoreLink.SameOrigin("https://glassgames.dev/x?y", site) && !StoreLink.SameOrigin("https://glassgames.dev:444/", site) && !StoreLink.SameOrigin("about:blank", site), "an origin read from an address");
    }
}
