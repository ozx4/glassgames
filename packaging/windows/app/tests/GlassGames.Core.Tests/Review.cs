using System.Net;
using System.Numerics;
using System.Text;
using GlassGames.Engine;
using GlassGames.Licensing;
using GlassGames.Manage;
using GlassGames.Setup;
using GlassGames.ViewModels;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;
using Org.BouncyCastle.Security;

namespace GlassGames.Tests;

/// <summary>The independent security review's cases (its harness), and a test for each fix that followed.</summary>
internal static class Review
{
    private const string M = """{"v":1,"product":"glassgames-membership","plan":"annual","member":"0123456789abcdef","iat":100,"exp":200}""";

    public static void Run()
    {
        // Ed25519: a signature with S + L (the same signature, written another way) is refused; so is a second spelling of the same bytes.
        var priv = new Ed25519PrivateKeyParameters(new SecureRandom());
        var pk = PublicKey.FromRaw(priv.GeneratePublicKey().GetEncoded())!;
        string Mk(string prefix, string json, byte[]? sig = null)
        {
            var b = B64Url.Encode(Encoding.UTF8.GetBytes(json));
            var s = new Ed25519Signer();
            s.Init(true, priv);
            var m = Encoding.ASCII.GetBytes(prefix + b);
            s.BlockUpdate(m, 0, m.Length);
            return prefix + b + "." + B64Url.Encode(sig ?? s.GenerateSignature());
        }
        const string j = """{"v":1,"product":"glassgames-engine","sku":"engine","purchase":"0123456789abcdef","iat":1765540000}""";
        var good = Mk("gge1.", j);
        T.Check(EngineLicense.Verify(good, pk) is not null, "review: a license made here verifies");
        var sig = B64Url.Decode(good.Split('.')[2])!;
        var L = BigInteger.Parse("7237005577332262213973186563042994240857116359379907606001950938285454250989");
        var s2 = (new BigInteger(sig[32..], isUnsigned: true) + L).ToByteArray(isUnsigned: true);
        Array.Resize(ref s2, 32);
        T.Check(EngineLicense.Verify(Mk("gge1.", j, [.. sig[..32], .. s2]), pk) is null, "review: a signature with S+L is refused");
        var gs = good.Split('.');
        const string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        var alt = gs[2][..^1] + alphabet[alphabet.IndexOf(gs[2][^1]) + 1];
        T.Check(EngineLicense.Verify($"{gs[0]}.{gs[1]}.{alt}", pk) is null && B64Url.Decode(alt) is null, "review: a signature text with non-zero trailing bits is not base64url (one signature, one spelling)");

        // Membership payload rules.
        T.Check(Membership.Read(Mk("ggm1.", M), pk) is not null && Membership.Read(Mk("ggm1.", M.Replace("\"exp\":200", "\"exp\":100")), pk) is null, "review: a membership needs exp after iat");
        T.Check(Membership.Read(Mk("ggm1.", M.Replace("\"v\":1", "\"v\":1.0")), pk) is null, "review: a version written 1.0 is refused");
        T.Check(Membership.Read(Mk("ggm1.", M.Replace("\"plan\":\"annual\"", "\"plan\":\"annual\",\"plan\":\"lifetime\"")), pk) is null, "review: a duplicate plan key (last one wins, and it isn't a plan) is refused");

        // Which address: the baked one wins, and a bad baked one is never replaced by the environment's.
        var env = new Dictionary<string, string> { ["GG_STORE_URL"] = "https://attacker.example", ["GG_LICENSE_PUBKEY"] = "ENVKEY" };
        var old = GgEnv.Get;
        GgEnv.Get = n => env.GetValueOrDefault(n);
        T.Check(EngineLicense.Pick("htp:/x", "GG_STORE_URL", "http://127.0.0.1:8795").Host == "127.0.0.1", "review: an invalid baked address is the development one, never the environment's");
        T.Check(EngineLicense.Pick("https://glassgames.dev", "GG_STORE_URL", "http://127.0.0.1:8795").Host == "glassgames.dev", "review: a good baked address wins over the environment");
        T.Check(EngineLicense.Pick("http://evil.example/x?q", "GG_STORE_URL", "http://127.0.0.1:8795").Host == "127.0.0.1", "review: a baked address with a path, a query or plain http off the machine is refused");
        T.Check(EngineLicense.KeyText("") == "ENVKEY" && EngineLicense.KeyText("BAKED") == "BAKED", "review: the environment's key counts only with none baked");
        GgEnv.Get = old;
        foreach (var good1 in new[] { "https://glassgames.dev", "https://glassgames.dev/", "https://glassgames.dev:8443", "http://127.0.0.1:4334", "http://localhost:4334/" })
            T.Check(EngineLicense.Valid(good1) is not null, $"review: an origin: {good1}");
        foreach (var bad in new[] { "https://glassgames.dev/x", "https://glassgames.dev/?q", "https://glassgames.dev/#f", "https://u@glassgames.dev", "https://u:p@glassgames.dev/", "http://glassgames.dev", "http://127.0.0.1.evil.example", "ftp://glassgames.dev", "https://glassgames.dev\\@evil.example", "https:///x", "glassgames.dev", "https://glassgames.dev //x", "" })
            T.Check(EngineLicense.Valid(bad) is null, $"review: not an origin: {bad}");

        // Unlock links, as the review's table has them.
        static string? Link(string s) => EngineLicense.LicenseFromUnlock(s);
        T.Check(Link("glassgames://engine/unlock?license=abc") == "abc" && Link("glassgames://membership/unlock?license=abc") == "abc", "review: both hosts");
        foreach (var bad in new[]
        {
            "GLASSGAMES://engine/unlock?license=abc", "glassgames://engine:/unlock?license=abc", "glassgames://engine:80/unlock?license=abc", "glassgames://u@engine/unlock?license=abc",
            "glassgames://engine/unlock/?license=abc", "glassgames://engine/unlock?license=abc#x", "glassgames://engine/unlock?x=1&license=abc&license=def",
            "glassgames://engine/unlock?license=a%00b", "glassgames://engine/unlock?license=a+b", "glassgames://engine/unlock?license=" + new string('a', 4096),
            "glassgames://engine//unlock?license=abc", "glassgames://engine/./unlock?license=abc", "glassgames://engine/x/../unlock?license=abc", "glassgames://engine/%75nlock?license=abc",
            "glassgames://engine\\unlock?license=abc", "glassgames://ENGINE/unlock?license=abc", "glassgames://engine/unlock?license=abc\"  --x", " glassgames://engine/unlock?license=abc",
            "glassgames:///engine/unlock?license=abc", "glassgames://engine.evil/unlock?license=abc", "glassgames://engine/unlock?license=a b",
        })
            T.Check(Link(bad) is null, $"review: unlock link refused: {bad.Replace("\0", "\\0")}");
        T.Check(Link("glassgames://engine/unlock?license=" + new string('a', 4095)) is not null, "review: a license of 4095 characters is the longest");

        // The hand-off between launches takes only "activate" or a good link.
        T.Check(EngineLicense.Handoff("activate") == "activate" && EngineLicense.Handoff("glassgames://engine/unlock?license=gge1.abc.def") is not null, "review: the hand-off takes activate and a link");
        T.Check(EngineLicense.Handoff("ACTIVATE") is null && EngineLicense.Handoff("") is null && EngineLicense.Handoff("https://glassgames.dev") is null && EngineLicense.Handoff("glassgames://engine/unlock") is null
                && EngineLicense.Handoff("glassgames://engine/other?license=x") is null && EngineLicense.Handoff("calc.exe") is null && EngineLicense.Handoff("activate\nx") is null, "review: the hand-off drops everything else");

        // Navigation and origins.
        var site = new Uri("https://glassgames.dev");
        string[] sameSite = ["https://glassgames.dev/x", "https://GLASSGAMES.DEV:443/x"];
        string[] notSite = ["https://glassgames.dev./x", "https://glassgames.dev:444/x", "http://glassgames.dev/x", "https://glassgames.dev@evil.com/", "https://evil.com\\@glassgames.dev/", "https://glassgames.dev%2eevil.com/", "https://xn--glssgames-0ib.dev/", "https://glassgames.dev\\.evil.com/"];
        foreach (var u in sameSite) T.Check(StoreLink.SameOrigin(u, site) && StoreLink.AllowsNavigation(u, site, true), $"review: the site's own: {u}");
        foreach (var u in notSite) T.Check(!StoreLink.SameOrigin(u, site) && !StoreLink.AllowsNavigation(u, site, true), $"review: not the site: {u}");
        T.Check(!StoreLink.AllowsNavigation("https://js.stripe.com:8443/", site, true) && StoreLink.AllowsNavigation("https://js.stripe.com:443/v3", site, true) && StoreLink.AllowsNavigation("https://js.stripe.com/v3", site, true), "review: Stripe's pages in the main frame are on the default port");
        T.Check(!StoreLink.AllowsNavigation("https://stripe.com.evil.com/", site, true) && !StoreLink.AllowsNavigation("https://evilstripe.com/", site, true) && !StoreLink.AllowsNavigation("https://x.stripe.com.evil.com/", site, true), "review: look-alikes of Stripe in the main frame");
        T.Check(StoreLink.Completion("""{"event":"complete","sessionId":"cs_test_abcdefgh12","plan":"engine"}""", "https://glassgames.dev/engine/checkout/", site) is not null, "review: a message from the site's page");
        T.Check(StoreLink.Completion("""{"event":"complete","sessionId":"cs_test_abcdefgh12","plan":"engine","plan":"monthly"}""", "https://glassgames.dev/", site) is null, "review: a message with a duplicate key is refused");
        T.Check(StoreLink.Completion("""{"event":"complete","sessionId":"cs_test_abcdefgh12\n","plan":"engine"}""", "https://glassgames.dev/", site) is null && !StoreLink.IsSession("cs_test_\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668"), "review: a session id with a newline or a non-ASCII digit is refused");
        T.Check(!Opener.Openable("http://example.com/") && !Opener.Openable("file:///c:/x") && !Opener.Openable("glassgames://engine/unlock?license=x") && !Opener.Openable("https://u@example.com/") && Opener.Openable("https://tailscale.com/download/windows"), "review: only https links are opened in the browser");

        // Arguments to ggd: --json before the "--" that ends the options; no value starting with a dash gets through setup's flags.
        T.Check(Ggd.CallArgs(["host", "approve", "--role", "dev", "--", "-x"]).SequenceEqual(["host", "approve", "--role", "dev", "--json", "--", "-x"]) && Ggd.CallArgs(["host", "status"]).SequenceEqual(["host", "status", "--json"]), "review: --json goes before the -- that ends the options");
        T.Check(SetupModel.Guard(["--host", "--github", "-x/y"]).Count == 0 && SetupModel.Guard(["--join", "--evil"]).Count == 0 && SetupModel.Guard(["--host", "--github", "a/b"]).Count == 3, "review: a setup value that starts with a dash is refused");
        var s = new SetupModel(AppSettings.Memory());
        s.A.Side = Side.Host; s.A.GameKind = "github"; s.A.Github = "-evil/x";
        T.Check(!s.GameOK, "review: a GitHub repo whose owner starts with a dash is no game");
        s.A.Side = Side.Join; s.A.CloneDir = "-x"; s.A.JoinLine = "--join glassgames --repo a/b";
        T.Check(s.AnswerFlags.Count == 0, "review: a clone folder that isn't a drive path gives no flags");
        s.A.CloneDir = @"C:\Dev"; s.A.JoinLine = "--join glassgames --repo a/b --invite http://evil.example/x";
        T.Check(s.AnswerFlags.Count == 0, "review: an invite that isn't Tailscale's gives no flags");
        T.Check(JoinLine.Parse("--join --evil --repo a/b") is null && JoinLine.Parse("--join -x --repo a/b") is null && JoinLine.Parse("--join a_b --repo a/b") is null && JoinLine.Parse("--join glass.games-2 --repo a/b")!.Host == "glass.games-2", "review: the studio's name is a host name");
        T.Check(!GameName.IsRepo("./x") && !GameName.IsRepo("a/..") && !GameName.IsRepo("../b") && !GameName.IsRepo("a/.") && !GameName.IsRepo("-a/b") && !GameName.IsRepo("a/-b") && GameName.IsRepo("a.b/c-d") && JoinLine.Parse("--join g --repo ../x")!.RepoOK == false, "review: a repo with . or .. or a leading dash is refused");

        // Programs and paths.
        T.Check(Tools.Which("git", @"git;.;..\bin;\\server\share;C:\bin", null, p => p is "git.exe" or @"..\bin\git.exe" or @"\\server\share\git.exe" or @".\git.exe") is null, "review: only drive-rooted PATH entries are searched");
        T.Check(Tools.Which("git", @"git;C:\bin", null, p => p.StartsWith(@"C:\bin") && p.EndsWith("git.exe")) is { } found && found.StartsWith(@"C:\bin"), "review: a rooted entry is found");
        var start = Opener.TerminalStart([@"C:\ggd'; calc; '\ggd.exe", "open"], "title'; calc; '");
        T.Check(start.FileName.EndsWith(@"WindowsPowerShell/v1.0/powershell.exe") || start.FileName.EndsWith(@"WindowsPowerShell\v1.0\powershell.exe"), "review: PowerShell is started by its absolute path");
        T.Check(start.ArgumentList.All(a => !a.Contains("calc")) && start.Environment["GG_TERM_ARGV"]!.Contains("calc") && start.Environment["GG_TERM_TITLE"]!.Contains("calc") && !start.UseShellExecute, "review: values reach the terminal through the environment only, never as code");
        var encoded = start.ArgumentList[^1];
        T.Check(Encoding.Unicode.GetString(Convert.FromBase64String(encoded)) == Opener.TerminalScript && !Opener.TerminalScript.Contains('\'') , "review: the script PowerShell runs is the constant one");
    }

