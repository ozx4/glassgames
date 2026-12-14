import AppKit
import Observation
import SwiftUI

/// A person who may join the studio, and as what (hub.json's people: viewer, dev or owner).
struct Person: Codable, Equatable, Identifiable {
    var id = UUID()
    var login = ""
    var role = "dev"
}

/// What the person answered, kept between launches so the app can pick up where setup stands. Old saves carry fields
/// the host flow no longer asks (repoPath, tasks, people, hostname): they stay so those saves still decode, and go
/// unused. New fields are optional, so a save made before them decodes too.
struct Answers: Codable, Equatable {
    var side: Side?
    var repoPath = ""
    var github = ""
    var tasks = "list"
    var people: [Person] = []
    var hostname = "glassgames"
    var joinLine = ""
    var cloneDir = ""
    /// The host chose a new local workspace (~/GlassGames/workspace-ID) instead of a game folder: no GitHub needed.
    var newWorkspace = false
    /// The host's game: "local" (a name, in ~/GlassGames/NAME) or "github" (OWNER/NAME in `github`, or a new repo).
    var gameKind: String?
    var localName: String?
    /// Connect GitHub's "New repo": setup makes newRepoOwner/newRepoName on GitHub, instead of using a repo in the list.
    var newRepo: Bool?
    var newRepoOwner: String?
    var newRepoName: String?
    var newRepoPublic: Bool?
    /// The line setup printed for co-devs, when this window ran it.
    var hostLine: String?
}

@MainActor @Observable
final class SetupModel {
    enum Step: String, CaseIterable {
        case welcome, side, game, invite, run, done

        var symbol: String {
            switch self {
            case .welcome: "sparkles"
            case .side: "point.3.connected.trianglepath.dotted"
            case .game: "gamecontroller.fill"
            case .invite: "envelope.open.fill"
            case .run: "gearshape.2.fill"
            case .done: "checkmark"
            }
        }
    }

    var step: Step = .welcome
    /// Setup is complete and the Manage studio window is the app's home; false while setup runs (or runs again).
    var home = false
    /// The first look at where setup stands, before anything is drawn.
    var launching = Env.process["GG_FAKE"] != "1"
    var a = Answers() { didSet { save() } }

    // Install
    var bundledVersion: String?
    var installedVersion: String?
    var installing = false
    /// "Open when installed": when setup finishes in this window, the studio opens in a Terminal window by itself.
    var openWhenInstalled = UserDefaults.standard.object(forKey: "openWhenInstalled") as? Bool ?? true {
        didSet { if !fake { UserDefaults.standard.set(openWhenInstalled, forKey: "openWhenInstalled") } }
    }
    /// The studio was opened for this window's setup already: once is enough.
    private var openedWhenInstalled = false
    var tools: [Tool] = []

    // Host: the GitHub choice
    enum GitHubState { case unknown, fetching, missing, signedOut, signingIn, ready }
    var gh: GitHubState = .unknown
    var ghCode: String?
    var ghRepos: [GHRepo] = []
    /// Where a new repo can go: the person's GitHub account, then their organizations.
    var ghOwners: [String] = []
    var ghLoading = false
    var ghNote: String?
    var repoQuery = ""
    private var ghLogin: GitHubCLI.Login?

    // Run
    var report: SetupReport?
    /// The step running now (by id), or "all" for a whole run.
    var running: String?
    var current: String?
    var log: [String] = []
    var failure: String?
    var showLog = false
    /// The studio's Tailscale sign-in link, once setup has printed it; each distinct link is opened once.
    var signInURL: String?
    private var openedURLs: Set<String> = []
    /// Waiting for the person to approve the studio in the browser: setup runs again by itself until it is.
    var approving = false

    // The end: inviting someone
    var inviteLogin = ""
    var inviteRole = "dev"
    var inviting = false
    var inviteLine: String?
    var inviteNote: String?

