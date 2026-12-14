using System.Net;
using System.Text;
using GlassGames.Licensing;
using GlassGames.ViewModels;

namespace GlassGames.Tests;

/// <summary>A store that answers from a function, and counts what it was asked.</summary>
internal sealed class FakeStore(Func<HttpRequestMessage, Task<HttpResponseMessage>> answer) : HttpMessageHandler
{
    public int Calls;
    public List<string> Urls { get; } = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        Interlocked.Increment(ref Calls);
        Urls.Add(request.RequestUri!.PathAndQuery);
        return await answer(request);
    }

    public static HttpResponseMessage Json(int code, string body) => new((HttpStatusCode)code) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
}

internal static class Store
{
    private const string Sid = "cs_test_a1B2c3D4e5F6g7H8";
    private static string Tmp(string name) => Path.Combine(Path.GetTempPath(), "gg-tests-" + Guid.NewGuid().ToString("N"), name);

    private static UpgradeModel Model(DateTimeOffset now, out string engineFile, out string memberFile, out AppSettings settings)
    {
        engineFile = Tmp("engine-license");
        memberFile = Tmp("membership-license");
        var e = engineFile; var m = memberFile;
        GgEnv.Get = n => n switch { "GG_LICENSE_PUBKEY" => Vectors.PublicKey, "GG_LICENSE_FILE" => e, "GG_MEMBERSHIP_FILE" => m, "GG_STORE_URL" => "https://store.test", _ => null };
        Mode.Now = () => now;
        settings = AppSettings.Memory();
        return new UpgradeModel(settings);
    }