    public static async Task RunAsync()
    {
        GgEnv.Get = _ => null;
        // A renewal that can't be written down: no throw, the old license stays, one failed step never ends a sync.
        var dir = Path.Combine(Path.GetTempPath(), "ggr-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var priv = new Ed25519PrivateKeyParameters(new SecureRandom());
        string Mk(string json)
        {
            var b = B64Url.Encode(Encoding.UTF8.GetBytes(json));
            var s = new Ed25519Signer();
            s.Init(true, priv);
            var m = Encoding.ASCII.GetBytes("ggm1." + b);
            s.BlockUpdate(m, 0, m.Length);
            return "ggm1." + b + "." + B64Url.Encode(s.GenerateSignature());
        }
        var mf = Path.Combine(dir, "mem");
        File.WriteAllText(mf, Mk(M));
        var fresh = Mk(M.Replace("\"exp\":200", "\"exp\":99999999999"));
        var envs = new Dictionary<string, string> { ["GG_MEMBERSHIP_FILE"] = mf, ["GG_LICENSE_FILE"] = Path.Combine(dir, "eng"), ["GG_LICENSE_PUBKEY"] = B64Url.Encode(priv.GeneratePublicKey().GetEncoded()) };
        GgEnv.Get = n => envs.GetValueOrDefault(n);
        Mode.Now = () => DateTimeOffset.FromUnixTimeSeconds(150);
        StoreClient.Http = new HttpClient(new FakeStore(_ => Task.FromResult(FakeStore.Json(200, $$"""{"license":"{{fresh}}"}"""))));
        var um = new UpgradeModel(AppSettings.Memory());
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(dir, UnixFileMode.UserRead | UnixFileMode.UserExecute);
            try { await um.RefreshMembershipAsync(); T.Check(um.Member is { Exp: 200 }, "review: a renewal that can't be saved keeps the old license and doesn't throw"); }
            catch (Exception e) { T.Check(false, $"review: a renewal that can't be saved threw {e.GetType().Name}"); }
            File.SetUnixFileMode(dir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        // Save cleans up after a failed move: the target is a folder, so the move fails.
        var target = Path.Combine(dir, "isadir");
        Directory.CreateDirectory(target);
        try { EngineLicense.Save("gge1.x.y", target); T.Check(false, "review: saving over a folder fails"); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { T.Check(!Directory.EnumerateFiles(dir, ".engine-license.*").Any(), "review: a failed save leaves no temp file behind"); }
        // A step that throws doesn't stop a sync (the folder here is gone, so Reload and the others meet nothing but missing files).
        StoreClient.Http = new HttpClient(new FakeStore(_ => throw new InvalidOperationException("boom")));
        try { await um.SyncAsync(); T.Check(true, "review: a sync survives a step that throws"); }
        catch (Exception e) { T.Check(false, $"review: a sync threw {e.GetType().Name}"); }

        // The store's replies: no redirect is followed, and an answer over 64 KB is no answer.
        using var l = new HttpListener();
        int ports = FreePort();
        l.Prefixes.Add($"http://127.0.0.1:{ports}/");
        l.Start();
        var hits = 0;
        _ = Task.Run(async () =>
        {
            while (l.IsListening)
            {
                HttpListenerContext c;
                try { c = await l.GetContextAsync(); } catch (Exception) { return; }
                hits++;
                if (c.Request.Url!.AbsolutePath.Contains("/big"))
                {
                    c.Response.OutputStream.Write(new byte[200_000]);
                }
                else
                {
                    c.Response.StatusCode = 302;
                    c.Response.RedirectLocation = $"http://127.0.0.1:{ports}/big";
                }
                c.Response.Close();
            }
        });
        StoreClient.Http = StoreClient.CreateDefault();
        try { await StoreClient.FetchLicenseAsync("cs_test_a1B2c3D4e5F6g7H8", Plan.Engine, null, new Uri($"http://127.0.0.1:{ports}")); T.Check(false, "review: a redirect is not followed"); }
        catch (StoreException e) { T.Check(e.Status == 302 && hits == 1, $"review: a redirect is not followed (answered {e.Status}, {hits} request)"); }
        var big = StoreClient.CreateDefault();
        try { using var r = await big.GetAsync($"http://127.0.0.1:{ports}/big"); await r.Content.ReadAsStringAsync(); T.Check(false, "review: a 200 KB answer is refused"); }
        catch (HttpRequestException) { T.Check(true, "review: an answer over 64 KB is refused"); }
        l.Stop();

        // ggd installs through a random temp name, and leaves nothing else.
        var bin = Path.Combine(dir, "bin");
        var src = Path.Combine(dir, "ggd-src.exe");
        File.WriteAllText(src, "x");
        GgEnv.Get = n => n switch { "GG_PREFIX" => bin, "GG_GGD" => src, _ => null };
        Installer.Install();
        Installer.Install();
        T.Check(Directory.GetFiles(bin).Select(Path.GetFileName).SequenceEqual(["ggd.exe"]), "review: installing twice leaves only ggd.exe (no temp files)");
        GgEnv.Get = _ => null;
        try { Directory.Delete(dir, true); } catch (IOException) { }
    }

    private static int FreePort()
    {
        var l = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        l.Start();
        var p = ((IPEndPoint)l.LocalEndpoint).Port;
        l.Stop();
        return p;
    }
}