    /// No program is run in a snapshot (GG_FAKE=1): the state is set by Snapshot.seed.
    let fake = Env.process["GG_FAKE"] == "1"

    /// ggd needs installing when there's none in its place, or one older than this app's. A newer one (the person ran
    /// `ggd update`) is left alone: the app never puts ggd back.
    var needsInstall: Bool {
        installedVersion == nil || SemVer.bundledIsNewer(bundled: bundledVersion, installed: installedVersion)
    }

    /// The programs the chosen side can't do without and this Mac doesn't have: the one thing setup waits on a person for,
    /// besides the studio's approval.
    var missingTools: [Tool] {
        tools.filter { !$0.found && ($0.need == .required || ($0.need == .host && a.side != .join)) }
    }

    /// What ggd said when it started installing a missing program (where to look next).
    var toolNote: String?
    /// The program ggd is installing for the person's click now (git: Apple's dialog; Tailscale: its signed installer).
    var installingTool: String?

    /// The person pressed Install on a missing program: `ggd deps install ID --yes`, whose --yes is that press.
    func installTool(_ id: String) async {
        guard !fake, installingTool == nil, ["git", "tailscale"].contains(id) else { return }
        installingTool = id
        toolNote = nil
        defer { installingTool = nil }
        let r = await Deps.install(id)
        toolNote = r.message.isEmpty ? nil : r.message
    }
    /// Setting up waits for a missing program to be installed (it looks again every few seconds).
    var waitingForTools = false
    /// What the studio's engine is doing now (its programs downloading, its VM starting), from setup's own lines.
    var enginePhase: String?

    /// Only what a person chooses has a screen: the side, the game (or the co-dev's line). Installing ggd and every step of
    /// setup run by themselves on the Setting up screen (owner, 2026-12-13: "this should all be done on install, and only
    /// things that need a manual input should be on the setup").
    var flow: [Step] { [.welcome, .side, a.side == .join ? .invite : .game, .run] }
    var at: Int { flow.firstIndex(of: step) ?? 0 }

    var join: JoinLine? { JoinLine.parse(a.joinLine) }

    init() {
        if let d = UserDefaults.standard.data(forKey: "answers"), let saved = try? JSONDecoder().decode(Answers.self, from: d) { a = saved }
        if a.cloneDir.isEmpty {
            let dev = Env.home.appendingPathComponent("Developer")
            a.cloneDir = FileManager.default.fileExists(atPath: dev.path) ? dev.path : Env.home.path
        }
    }

    private func save() {
        guard !fake, let d = try? JSONEncoder().encode(a) else { return }
        UserDefaults.standard.set(d, forKey: "answers")
    }

    // MARK: Moving

    func go(_ to: Step) {
        failure = nil
        approving = false
        if to != .game { stopGitHubSignIn() }
        withAnimation(.smooth(duration: 0.35)) { step = to }
        Task { await arrive() }
    }

    func next() {
        switch step {
        case .run where report?.complete != true:
            Task { await setUp() }
        case .done:
            openStudio()
        default:
            go(flow[min(at + 1, flow.count - 1)])
        }
    }

    func back() { go(flow[max(at - 1, 0)]) }

    /// "Run Setup Again…": the setup flow from its start, for a change or a repair. It ends at home again.
    func runSetupAgain() {
        home = false
        go(.welcome)
    }

    // MARK: The host's game

    var localFolder: String { GameName.folder(a.localName ?? "") }
    var localNameText: String {
        get { a.localName ?? "" }
        set { a.localName = newValue }
    }

    var gameOK: Bool {
        if fake { return true }
        switch a.gameKind {
        case "local": return !localFolder.isEmpty
        case "github": return creatingRepo ? GameName.isRepo(newRepoFull) && !newRepoTaken : GameName.isRepo(a.github)
        default: return false
        }
    }

    /// Connect GitHub, making a new repo rather than using one the person has.
    var creatingRepo: Bool { a.gameKind == "github" && a.newRepo == true }

