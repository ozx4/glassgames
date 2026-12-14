// The setup window's engine, checked against a real ggd, with nothing outside a throwaway folder touched:
//
//   packaging/macos/check-engine.sh [GGD]
//
// It installs ggd into the folder (as the Install step does), adds the PATH line twice (it must appear once), reads
// `ggd setup status --json` for a host and a joiner with the answers the window passes, records a step as the run
// step's keys do, and reads a host's line, a PowerShell line and a git config as the window does. The script sets
// HOME-free overrides: GG_GGD, GG_PREFIX, GG_PROFILE, and XDG_CONFIG_HOME for ggd's own state.
import CryptoKit
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) {
    print("\(ok ? "ok  " : "FAIL") \(what)")
    if !ok { failures += 1 }
}

@main
struct CheckEngine {
    static func main() async {
        let tmp = URL(fileURLWithPath: Env.process["GG_CHECK_DIR"]!)

        // The host's line and the PowerShell one carry the same flags; a bare name is a studio's name.
        let unix = JoinLine.parse("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join GlassGames --repo example/my-game --invite https://login.tailscale.com/admin/invite/AbC123")
        check(unix == JoinLine(host: "glassgames", repo: "example/my-game", invite: "https://login.tailscale.com/admin/invite/AbC123"), "the host's line: studio, repo and invite")
        check(unix?.repoOK == true && unix?.inviteOK == true, "the host's line: repo and invite are well formed")
        let ps = JoinLine.parse("& ([scriptblock]::Create((irm https://glassgames.dev/install.ps1))) --join studio-2 --repo 'example/my-game'")
        check(ps?.host == "studio-2" && ps?.repo == "example/my-game" && ps?.invite == "", "the PowerShell line")
        check(JoinLine.parse("glassgames")?.host == "glassgames", "a bare studio name")
        let local = JoinLine.parse("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --new-workspace")
        check(local?.newWorkspace == true && local?.repo == "", "a local host's line: a new workspace, no repo")
        check(unix?.newWorkspace == false, "a line with a repo clones it")
        let studio = JoinLine.parse("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo studio:workspace-1a2b3c4d")
        check(studio?.fromStudio == "workspace-1a2b3c4d" && studio?.newWorkspace == false, "a line that clones through the studio")
        check(JoinLine.parse("--join glassgames --repo studio:../x")?.fromStudio == nil, "a studio repo name with a path in it is refused")
        check(JoinLine.parse("hello there") == nil, "words that aren't a line")
        check(JoinLine.parse("--join glassgames --invite https://evil.example/x")?.inviteOK == false, "an invite that isn't Tailscale's is refused")

        // The host's two choices: a folder name from what was typed, a repo as owner/name.
        check(GameName.folder("  My Game! ") == "My-Game", "a game's folder name from what was typed")
        check(GameName.folder("my-game") == "my-game" && GameName.folder("!!!") == "" && GameName.folder("..a..") == "a", "a folder name keeps letters, digits, dots, dashes; empty stays empty")
        check(GameName.isRepo("example/my-game") && !GameName.isRepo("my-game") && !GameName.isRepo("a/b/c"), "owner/name is a repo")
        check(GitHubCLI.owners(me: "ada\n", orgs: "pixel-co\nADA\nbad name\n\n") == ["ada", "pixel-co"], "a new repo's owners: the person first, then their organizations, each once, only GitHub names")
        check(GitHubCLI.owners(me: "", orgs: "") == [], "no owners when gh can't say")

        // What setup prints that the window acts on: the studio's sign-in link (Tailscale's own address only) and the line to send.
        check(SetupLines.signInURL("Sign the studio's machine in to your tailnet: https://login.tailscale.com/a/abc123") == "https://login.tailscale.com/a/abc123", "the studio's sign-in link is read")
        check(SetupLines.signInURL("Sign the studio's machine in to your tailnet: https://evil.example/a/abc") == nil, "a sign-in link that isn't Tailscale's is refused")
        check(SetupLines.joinLine("  curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo studio:my-game") != nil, "the line to send is read from setup's output")
        check(GitHubCLI.Login.code(in: "! First copy your one-time code: AB12-CD34\nPress Enter to open github.com") == "AB12-CD34", "gh's one-time code is read")

        // The game's GitHub repo, from its git config, without git.
        let game = tmp.appendingPathComponent("my-game")
        try! FileManager.default.createDirectory(at: game.appendingPathComponent(".git"), withIntermediateDirectories: true)
        for (url, want) in [("https://github.com/example/my-game.git", "example/my-game"), ("git@github.com:example/my-game.git", "example/my-game"), ("https://gitlab.com/example/my-game", nil)] as [(String, String?)] {
            try! "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = \(url)\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n".write(to: game.appendingPathComponent(".git/config"), atomically: true, encoding: .utf8)
            check(Checkout.github(game) == want, "the GitHub repo of \(url)")
        }
        check(Checkout.isGit(game), "a folder with .git is a checkout")

        // Install, twice (the second replaces the first), and the PATH line, twice (written once).
        do {
            try Installer.install()
            try Installer.install()
            check(FileManager.default.isExecutableFile(atPath: Installer.installed.path), "ggd is installed at \(Installer.installed.path.replacingOccurrences(of: tmp.path, with: "TMP"))")
        } catch { check(false, "install: \(error.localizedDescription)") }
        let v = await Engine.version()
        check(v?.hasPrefix("ggd ") == true, "the installed ggd runs (\(v ?? "nothing"))")
        try! Installer.addToPath()
        try! Installer.addToPath()
        let profile = (try? String(contentsOf: Installer.profile, encoding: .utf8)) ?? ""
        check(profile.components(separatedBy: Installer.profileLine).count == 2, "the PATH line is in the profile once")

        // setup status, with the answers the window passes for a host and for a joiner.
        do {
            let r = try await Engine.status(["--host", "--no-open", "--no-agent", "--repo", game.path, "--github", "example/my-game"])
            check(r.mode == "host" && r.steps.first?.id == "repo", "host: setup status reads (\(r.steps.count) steps, first \(r.steps.first?.id ?? "-"): \(r.steps.first?.status ?? "-"))")
            check(r.steps.contains { $0.id == "github-invites" && $0.outward }, "host: the GitHub invites step is marked as reaching outside")
        } catch { check(false, "host status: \(error.localizedDescription)") }
        do {
            let r = try await Engine.status(["--join", "glassgames", "--repo", "example/my-game", "--dir", tmp.appendingPathComponent("clone").path, "--invite", "https://login.tailscale.com/admin/invite/AbC123"])
            check(r.mode == "join" && r.steps.map(\.id).contains("host-reachable"), "join: setup status reads (\(r.steps.map(\.id).joined(separator: ",")))")
        } catch { check(false, "join status: \(error.localizedDescription)") }

        // A step's key: record "nobody yet" for people, as the run step does, and see it come back done.
        do {
            var lines: [String] = []
            let r = try await Engine.run(["--host", "--repo", game.path, "--hostname", "glassgames", "--no-open", "--only", "people", "--done", "people"]) { lines.append($0) }
            check(r.steps.first { $0.id == "people" }?.status == "done", "a step's key: people is recorded as done")
            let state = tmp.appendingPathComponent("config/glassgames/setup.json")
            check(FileManager.default.fileExists(atPath: state.path), "ggd kept its progress in the throwaway folder")
        } catch { check(false, "run: \(error.localizedDescription)") }

        // A failure says why, in a sentence.
        do {
            _ = try await Engine.status(["--join", "not a name"])
            check(false, "a bad answer is refused")
        } catch { check(!error.localizedDescription.isEmpty, "a bad answer is refused: \(error.localizedDescription)") }

        // The Manage window's JSON (ggd host invite|requests|approve|deny|people, ggd settings), as the contract gives it.
        func obj(_ json: String) -> [String: Any] { (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] ?? [:] }
        do {
            let made = try Manage.decode(Manage.Invite.self, obj(#"{"invite":{"id":"K7QM2D","code":"K7QM-2DXR-9PFA-3HWE","role":"dev","expires":1765843200,"line":"ggd join K7QM-2DXR-9PFA-3HWE"}}"#), key: "invite")
            check(made.code == "K7QM-2DXR-9PFA-3HWE" && made.line == "ggd join K7QM-2DXR-9PFA-3HWE" && made.expires == 1765843200, "a new invite: code, line and expiry")
            let list = try Manage.decode([Manage.Invite].self, obj(#"{"invites":[{"id":"K7QM2D","role":"dev","created":1765756800,"expires":1765843200,"used":false}]}"#), key: "invites")
            check(list.count == 1 && list[0].code == nil && list[0].used == false, "the invite list has no codes")
            let reqs = try Manage.decode([Manage.Request].self, obj(#"{"requests":[{"id":"r1","kind":"person","login":"sam@example.com","name":"Sam","machine":"sams-laptop","os":"macOS","role":"dev","at":1765760000},{"id":"r2","kind":"machine","machine":"build-box","tags":["tag:buildbox"],"os":"windows","role":"dev","at":1765760100}]}"#), key: "requests")
            check(reqs.count == 2 && reqs[0].who == "sam@example.com" && !reqs[0].isMachine, "a person's request is named by login")
            check(reqs[1].who == "build-box" && reqs[1].isMachine && reqs[1].tags == ["tag:buildbox"], "a machine's request is named by machine, with its tags")
            let p = try Manage.decode(Manage.People.self, obj(#"{"people":{"owner@example.com":"owner","sam@example.com":"dev"},"devices":{"tag:buildbox":"machine:build-box"}}"#))
            check(p.people["sam@example.com"] == "dev" && p.devices["tag:buildbox"] == "machine:build-box", "people and devices")
            let p2 = try Manage.decode(Manage.People.self, obj(#"{"people":{"a@example.com":"owner"}}"#))
            check(p2.devices.isEmpty, "people with no devices key")
            let st = try Manage.decode(Manage.Settings.self, obj(#"{"layout":"minimal","window":"full","agent":"claude","bypass":false,"default":true,"ownWindows":true}"#))
            check(st.layout == "minimal" && st.window == "full" && st.agent == "claude" && st.bypass == false && st.ownWindows == true, "settings")
            let bare = try Manage.decode(Manage.Settings.self, obj(#"{"bypass":false}"#))
            check(bare.layout == nil && bare.agent == nil, "settings with nothing chosen yet")
        } catch { check(false, "manage decoders: \(error.localizedDescription)") }

        // A failure is `{"error":"message"}` with a nonzero exit; the line never carries a token.
        do {
            _ = try Manage.object(RunResult(code: 1, out: #"{"error":"no such request r9"}"#, err: ""))
            check(false, "a failed call throws")
        } catch { check(error.localizedDescription == "no such request r9", "a failed call says why: \(error.localizedDescription)") }
        do {
            _ = try Manage.object(RunResult(code: 2, out: "", err: "\nboom\nmore"))
            check(false, "a failed call with no JSON throws")
        } catch { check(error.localizedDescription == "boom", "a failed call with no JSON: the first line of stderr") }
        do {
            _ = try Manage.object(RunResult(code: 1, out: #"{"error":"denied with tskey-auth-k1234567890abcdef and Bearer abc.def.ghi and ghp_abcdefghijklmnop1234"}"#, err: ""))
            check(false, "a token in an error throws")
        } catch {
            let m = error.localizedDescription
            check(!m.contains("tskey") && !m.contains("abc.def") && !m.contains("ghp_") && m.contains("[hidden]"), "tokens in an error are hidden: \(m)")
        }
        check(Manage.plain("the code is 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 ok") == "the code is [hidden] ok", "a long hex string is hidden")
        check(Manage.plain("Sam can't join: sams-laptop.tail1234.ts.net is offline") == "Sam can't join: sams-laptop.tail1234.ts.net is offline", "names and hosts are kept")
        check(Manage.when(1_000_000 + 2 * 3600, now: Date(timeIntervalSince1970: 1_000_000)) == "in 2 hours" && Manage.when(1_000_000 - 150, now: Date(timeIntervalSince1970: 1_000_000)) == "3 minutes ago", "times read as a person says them")

        // The Game Engine license: signed with a key made here, checked as the app checks the store's.
        let sk = Curve25519.Signing.PrivateKey()
        let pk = sk.publicKey
        func make(_ payload: String, key: Curve25519.Signing.PrivateKey = sk, prefix: String = "gge1.") -> String {
            let body = prefix + EngineLicense.b64url(Data(payload.utf8))
            return body + "." + EngineLicense.b64url(try! key.signature(for: Data(body.utf8)))
        }
        let good = #"{"v":1,"product":"glassgames-engine","sku":"engine","purchase":"0123456789abcdef","iat":1765540000}"#
        let lic = make(good)
        let parsed = EngineLicense.verify(lic, key: pk)
        check(parsed?.purchase == "0123456789abcdef" && parsed?.iat == 1765540000 && parsed?.sku == "engine", "a license made in the test verifies, and its payload reads")
        check(EngineLicense.verify("  \(lic)\n", key: pk) != nil, "a pasted license with spaces around it verifies")
        let parts = lic.split(separator: ".").map(String.init)
        let evil = EngineLicense.b64url(Data(good.replacingOccurrences(of: "0123456789abcdef", with: "fedcba9876543210").utf8))
        check(EngineLicense.verify("gge1.\(evil).\(parts[2])", key: pk) == nil, "a tampered payload is refused")
        check(EngineLicense.verify(String(lic.dropLast(8)), key: pk) == nil, "a truncated signature is refused")
        check(EngineLicense.verify(lic + "AAAA", key: pk) == nil, "a lengthened signature is refused")
        check(EngineLicense.verify(lic.replacingOccurrences(of: "gge1.", with: "gge2."), key: pk) == nil, "a wrong prefix is refused")
        check(EngineLicense.verify(make(good, prefix: "gge2."), key: pk) == nil, "a license signed under another prefix is refused")
        check(EngineLicense.verify(make(good.replacingOccurrences(of: "glassgames-engine", with: "other-thing")), key: pk) == nil, "the wrong product is refused, even when signed")
        check(EngineLicense.verify(make(good.replacingOccurrences(of: "0123456789abcdef", with: "xyz")), key: pk) == nil, "a purchase id that isn't 16 hex characters is refused")
        check(EngineLicense.verify(lic, key: Curve25519.Signing.PrivateKey().publicKey) == nil, "a license signed by another key is refused")
        check(EngineLicense.verify("", key: pk) == nil && EngineLicense.verify("gge1.", key: pk) == nil && EngineLicense.verify("gge1.a.b.c", key: pk) == nil, "empty and malformed text is refused")
        check(EngineLicense.publicKey(EngineLicense.b64url(pk.rawRepresentation))?.rawRepresentation == pk.rawRepresentation, "a public key reads from base64url")
        check(EngineLicense.publicKey("") == nil && EngineLicense.publicKey("AAAA") == nil, "no key, or a short one, is no key")
        let blob = Data((0..<256).map { UInt8($0) })
        var roundTrips = true
        for n in 0..<blob.count { let d = blob.prefix(n); roundTrips = roundTrips && EngineLicense.unb64url(EngineLicense.b64url(d)) == d || n == 0 }
        check(roundTrips, "base64url without padding round-trips, for every length")
        check(!EngineLicense.b64url(Data([0xfb, 0xff, 0xfe])).contains(where: { "+/=".contains($0) }) && EngineLicense.b64url(Data([0xfb, 0xff, 0xfe])) == "-__-", "base64url uses - and _, with no padding")
        check(EngineLicense.unb64url("ab==") == nil && EngineLicense.unb64url("a+b/") == nil && EngineLicense.unb64url("a b") == nil, "base64 with padding or + and / is not base64url")

        // The membership license: the same key, `ggm1.`, valid only while now < exp.
        func makeM(_ payload: String, key: Curve25519.Signing.PrivateKey = sk, prefix: String = "ggm1.") -> String {
            let body = prefix + EngineLicense.b64url(Data(payload.utf8))
            return body + "." + EngineLicense.b64url(try! key.signature(for: Data(body.utf8)))
        }
        let mGood = #"{"v":1,"product":"glassgames-membership","plan":"annual","member":"0123456789abcdef","iat":1765540000,"exp":1797076000}"#
        let mLic = makeM(mGood)
        let inTerm = Date(timeIntervalSince1970: 1_780_000_000), afterEnd = Date(timeIntervalSince1970: 1_797_076_000)
        let mp = Membership.verify(mLic, key: pk, now: inTerm)
        check(mp?.plan == "annual" && mp?.member == "0123456789abcdef" && mp?.exp == 1797076000, "a membership license verifies, and its payload reads")
        check(Membership.verify(mLic, key: pk, now: afterEnd) == nil && Membership.verify(mLic, key: pk, now: afterEnd.addingTimeInterval(86_400)) == nil, "a membership past its exp is refused (valid only while now < exp)")
        check(Membership.verify(mLic, key: pk, now: afterEnd.addingTimeInterval(-1)) != nil, "a membership one second before exp is still good")
        check(Membership.read(mLic, key: pk) != nil, "an expired membership still reads, so the app can say it ended")
        check(Membership.verify(lic, key: pk, now: inTerm) == nil, "an engine license is refused where a membership is expected")
        check(EngineLicense.verify(mLic, key: pk) == nil, "a membership license is refused where an engine license is expected")
        check(Membership.verify(makeM(mGood, prefix: "gge1."), key: pk, now: inTerm) == nil, "a membership payload under the engine's prefix is refused")
        check(EngineLicense.verify(make(mGood), key: pk) == nil, "a membership payload signed as an engine license is refused")
        let mParts = mLic.split(separator: ".").map(String.init)
        let mEvil = EngineLicense.b64url(Data(mGood.replacingOccurrences(of: "1797076000", with: "1999999999").utf8))
        check(Membership.verify("ggm1.\(mEvil).\(mParts[2])", key: pk, now: inTerm) == nil, "a tampered membership (a later exp) is refused")
        check(Membership.verify(mLic, key: Curve25519.Signing.PrivateKey().publicKey, now: inTerm) == nil, "a membership signed by another key is refused")
        check(Membership.verify(makeM(mGood, key: Curve25519.Signing.PrivateKey()), key: pk, now: inTerm) == nil, "a membership signed with the wrong key is refused")
        check(Membership.verify(String(mLic.dropLast(8)), key: pk, now: inTerm) == nil && Membership.verify("ggm1.a.b.c", key: pk, now: inTerm) == nil && Membership.verify("", key: pk, now: inTerm) == nil, "a truncated or malformed membership is refused")
        check(Membership.verify(makeM(mGood.replacingOccurrences(of: "annual", with: "weekly")), key: pk, now: inTerm) == nil, "an unknown plan is refused, even when signed")
        check(Membership.verify(makeM(mGood.replacingOccurrences(of: "glassgames-membership", with: "glassgames-engine")), key: pk, now: inTerm) == nil, "the wrong product is refused, even when signed")
        check(Membership.verify(makeM(mGood.replacingOccurrences(of: "0123456789abcdef", with: "XYZ")), key: pk, now: inTerm) == nil, "a member id that isn't 16 lowercase hex is refused")
        check(Membership.verify(makeM(mGood.replacingOccurrences(of: "1797076000", with: "1765540000")), key: pk, now: inTerm) == nil, "an exp that isn't after iat is refused")

        // The refresh window: within 7 days of exp (or past it), and at most once a day.
        let exp = 1_797_076_000
        func at(_ days: Double) -> Date { Date(timeIntervalSince1970: Double(exp) - days * 86_400) }
        check(!Membership.refreshDue(exp: exp, lastAsked: nil, now: at(8)), "no refresh 8 days before the end")
        check(Membership.refreshDue(exp: exp, lastAsked: nil, now: at(6.9)), "a refresh is due within 7 days of the end, never asked before")
        check(Membership.refreshDue(exp: exp, lastAsked: nil, now: at(-3)), "a refresh is due after the end too")
        check(!Membership.refreshDue(exp: exp, lastAsked: at(6.5), now: at(6)), "asked 12 hours ago: not again yet")
        check(Membership.refreshDue(exp: exp, lastAsked: at(6.5), now: at(5.4)), "asked over a day ago: due again")

        // The page a purchase ends on: the configured site's origin, the right path, a Stripe session id.
        let site = URL(string: "https://glassgames.dev")!
        func sess(_ s: String, _ k: StoreLink.Kind = .engine) -> String? { URL(string: s).flatMap { StoreLink.session(from: $0, kind: k, origin: site) } }
        check(sess("https://glassgames.dev/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6") == "cs_test_a1B2c3D4e5F6", "the success URL gives a cs_test_ session")
        check(sess("https://glassgames.dev/engine/thanks/?session_id=cs_live_a1B2c3D4e5F6g7H8") == "cs_live_a1B2c3D4e5F6g7H8", "the success URL gives a cs_live_ session")
        check(sess("https://GlassGames.dev:443/engine/thanks/?x=1&session_id=cs_test_a1B2c3D4e5F6#top") == "cs_test_a1B2c3D4e5F6", "host case, the default port, other parameters and a fragment are fine")
        check(sess("https://glassgames.dev/membership/thanks/?session_id=cs_test_a1B2c3D4e5F6", .membership) == "cs_test_a1B2c3D4e5F6", "the membership thanks page works the same way")
        check(sess("https://glassgames.dev/membership/thanks/?session_id=cs_test_a1B2c3D4e5F6", .engine) == nil && sess("https://glassgames.dev/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6", .membership) == nil, "each purchase accepts only its own thanks path")
        for bad in ["https://evil.example/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6", "https://glassgames.dev.evil.example/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6",
                    "https://user@glassgames.dev/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6", "https://glassgames.dev:8443/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6",
                    "http://glassgames.dev/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6", "https://glassgames.dev/other/?session_id=cs_test_a1B2c3D4e5F6",
                    "https://glassgames.dev/engine/thanks/extra?session_id=cs_test_a1B2c3D4e5F6", "https://glassgames.dev/engine/?session_id=cs_test_a1B2c3D4e5F6",
                    "https://glassgames.dev/engine/thanks/", "https://glassgames.dev/engine/thanks/?session_id=", "https://glassgames.dev/engine/thanks/?session_id=cs_test_",
                    "https://glassgames.dev/engine/thanks/?session_id=abc123456789", "https://glassgames.dev/engine/thanks/?session_id=cs_dev_a1B2c3D4e5F6",
                    "https://glassgames.dev/engine/thanks/?session_id=cs_test_a1B2/../c3D4", "https://glassgames.dev/engine/thanks/?session_id=cs_test_short",
                    "https://glassgames.dev/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6&session_id=cs_test_z9Y8x7W6v5U4", "https://glassgames.dev/engine/thanks/?id=cs_test_a1B2c3D4e5F6",
                    "glassgames://glassgames.dev/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6"] {
            check(sess(bad) == nil, "refused: \(bad)")
        }
        check(StoreLink.session(from: URL(string: "http://127.0.0.1:8795/engine/thanks/?session_id=cs_test_a1B2c3D4e5F6")!, kind: .engine, origin: URL(string: "http://127.0.0.1:8795")!) == "cs_test_a1B2c3D4e5F6", "a local store's own origin is accepted when it is the configured one")

        // The pill's reminder: away for 7 days, never, and a snapshot that stores nothing.
        let t0 = Date(timeIntervalSince1970: 1_790_000_000)
        let fresh = EnginePrompt.Choice()
        check(EnginePrompt.showsPill(fresh, now: t0), "the pill shows when nothing was chosen")
        let away = EnginePrompt.putAway(fresh, never: false, now: t0, snapshot: false)
        check(!EnginePrompt.showsPill(away, now: t0) && !EnginePrompt.showsPill(away, now: t0.addingTimeInterval(7 * 86_400 - 60)), "No Thanks puts it away for 7 days")
        check(EnginePrompt.showsPill(away, now: t0.addingTimeInterval(7 * 86_400 + 60)), "and it comes back after the 7 days")
        let forever = EnginePrompt.putAway(fresh, never: true, now: t0, snapshot: false)
        check(forever.never && !EnginePrompt.showsPill(forever, now: t0.addingTimeInterval(400 * 86_400)), "Never ask again keeps it away for good")
        check(EnginePrompt.putAway(fresh, never: true, now: t0, snapshot: true) == fresh && EnginePrompt.putAway(fresh, never: false, now: t0, snapshot: true) == fresh, "a snapshot stores nothing")

        // The unlock link: the exact scheme, host and path, with a license; nothing else.
        func link(_ s: String) -> String? { URL(string: s).flatMap(EngineLicense.license(fromUnlock:)) }
        check(link("glassgames://engine/unlock?license=\(lic)") == lic, "the unlock link gives its license")
        check(link("glassgames://engine/unlock?license=gge1.a%2Bb") == "gge1.a+b", "the license is read url-decoded")
        for bad in ["http://engine/unlock?license=x", "glassgames2://engine/unlock?license=x", "glassgames://store/unlock?license=x", "glassgames://engine/unlock/x?license=x",
                    "glassgames://engine/other?license=x", "glassgames://engine/unlock", "glassgames://engine/unlock?license=", "glassgames://engine/unlock?key=x",
                    "glassgames://engine.evil/unlock?license=x", "glassgames://user@engine/unlock?license=x", "glassgames://engine:80/unlock?license=x", "GLASSGAMES2://engine/unlock?license=x"] {
            check(link(bad) == nil, "refused: \(bad)")
        }

        // Storage: the license file is readable by its owner only, and reads back.
        let store = tmp.appendingPathComponent("support/GlassGames/engine-license")
        try! EngineLicense.save(lic, to: store)
        try! EngineLicense.save(lic, to: store)
        let mode = ((try? FileManager.default.attributesOfItem(atPath: store.path))?[.posixPermissions] as? Int) ?? 0
        check(mode == 0o600, "the license file is mode 0600 (\(String(mode, radix: 8)))")
        check(EngineLicense.stored(at: store) == lic && EngineLicense.verify(EngineLicense.stored(at: store) ?? "", key: pk) != nil, "the saved license reads back and verifies again")
        EngineLicense.remove(at: store)
        check(EngineLicense.stored(at: store) == nil, "a removed license is gone")

        print(failures == 0 ? "all passed" : "\(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }
}
