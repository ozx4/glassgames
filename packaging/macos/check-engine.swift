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

        // Manage billing: only Stripe's portal host is ever shown, and the return page closes the panel.
        let bsite = URL(string: "https://glassgames.dev")!
        check(BillingLink.isPortalURL(URL(string: "https://billing.stripe.com/p/session/test_abc")!), "the portal address on billing.stripe.com is accepted")
        check(!BillingLink.isPortalURL(URL(string: "http://billing.stripe.com/p/x")!) && !BillingLink.isPortalURL(URL(string: "https://evil.example/p/x")!) && !BillingLink.isPortalURL(URL(string: "https://billing.stripe.com.evil.example/x")!) && !BillingLink.isPortalURL(URL(string: "https://u@billing.stripe.com/x")!) && !BillingLink.isPortalURL(URL(string: "https://billing.stripe.com:8443/x")!), "http, another host, a lookalike host, userinfo and another port are refused")
        check(StoreLink.allowsNavigation(URL(string: "https://billing.stripe.com/p/session/test_abc")!, site: bsite, mainFrame: true), "the purchase panel's navigation rule lets the main frame go to billing.stripe.com (https, port 443)")
        check(BillingLink.isReturn(URL(string: "https://glassgames.dev/membership/?billing=done")!, site: bsite) && !BillingLink.isReturn(URL(string: "https://glassgames.dev/membership/")!, site: bsite) && !BillingLink.isReturn(URL(string: "https://evil.example/membership/?billing=done")!, site: bsite), "Stripe's return to the site is the cue to close, and only on the site's own origin")
        check((try? BillingLink.parse(status: 200, body: Data("{\"url\":\"https://billing.stripe.com/p/session/x\"}".utf8))) != nil && (try? BillingLink.parse(status: 200, body: Data("{\"url\":\"https://evil.example/x\"}".utf8))) == nil && (try? BillingLink.parse(status: 404, body: Data())) == nil, "the store's answer is used only when it is a portal address")
        check(EngineInstall.percent("Downloading 40%") == 40 && EngineInstall.percent("Download verified") == nil, "ggd's progress line is read")
        check(EngineStatus.parse("{\"installed\":true,\"version\":\"0.1.0\",\"latest\":\"0.2.0\",\"updateAvailable\":true,\"mcp\":false}") == EngineStatus(installed: true, version: "0.1.0", latest: "0.2.0", updateAvailable: true, mcp: false), "ggd engine status --json is read")

        // ggd's answers nest objects: the whole last `{` line is parsed, never the text from the last `{` character (that was
        // "ggd didn't answer." after Claude Code had in fact been connected, found live 2026-12-14).
        let registered = "{\"ok\":true,\"action\":\"installed\",\"version\":\"0.1.0\",\"path\":\"/x/ggengine\",\"mcp\":\"registered\",\"mcpConfig\":{\"mcpServers\":{\"ggengine\":{\"command\":\"/x/bin/ggengine\",\"args\":[\"mcp\"]}}},\"message\":\"Registered the ggengine MCP server with Claude Code.\"}"
        let old = registered.lastIndex(of: "{").flatMap { try? JSONSerialization.jsonObject(with: Data(registered[$0...].utf8)) }
        check(old == nil, "(the old reading: from the last { character, which fails on this reply)")
        let rep = EngineReply.parse("Downloading 40%\n" + registered + "\n")
        check(rep?.ok == true && rep?.mcp == "registered" && rep?.mcpConfig?.contains("\"command\" : \"/x/bin/ggengine\"") == true && rep?.message == "Registered the ggengine MCP server with Claude Code.", "a reply with a nested mcpConfig is read whole, with its mcp field and config")
        check(EngineInstall.outcome(registered, err: "", code: 0).failure == nil, "register and install count that reply as success, not 'ggd didn't answer'")
        check(EngineInstall.outcome("", err: "boom\nDownloading 3%", code: 1).failure == "ggd didn't answer (Downloading 3%)." && EngineInstall.outcome("not json", err: "", code: 2).failure == "ggd didn't answer (code 2).", "no JSON line is still 'ggd didn't answer'")
        check(EngineInstall.outcome("{\"ok\":false,\"action\":\"refused\",\"message\":\"REFUSED: nope\"}", err: "", code: 1).failure == "REFUSED: nope", "a refusal's words are the failure")
        check(EngineStatus.parse("{\"installed\":true,\"version\":\"0.1.0\",\"path\":\"/x/e\",\"mcp\":true,\"detail\":{\"a\":{\"b\":1}}}") == EngineStatus(installed: true, version: "0.1.0", latest: nil, updateAvailable: false, mcp: true, path: "/x/e"), "the status is read whole when it nests objects too")
        check(EngineReply.parse("{\"ok\":false,\"action\":\"declined\",\"mcp\":\"no-agent\",\"mcpConfig\":{\"mcpServers\":{}},\"message\":\"Claude Code wasn't found; add this server to your agent's MCP settings:\"}")?.agentMissing == true && EngineReply.parse("{\"ok\":true,\"mcp\":\"failed\",\"message\":\"claude mcp add failed: x\"}")?.agentFailure == "claude mcp add failed: x", "no Claude Code and a failed add are told apart")

        // Buying installs it: a new license installs (and connects) what isn't there, connects what is installed but not connected,
        // and leaves a finished engine alone.
        check(EngineAfterBuy.decide(nil) == .install && EngineAfterBuy.decide(EngineStatus(installed: false)) == .install, "not installed (or ggd silent): install")
        check(EngineAfterBuy.decide(EngineStatus(installed: true, version: "0.1.0", mcp: false)) == .register, "installed, not connected: register")
        check(EngineAfterBuy.decide(EngineStatus(installed: true, version: "0.1.0", updateAvailable: true, mcp: true)) == .nothing, "installed and connected: nothing (an update waits for its button)")

        // A progress line before the JSON (older ggd's `games add --json`) must not make an answer unreadable.
        let progress = RunResult(code: 0, out: "Cloned example/moon into /g/moon\nStarted a new local workspace: {x}\n{\"ok\":true,\"game\":{\"id\":\"moon\"}}\n", err: "")
        check((try? Manage.object(progress))?["ok"] as? Bool == true && ((try? Manage.object(progress))?["game"] as? [String: Any])?["id"] as? String == "moon", "Manage.object reads the last { line, with progress text before it")
        check(AppUpdate.decode(AppUpdate.Settings.self, RunResult(code: 0, out: "Checking {now}\n{\"autoCheck\":true,\"autoInstall\":false}", err: ""))?.autoCheck == true, "ggd update's answer is read the same way")

        // A hung ggd can't leave the engine row "working" for ever: an engine call is stopped after its limit.
        let tm0 = Date()
        let slow = await Runner.run("/bin/sleep", ["30"], timeout: 0.5, grace: 0.5)
        check(slow.timedOut && Date().timeIntervalSince(tm0) < 5, "a child still running after the timeout is stopped (SIGTERM) and the run says it timed out")
        let tm1 = Date()
        let stubborn = await Runner.run("/bin/sh", ["-c", "trap '' TERM; sleep 30 & wait"], timeout: 0.5, grace: 0.5)
        check(stubborn.timedOut && Date().timeIntervalSince(tm1) < 8, "a child that ignores SIGTERM is killed (SIGKILL) after the grace, and a grandchild holding the pipes doesn't hold the run")
        let quick = await Runner.run("/bin/echo", ["hi"], timeout: 5)
        check(!quick.timedOut && quick.code == 0 && quick.out == "hi\n", "a run that finishes in time is untouched")
        check(EngineInstall.timeoutLine(EngineInstall.installLimit) == "ggd didn't finish in 15 minutes." && EngineInstall.timeoutLine(EngineInstall.quickLimit) == "ggd didn't finish in 60 seconds.", "the timeout says so in plain words")
        check(EngineInstall.outcome("", err: "", code: 15, timedOut: true).failure == "ggd didn't finish in 15 minutes." && EngineInstall.installLimit == 900 && EngineInstall.quickLimit == 60, "a timed-out install is a plain failure; installs get 15 minutes, status and register 60 seconds")

        // Only a license that differs from the one already saved buys: a retry or a re-clicked link with the saved key leaves a removed engine removed.
        check(LicenseNews.isNew(saved: nil, incoming: "gge1.a.b") && LicenseNews.isNew(saved: "gge1.a.b", incoming: "gge1.c.d"), "no saved license, or another one: new")
        check(!LicenseNews.isNew(saved: "gge1.a.b\n", incoming: "  gge1.a.b ") , "the saved key again (trimmed): not new")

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

        // An invite code is all a joiner types: any case, spaces or dashes, O for 0 and I or L for 1 (src/host_join.ts parseCode).
        check(InviteCode.parse("k7qm 2dxr 9pfa 3hwe") == "K7QM-2DXR-9PFA-3HWE" && InviteCode.parse(" K7QM2DXR9PFA3HWE\n") == "K7QM-2DXR-9PFA-3HWE", "a code as typed")
        check(InviteCode.parse("O7QM-2DXR-9PFA-3HWI") == "07QM-2DXR-9PFA-3HW1", "O reads as 0, I as 1")
        check(InviteCode.parse("K7QM-2DXR-9PFA-3HW") == nil && InviteCode.parse("K7QM-2DXR-9PFA-3HWU") == nil && InviteCode.parse("glassgames") == nil, "too short, a letter not in the alphabet, or a name: not a code")
        let peeked = InvitePeek.read(RunResult(code: 0, out: "{\"ok\":true,\"invite\":{\"code\":\"K7QM-2DXR-9PFA-3HWE\",\"studio\":\"glassgames\",\"repo\":\"example/my-game\",\"role\":\"dev\",\"share\":false,\"expires\":0}}\n", err: ""))
        check((try? peeked.get())?.isGitHub == true && (try? peeked.get())?.studio == "glassgames", "ggd's peek answer is read")
        let unknown = InvitePeek.read(RunResult(code: 1, out: "{\"ok\":false,\"error\":\"That code isn't known: ask your host for a new one.\"}\n", err: ""))
        if case .failure(let e) = unknown { check(e.text.hasPrefix("That code isn't known"), "a code ggd can't open says ggd's own words") } else { check(false, "an unknown code fails") }
        check(InvitePeek(code: "K", studio: "s", repo: "studio:star-fall", role: "dev", share: false).fromStudio == "star-fall" && InvitePeek(code: "K", studio: "s", role: "dev", share: false).newWorkspace, "a studio-shared game, or none: a local workspace")
        check(SetupLines.check("Asked your host to let you in. If they ask, your check is 7F3A.") == "7F3A" && SetupLines.check("hello") == nil, "the check value setup shows is read")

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
        // The studio's engine is GlassGames' own and automatic: no Docker row to install, and setup's engine lines become the screen's words.
        check(!Tool.look(side: .host).contains { $0.id == "docker" }, "setup never asks the person to install Docker")
        check(!Tool.look(side: .host).contains { $0.id == "gh" } && !Tool.look(side: .join).contains { $0.id == "gh" }, "the GitHub CLI is fetched by ggd, never a row the person is sent to get")
        let fetched = Deps.parse(RunResult(code: 0, out: "{\"id\":\"gh\",\"ok\":true,\"path\":\"/t/gh\",\"message\":\"GitHub CLI is in place.\"}\n", err: ""))
        check(fetched.ok && fetched.path == "/t/gh" && !fetched.pending, "ggd deps install's answer is read: ok and where it is")
        let started = Deps.parse(RunResult(code: 0, out: "{\"id\":\"git\",\"ok\":false,\"pending\":true,\"message\":\"Apple's dialog is open\"}\n", err: ""))
        check(!started.ok && started.pending && started.message.contains("Apple"), "an install left in the person's hands (Apple's dialog) is pending, not failed")
        check(Deps.parse(RunResult(code: 1, out: "", err: "error: boom\n")).message == "error: boom", "a failure before the JSON says ggd's own words")
        check(SetupLines.enginePhase("Setting up the studio's engine: fetching its programs once (free and open source: Colima, Lima, the Docker CLI).") == "Setting up the studio's engine (once)", "the engine's first setup is named")
        check(SetupLines.enginePhase("Fetching lima 2.2.1 (Apache-2.0, https://github.com/lima-vm/lima)...") == "Downloading lima for the studio's engine", "a download is named")
        check(SetupLines.enginePhase("  colima: 50%") == "Downloading colima for the studio's engine (50%)", "a download's percent is shown")
        check(SetupLines.enginePhase("Starting the studio's engine (the first start fetches a Linux image and takes a few minutes)...")?.contains("first time") == true, "the first start says it takes a while")
        check(SetupLines.enginePhase("Starting the studio's engine...") == "Starting the studio's engine", "a later start is plain")
        check(SetupLines.enginePhase("Building the studio's image (the first build takes a few minutes)...")?.hasPrefix("Building") == true, "the image build is named")
        check(SetupLines.enginePhase("Sign the studio's machine in to your tailnet: https://login.tailscale.com/a/x") == nil && SetupLines.enginePhase("people  1 allowed") == nil, "other lines aren't engine lines")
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
            check(!r.steps.contains { $0.id == "github-invites" || $0.id == "tailscale-share" }, "host: setup has no invite steps")
            check(r.steps.first { $0.id == "agent" }.map { $0.outward && ($0.isOptional || $0.status == "skipped") } == true, "host: the coding-agent step reaches outside and is optional (or skipped)")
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

        // The card's headline comes from the step that holds setup, never from the log's last line.
        do {
            typealias St = SetupReport.Step
            func step(_ id: String, _ status: String, _ detail: String, cmd: String? = nil, optional: Bool? = nil) -> St { St(id: id, title: "T-\(id)", status: status, detail: detail, command: cmd, outward: false, optional: optional) }
            func report(_ steps: [St], complete: Bool = false) -> SetupReport { SetupReport(mode: "host", complete: complete, steps: steps, urls: [], next: nil) }
            let stuck = report([step("repo", "done", "ok"), step("host-up", "needed", "the studio's engine didn't start (colima exit 1)", cmd: "ggd setup --host --yes --only host-up"), step("agent", "needed", "optional", optional: true), step("finish", "blocked", "2 steps above still open")])
            let s1 = SetupStop.of(stuck)
            check(s1?.stepID == "host-up" && s1?.headline == "The studio's engine didn't start (colima exit 1)" && s1?.command == "ggd setup --host --yes --only host-up", "the stop is the first needed step: its detail (capitalized) and command")
            check(SetupStop.headline(report: stuck, failure: "They also need access to drycraf/dragongame on GitHub") == "The studio's engine didn't start (colima exit 1)", "the headline is the step's, not the log's last line")
            let onlyAgent = report([step("repo", "done", "ok"), step("agent", "needed", "optional: Claude Code doesn't have the glassgames MCP server yet", optional: true), step("finish", "needed", "check the studio is ready")])
            check(SetupStop.of(onlyAgent)?.stepID == "finish" && SetupStop.of(onlyAgent)?.stepID != "agent", "the optional coding-agent step never holds setup (the finish step is next)")
            check(SetupStop.of(report([step("agent", "needed", "optional", optional: true)], complete: true)) == nil, "a complete setup has no stop, with the agent step still open")
            let blocked = report([step("config", "blocked", "needs the game's repo first"), step("repo", "needed", "the game's repo isn't chosen yet"), step("finish", "blocked", "2 steps above still open")])
            check(SetupStop.of(blocked)?.stepID == "repo", "a needed step is the root of the blocked ones after it")
            check(SetupStop.of(report([step("config", "blocked", "needs hub.json first"), step("finish", "blocked", "1 step above still open")]))?.stepID == "config", "with nothing needed, the first blocked step")
            let join = report([step("tailscale", "needed", "Tailscale isn't signed in"), step("finish", "blocked", "1 step above still open")])
            check(SetupStop.of(join)?.button == "Open Tailscale", "a step the person does names its button")
            check(SetupStop.headline(report: nil, failure: "ggd was copied but doesn't run.") == "ggd was copied but doesn't run.", "with no report, the error's own words")
            check(SetupStop.headline(report: report([step("agent", "needed", "optional", optional: true)], complete: true), failure: "boom") == "boom", "nothing holding setup: the error's words")
        }
        // The report, with noise around it on stdout, still reads; the optional flag comes from ggd.
        do {
            let json = #"{"mode":"host","complete":true,"steps":[{"id":"agent","title":"A","status":"needed","detail":"x {braces}","outward":true,"optional":true}],"urls":[]}"#
            let r = Engine.lastObject(in: "noise {not json}\n\(json)\ntrailing } text").flatMap { try? JSONDecoder().decode(SetupReport.self, from: Data($0.utf8)) }
            check(r?.complete == true && r?.steps.first?.isOptional == true, "a report is found among stray lines, braces in strings and all")
            check(Engine.lastObject(in: "no json here") == nil, "no report in plain text")
            check(Engine.lastObject(in: "stray { brace in noise\n\(json)\n") != nil, "a stray open brace in noise doesn't hide the report")
            let a = #"{"mode":"host","complete":false,"steps":[],"urls":[]}"#, b = #"{"mode":"host","complete":true,"steps":[],"urls":[]}"#
            check(Engine.lastObject(in: "\(a)\nnoise\n\(b)\n").flatMap { try? JSONDecoder().decode(SetupReport.self, from: Data($0.utf8)) }?.complete == true, "with two reports, the last one is the answer")
            check(Engine.lastObject(in: String(repeating: "{ ", count: 20_000)) == nil, "unbalanced braces read in one pass")
        }
        // GitHub access for a person: GitHub's username rule, push for a dev and pull for a viewer.
        check(Manage.GitHubAccess.validUser("sam-dev") && Manage.GitHubAccess.validUser("a") && !Manage.GitHubAccess.validUser("-sam") && !Manage.GitHubAccess.validUser("sam dev") && !Manage.GitHubAccess.validUser("sam--dev") && !Manage.GitHubAccess.validUser("sam-") && !Manage.GitHubAccess.validUser("") && !Manage.GitHubAccess.validUser(String(repeating: "a", count: 40)), "a GitHub username is checked as GitHub's own rule")
        check(Manage.GitHubAccess.flags(user: "sam-dev", game: "beta") == ["--github", "sam-dev", "--game", "beta"] && Manage.GitHubAccess.flags(user: nil, game: "beta").isEmpty && Manage.GitHubAccess.flags(user: "sam-dev", game: nil) == ["--github", "sam-dev"], "the app passes the game whose repo the alert names")
        check(Manage.GitHubAccess.permission("dev") == "push" && Manage.GitHubAccess.permission("viewer") == "pull", "dev gets push, viewer gets pull")
        check(Manage.GitHubAccess.confirmation(user: "sam-dev", repo: "example/my-game", role: "viewer").contains("pull access") && Manage.GitHubAccess.confirmation(user: "sam-dev", repo: "example/my-game", role: "dev").contains("push access"), "the confirmation names the permission")
        check(Manage.GitHubAccess.note(sent: .init(user: "sam-dev", repo: "example/my-game", permission: "push"), note: nil)?.hasPrefix("Invited sam-dev to example/my-game") == true && Manage.GitHubAccess.note(sent: nil, note: "GitHub refused") == "GitHub refused", "what happened to the GitHub invite is said plainly")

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

        // The checkout page's message: the site's origin, the exact shape, a Stripe session id, a known plan.
        let site = URL(string: "https://glassgames.dev")!
        let sid = "cs_test_a1B2c3D4e5F6g7H8"
        func msg(_ body: Any, _ scheme: String? = "https", _ host: String? = "glassgames.dev", _ port: Int? = 0, expecting: String? = nil) -> StoreLink.Complete? {
            StoreLink.completion(body: body, frameScheme: scheme, frameHost: host, framePort: port, site: site, expecting: expecting)
        }
        let okBody: [String: Any] = ["event": "complete", "sessionId": sid, "plan": "engine"]
        check(msg(okBody) == StoreLink.Complete(sessionId: sid, plan: "engine"), "the page's message is accepted from the site's origin")
        check(msg(okBody, "https", "GlassGames.dev", 443) != nil, "the default port and the host's case don't matter")
        check(msg(["event": "complete", "sessionId": "cs_live_a1B2c3D4e5F6g7H8", "plan": "annual"], expecting: "annual")?.plan == "annual" && msg(["event": "complete", "sessionId": sid, "plan": "monthly"])?.plan == "monthly", "a cs_live_ id and the membership plans are accepted")
        check(msg(okBody, "https", "evil.example") == nil && msg(okBody, "https", "glassgames.dev.evil.example") == nil && msg(okBody, "https", "js.stripe.com") == nil, "a message from another origin is ignored (even Stripe's)")
        check(msg(okBody, "http", "glassgames.dev") == nil && msg(okBody, "https", "glassgames.dev", 8443) == nil && msg(okBody, nil, nil, nil) == nil && msg(okBody, "file", "glassgames.dev") == nil, "another scheme or port, or no origin, is ignored")
        check(msg(["event": "complete", "plan": "engine"]) == nil && msg(["event": "complete", "sessionId": "", "plan": "engine"]) == nil && msg(["event": "complete", "sessionId": 42, "plan": "engine"]) == nil, "a missing, empty or non-text sessionId is refused")
        for bad in ["abc", "cs_test_", "cs_test_short", "cs_dev_a1B2c3D4e5F6", "cs_test_a1B2/../c3D4", "cs_test_a1B2c3D4 e5F6", "xcs_test_a1B2c3D4e5F6"] {
            check(msg(["event": "complete", "sessionId": bad, "plan": "engine"]) == nil, "a malformed sessionId is refused: \(bad)")
        }
        check(msg(["event": "done", "sessionId": sid, "plan": "engine"]) == nil && msg(["event": "Complete", "sessionId": sid, "plan": "engine"]) == nil && msg(["sessionId": sid, "plan": "engine"]) == nil, "an unknown or missing event is refused")
        check(msg(["event": "complete", "sessionId": sid, "plan": "lifetime"]) == nil && msg(["event": "complete", "sessionId": sid]) == nil, "an unknown or missing plan is refused")
        check(msg(okBody, expecting: "annual") == nil, "a plan other than the one the app asked the page for is refused")
        check(msg(["event": "complete", "sessionId": sid, "plan": "engine", "extra": "x"]) == nil, "a message with an extra key is refused")
        check(StoreLink.completion(body: okBody, frameScheme: "https", frameHost: "glassgames.dev", framePort: 0, isMainFrame: false, site: site) == nil, "a message from a frame inside the page (not the main frame) is refused, even on the site's origin")
        check(msg("complete") == nil && msg([okBody]) == nil && msg(NSNull()) == nil, "a body that isn't the exact object is refused")
        check(StoreLink.checkoutPage(plan: "annual", site: site)?.absoluteString == "https://glassgames.dev/engine/checkout/?plan=annual&embed=app" && StoreLink.checkoutPage(plan: "weekly", site: site) == nil, "the checkout page's address, for a known plan")

        // Where the checkout view may go: the site and Stripe's domains; anything else is the browser's.
        func nav(_ s: String, main: Bool = true) -> Bool { StoreLink.allowsNavigation(URL(string: s)!, site: site, mainFrame: main) }
        check(nav("https://glassgames.dev/engine/checkout/?plan=engine&embed=app") && nav("https://js.stripe.com/v3/") && nav("https://checkout.stripe.com/c/pay/x") && nav("https://hooks.stripe.com/3d_secure/x") && nav("https://m.stripe.network/inner.html", main: false) && nav("https://stripe.com/privacy"), "the site and Stripe's domains are allowed")
        check(!nav("https://evil.example/") && !nav("https://stripe.com.evil.example/") && !nav("https://notstripe.com/") && !nav("https://evilstripe.network/") && !nav("http://js.stripe.com/") && !nav("https://user@js.stripe.com/") && !nav("https://glassgames.dev.evil.example/") && !nav("https://glassgames.dev:8443/"), "other hosts, look-alikes, plain http for Stripe, userinfo and another port are refused")
        // The review's cases (host tricks, userinfo, ports, case, dots): none gets past the main frame.
        for bad in ["http://glassgames.dev/x", "https://glassgames.dev:8443/x", "https://glassgames.dev.evil.com/", "https://glassgames.dev@evil.com/", "https://evil.com@glassgames.dev/",
                    "https://stripe.com.evil.com/", "https://evilstripe.com/", "https://x.stripe.com@evil.com/", "https://stripe.com@evil.com/", "https://user@checkout.stripe.com/", "https://user:pw@checkout.stripe.com/",
                    "https://checkout.stripe.com./", "https://js.stripe.com:444/", "http://js.stripe.com/", "https://evil.com\\@checkout.stripe.com/", "https://evil.com%2f@checkout.stripe.com/",
                    "https://evil.com#@checkout.stripe.com/", "https://checkout.stripe.com%2eevil.com/", "https://stripe.com\u{3002}evil.com/", "about:srcdoc", "ftp://stripe.com/"] {
            check(URL(string: bad).map { !StoreLink.allowsNavigation($0, site: site, mainFrame: true) } ?? true, "the page can't go to \(bad)")
        }
        check(nav("https://GLASSGAMES.DEV/x") && nav("https://CHECKOUT.STRIPE.COM/") && nav("https://buy.stripe.com/abc") && nav("https://js.stripe.com:443/v3/"), "case and Stripe's own hosts are fine")
        // A frame inside the page may load any https address (3-D Secure and bank redirects), nothing with userinfo or plain http.
        check(nav("https://acs.bank.example/3ds?x=1", main: false) && nav("https://hooks.stripe.com/3d_secure/x", main: false) && nav("https://glassgames.dev:8443/x", main: false), "a frame inside the page may load any https address")
        check(!nav("https://acs.bank.example/3ds", main: true), "but the page itself may not")
        check(!nav("http://acs.bank.example/", main: false) && !nav("https://user@acs.bank.example/", main: false) && !nav("https://user:pw@glassgames.dev/", main: false) && !nav("https://glassgames.dev@evil.com/", main: false) && !nav("javascript:alert(1)", main: false) && !nav("file:///etc/passwd", main: false) && !nav("glassgames://engine/unlock?license=x", main: false), "a frame still never gets plain http, userinfo, scripts, files or app links")
        check(nav("about:blank") && nav("blob:https://js.stripe.com/abc", main: false) && !nav("blob:https://js.stripe.com/abc") && !nav("data:text/html,hi") && nav("data:text/html,hi", main: false) && !nav("javascript:alert(1)") && !nav("file:///etc/passwd") && !nav("glassgames://engine/unlock?license=x"), "about:blank, and blob: or data: only inside the page; scripts, files and app links never")
        check(StoreLink.allowsNavigation(URL(string: "http://127.0.0.1:4334/engine/checkout/")!, site: URL(string: "http://127.0.0.1:4334")!, mainFrame: true), "a local site is its own origin when it is the configured one")

        // A purchase that finished without its key is remembered, and asked about again.
        let tp = Date(timeIntervalSince1970: 1_790_000_000)
        var pend = PendingPurchases.remember([], id: sid, plan: "engine", now: tp)
        check(pend == [PendingPurchase(id: sid, plan: "engine", since: 1_790_000_000)], "a purchase is remembered by its session id")
        pend = PendingPurchases.remember(pend, id: sid, plan: "engine", now: tp.addingTimeInterval(60))
        check(pend.count == 1, "the same session is remembered once")
        check(PendingPurchases.remember(pend, id: "bad", plan: "engine", now: tp) == pend && PendingPurchases.remember(pend, id: "cs_test_zzzzzzzz9", plan: "lifetime", now: tp) == pend, "a malformed session id or an unknown plan is not remembered")
        pend = PendingPurchases.remember(pend, id: "cs_live_Zz9Yy8Xx7Ww6", plan: "annual", now: tp.addingTimeInterval(120))
        check(PendingPurchases.live(pend, now: tp.addingTimeInterval(3600)).count == 2, "both are still worth asking about an hour later")
        check(PendingPurchases.live(pend, now: tp.addingTimeInterval(31 * 86_400)).isEmpty, "after 30 days they are dropped")
        check(PendingPurchases.forget(pend, id: sid).map(\.id) == ["cs_live_Zz9Yy8Xx7Ww6"], "a purchase that got its key is forgotten")
        var many: [PendingPurchase] = []
        for i in 0..<9 { many = PendingPurchases.remember(many, id: "cs_test_aaaaaaa\(i)", plan: "engine", now: tp.addingTimeInterval(Double(i))) }
        check(many.count == PendingPurchases.cap && many.last?.id == "cs_test_aaaaaaa8", "only the newest few are kept")
        check(PendingPurchases.decode(PendingPurchases.encode(pend)) == pend && PendingPurchases.decode(nil).isEmpty && PendingPurchases.decode(Data("junk".utf8)).isEmpty, "the list saves and reads back; junk reads as empty")
        check(PendingPurchases.keepAsking(afterStatus: 402) && PendingPurchases.keepAsking(afterStatus: 0) && PendingPurchases.keepAsking(afterStatus: 503) && !PendingPurchases.keepAsking(afterStatus: 404) && !PendingPurchases.keepAsking(afterStatus: 400), "asking again suits not-yet, an error or no answer; not an unknown session")

        // Which URLs the app talks to: baked in at build time; the environment counts only when nothing was baked.
        let prodStore = "https://glassgames.dev", devStoreURL = "http://127.0.0.1:8795"
        check(EngineLicense.resolve(baked: prodStore, env: "http://127.0.0.1:8795", fallback: devStoreURL).absoluteString == prodStore, "a baked URL ignores the environment (a release build can't be pointed elsewhere)")
        check(EngineLicense.resolve(baked: prodStore, env: nil, fallback: devStoreURL).absoluteString == prodStore, "a baked URL is used as it is")
        check(EngineLicense.resolve(baked: "", env: "http://127.0.0.1:9999", fallback: devStoreURL).absoluteString == "http://127.0.0.1:9999", "with nothing baked (a plain dev build) the environment applies")
        check(EngineLicense.resolve(baked: "", env: nil, fallback: devStoreURL).absoluteString == devStoreURL && EngineLicense.resolve(baked: "", env: "", fallback: devStoreURL).absoluteString == devStoreURL, "with nothing baked and no environment, the development default")
        check(EngineLicense.resolve(baked: "", env: "http://evil.example", fallback: devStoreURL).absoluteString == devStoreURL && EngineLicense.resolve(baked: "", env: "https://u@evil.example", fallback: devStoreURL).absoluteString == devStoreURL && EngineLicense.resolve(baked: "", env: "https://evil.example/path", fallback: devStoreURL).absoluteString == devStoreURL, "an environment URL that isn't an https origin (or http on this Mac) is ignored")
        check(EngineLicense.resolve(baked: "http://evil.example", env: nil, fallback: devStoreURL).absoluteString == devStoreURL, "a malformed baked URL never becomes the store")
        check(EngineLicense.productionStore == "https://glassgames.dev" && EngineLicense.productionSite == "https://glassgames.dev" && EngineLicense.devStore == "http://127.0.0.1:8795" && EngineLicense.devSite == "http://127.0.0.1:4334", "the production and development URL constants")
        check(EngineLicense.origin("https://glassgames.dev")?.host == "glassgames.dev" && EngineLicense.origin("http://localhost:8795") != nil && EngineLicense.origin("http://10.0.0.5") == nil && EngineLicense.origin("ftp://glassgames.dev") == nil, "an origin is https, or http on this Mac")

        func ulink(_ s: String) -> String? { URL(string: s).flatMap(EngineLicense.license(fromUnlock:)) }
        // The membership unlock link: the email's and the site's thanks pages use host membership; either license under either host.
        check(ulink("glassgames://membership/unlock?license=ggm1.a.b") == "ggm1.a.b" && ulink("glassgames://engine/unlock?license=ggm1.a.b") == "ggm1.a.b" && ulink("glassgames://membership/unlock?license=gge1.a.b") == "gge1.a.b", "the unlock link takes either host and either kind of license")
        for bad in ["glassgames://membership/unlock/x?license=x", "glassgames://membership/other?license=x", "glassgames://membership/unlock", "glassgames://membership.evil/unlock?license=x", "glassgames://user@membership/unlock?license=x",
                    "glassgames://membership:80/unlock?license=x", "glassgames://members/unlock?license=x", "glassgames://membershipx/unlock?license=x", "http://membership/unlock?license=x"] {
            check(ulink(bad) == nil, "refused: \(bad)")
        }

        // What the store says to a membership refresh, and what the app does with it.
        func out(_ code: Int, _ body: String? = nil) -> Membership.Outcome { Membership.outcome(status: code, body: body.map { Data($0.utf8) }) }
        check(out(200) == .renewed && out(402, #"{"error":"membership ended"}"#) == .ended, "200 is a fresh license; 402 is ended")
        check(out(409, #"{"status":"past_due"}"#) == .pastDue && out(409) == .trouble && out(409, #"{"status":"other"}"#) == .trouble && out(409, "junk") == .trouble, "409 with past_due is Stripe retrying the card; other 409s are trouble")
        check(out(404) == .trouble && out(500) == .trouble && out(503) == .trouble && out(0) == .trouble && out(429) == .trouble, "a 404, a 5xx, no answer or anything unexpected is trouble, asked again tomorrow")
        let oldM = Membership.verify(mLic, key: pk, now: inTerm)!
        let sameM = Membership.verify(makeM(mGood.replacingOccurrences(of: "1797076000", with: "1828612000")), key: pk, now: inTerm)!
        let otherM = Membership.verify(makeM(mGood.replacingOccurrences(of: "0123456789abcdef", with: "fedcba9876543210")), key: pk, now: inTerm)!
        check(Membership.accepts(fresh: sameM, replacing: oldM) && !Membership.accepts(fresh: otherM, replacing: oldM), "a refreshed license must have the same member id as the old one")
        let nowM = Date(timeIntervalSince1970: Double(exp) - 2 * 86_400)
        check(Membership.renewalNote(.trouble, exp: exp, now: nowM) == "We couldn't renew your membership license yet. We'll try again.", "trouble within 3 days of the end gets one calm line")
        check(Membership.renewalNote(.trouble, exp: exp, now: Date(timeIntervalSince1970: Double(exp) - 4 * 86_400)) == nil && Membership.renewalNote(nil, exp: exp, now: nowM) == nil, "no line earlier than that, or when all is well")
        check(Membership.renewalNote(.pastDue, exp: exp, now: nowM)?.hasPrefix("Stripe is retrying your card. Your membership stays on until ") == true && Membership.renewalNote(.pastDue, exp: exp, now: Date(timeIntervalSince1970: Double(exp) + 60)) == nil, "a card Stripe is retrying says the membership stays on until its end date, and only while it does")
        check(Membership.refreshDue(exp: exp, lastAsked: Date(timeIntervalSince1970: Double(exp) - 5 * 86_400), now: Date(timeIntervalSince1970: Double(exp) - 4.5 * 86_400)) == false && Membership.refreshDue(exp: exp, lastAsked: Date(timeIntervalSince1970: Double(exp) - 5 * 86_400), now: Date(timeIntervalSince1970: Double(exp) - 3.9 * 86_400)), "after a failed ask (the marker is set) the next ask is a day later")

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

        // The Studio page's status lines: sentences a person reads, from what `ggd host status --json` says (found live,
        // 2026-12-14: "Mirror: at 1797250576920, github drycraf/my-game, sha [hidden]" and "Service: address ..., answering yes").
        let tNow = Date(timeIntervalSince1970: 1_797_250_696)
        let up: [String: Any] = [
            "ok": true,
            "service": ["loaded": "running", "running": true, "answering": true, "address": "127.0.0.1:8791"],
            "docker": ["reachable": true],
            "container": ["state": "running", "version": "0.2.8"],
            "tailscale": ["online": true, "loginNeeded": false, "dnsName": "glassgames.tail1234.ts.net"],
            "mirror": ["github": "example/my-game", "sha": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b", "at": 1_797_250_576_920],
            "people": 3,
            "supervisor": true,
        ]
        let upLines = Manage.statusLines(up, now: tNow).map { $0.text }
        check(upLines == ["The studio is running.", "The background service is running and answering on 127.0.0.1:8791.", "Docker is running.", "The studio container is running (version 0.2.8).", "Tailscale is online as glassgames.tail1234.ts.net.", "Synced from example/my-game 2 minutes ago.", "3 people may join.", "It starts again by itself if it stops."], "a healthy studio reads as sentences, in order: \(upLines)")
        check(!upLines.contains { $0.contains("1797250576920") || $0.contains("[hidden]") || $0.contains("answering yes") || $0.contains("reachable yes") }, "no raw numbers, no [hidden], no \"yes\" in the status lines")
        check(Manage.statusLines(up, now: tNow).allSatisfy { !$0.warn }, "a healthy studio has no warnings")
        var folderGame = up; folderGame["mirror"] = ["github": "my-game (local)", "sha": "abc1234", "at": 1_797_250_636_000]
        check(Manage.statusLines(folderGame, now: tNow).map { $0.text }.contains("Synced from the folder my-game 1 minute ago."), "a game without GitHub is synced from its folder")
        var down = up
        down["ok"] = false; down["todo"] = "ggd host up"
        down["service"] = ["loaded": "loaded", "running": false, "answering": false, "address": "127.0.0.1:8791"]
        down["docker"] = ["reachable": false]
        down["container"] = ["state": "missing"]
        down["tailscale"] = NSNull(); down["mirror"] = NSNull(); down["people"] = 0; down["supervisor"] = false
        let downLines = Manage.statusLines(down, now: tNow)
        check(downLines.map { $0.text } == ["The studio isn't ready.", "To do: ggd host up", "The background service isn't running (loaded).", "Docker isn't reachable. Open Docker Desktop.", "The studio container can't be checked while Docker is off.", "Tailscale can't be checked until the studio is running.", "The game hasn't been synced into the studio yet.", "Nobody may join yet.", "It won't start again by itself: run ggd host up."], "a studio that is down says what is wrong, plainly: \(downLines.map { $0.text })")
        check(downLines.filter { $0.warn }.count == 7, "every line that is a problem is a warning (all but the tailscale wait and nobody having joined yet)")
        var stale = up; stale["container"] = ["state": "running", "version": "0.2.5", "stale": true]
        check(Manage.statusLines(stale, now: tNow).contains(Manage.Line(text: "The studio container is running (version 0.2.5) and out of date.", warn: true)), "an out-of-date container is a warning")
        var silent = up; silent["service"] = ["loaded": "running", "running": true, "answering": false, "address": "127.0.0.1:8791"]
        check(Manage.statusLines(silent, now: tNow).contains(Manage.Line(text: "The background service is running, but nothing answers on 127.0.0.1:8791.", warn: true)), "a running service nothing answers is a warning")
        var signin = up; signin["tailscale"] = ["online": false, "loginNeeded": true]
        check(Manage.statusLines(signin, now: tNow).map { $0.text }.contains("Tailscale needs you to sign in."), "a tailscale that needs sign-in says so")
        var extra = up; extra["newThing"] = true
        check(Manage.statusLines(extra, now: tNow).last == Manage.Line(text: "NewThing: yes", warn: false), "a key this app doesn't know follows, as Name: value")
        check(Manage.statusLines(["people": ["a@example.com": "owner", "b@example.com": "dev"]], now: tNow).map { $0.text } == ["Who may join: a@example.com (owner), b@example.com (dev)"], "an older ggd's people list still reads")

        // The site's "Login to Management Studio" link: glassgames://manage, and a game's card by its id; nothing else is it.
        func ml(_ s: String) -> ManageLink? { URL(string: s).flatMap(ManageLink.parse) }
        check(ml("glassgames://manage") == .home && ml("glassgames://manage/") == .home && ml("glassgames://manage/games") == .home && ml("glassgames://manage/games/") == .home, "glassgames://manage is the Games page")
        check(ml("glassgames://manage/games/ember-drake") == .game("ember-drake") && ml("glassgames://manage/games/a1") == .game("a1"), "glassgames://manage/games/ID picks that game's card")
        for bad in ["glassgames://manage/games/Ember", "glassgames://manage/games/-x", "glassgames://manage/games/a_b", "glassgames://manage/games/\(String(repeating: "a", count: 41))", "glassgames://manage/games/a/b", "glassgames://manage/games/..", "glassgames://manage/games/a%2Fb", "glassgames://manage/games/a%0A", "glassgames://manage/games/%0Aa", "glassgames://manage/people", "glassgames://manage/x/games/a",
                    "glassgames://manage?x=1", "glassgames://manage#x", "glassgames://manage:80", "glassgames://user@manage", "glassgames://manage.evil/games", "glassgames://managed", "glassgames2://manage", "http://manage", "glassgames://engine/unlock?license=x", "GLASSGAMES2://manage"] {
            check(ml(bad) == nil, "not the manage link: \(bad)")
        }
        check(ml("glassgames://manage/games/\(String(repeating: "a", count: 40))") == .game(String(repeating: "a", count: 40)), "a 40-character id is the longest")
        check(ManageLink.validID("ember-drake") && !ManageLink.validID("") && !ManageLink.validID("Ember") && !ManageLink.validID("a\n") && !ManageLink.validID("a\nb"), "ids are checked as ggd checks them")

        // Adding a game from GitHub: gh's and git's messages in plain words, and the words ggd is asked in.
        let said = [
            ("GraphQL: Name already exists on this account (createRepository)", "example/star-fall", "example/star-fall already exists on GitHub. Choose it from the list, or pick another name."),
            ("Couldn't make example/star-fall on GitHub: GraphQL: example-studio forbids you from creating private repositories", "example-studio/star-fall", "That organization doesn't let you create repos. Ask one of its owners, or create it under your own account."),
            ("Couldn't clone example-studio/hidden: remote: Repository not found.", "example-studio/hidden", "You don't have access to example-studio/hidden, or it doesn't exist. Check the name, or ask the owner to invite you."),
            ("GraphQL: Could not resolve to a Repository with the name 'example/nope'.", "example/nope", "You don't have access to example/nope, or it doesn't exist. Check the name, or ask the owner to invite you."),
            ("fatal: unable to access 'https://github.com/example/x.git/': Could not resolve host: github.com", "example/x", "Couldn't reach GitHub. Check your internet connection and try again."),
            ("Post \"https://api.github.com/graphql\": dial tcp: lookup api.github.com: no such host i/o timeout", "example/x", "Couldn't reach GitHub. Check your internet connection and try again."),
            ("gh: To use GitHub CLI, run: gh auth login", "example/x", "Your GitHub sign-in has ended. Sign in again and try again."),
            ("/Users/ada/GlassGames/x is already there and isn't a checkout of example/x: move it aside", "example/x", "There is already a different folder with that name in ~/GlassGames. Move it aside, or pick another name."),
            ("Something odd\nwith a second line", "example/x", "GitHub said: Something odd"),
        ]
        for (raw, repo, want) in said { check(GitHubError.plain(raw, repo: repo) == want, "plain words for: \(raw.prefix(60))") }
        check(GitHubError.plain("name already exists").hasPrefix("that repo already exists on GitHub."), "with no repo named, it says 'that repo'")
        check(GameSource.github("example/moon").args(name: "") == ["games", "add", "--github", "example/moon"], "an existing repo is cloned with --github")
        check(GameSource.github("example/moon").args(name: "  Moon Harbor ") == ["games", "add", "--github", "example/moon", "--name", "Moon Harbor"], "the display name is trimmed and optional")
        check(GameSource.newGitHub(repo: "example-studio/ember-keep", isPublic: false, description: "").args(name: "") == ["games", "add", "--new-github", "example-studio/ember-keep"], "a new repo is private unless asked")
        check(GameSource.newGitHub(repo: "example/a", isPublic: true, description: " A keep that burns ").args(name: "A") == ["games", "add", "--new-github", "example/a", "--public", "--description", "A keep that burns", "--name", "A"], "public and described, in ggd's words")
        check(GameSource.newGitHub(repo: "example/a", isPublic: false, description: String(repeating: "x", count: 500)).args(name: "")[5].count == 350, "a description is cut at GitHub's 350")
        check(GameSource.folder("/Users/ada/g").args(name: "") == ["games", "add", "--folder", "/Users/ada/g"] && GameSource.newLocal.args(name: "") == ["games", "add", "--new"], "folders and new workspaces as before")
        check(GameSource.github("example/moon").repo == "example/moon" && GameSource.newLocal.repo == nil && GameSource.github("example/moon").working == "Cloning example/moon from GitHub…", "what the card says while it works")
        func repo(_ n: String, _ at: String?) -> GHRepo { GHRepo(nameWithOwner: n, isPrivate: false, description: nil, pushedAt: at) }
        let merged = GitHubCLI.merge([[repo("me/old", "2026-01-01T00:00:00Z"), repo("me/new", "2026-12-01T00:00:00Z"), repo("me/never", nil)], [repo("Org/mid", "2026-06-01T00:00:00Z"), repo("ME/NEW", "2026-12-01T00:00:00Z")]])
        check(merged.map { $0.nameWithOwner } == ["me/new", "Org/mid", "me/old", "me/never"], "the person's and their orgs' repos, newest activity first, none twice, never-pushed last: \(merged.map { $0.nameWithOwner })")
        do {
            let r = try JSONDecoder().decode([GHRepo].self, from: Data(#"[{"nameWithOwner":"a/b","isPrivate":true,"description":null,"pushedAt":"2026-12-01T00:00:00Z"},{"nameWithOwner":"a/c","isPrivate":false,"description":"x"}]"#.utf8))
            check(r[0].pushedAt == "2026-12-01T00:00:00Z" && r[1].pushedAt == nil && r[0].isPrivate, "gh's repo list decodes with and without pushedAt")
        } catch { check(false, "gh repo list decodes: \(error)") }

        // The games: what `ggd games list --json` and `ggd games settings --json` say.
        do {
            let list = try Manage.decode([Manage.Game].self, obj(#"{"games":[{"id":"ember-drake","name":"Ember Drake","repo":"/Users/ada/GlassGames/drake","github":"example-org/ember-drake","local":false,"lastActivity":"2026-12-14T13:17:14.000Z","lastOpened":null,"current":true,"thumbnail":"/t/ember-drake.png","thumbnailKind":"scene","hero":null,"settings":{}},{"id":"moon-base","name":"Moon Base","repo":"/Users/ada/GlassGames/moon","github":null,"local":true,"lastActivity":null,"lastOpened":"2026-12-14T13:20:00.000Z","current":false,"thumbnail":null,"thumbnailKind":null,"hero":"scene/dome","settings":{"theme":"ember","layout":"verbose","tab":"claims","default":true,"bypass":false}}],"current":"ember-drake"}"#), key: "games")
            check(list.count == 2 && list[0].current && !list[1].current, "the games list decodes, with the current one marked")
            check(list[0].where_ == "example-org/ember-drake" && list[1].where_ == "moon", "a GitHub game shows its repo, a local one its folder's name")
            check(list[1].settings.theme == "ember" && list[1].settings.default == true && list[1].settings.bypass == false && list[0].settings.theme == nil, "a game's own settings decode, and unset ones are nil")
            check(list[1].hero == "scene/dome" && list[1].thumbnail == nil, "a game with no picture drawn yet has no path")
            let now = Manage.date("2026-12-14T15:17:14.000Z")!
            check(Manage.activity(list[0], now: now) == "Last activity 2 hours ago", "last activity reads as a person says it")
            check(Manage.activity(list[1], now: now) == "No activity yet", "a game with no commit yet says so")
            check(Manage.date("2026-12-14T13:17:14Z") != nil && Manage.date("nope") == nil && Manage.date(nil) == nil, "ISO times with and without fractions read; nothing else does")
            check(Manage.initials("Ember Drake") == "ED" && Manage.initials("moon") == "MO" && Manage.initials("  ") == "GG" && Manage.initials("Sky-Fort II") == "SF", "initials for a placeholder")
            let opts = try Manage.decode(Manage.GameOptions.self, obj(##"{"game":"ember-drake","settings":{},"options":{"layouts":["minimal","standard","verbose"],"windows":["half","full"],"tabs":[{"id":"overview","label":"Overview"}],"themes":[{"id":"slate","label":"Slate","blurb":"the studio's own","swatch":["#171A22","#7792C6","#E8ECF4"]}],"agents":[{"id":"claude","label":"Claude Code","installed":true}]}}"##), key: "options")
            check(opts.themes.first?.swatch.count == 3 && opts.agents.first?.installed == true && opts.tabs.first?.id == "overview", "the options a settings sheet offers decode")
            let assets = try Manage.decode([Manage.AssetThumb].self, obj(#"{"game":"moon-base","hero":null,"assets":[{"key":"scene/dome","kind":"scene","name":"Moon dome","path":"/t/a.png"}]}"#), key: "assets")
            check(assets.first?.id == "scene/dome" && assets.first?.kind == "scene", "an asset's small picture decodes")
        } catch {
            check(false, "the games decode: \(error)")
        }


        // In-place updates (Sources/Updates.swift): versions, what a bundled ggd may replace, the app swap, and what ggd says.
        check(SemVer("0.10.0")! > SemVer("0.9.9")! && SemVer("ggd 0.2.8")! == SemVer("0.2.8")! && SemVer("v1.0.0")! == SemVer("1.0.0+b5")!, "versions compare as semver, with or without ggd's name")
        check(SemVer("1.0.0-rc.2")! < SemVer("1.0.0-rc.10")! && SemVer("1.0.0-rc.9")! < SemVer("1.0.0")! && SemVer("banana") == nil && SemVer("1.2") == nil, "a pre-release is below its release; nonsense isn't a version")
        check(SemVer.bundledIsNewer(bundled: "ggd 0.3.0", installed: "ggd 0.2.8") && !SemVer.bundledIsNewer(bundled: "ggd 0.2.8", installed: "ggd 0.3.1") && !SemVer.bundledIsNewer(bundled: "ggd 0.2.8", installed: "ggd 0.2.8") && SemVer.bundledIsNewer(bundled: "ggd 0.2.8", installed: nil), "the app puts its ggd in place only when it is newer: it never downgrades a ggd the person updated")
        check(AppUpdate.requirement == "=anchor apple generic and certificate leaf[subject.OU] = \"VL2TD4J8XF\" and notarized", "the app update requires Drycraf's team and notarization, the installer's own requirement")
        check(AppUpdate.cantSelfUpdate(bundle: URL(fileURLWithPath: "/Applications/GlassGames.app")) == nil && AppUpdate.cantSelfUpdate(bundle: URL(fileURLWithPath: "/Volumes/GlassGames/GlassGames.app")) != nil && AppUpdate.cantSelfUpdate(bundle: URL(fileURLWithPath: "/private/var/folders/x/AppTranslocation/ABC/d/GlassGames.app")) != nil, "from the disk image or a translocated path, the app asks to be moved first")
        let info = AppUpdate.decode(AppUpdate.Info.self, RunResult(code: 0, out: "{\"ok\":true,\"current\":\"0.2.8\",\"latest\":\"0.3.0\",\"available\":true,\"notes\":\"Faster.\",\"notesUrl\":\"https://github.com/ozx4/glassgames/releases/tag/v0.3.0\",\"source\":\"cache\",\"installKind\":\"app\"}\n", err: ""))
        check(info?.available == true && info?.latest == "0.3.0" && info?.notes == "Faster.", "ggd update --check --json is read")
        let held = AppUpdate.decode(AppUpdate.Staged.self, RunResult(code: 0, out: "{\"ok\":true,\"available\":true,\"latest\":\"0.3.0\",\"staged\":null,\"reason\":\"people are connected\"}", err: ""))
        check(held?.ok == true && held?.staged == nil && held?.reason == "people are connected", "an automatic update that held back says why")
        check(AppUpdate.decode(AppUpdate.Staged.self, RunResult(code: 1, out: "{\"ok\":false,\"error\":\"REFUSED: the signature of SHA256SUMS doesn't verify\"}", err: ""))?.error?.hasPrefix("REFUSED") == true, "a refusal's words reach the window")
        check(AppUpdate.shq("a'b c") == "'a'\\''b c'", "paths are single-quoted for the administrator line")
        let script = AppUpdate.adminScript(staged: URL(fileURLWithPath: "/s/GlassGames.app"), target: URL(fileURLWithPath: "/Applications/GlassGames.app"), previous: URL(fileURLWithPath: "/u/previous/GlassGames.app"))
        check(script.hasPrefix("do shell script \"set -e; ") && script.hasSuffix("\" with administrator privileges"), "macOS's own permission sheet is how the script runs, with set -e")

        // The administrator script, run without privileges against stand-in tools: it must verify its OWN copy, abort on any
        // failed step, keep the old app, and never touch the running app when anything before the swap fails.
        func tool(_ name: String, _ body: String) throws -> String {
            let f = tmp.appendingPathComponent("tools").appendingPathComponent(name)
            try FileManager.default.createDirectory(at: f.deletingLastPathComponent(), withIntermediateDirectories: true)
            try "#!/bin/sh\n\(body)\n".write(to: f, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: f.path)
            return f.path
        }
        func ls(_ d: URL) -> [String] { ((try? FileManager.default.contentsOfDirectory(atPath: d.path)) ?? []).sorted() }
        func privileged(_ name: String, rmFails: Bool = false, codesignFails: Bool = false, spctlFails: Bool = false) throws -> (code: Int32, apps: URL, log: String, prev: URL, target: URL) {
            let root = tmp.appendingPathComponent("admin-\(name)")
            let apps = root.appendingPathComponent("Applications"), staged = root.appendingPathComponent("staged/GlassGames.app"), prev = root.appendingPathComponent("support/previous/GlassGames.app")
            let log = root.appendingPathComponent("log")
            try FileManager.default.createDirectory(at: apps, withIntermediateDirectories: true)
            let target = apps.appendingPathComponent("GlassGames.app")
            try fakeApp(target, "old"); try fakeApp(staged, "new")
            var t = AppUpdate.AdminTools()
            t.codesign = try tool("codesign-\(name)", "echo \"codesign $@\" >> '\(log.path)'; \(codesignFails ? "exit 3" : "exit 0")")
            t.spctl = try tool("spctl-\(name)", "echo \"spctl $@\" >> '\(log.path)'; \(spctlFails ? "exit 3" : "exit 0")")
            t.chown = try tool("chown-\(name)", "echo \"chown $@\" >> '\(log.path)'; exit 0")
            if rmFails { t.rm = try tool("rm-\(name)", "echo \"rm $@\" >> '\(log.path)'; exit 1") }
            var code: Int32 = 0
            do {
                try AppUpdate.swapAsAdmin(staged: staged, target: target, previous: prev, tools: t, run: { line in
                    let p = Process(); p.executableURL = URL(fileURLWithPath: "/bin/sh"); p.arguments = ["-c", line]
                    let o = Pipe(); p.standardOutput = o; p.standardError = o
                    try? p.run(); p.waitUntilExit()
                    return (p.terminationStatus, String(decoding: o.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self))
                })
            } catch { code = 1 }
            return (code, apps, (try? String(contentsOf: log, encoding: .utf8)) ?? "", prev, target)
        }
        do {
            let ok = try privileged("ok")
            check(ok.code == 0 && mark(ok.target) == "new" && mark(ok.prev) == "old" && ls(ok.apps) == ["GlassGames.app"], "the administrator script installs the new app, keeps the old one in previous, and leaves nothing beside it")
            let lines = ok.log.split(separator: "\n").map(String.init)
            let cs = lines.firstIndex { $0.hasPrefix("codesign") && $0.contains("--test-requirement=") && $0.contains("VL2TD4J8XF") && $0.contains("notarized") && $0.contains(".new") }
            let sp = lines.firstIndex { $0.hasPrefix("spctl") && $0.contains(".new") }
            let ch = lines.firstIndex { $0.hasPrefix("chown -R root:wheel") && $0.contains(".new") }
            check(cs != nil && sp != nil && ch != nil && cs! < ch! && sp! < ch!, "root verifies its own copy (Developer ID team, Gatekeeper) on target.new, then makes it root's")
            check(lines.first { $0.hasPrefix("codesign") }?.contains("GlassGames.app.new") == true && !lines.contains { $0.contains("staged/") }, "the checks are on the copy root made, never the staged app the user could change")
            let bad = try privileged("verify", codesignFails: true)
            check(bad.code != 0 && mark(bad.target) == "old" && ls(bad.apps) == ["GlassGames.app"] && mark(bad.prev) == nil && !bad.log.contains("chown"), "a failed verify aborts before any change: the old app stays, nothing is left, and nothing was made root's")
            let gate = try privileged("gate", spctlFails: true)
            check(gate.code != 0 && mark(gate.target) == "old" && ls(gate.apps) == ["GlassGames.app"], "a Gatekeeper rejection aborts the same way")
            let rm = try privileged("rm", rmFails: true)
            check(rm.code != 0 && mark(rm.target) == "old" && !rm.log.contains("codesign"), "a failing rm stops the script at once: the old app is never moved into the new one")
        } catch { check(false, "the administrator script: \(error)") }

        let rb = tmp.appendingPathComponent("rollback-state")
        try? FileManager.default.createDirectory(at: rb, withIntermediateDirectories: true)
        check(AppUpdate.rollbackMarker(in: rb) == nil, "no marker: the app may refresh ggd")
        try? "{\"from\":\"0.3.0\",\"to\":\"0.2.8\",\"at\":1}".write(to: rb.appendingPathComponent("rollback.json"), atomically: true, encoding: .utf8)
        check(AppUpdate.rollbackMarker(in: rb)?.to == "0.2.8" && AppUpdate.rollbackMarker(in: rb)?.from == "0.3.0", "a rollback marker is read, and the app then leaves ggd alone and says so")

        // The swap, in a throwaway folder: a stand-in app, with the verifier the test names.
        func fakeApp(_ at: URL, _ mark: String) throws {
            try FileManager.default.createDirectory(at: at.appendingPathComponent("Contents"), withIntermediateDirectories: true)
            try mark.write(to: at.appendingPathComponent("Contents/mark"), atomically: true, encoding: .utf8)
        }
        func mark(_ at: URL) -> String? { try? String(contentsOf: at.appendingPathComponent("Contents/mark"), encoding: .utf8) }
        let sw = tmp.appendingPathComponent("swap")
        let apps = sw.appendingPathComponent("Applications"), staged = sw.appendingPathComponent("staged/GlassGames.app"), prev = sw.appendingPathComponent("support/previous/GlassGames.app")
        do {
            try FileManager.default.createDirectory(at: apps, withIntermediateDirectories: true)
            let target = apps.appendingPathComponent("GlassGames.app")
            try fakeApp(target, "old"); try fakeApp(staged, "new")
            try AppUpdate.swap(staged: staged, target: target, previous: prev, verify: { _ in "the new GlassGames isn't signed by Drycraf's Developer ID (VL2TD4J8XF) and notarized" })
            check(false, "a failed check must stop the swap")
        } catch AppUpdate.SwapError.failed(let why) {
            let target = apps.appendingPathComponent("GlassGames.app")
            check(why.contains("Developer ID") && mark(target) == "old" && ((try? FileManager.default.contentsOfDirectory(atPath: apps.path)) ?? []).sorted() == ["GlassGames.app"], "a refused check leaves the running app as it was, with nothing left beside it")
        } catch { check(false, "the swap's refusal: \(error)") }
        do {
            let target = apps.appendingPathComponent("GlassGames.app")
            try AppUpdate.swap(staged: staged, target: target, previous: prev, verify: { _ in nil })
            check(mark(target) == "new" && mark(prev) == "old", "the new app is in place and the old one is kept")
            check(((try? FileManager.default.contentsOfDirectory(atPath: apps.path)) ?? []).sorted() == ["GlassGames.app"], "no temporary folder is left in Applications")
            try fakeApp(staged, "newer")
            try AppUpdate.swap(staged: staged, target: target, previous: prev, verify: { _ in nil })
            check(mark(target) == "newer" && mark(prev) == "new", "the next update keeps the one before it")
        } catch { check(false, "the swap: \(error)") }
        do {
            // A folder that isn't the person's own: the standard administrator request, never a silent failure.
            let locked = sw.appendingPathComponent("locked")
            try FileManager.default.createDirectory(at: locked, withIntermediateDirectories: true)
            let target = locked.appendingPathComponent("GlassGames.app")
            try fakeApp(target, "old")
            try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: locked.path)
            defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: locked.path) }
            try AppUpdate.swap(staged: staged, target: target, previous: prev, verify: { _ in nil })
            check(false, "a folder that isn't writable must ask for permission")
        } catch AppUpdate.SwapError.needsAdmin {
            check(mark(sw.appendingPathComponent("locked/GlassGames.app")) == "old", "a folder the person can't change asks for permission and leaves the app alone")
        } catch { check(false, "the locked folder: \(error)") }
        // A real signature check: this test binary's own app isn't Drycraf's.
        check(AppUpdate.verify(app: URL(fileURLWithPath: "/System/Applications/Calculator.app")) != nil, "an app signed by Apple, not Drycraf, is refused by the same check")

        // The studio's tailnet: ggd host tailnet --json is read, Allow asks as the brief says, and a move waits for the new tailnet.
        let tailJSON = "{\"tailnet\":{\"name\":\"tail1234.ts.net\",\"studio\":\"glassgames.tail1234.ts.net\",\"hostTailnet\":\"tailhost.ts.net\",\"sameTailnet\":false,\"entries\":["
            + "{\"key\":\"ada@example.com\",\"kind\":\"person\",\"name\":\"ada@example.com\",\"login\":\"ada@example.com\",\"devices\":[{\"name\":\"adas-studio\",\"os\":\"macOS\",\"online\":true}],\"online\":true,\"access\":\"allowed\",\"role\":\"owner\",\"studioOwner\":true},"
            + "{\"key\":\"sam@example.com\",\"kind\":\"person\",\"name\":\"sam@example.com\",\"login\":\"sam@example.com\",\"devices\":[{\"name\":\"sams-laptop\",\"online\":true},{\"name\":\"sams-phone\",\"online\":false}],\"online\":true,\"access\":\"denied\"},"
            + "{\"key\":\"machine:build-box\",\"kind\":\"machine\",\"name\":\"build-box\",\"tags\":[\"tag:buildbox\"],\"os\":\"linux\",\"devices\":[],\"online\":false,\"access\":\"default\"},"
            + "{\"key\":\"machine:sams-mini\",\"kind\":\"machine\",\"name\":\"sams-mini\",\"tags\":[\"tag:sams-mini\"],\"devices\":[],\"online\":true,\"access\":\"allowed\",\"role\":\"dev\",\"claimedBy\":\"sam@example.com\"}]}}"
        let tn = try? Manage.decode(Manage.Tailnet.self, GgdReply.object(tailJSON) ?? [:], key: "tailnet")
        check(tn?.entries.count == 4 && tn?.name == "tail1234.ts.net" && tn?.line == "The studio is on tail1234.ts.net as glassgames.tail1234.ts.net.", "ggd host tailnet --json is read: its rows and the 'on TAILNET as DNSNAME' line")
        check(tn?.warning == "This computer is on tailhost.ts.net, so its devices can't reach the studio." && Manage.Tailnet(name: "a.ts.net", studio: nil, hostTailnet: "a.ts.net", sameTailnet: true, entries: []).warning == nil && Manage.Tailnet(name: "a.ts.net", studio: nil, entries: []).warning == nil, "the other-tailnet warning shows only when sameTailnet is false (not when it is true or absent)")
        if let e = tn?.entries {
            check(e[0].lockedLabel == "Owner: change in People" && e[3].lockedLabel == "Comes in as sam@example.com" && e[1].lockedLabel == nil && e[2].lockedLabel == nil, "an owner row and a claimed machine show their label; others have Allow and Deny")
            check(e[1].detail == "sams-laptop, sams-phone" && e[2].detail == "tag:buildbox · Linux" && e[0].studioOwner == true && e[1].studioOwner == nil, "a person's second line is their devices, a machine's its tags and OS")
            check(e[1].denyCaption == "you set it" && e[2].denyCaption == nil && e[3].denyCaption == nil && e[0].denyCaption == nil, "a Deny the host set is captioned 'you set it'; a default Deny and an allowed row are not")
            let denied = TailnetAllow.steps(e[1], role: "dev")
            check(denied.map(\.text) == ["You set sam@example.com to Deny. Allow them anyway?", "Are you sure? sam@example.com gets into the studio as dev.", "Allow sam@example.com as dev? They can join the studio from any device signed in as them."], "a row set to Deny asks twice more before the usual question, with the brief's words")
            let fresh = TailnetAllow.steps(e[2], role: "viewer")
            check(fresh.map(\.text) == ["Allow build-box as viewer? Only this machine comes in; others with its tags don't."], "a default row asks once, and a machine's question says only this machine comes in")
            check(TailnetAllow.args(e[1], role: "dev") == ["host", "tailnet", "allow", "sam@example.com", "--role", "dev", "--after-deny"] && TailnetAllow.args(e[2], role: "viewer") == ["host", "tailnet", "allow", "machine:build-box", "--role", "viewer"] && TailnetAllow.args(e[2], role: "owner").contains("dev") && !TailnetAllow.args(e[2], role: "owner").contains("owner"), "--after-deny only for a denied row, and a role is never owner")
        } else { check(false, "the tailnet rows") }
        let mv = TailnetMove.Reply(["move": ["from": "tail1234.ts.net", "state": "sign-in", "url": "https://login.tailscale.com/a/abc123", "notes": ["one", "two"]]])
        check(mv?.state == "sign-in" && mv?.url == "https://login.tailscale.com/a/abc123" && mv?.from == "tail1234.ts.net" && mv?.notes == ["one", "two"], "a move's sign-in answer is read")
        check(TailnetMove.Reply(["move": ["from": NSNull(), "state": "sign-in", "url": "https://evil.example/a/abc"]])?.url == nil && TailnetMove.Reply(["move": ["state": "sign-in", "url": "http://login.tailscale.com/a/x"]])?.url == nil && TailnetMove.Reply(["move": ["state": "sign-in", "url": "https://login.tailscale.com.evil.example/a"]])?.url == nil && TailnetMove.Reply(["nothing": 1]) == nil, "a sign-in link off login.tailscale.com is never opened, and an answer without a move is refused")
        let was = "tail1234.ts.net"
        func status(_ online: Bool, _ t: String?) -> [String: Any] { ["tailscale": ["online": online, "tailnet": t as Any]] }
        check(TailnetMove.decide(from: was, status: status(true, "tailhost.ts.net"), elapsed: 10) == .done(tailnet: "tailhost.ts.net"), "the move is done when the studio is online on another tailnet")
        check(TailnetMove.decide(from: was, status: status(true, was), elapsed: 10) == .keepWaiting && TailnetMove.decide(from: was, status: status(false, "tailhost.ts.net"), elapsed: 10) == .keepWaiting && TailnetMove.decide(from: was, status: nil, elapsed: 10) == .keepWaiting && TailnetMove.decide(from: was, status: ["tailscale": NSNull()], elapsed: 10) == .keepWaiting, "still the old tailnet, offline, or no answer: keep waiting")
        check(TailnetMove.decide(from: nil, status: status(true, "tailhost.ts.net"), elapsed: 1) == .done(tailnet: "tailhost.ts.net") && TailnetMove.decide(from: was, status: status(false, nil), elapsed: 15 * 60) == .giveUp && TailnetMove.decide(from: was, status: status(false, nil), elapsed: 15 * 60 - 1) == .keepWaiting && TailnetMove.pollEvery == 3, "from nothing, any tailnet counts; it gives up at 15 minutes; it polls every 3 seconds")
        check(TailnetMove.confirmBody(from: was) == "The studio signs out of tail1234.ts.net and signs in again with the account you choose. Everyone in the studio is disconnected; machines allowed on tail1234.ts.net and open invite codes are removed.", "the move's confirmation says what is removed")

        print(failures == 0 ? "all passed" : "\(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }
}