    var newRepoOwner: String { a.newRepoOwner ?? ghOwners.first ?? "" }

    /// The new repo's name as GitHub will have it (and its folder, ~/GlassGames/NAME).
    var newRepoNameText: String {
        get { a.newRepoName ?? "" }
        set { a.newRepoName = newValue }
    }

    var newRepoFull: String { "\(newRepoOwner)/\(GameName.folder(a.newRepoName ?? ""))" }

    /// The person already has a repo by that name: they pick it from the list instead.
    var newRepoTaken: Bool { ghRepos.contains { $0.nameWithOwner.lowercased() == newRepoFull.lowercased() } }

    /// The game's GitHub repo: the one picked, or the one setup makes.
    var gameRepo: String { creatingRepo ? newRepoFull : a.github }

    func useNewRepo(_ on: Bool) {
        a.hostLine = nil
        withAnimation(.smooth(duration: 0.2)) { a.newRepo = on }
    }

    func chooseGame(_ kind: String) {
        a.hostLine = nil
        withAnimation(.smooth(duration: 0.25)) { a.gameKind = kind }
        if kind == "github" { Task { await checkGitHub() } }
    }

    /// Looks at the GitHub CLI: installed, signed in, and then the person's repos.
    func checkGitHub() async {
        guard !fake, gh != .signingIn else { return }
        if GitHubCLI.path == nil {
            // Choosing a GitHub game is the yes: ggd fetches the pinned GitHub CLI itself (no browser, no installer, no password).
            gh = .fetching
            ghNote = nil
            let r = await Deps.install("gh")
            if let p = r.path { GitHubCLI.managed = p }
            if GitHubCLI.path == nil { gh = .missing; ghNote = r.message; return }
        }
        if await GitHubCLI.signedIn() {
            gh = .ready
            if ghRepos.isEmpty { await loadRepos() }
        } else {
            gh = .signedOut
        }
    }

    func loadRepos() async {
        ghLoading = true
        defer { ghLoading = false }
        ghRepos = await GitHubCLI.repos()
        ghNote = ghRepos.isEmpty ? "No repos listed. Type owner/name below." : nil
        ghOwners = await GitHubCLI.owners()
        if let o = a.newRepoOwner, !ghOwners.contains(o) { a.newRepoOwner = nil }
    }

    func pickRepo(_ r: GHRepo) { a.hostLine = nil; a.github = r.nameWithOwner }

    /// `gh auth login --web`, its one-time code shown here; `gh auth status` is polled until it says signed in.
    func signInToGitHub() {
        guard !fake, gh != .signingIn, let g = GitHubCLI.path else { return }
        gh = .signingIn
        ghCode = nil
        ghNote = nil
        let login = GitHubCLI.Login()
        ghLogin = login
        login.start(g) { [weak self] code in self?.ghCode = code }
        Task { [weak self] in
            var endedAt: Date?
            while let self, self.gh == .signingIn, self.ghLogin === login {
                try? await Task.sleep(for: .seconds(2))
                if await GitHubCLI.signedIn() {
                    login.stop()
                    self.ghLogin = nil
                    self.ghCode = nil
                    self.gh = .ready
                    await self.loadRepos()
                    return
                }
                // gh ended without a sign-in (cancelled in the browser, or it failed): one more look, then say so.
                if !login.running {
                    if endedAt == nil { endedAt = Date() } else if Date().timeIntervalSince(endedAt!) > 4 {
                        self.gh = .signedOut
                        self.ghCode = nil
                        self.ghNote = "GitHub sign-in didn't finish. Try again."
                        return
                    }
                }
            }
        }
    }

    func stopGitHubSignIn() {
        ghLogin?.stop()
        ghLogin = nil
        if gh == .signingIn { gh = .signedOut; ghCode = nil }
    }