    public static async Task RunAsync()
    {
        var now = DateTimeOffset.FromUnixTimeSeconds(1_780_000_000);

        // The license fetch: it asks again on 402, stops at 404 and 400, and reads the license from the store's JSON.
        var n = 0;
        StoreClient.Http = new HttpClient(new FakeStore(_ => Task.FromResult(++n < 3 ? FakeStore.Json(402, "{}") : FakeStore.Json(200, $$"""{"license":"{{Vectors.Engine}}"}"""))));
        Model(now, out _, out _, out _);
        T.Check(await StoreClient.FetchLicenseAsync(Sid, Plan.Engine) == Vectors.Engine && n == 3, "the license is fetched, asking again while the payment hasn't cleared (402)");
        var urls = new FakeStore(_ => Task.FromResult(FakeStore.Json(200, $$"""{"license":"{{Vectors.Member}}"}""")));
        StoreClient.Http = new HttpClient(urls);
        await StoreClient.FetchLicenseAsync(Sid, Plan.Annual);
        T.Check(urls.Urls[0] == $"/api/membership/license?session_id={Sid}", "a membership's license comes from the membership route");
        StoreClient.Http = new HttpClient(new FakeStore(_ => Task.FromResult(FakeStore.Json(402, "{}"))));
        try { await StoreClient.FetchLicenseAsync(Sid, Plan.Engine, TimeSpan.FromSeconds(1)); T.Check(false, "a payment that never clears gives up"); }
        catch (StoreException e) { T.Check(e.Status == 402, "a payment that never clears gives up after the wait (402)"); }
        StoreClient.Http = new HttpClient(new FakeStore(_ => Task.FromResult(FakeStore.Json(404, "{}"))));
        try { await StoreClient.FetchLicenseAsync(Sid, Plan.Engine); T.Check(false, "404"); } catch (StoreException e) { T.Check(e.Status == 404, "an unknown session is a 404 and is not asked again"); }
        try { await StoreClient.FetchLicenseAsync("nope", Plan.Engine); T.Check(false, "bad id"); } catch (StoreException e) { T.Check(e.Status == 400, "a malformed session id is refused before asking"); }
        StoreClient.Http = new HttpClient(new FakeStore(_ => throw new HttpRequestException("down")));
        try { await StoreClient.FetchLicenseAsync(Sid, Plan.Engine); T.Check(false, "down"); } catch (StoreException e) { T.Check(e.Status == 0, "no answer is status 0"); }

        // A purchase: the page says complete, the license is fetched, checked, saved; the pending entry goes.
        StoreClient.Http = new HttpClient(new FakeStore(_ => Task.FromResult(FakeStore.Json(200, $$"""{"license":"{{Vectors.Engine}}"}"""))));
        var um = Model(now, out var ef, out _, out var st);
        um.Open(Plan.Engine); um.Proceed();
        var tok = um.Token;
        await um.CompletedAsync(new StoreLink.Complete(Sid, "engine"), tok);
        T.Check(um.Engine is { Purchase: "0123456789abcdef" } && File.Exists(ef) && um.Pending.Count == 0 && !um.PanelOpen && um.Error is null, "a completed purchase is fetched, verified, saved and its pending entry removed");
        T.Check(EngineLicense.Stored(ef) == Vectors.Engine, "the saved license is the one the store sent");

        // Manage billing: only Stripe's portal host is shown, and the store's answer is read strictly.
        T.Check(BillingLink.IsPortalUrl("https://billing.stripe.com/p/session/test_abc") && !BillingLink.IsPortalUrl("http://billing.stripe.com/p/x") && !BillingLink.IsPortalUrl("https://evil.example/p/x") &&
                !BillingLink.IsPortalUrl("https://billing.stripe.com.evil.example/x") && !BillingLink.IsPortalUrl("https://u@billing.stripe.com/x") && !BillingLink.IsPortalUrl("https://billing.stripe.com:8443/x"),
                "the portal address on billing.stripe.com is accepted; http, other hosts, lookalikes, userinfo and other ports are not");
        T.Check(StoreLink.AllowsNavigation("https://billing.stripe.com/p/session/test_abc", new Uri("https://glassgames.dev"), mainFrame: true), "the purchase panel's navigation rule lets the main frame go to billing.stripe.com");
        var site = new Uri("https://glassgames.dev");
        T.Check(BillingLink.IsReturn("https://glassgames.dev/membership/?billing=done", site) && !BillingLink.IsReturn("https://glassgames.dev/membership/", site) && !BillingLink.IsReturn("https://evil.example/membership/?billing=done", site), "Stripe's return to the site is the cue to close, on the site's own origin only");
        T.Check(BillingLink.ParsePortal(200, """{"url":"https://billing.stripe.com/p/session/x"}""") == "https://billing.stripe.com/p/session/x", "the store's portal address is used");
        foreach (var (code, body) in new[] { (200, """{"url":"https://evil.example/x"}"""), (200, "nope"), (404, "{}"), (401, "{}"), (429, "{}"), (0, "") })
        {
            try { BillingLink.ParsePortal(code, body); T.Check(false, $"portal {code} refused"); } catch (StoreException) { T.Check(true, $"portal answer {code} refused"); }
        }
        var posts = new FakeStore(r => Task.FromResult(r.Method == HttpMethod.Post ? FakeStore.Json(200, """{"url":"https://billing.stripe.com/p/session/y"}""") : FakeStore.Json(404, "{}")));
        StoreClient.Http = new HttpClient(posts);
        T.Check(await BillingLink.PortalUrlAsync(Vectors.Member, new Uri("https://store.test")) == "https://billing.stripe.com/p/session/y" && posts.Urls[0] == "/api/billing/portal", "the portal is asked for on the store's billing route");
        T.Check(!await BillingLink.AvailableAsync(Vectors.Engine, new Uri("https://store.test")), "an engine license with no customer shows no billing button (404)");
        T.Check(EngineInstall.Percent("Downloading 40%") == 40 && EngineInstall.Percent("Download verified") is null, "ggd's progress line is read");
        T.Check(EngineStatus.Parse("""{"installed":true,"version":"0.1.0","latest":"0.2.0","updateAvailable":true,"mcp":false}""") == new EngineStatus(true, "0.1.0", "0.2.0", true, false), "ggd engine status --json is read");
        T.Check(EngineInstall.Result("""{"ok":true,"action":"installed"}""", "") is null && EngineInstall.Result("""{"ok":false,"message":"REFUSED: x"}""", "") == "REFUSED: x", "ggd engine install's result is read");
        // ggd's answers nest objects: the answer is the last stdout line that begins with "{", whole (found live: "ggd didn't answer.").
        const string Real = """{"ok":true,"action":"installed","version":"0.1.0","path":"/x/ggengine","mcp":"registered","mcpConfig":{"mcpServers":{"ggengine":{"command":"/x/bin/ggengine","args":["mcp"]}}},"message":"Registered the ggengine MCP server with Claude Code."}""";
        var real = EngineInstall.Parse(Real + "\n", "Downloading 40%\n");
        T.Check(real is { Answered: true, Ok: true, Mcp: "registered" } && real.McpConfig!.Contains("\"ggengine\"") && EngineInstall.Result(Real, "") is null && real.Failure is null, "ggd's real install answer, with the nested mcpConfig, is read whole");
        var noAgent = EngineInstall.Parse("""{"ok":false,"action":"declined","mcp":"no-agent","mcpConfig":{"mcpServers":{"ggengine":{"command":"C:\\x\\ggengine.exe","args":["mcp"]}}},"message":"Claude Code wasn't found; add this server to your agent's MCP settings:"}""", "");
        T.Check(noAgent is { Ok: false, Mcp: "no-agent", Failure: null } && noAgent.McpConfig!.Contains("mcpServers"), "no Claude Code: the MCP server to add by hand is kept, and it is not an install failure");
        T.Check(EngineInstall.Parse("progress\n" + Real + "\n", "").Mcp == "registered" && EngineInstall.Parse("""{"ok":false,"message":"REFUSED: x"}""", "").Failure == "REFUSED: x", "the last line that begins with { is the answer; an install that failed says why");
        T.Check(EngineInstall.Result("not json", "oops\n")!.StartsWith("ggd didn't answer") && !EngineInstall.Parse("", "").Answered, "no answer at all is said plainly");
        T.Check(EngineStatus.Parse("""{"installed":true,"version":"0.1.0","mcp":true,"mcpConfig":{"a":{"b":1}}}""") is { Installed: true, Mcp: true }, "a status with a nested object is read");

        // A late completion from an earlier purchase (an older token) is ignored.
        var calls = new FakeStore(_ => Task.FromResult(FakeStore.Json(200, $$"""{"license":"{{Vectors.Engine}}"}""")));
        StoreClient.Http = new HttpClient(calls);
        um = Model(now, out ef, out _, out st);
        um.Open(Plan.Engine); um.Proceed();
        var old = um.Token;
        um.ClosePanel();
        um.Open(Plan.Annual); um.Proceed();
        await um.CompletedAsync(new StoreLink.Complete(Sid, "engine"), old);
        T.Check(calls.Calls == 0 && um.Engine is null && um.Pending.Count == 0 && um.Stage == Stage.Paying, "a late completion from an earlier purchase is ignored");
        await um.CompletedAsync(new StoreLink.Complete(Sid, "engine"), um.Token - 1);
        T.Check(calls.Calls == 0, "a completion with any token but the current one is ignored");

        // A close while the license is being fetched: nothing unlocks from the old purchase, and the pending entry stays for the retry.
        var gate = new TaskCompletionSource();
        var slow = new FakeStore(async _ => { await gate.Task; return FakeStore.Json(200, $$"""{"license":"{{Vectors.Engine}}"}"""); });
        StoreClient.Http = new HttpClient(slow);
        um = Model(now, out ef, out _, out st);
        um.Open(Plan.Engine); um.Proceed();
        var first = um.CompletedAsync(new StoreLink.Complete(Sid, "engine"), um.Token);
        await Task.Delay(50);
        // The pending retry must skip the id that is in flight.
        await um.RetryPendingAsync();
        T.Check(slow.Calls == 1 && um.Pending.Count == 1, "the pending retry skips a session that is already being fetched");
        um.ClosePanel();
        gate.SetResult();
        await first;
        T.Check(um.Engine is null && um.Pending.Count == 1, "a purchase closed meanwhile does not unlock on its own; its entry waits for the retry");
        await um.RetryPendingAsync();
        T.Check(um.Engine is not null && um.Pending.Count == 0, "and the retry then gets the key");

        // 404: the entry is dropped and the copy says what to do.
        StoreClient.Http = new HttpClient(new FakeStore(_ => Task.FromResult(FakeStore.Json(404, "{}"))));
        um = Model(now, out ef, out _, out st);
        um.Open(Plan.Engine); um.Proceed();
        await um.CompletedAsync(new StoreLink.Complete(Sid, "engine"), um.Token);
        T.Check(um.Pending.Count == 0 && um.Error == "We couldn't find that payment. If you were charged, use the key from your email.", "a 404 drops the pending entry and says to use the key from the email");
        st.Set("purchase.pending", PendingPurchases.Encode(PendingPurchases.Remember([], Sid, "engine", now)));
        await um.RetryPendingAsync();
        T.Check(um.Pending.Count == 0 && um.Error == UpgradeModel.NotFound, "a retry's 404 drops the entry too");
        // A server error keeps it, and the retry is quiet.
        StoreClient.Http = new HttpClient(new FakeStore(_ => Task.FromResult(FakeStore.Json(503, "{}"))));
        um = Model(now, out ef, out _, out st);
        st.Set("purchase.pending", PendingPurchases.Encode(PendingPurchases.Remember([], Sid, "engine", now)));
        await um.RetryPendingAsync();
        T.Check(um.Pending.Count == 1 && um.Error is null, "a server error keeps the entry and says nothing");
        // A bad license from the store is never kept.
        StoreClient.Http = new HttpClient(new FakeStore(_ => Task.FromResult(FakeStore.Json(200, $$"""{"license":"{{Vectors.EngineByOtherKey}}"}"""))));
        um = Model(now, out ef, out _, out st);
        um.Open(Plan.Engine); um.Proceed();
        await um.CompletedAsync(new StoreLink.Complete(Sid, "engine"), um.Token);
        T.Check(um.Engine is null && !File.Exists(ef) && um.Error == "That license doesn't check out.", "a license the store signed with another key is refused and not saved");

        // Unlock links and pastes: either kind, either host; the signature decides.
        um = Model(now, out ef, out var mf, out st);
        um.Handle($"glassgames://membership/unlock?license={Vectors.Engine}");
        T.Check(um.Engine is not null && File.Exists(ef), "an engine license under the membership host unlocks the engine");
        um.Handle($"glassgames://engine/unlock?license={Vectors.Member}");
        T.Check(um.Member is { Member: "0123456789abcdef" } && File.Exists(mf) && um.Surface == 2, "a membership license under the engine host unlocks the membership");
        um.Handle($"glassgames://engine/unlock?license={Vectors.MemberByOtherKey}");
        T.Check(um.Member!.Member == "0123456789abcdef" && um.Error is not null, "a license signed by another key changes nothing");
        um.Handle("glassgames://evil/unlock?license=" + Vectors.MemberRenewed);
        T.Check(um.Member.Exp == 1797076000, "a link on another host does nothing");
        um.Handle($"glassgames://engine/unlock?license={Vectors.MemberOtherId}");
        T.Check(um.Member.Member == "0123456789abcdef", "another member's license doesn't replace the member's own");

        // The membership's renewal: daily, and what it says.
        const long exp = 1_797_076_000;
        async Task<(UpgradeModel, FakeStore)> Renew(double daysLeft, Func<HttpRequestMessage, Task<HttpResponseMessage>> a)
        {
            var store = new FakeStore(a);
            StoreClient.Http = new HttpClient(store);
            var t = DateTimeOffset.FromUnixTimeSeconds(exp - (long)(daysLeft * 86_400));
            var m = Model(t, out _, out var memberFile, out _);
            EngineLicense.Save(Vectors.Member, memberFile);
            m.Reload();
            await m.RefreshMembershipAsync();
            return (m, store);
        }
        var (r, s2) = await Renew(2, _ => Task.FromResult(FakeStore.Json(200, $$"""{"license":"{{Vectors.MemberRenewed}}"}""")));
        T.Check(r.Member?.Exp == 1_828_612_000 && r.RenewalNote is null, "a renewal within the window replaces the license (same member)");
        (r, _) = await Renew(2, _ => Task.FromResult(FakeStore.Json(200, $$"""{"license":"{{Vectors.MemberOtherId}}"}""")));
        T.Check(r.Member?.Exp == exp && r.RenewalNote == UpgradeModel.RenewLater, "a renewed license of another member id is refused");
        (r, _) = await Renew(2, _ => Task.FromResult(FakeStore.Json(200, $$"""{"license":"{{Vectors.MemberByOtherKey}}"}""")));
        T.Check(r.Member?.Exp == exp, "a renewed license signed by another key is refused");
        (r, _) = await Renew(2, _ => Task.FromResult(FakeStore.Json(404, "{}")));
        T.Check(r.RenewalNote == "We couldn't renew your membership license yet. We'll try again." && r.Member is not null, "a 404 within 3 days of the end says it will try again");
        (r, _) = await Renew(2, _ => Task.FromResult(FakeStore.Json(503, "{}")));
        T.Check(r.RenewalNote == UpgradeModel.RenewLater, "a server error says the same");
        (r, _) = await Renew(2, _ => throw new HttpRequestException("down"));
        T.Check(r.RenewalNote == UpgradeModel.RenewLater && r.Member is not null, "no network says the same");
        (r, _) = await Renew(5, _ => Task.FromResult(FakeStore.Json(503, "{}")));
        T.Check(r.RenewalNote is null && r.Member is not null, "with more than 3 days left, a failed renewal says nothing");
        (r, _) = await Renew(2, _ => Task.FromResult(FakeStore.Json(409, """{"status":"past_due"}""")));
        T.Check(r.RenewalNote == $"Stripe is retrying your card. Your membership stays on until {Words.Date(DateTimeOffset.FromUnixTimeSeconds(exp))}." && r.Member is not null, "a 409 past_due says Stripe is retrying the card and the membership stays on");
        (r, _) = await Renew(2, _ => Task.FromResult(FakeStore.Json(409, """{"status":"other"}""")));
        T.Check(r.Member is not null && r.RenewalNote is null || r.RenewalNote == UpgradeModel.RenewLater, "a 409 that isn't past_due is not taken for it");
        (r, _) = await Renew(2, _ => Task.FromResult(FakeStore.Json(402, "{}")));
        T.Check(r.RenewalNote == "Membership ended" && r.Stopping && r.Member is not null, "a 402 before the end says Membership ended, and it stops at its date");
        (r, _) = await Renew(-1, _ => Task.FromResult(FakeStore.Json(402, "{}")));
        T.Check(r.RenewalNote == "Membership ended" && r.Member is null && r.Ended is not null, "a 402 after the end: the membership has ended");

        // Daily: asked once, not again the same day, again the next.
        var counting = new FakeStore(_ => Task.FromResult(FakeStore.Json(503, "{}")));
        StoreClient.Http = new HttpClient(counting);
        var at = DateTimeOffset.FromUnixTimeSeconds(exp - 2 * 86_400);
        um = Model(at, out _, out mf, out st);
        EngineLicense.Save(Vectors.Member, mf);
        um.Reload();
        await um.RefreshMembershipAsync();
        Mode.Now = () => at.AddHours(5);
        await um.RefreshMembershipAsync();
        T.Check(counting.Calls == 1, "a failed renewal is tried again only the next day, not on every sync");
        Mode.Now = () => at.AddHours(25);
        await um.RefreshMembershipAsync();
        T.Check(counting.Calls == 2, "and it is tried again a day later");

        // Sync does nothing in a demo.
        Mode.Now = () => DateTimeOffset.UtcNow;
    }
}