    var canContinue: Bool {
        if running != nil || installing || approving || waitingForTools { return false }
        switch step {
        case .run: return report?.complete == true || failure != nil || stuck
        case .side: return a.side != nil
        case .game: return gameOK
        case .invite:
            guard let j = join, j.inviteOK else { return false }
            return j.newWorkspace || j.fromStudio != nil || (j.repoOK && !a.cloneDir.isEmpty)
        default: return true
        }
    }

    var continueTitle: String {
        switch step {
        case .welcome: "Get Started"
        case .run: report?.complete == true ? "Continue" : (failure != nil || stuck ? "Try Again" : "Setting Up…")
        default: "Continue"
        }
    }

    /// Where the app opens: at home (Manage studio) when setup is complete, else at the start.
    func launch() async {
        defer { launching = false }
        if fake { return }
        bundledVersion = await Installer.bundledVersion()
        installedVersion = await Engine.version()
        // The app was just updated: its ggd is newer than the one in ~/.local/bin. Put it there (never sudo, and never an
        // older one over a newer), and start the bridge service again so it runs it.
        if installedVersion != nil, SemVer.bundledIsNewer(bundled: bundledVersion, installed: installedVersion) {
            if let m = AppUpdate.rollbackMarker() {
                // The person rolled ggd back on purpose: say so, and leave it.
                UpdateModel.shared.state = .failed("ggd was rolled back to \(m.to) on purpose, so GlassGames didn't put its newer ggd back. Run ggd update to go forward.")
            } else if (try? Installer.install()) != nil {
                installedVersion = await Engine.version()
                // Only when nobody is in a studio hosted here (ggd checks).
                _ = await Runner.run(Installer.installed.path, ["bridge", "restart", "--if-idle"])
            }
        }
        tools = Tool.look(side: a.side)
        guard installedVersion != nil, a.side != nil, a.side == .join || gameOK, let r = try? await Engine.status(answerFlags) else { return }
        report = r
        if r.complete { step = .done; home = true }
    }

    /// What each step looks at when it is shown.
    func arrive() async {
        if fake { return }
        switch step {
        case .side, .welcome:
            tools = Tool.look(side: a.side)
        case .game:
            if a.gameKind == "github" { await checkGitHub() }
        case .run:
            await setUp()
        default: break
        }
    }

    // MARK: Install

    func install() async {
        installing = true
        failure = nil
        defer { installing = false }
        do {
            try Installer.install()
            if !Installer.onPath { try Installer.addToPath() }
            installedVersion = await Engine.version()
            if installedVersion == nil { failure = "ggd was copied to \(Installer.installed.path) but doesn't run." }
        } catch {
            failure = error.localizedDescription
        }
    }

    // MARK: The answers, as ggd setup's flags

    var answerFlags: [String] {
        switch a.side {
        case .host:
            // Only the game: the rest of setup has its defaults. Adding the MCP server to Claude Code changes the person's own
            // Claude config, so it is never passed here: it is optional, and its card in the Studio Manager asks.
            var f = ["--host", "--no-open"]
            switch a.gameKind {
            case "local": f += ["--new-workspace", "--name", localFolder]
            case "github" where creatingRepo: f += ["--new-github", newRepoFull] + (a.newRepoPublic == true ? ["--public"] : [])
            case "github": f += ["--github", a.github]
            default: break
            }
            return f
        case .join:
            guard let j = join else { return [] }
            var f = ["--join", j.host]
            if j.newWorkspace {
                f += ["--new-workspace"]
            } else if j.fromStudio != nil {
                // Cloned through the studio into ~/GlassGames/NAME (setup's default for it).
                f += ["--repo", j.repo]
            } else {
                f += ["--repo", j.repo, "--dir", URL(fileURLWithPath: a.cloneDir).appendingPathComponent(j.repo.split(separator: "/").last.map(String.init) ?? "game").path]
            }
            if !j.invite.isEmpty { f += ["--invite", j.invite] }
            return f
        case nil:
            return []
        }
    }

    // MARK: Running setup

    func refresh() async {
        guard !fake, running == nil else { return }
        do { report = try await Engine.status(answerFlags) } catch { failure = error.localizedDescription }
    }

    func runAll() async {
        await perform("all", [])
        await waitForApproval()
    }

    /// Everything, by itself, from the moment the Setting up screen shows: ggd installed (or updated to this app's), any
    /// missing program waited for, then setup run, and run again while the studio waits for its approval. Only an
    /// approval, a program to install or a failure needs the person.
    func setUp() async {
        guard !fake, running == nil, !installing, !waitingForTools, !approving else { return }
        failure = nil
        enginePhase = nil
        if bundledVersion == nil { bundledVersion = await Installer.bundledVersion() }
        installedVersion = await Engine.version()
        if needsInstall {
            await install()
            if failure != nil { return }
        }
        tools = Tool.look(side: a.side)
        if !missingTools.isEmpty {
            waitingForTools = true
            defer { waitingForTools = false }
            // Nothing is installed here by itself: each missing program has its own Install button (the person's click is the yes),
            // and this waits, looking again every few seconds, for it to be there.
            while !missingTools.isEmpty {
                try? await Task.sleep(for: .seconds(3))
                guard step == .run else { return }
                tools = Tool.look(side: a.side)
            }
        }
        await refresh()
        guard step == .run, failure == nil else { return }
        if report?.complete == true { finished(); return }
        await runAll()
    }

    /// What the Setting up screen says is happening, in the person's words.
    var phase: String {
        if installing { return "Installing GlassGames on this Mac" }
        if waitingForTools { return "Waiting for \(missingTools.map(\.name).joined(separator: " and ")) to be installed" }
        if approvalPending { return "Waiting for you to approve the studio in your browser" }
        if failure != nil { return "Setup stopped" }
        let id = current ?? report?.steps.first { $0.status == "needed" && !$0.isOptional }?.id
        switch id {
        case "repo": return creatingRepo ? "Making your repo on GitHub" : "Getting your game ready"
        case "tasks", "config", "service": return "Getting the studio ready"
        case "people", "devices": return "Setting who can join"
        case "host-up": return enginePhase ?? "Starting your studio"
        case "agent": return "Finishing up"
        case "finish": return "Checking everything"
        case "tailscale": return "Checking Tailscale"
        case "host-reachable": return "Finding the studio on your tailnet"
        case "clone": return "Getting your copy of the game"
        case "workspace", "ssh-check": return "Connecting to the studio"
        default: return report?.complete == true ? "All set" : "Setting up"
        }
    }

    /// Setup ran and stopped short of done with nothing running or waited on (a co-dev's invite to accept, a studio that
    /// didn't come up): the key runs it again.
    var stuck: Bool {
        report != nil && report?.complete != true && running == nil && !installing && !waitingForTools && !approving
    }

    /// How far setup is: the steps done or not needed, of all of them.
    var progress: Double {
        guard let r = report, !r.steps.isEmpty else { return installing ? 0.05 : 0 }
        if r.complete { return 1 }
        // The optional coding-agent step isn't part of the way to done.
        let steps = r.steps.filter { !$0.isOptional }
        return Double(steps.filter { $0.status == "done" || $0.status == "skipped" }.count) / Double(max(steps.count, 1))
    }

    /// The studio waits for its approval in the browser: the one thing setup needs from a host.
    var approvalPending: Bool {
        a.side == .host && signInURL != nil && report?.complete != true && report?.steps.first(where: { $0.id == "host-up" })?.status != "done"
    }

    /// Setup is complete: on to the end, and the workspace opens ("Open when installed").
    func finished() {
        guard step == .run else { return }
        go(.done)
        home = true
        if openWhenInstalled, !openedWhenInstalled {
            openedWhenInstalled = true
            openStudio()
        }
    }

    /// The studio's machine signs in to Tailscale by a browser approval. When setup stopped only for that (the studio
    /// isn't up or checked yet, and its link was shown), it runs again every 10 seconds, for up to 15 minutes.
    private func waitForApproval() async {
        guard !fake, a.side == .host, signInURL != nil, stoppedForSignIn else { return }
        approving = true
        defer { approving = false }
        let deadline = Date().addingTimeInterval(15 * 60)
        while approving, stoppedForSignIn, Date() < deadline {
            try? await Task.sleep(for: .seconds(10))
            guard approving, step == .run else { return }
            await perform("all", [])
        }
    }

    /// The run ended without failing and left only the studio's start and check undone.
    private var stoppedForSignIn: Bool {
        guard failure == nil, let r = report, !r.complete else { return false }
        return r.steps.contains { ($0.id == "host-up" || $0.id == "finish") && $0.status != "done" && $0.status != "skipped" }
    }

    /// A line setup printed on stderr: the studio's sign-in link (opened once each), and the line for co-devs.
    private func watch(_ line: String) {
        if let p = SetupLines.enginePhase(line) {
            enginePhase = p
        } else if let u = SetupLines.signInURL(line) {
            signInURL = u
            if openedURLs.insert(u).inserted, let url = URL(string: u) { NSWorkspace.shared.open(url) }
        } else if let l = SetupLines.joinLine(line) {
            a.hostLine = l
        }
    }

    func openSignInAgain() {
        if let u = signInURL, let url = URL(string: u) { NSWorkspace.shared.open(url) }
    }

    /// One step's own key: `--only STEP` with the flag that lets it reach outside this Mac.
    func perform(_ id: String, _ flags: [String]) async {
        guard !fake, running == nil else { return }
        running = id
        current = id == "all" ? nil : id
        failure = nil
        log.append("")
        log.append("$ ggd setup \(id == "all" ? "" : "--only \(id) ")\(flags.joined(separator: " "))".trimmingCharacters(in: .whitespaces))
        defer { running = nil; current = nil }
        let only = id == "all" ? [] : ["--only", id]
        let wasComplete = report?.complete == true
        do {
            report = try await Engine.run(answerFlags + only + flags) { [weak self] line in
                guard let self else { return }
                self.log.append(line)
                self.watch(line)
                if line.hasPrefix("== "), let s = self.report?.steps.first(where: { $0.title == String(line.dropFirst(3)) }) { self.current = s.id }
            }
        } catch {
            failure = error.localizedDescription
            showLog = true
        }
        // This run finished setup: on to the end, and with "Open when installed" the workspace opens.
        if !wasComplete, report?.complete == true {
            running = nil
            finished()
        }
    }

    // MARK: The end

    /// The line each co-dev runs: the report's joinLine, else the one setup printed, else built from parts (an older ggd).
    var joinLineToSend: String {
        if let l = report?.joinLine, !l.isEmpty { return l }
        if let l = a.hostLine, !l.isEmpty { return l }
        let repo = a.gameKind == "github" ? gameRepo : "studio:\(localFolder)"
        return SetupLines.buildJoinLine(repo: repo)
    }

    var inviteOK: Bool { inviteLogin.range(of: "^[^\\s=,]+@[^\\s=,]+$", options: .regularExpression) != nil }

    // MARK: The coding agent (optional)

    /// The Studio Manager's "Connect your coding agent" card shows while the agent step is open: Claude Code is here, and
    /// the person hasn't connected it or said not now.
    var agentCardOpen: Bool {
        a.side == .host && report?.steps.first { $0.id == "agent" }?.status == "needed"
    }

    /// Adds the glassgames MCP server to Claude Code (`ggd setup --only agent --add-claude-mcp`): the person's click is the yes.
    func connectAgent() async { await answerAgent(["--add-claude-mcp"], now: "done") }

    /// Not now: the card is dismissed (`--no-agent` records it); the same flag adds it later.
    func dismissAgent() async { await answerAgent(["--no-agent"], now: "skipped") }

    private func answerAgent(_ flags: [String], now: String) async {
        if fake, let r = report {
            let steps = r.steps.map { $0.id == "agent" ? SetupReport.Step(id: $0.id, title: $0.title, status: now, detail: $0.detail, command: $0.command, outward: $0.outward, optional: $0.optional) : $0 }
            report = SetupReport(mode: r.mode, complete: r.complete, steps: steps, urls: r.urls, next: r.next, joinLine: r.joinLine, standUp: r.standUp)
            return
        }
        agentNote = nil
        await perform("agent", flags)
        // The run reports the whole plan; read it again if it failed to (the card must not stay on a stale answer).
        if failure != nil { await refresh() }
        // Still open after the person said yes: say what the step said (claude mcp add's own failure line).
        if agentCardOpen, now == "done" { agentNote = log.last { $0.hasPrefix("claude mcp add failed") || $0.hasPrefix("Not added") } ?? "Claude Code didn't take it. Details has the log." }
    }
    /// Why the last Add to Claude Code didn't take, in the step's own words.
    var agentNote: String?

    /// `ggd host people add LOGIN ROLE`, then the line to send them.
    func invite() async {
        guard inviteOK, !inviting else { return }
        let login = inviteLogin, role = inviteRole
        inviting = true
        inviteNote = nil
        inviteLine = nil
        defer { inviting = false }
        if fake { inviteLine = joinLineToSend; inviteNote = "\(login) can join as \(role)."; return }
        let r = await Runner.run(Engine.ggd, ["host", "people", "add", login, role])
        guard r.code == 0 else {
            let why = r.err.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.last { !$0.isEmpty } ?? "ggd couldn't add them."
            inviteNote = why.replacingOccurrences(of: "error: ", with: "")
            return
        }
        inviteNote = "Added \(login) as \(role). Send them this line:"
        // The CLI's own line: the last report's, else a fresh read; the built one only for an older ggd.
        if report?.joinLine?.isEmpty != false, let fresh = try? await Engine.status(answerFlags) { report = fresh }
        inviteLine = joinLineToSend
        inviteLogin = ""
    }

    /// `ggd open` in a Terminal window: setup's own record says which studio (the joiner's workspace on the shared
    /// studio, by its full name, beside their game folder; or the host's own), so the app never has to guess it.
    /// The workspace in the person's own terminal app: Rex, cmux or tmux, laid out with the agent beside the studio
    /// (`ggd workspace launch`). With none of them, the studio in a Terminal window, and for a host's new game the agent
    /// in another, to stand it up from its brief.
    func openStudio(game: String? = nil) {
        if fake { return }
        let side = a.side, standUp = report?.standUp == true
        Task {
            // A game of a studio that holds several: its workspace, opened with your settings for it.
            if let game {
                if await Runner.run(Installer.installed.path, ["games", "open", game, "--json"]).code == 0 { return }
                TerminalWindow.open([Installer.installed.path, "studio", "--game", game], title: "GlassGames studio")
                return
            }
            // The agent pane opens on its selector (owner, 2026-12-13): the person picks the agent, and a default they
            // ticked there starts by itself.
            if await Runner.run(Installer.installed.path, ["workspace", "launch", "--json"]).code == 0 { return }
            TerminalWindow.open([Installer.installed.path, "open"], title: side == .join ? "GlassGames workspace" : "GlassGames studio")
            if side == .host, standUp { openAgent() }
        }
    }

    /// The agent pane in its own Terminal window, in the game's folder, on its selector (or the default the person
    /// ticked there). The agent picked starts on the game's brief while the game isn't stood up.
    func openAgent() {
        if fake { return }
        TerminalWindow.open([Installer.installed.path, "workspace", "agent-pane"], title: "GlassGames agent")
    }

    func chooseFolder(_ message: String, start: String) -> String? {
        let panel = NSOpenPanel()
        panel.message = message
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        if !start.isEmpty { panel.directoryURL = URL(fileURLWithPath: start) }
        return panel.runModal() == .OK ? panel.url?.path : nil
    }
}
