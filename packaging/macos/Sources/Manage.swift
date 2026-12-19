import AppKit
import SwiftUI

// The "Manage studio" window: a thin screen over `ggd host invite|requests|approve|deny|people|status` and
// `ggd settings`, each run with --json through Runner. The terminal studio has the same screen (ggd manage).

/// A `glassgames://manage` link, waiting for the Manage window (ManageLink in Engine.swift parses it). Only a window that is
/// showing, or opens within a few seconds, acts on it; during setup the link only brings the app forward.
@MainActor @Observable
final class ManageNav {
    static let shared = ManageNav()
    private(set) var surface = 0
    private(set) var link: ManageLink?
    private var at = Date.distantPast

    func open(_ url: URL) {
        guard let l = ManageLink.parse(url) else { return }
        link = l; at = Date(); surface += 1
    }

    /// The link, once, if it is fresh.
    func take() -> ManageLink? {
        defer { link = nil }
        return Date().timeIntervalSince(at) < 5 ? link : nil
    }
}

@MainActor @Observable
final class ManageModel {
    enum Section: String, CaseIterable, Identifiable {
        case games, engine, invites, requests, people, studio, settings
        var id: String { rawValue }
        /// The tabs, in the order docs/studio-manager.md lists them (test/studio_manager_parity.test.ts reads these two lines).
        static let host: [Section] = [.games, .engine, .invites, .requests, .people, .studio, .settings]
        static let joined: [Section] = [.engine, .studio, .settings]
        var title: String {
            switch self {
            case .games: "Games"
            case .engine: "Engine"
            case .invites: "Invites"
            case .requests: "Join requests"
            case .people: "People"
            case .studio: "Studio"
            case .settings: "Settings"
            }
        }
        var symbol: String {
            switch self {
            case .games: "square.grid.2x2"
            case .engine: "cube"
            case .invites: "ticket"
            case .requests: "person.crop.circle.badge.questionmark"
            case .people: "person.2"
            case .studio: "server.rack"
            case .settings: "slider.horizontal.3"
            }
        }
    }

    struct StatusLine: Identifiable, Equatable {
        let id = UUID()
        let text: String
        let warn: Bool
    }

    /// No program is run in a snapshot or demo (GG_FAKE=1): the sample data below stands in, and actions change it.
    let fake = Env.process["GG_FAKE"] == "1"
    var section: Section = .games
    /// One plain line per section, shown under it: "Couldn't approve: ...".
    var errors: [Section: String] = [:]
    var working: Set<String> = []

    var inviteRole = "dev"
    /// For a game on GitHub: the new person's GitHub username (optional), and the confirmation asked before it is sent.
    var inviteGitHub = ""
    var confirming: GitHubConfirm?
    /// What happened to the GitHub invite of the last code or approval, in a sentence.
    var githubResult: [Section: String] = [:]
    var fresh: Manage.Invite?
    var invites: [Manage.Invite] = []
    var requests: [Manage.Request] = []
    var requestRoles: [String: String] = [:]
    var people: Manage.People?
    var status: [StatusLine]?
    var statusOK: Bool?
    var settings: Manage.Settings?

    // The studio's tailnet (Studio tab): who is on it, the Allow or Deny asked about, and a move in progress.
    enum Move: Equatable {
        case idle
        /// ggd is signing the studio out and asking Tailscale for the sign-in link.
        case starting
        /// The sign-in page is open; the studio is polled until it is online on another tailnet.
        case waiting(url: String?)
        case done(tailnet: String, notes: [String])
    }
    /// The tailnet the move leaves, for the confirmation's words and for the end of the wait.
    var tailnet: Manage.Tailnet?
    var tailnetError: String?
    var tailnetRoles: [String: String] = [:]
    var move: Move = .idle
    var confirmingMove = false
    /// The Allow being confirmed: the row, the role chosen, and which of its confirmations is showing.
    struct AllowAsk: Identifiable, Equatable {
        let id = UUID()
        let entry: Manage.Tailnet.Entry
        let role: String
        var step = 0
        var steps: [TailnetAllow.Step] { TailnetAllow.steps(entry, role: role) }
        var current: TailnetAllow.Step { steps[min(step, steps.count - 1)] }
    }
    var allowAsk: AllowAsk?
    private var moveTask: Task<Void, Never>?

    // The games (Games.swift): what ggd lists, what a settings sheet offers, and which panel is open.
    var games: [Manage.Game] = []
    var gamesLoaded = false
    var gameOptions: Manage.GameOptions?
    /// The game whose Game Settings panel is open, and its assets' pictures for the hero picker.
    var editing: String?
    var assets: [Manage.AssetThumb] = []
    var adding = false
    /// Games being added from GitHub or elsewhere: a card each while ggd works (cloning, making), or why it failed.
    var pending: [PendingGame] = []
    /// The GitHub flow of the Add a game panel (GitHubConnect.swift).
    let github = GitHubSession()
    /// Counts up when a picture was drawn again, so the cards read the file again.
    var thumbRev = 0
    var drawing = false
    /// The card a link picked (glassgames://manage/games/ID).
    var selectedGame: String?

    /// Shows what a `glassgames://manage` link asks for: the Games page, with a card picked when it names one of ours.
    func show(_ link: ManageLink) {
        section = .games; editing = nil; adding = false
        if case .game(let id) = link { selectedGame = id } else { selectedGame = nil }
    }

    init() {
        if fake { seed(); seedGames() }
        if fake, Env.process["GG_MANAGE_FRESH"] == "1" {
            fresh = Manage.Invite(id: "R8TW4N", code: "R8TW-4NHC-2KPD-7VQE", line: "ggd join R8TW-4NHC-2KPD-7VQE", prompt: "Join my GlassGames studio: follow https://glassgames.dev/ggd-agents-join with invite code R8TW-4NHC-2KPD-7VQE", role: "dev", created: Date().timeIntervalSince1970, expires: Date().timeIntervalSince1970 + 86_400, used: false)
            invites.insert(fresh!, at: 0)
        }
        if fake { inviteGitHub = Env.process["GG_INVITE_GH"] ?? "" }
        // GG_CONFIRM=1: the GitHub confirmation, drawn inline in a snapshot (an alert sheet isn't part of the window's picture).
        if fake, Env.process["GG_CONFIRM"] == "1", let g = currentGame, let repo = g.github { confirming = GitHubConfirm(kind: .invite, user: "sam-dev", role: "dev", repo: repo, game: g.id) }
        if fake { seedTailnet() }
        if let s = Env.process["GG_MANAGE"].flatMap(Section.init(rawValue:)) { section = s }
    }

    /// The game's GitHub repo, when it is on GitHub: where a person's access comes from. Nil for a local game.
    var githubRepo: String? { currentGame?.github }
    /// The game that repo belongs to: passed as --game, so ggd invites to exactly the repo the confirmation names.
    var githubGame: String? { currentGame?.github == nil ? nil : currentGame?.id }

    /// What the host confirms before ggd sends a GitHub invite.
    struct GitHubConfirm: Identifiable, Equatable {
        enum Kind: Equatable { case invite, approve(String) }
        let id = UUID()
        let kind: Kind
        let user: String
        let role: String
        let repo: String
        /// The game whose repo it is (ggd host invite|approve --game).
        let game: String
        var text: String { Manage.GitHubAccess.confirmation(user: user, repo: repo, role: role) }
    }

    // MARK: Reading

    func refresh(_ s: Section) async {
        if fake { return }
        do {
            switch s {
            case .games:
                await refreshGames()
            case .invites:
                if !gamesLoaded { await refreshGames() }
                invites = try Manage.decode([Manage.Invite].self, try await Manage.call(["host", "invite", "list"]), key: "invites")
            case .requests:
                if !gamesLoaded { await refreshGames() }
                requests = try Manage.decode([Manage.Request].self, try await Manage.call(["host", "requests"]), key: "requests")
                for r in requests where requestRoles[r.id] == nil { requestRoles[r.id] = r.role == "viewer" ? "viewer" : "dev" }
            case .people:
                people = try Manage.decode(Manage.People.self, try await Manage.call(["host", "people", "list"]))
            case .studio:
                let o = try await Manage.call(["host", "status"])
                statusOK = o["ok"] as? Bool
                status = Manage.statusLines(o).map { StatusLine(text: $0.text, warn: $0.warn) }
                await refreshTailnet()
            case .engine:
                break
            case .settings:
                settings = try Manage.decode(Manage.Settings.self, try await Manage.call(["settings"]))
            }
            errors[s] = nil
        } catch {
            errors[s] = "Couldn't read \(s.title.lowercased()): \(error.localizedDescription)"
        }
    }

    /// The join requests, again every 5 seconds, for as long as the caller's task lives (the section is on screen).
    func pollRequests() async {
        while !Task.isCancelled {
            await refresh(.requests)
            try? await Task.sleep(for: .seconds(5))
        }
    }

    // MARK: Acting

    /// Runs one action: shows "Couldn't <what>: message" under the section if it fails.
    func act(_ s: Section, _ what: String, key: String, _ body: () async throws -> Void) async {
        guard !working.contains(key) else { return }
        working.insert(key)
        defer { working.remove(key) }
        do { try await body(); errors[s] = nil }
        catch { errors[s] = "Couldn't \(what): \(error.localizedDescription)" }
    }

    /// New invite: with a GitHub username typed, it asks first; the invite to GitHub goes only on the host's yes.
    func askInvite() async {
        let user = inviteGitHub.trimmingCharacters(in: .whitespaces)
        guard !user.isEmpty else { await makeInvite(); return }
        guard let repo = githubRepo else { await makeInvite(); return }
        guard Manage.GitHubAccess.validUser(user) else { errors[.invites] = "\(user) isn't a GitHub username."; return }
        errors[.invites] = nil
        confirming = GitHubConfirm(kind: .invite, user: user, role: inviteRole, repo: repo, game: githubGame ?? "")
    }

    func makeInvite(github: String? = nil, game: String? = nil) async {
        githubResult[.invites] = nil
        await act(.invites, "make an invite", key: "invite") {
            if fake {
                let n = invites.count
                fresh = Manage.Invite(id: "N\(n)WXYZ", code: "R8TW-4NHC-2KPD-7VQE", line: "ggd join R8TW-4NHC-2KPD-7VQE", prompt: "Join my GlassGames studio: follow https://glassgames.dev/ggd-agents-join with invite code R8TW-4NHC-2KPD-7VQE", role: inviteRole, created: Date().timeIntervalSince1970, expires: Date().timeIntervalSince1970 + 86_400, used: false,
                                      github: github.flatMap { u in githubRepo.map { Manage.GitHubAccess.Sent(user: u, repo: $0, permission: Manage.GitHubAccess.permission(inviteRole)) } })
            } else {
                fresh = try Manage.decode(Manage.Invite.self, try await Manage.call(["host", "invite", inviteRole] + Manage.GitHubAccess.flags(user: github, game: game)), key: "invite")
            }
            if github != nil { githubResult[.invites] = Manage.GitHubAccess.note(sent: fresh?.github, note: fresh?.githubNote); inviteGitHub = "" }
            if let f = fresh { invites.removeAll { $0.id == f.id }; invites.insert(f, at: 0) }
            if !fake { await refresh(.invites) }
        }
    }

    func revoke(_ i: Manage.Invite) async {
        await act(.invites, "revoke the invite", key: "revoke-\(i.id)") {
            if !fake { _ = try await Manage.call(["host", "invite", "revoke", i.id]) }
            invites.removeAll { $0.id == i.id }
            if fresh?.id == i.id { fresh = nil }
        }
    }

    /// Approve: with a GitHub username typed for a person, it asks first (the invite to GitHub goes only on the host's yes).
    func askApprove(_ r: Manage.Request, github: String) async {
        let user = github.trimmingCharacters(in: .whitespaces)
        guard !user.isEmpty, !r.isMachine, let repo = githubRepo else { await approve(r); return }
        guard Manage.GitHubAccess.validUser(user) else { errors[.requests] = "\(user) isn't a GitHub username."; return }
        errors[.requests] = nil
        confirming = GitHubConfirm(kind: .approve(r.id), user: user, role: requestRoles[r.id] ?? "dev", repo: repo, game: githubGame ?? "")
    }

    func approve(_ r: Manage.Request, github: String? = nil, game: String? = nil) async {
        let role = requestRoles[r.id] ?? "dev"
        githubResult[.requests] = nil
        await act(.requests, "approve", key: "request-\(r.id)") {
            if !fake {
                let o = try await Manage.call(["host", "approve", r.id, "--role", role] + Manage.GitHubAccess.flags(user: github, game: game))
                if github != nil, let a = o["approved"] as? [String: Any] {
                    let sent = (a["github"] as? [String: Any]).flatMap { try? JSONDecoder().decode(Manage.GitHubAccess.Sent.self, from: JSONSerialization.data(withJSONObject: $0)) }
                    githubResult[.requests] = Manage.GitHubAccess.note(sent: sent, note: a["githubNote"] as? String)
                }
            } else if let u = github, let repo = githubRepo {
                githubResult[.requests] = "Invited \(u) to \(repo) on GitHub (\(Manage.GitHubAccess.permission(role))). GitHub emails them."
            }
            requests.removeAll { $0.id == r.id }
            if fake, !r.isMachine, var p = people { p = Manage.People(people: p.people.merging([r.who: role]) { $1 }, devices: p.devices); people = p }
        }
    }

    /// The host said yes to the confirmation.
    func confirmGitHub(_ c: GitHubConfirm) async {
        confirming = nil
        switch c.kind {
        case .invite: await makeInvite(github: c.user, game: c.game)
        case .approve(let id): if let r = requests.first(where: { $0.id == id }) { await approve(r, github: c.user, game: c.game) }
        }
    }

    func deny(_ r: Manage.Request) async {
        await act(.requests, "deny", key: "request-\(r.id)") {
            if !fake { _ = try await Manage.call(["host", "deny", r.id]) }
            requests.removeAll { $0.id == r.id }
        }
    }

    func setRole(_ login: String, _ role: String) async {
        await act(.people, "change the role", key: "person-\(login)") {
            if fake { people = Manage.People(people: (people?.people ?? [:]).merging([login: role]) { $1 }, devices: people?.devices ?? [:]); return }
            people = try Manage.decode(Manage.People.self, try await Manage.call(["host", "people", "add", login, role]))
        }
        if errors[.people] != nil { await refresh(.people) }
    }

    func remove(_ login: String) async {
        await act(.people, "remove \(login)", key: "person-\(login)") {
            if fake {
                var p = people?.people ?? [:]; p[login] = nil
                people = Manage.People(people: p, devices: (people?.devices ?? [:]).filter { $0.value != login })
                return
            }
            people = try Manage.decode(Manage.People.self, try await Manage.call(["host", "people", "remove", login]))
        }
    }

    func set(_ key: String, _ value: String) async {
        await act(.settings, "save the setting", key: "setting-\(key)") {
            if fake {
                switch key {
                case "layout": settings?.layout = value
                case "window": settings?.window = value
                case "agent": settings?.agent = value
                case "bypass": settings?.bypass = value == "true"
                case "ownWindows": settings?.ownWindows = value == "true"
                default: break
                }
                return
            }
            settings = try Manage.decode(Manage.Settings.self, try await Manage.call(["settings", "set", key, value]))
        }
        if errors[.settings] != nil { await refresh(.settings) }
    }


    // MARK: The studio's tailnet

    /// Who is on the studio's tailnet. A failure is told in the tailnet card, not as a failure of the whole Studio tab.
    func refreshTailnet() async {
        if fake { return }
        do {
            tailnet = try Manage.decode(Manage.Tailnet.self, try await Manage.call(["host", "tailnet"]), key: "tailnet")
            for e in tailnet?.entries ?? [] where tailnetRoles[e.key] == nil { tailnetRoles[e.key] = e.role == "viewer" ? "viewer" : "dev" }
            tailnetError = nil
        } catch { tailnetError = "Couldn't read the studio's tailnet: \(error.localizedDescription)" }
    }

    /// Allow was chosen on a row: the first confirmation. Nothing is allowed until the last one is said yes to.
    func askAllow(_ e: Manage.Tailnet.Entry) {
        tailnetError = nil
        allowAsk = AllowAsk(entry: e, role: tailnetRoles[e.key] ?? "dev")
    }

    func confirmAllow() async {
        guard var a = allowAsk else { return }
        if a.step + 1 < a.steps.count { a.step += 1; allowAsk = a; return }
        allowAsk = nil
        await setTailnet(a.entry, key: "tailnet-\(a.entry.key)") {
            if !fake { _ = try await Manage.call(TailnetAllow.args(a.entry, role: a.role)) }
            return { $0.access = "allowed"; $0.role = a.role }
        }
    }

    /// Deny is the safe direction: it needs no confirmation.
    func deny(_ e: Manage.Tailnet.Entry) async {
        await setTailnet(e, key: "tailnet-\(e.key)") {
            if !fake { _ = try await Manage.call(TailnetAllow.denyArgs(e)) }
            return { $0.access = "denied"; $0.role = nil }
        }
    }

    private func setTailnet(_ e: Manage.Tailnet.Entry, key: String, _ body: () async throws -> (inout Manage.Tailnet.Entry) -> Void) async {
        guard !working.contains(key) else { return }
        working.insert(key)
        defer { working.remove(key) }
        do {
            let change = try await body()
            if let i = tailnet?.entries.firstIndex(where: { $0.key == e.key }) { change(&tailnet!.entries[i]) }
            tailnetError = nil
            await refreshTailnet()
        } catch { tailnetError = error.localizedDescription }
    }

    /// The person said yes to moving. `authKeyFile` is a file they picked (an absolute path), or nil for the browser.
    func startMove(authKeyFile: String? = nil) async {
        confirmingMove = false
        tailnetError = nil
        move = .starting
        let from = tailnet?.name
        if fake { move = .waiting(url: "https://login.tailscale.com/a/abc123def456"); return }
        do {
            let o = try await Manage.call(["host", "tailscale", "move", "--no-wait"] + (authKeyFile.map { ["--auth-key-file", $0] } ?? []))
            guard let r = TailnetMove.Reply(o) else { throw EngineError.failed("ggd gave an answer this app can't read") }
            if r.state == "done", let t = r.tailnet { await finishMove(t, notes: r.notes); return }
            if let u = r.url, let url = URL(string: u) { NSWorkspace.shared.open(url) }
            move = .waiting(url: r.url)
            moveTask?.cancel()
            let was = r.from ?? from
            moveTask = Task { await self.pollMove(from: was, notes: r.notes) }
        } catch {
            move = .idle
            tailnetError = "Couldn't move the studio: \(error.localizedDescription)"
            await refreshTailnet()
        }
    }

    /// Every 3 seconds, for up to 15 minutes: until the studio is online on another tailnet, or the person cancels.
    private func pollMove(from: String?, notes: [String]) async {
        let began = Date()
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(TailnetMove.pollEvery))
            if Task.isCancelled { return }
            let o = try? await Manage.call(["host", "status"])
            switch TailnetMove.decide(from: from, status: o, elapsed: Date().timeIntervalSince(began)) {
            case .done(let t): await finishMove(t, notes: notes); return
            case .giveUp:
                move = .idle
                tailnetError = "The studio wasn't signed in after 15 minutes. Move it again to try again."
                return
            case .keepWaiting: break
            }
        }
    }

    private func finishMove(_ tailnet: String, notes: [String]) async {
        move = .done(tailnet: tailnet, notes: notes)
        await refreshTailnet()
    }

    func openMovePage() {
        if case .waiting(let u?) = move, let url = URL(string: u) { NSWorkspace.shared.open(url) }
    }

    func cancelMove() {
        moveTask?.cancel(); moveTask = nil
        move = .idle
    }

    /// A file of the person's choosing: its absolute path.
    func chooseAuthKeyFile() -> String? {
        let p = NSOpenPanel()
        p.canChooseFiles = true; p.canChooseDirectories = false; p.allowsMultipleSelection = false
        p.message = "Choose the file that holds a Tailscale auth key."
        p.prompt = "Use this key"
        return p.runModal() == .OK ? p.url?.path : nil
    }

    // MARK: Sample data

    /// GG_TAILNET=list|denied|other|moving|done|empty: the Studio tab's tailnet cards with sample data. `denied` also draws the
    /// first confirmation of allowing someone the host set to Deny; `other` the warning for a computer on another tailnet.
    private func seedTailnet() {
        let kind = Env.process["GG_TAILNET"] ?? "list"
        let laptop = Manage.Tailnet.Device(name: "sams-laptop", os: "macOS", online: true)
        let phone = Manage.Tailnet.Device(name: "sams-phone", os: "iOS", online: false)
        var rows = [
            Manage.Tailnet.Entry(key: "ada@example.com", name: "ada@example.com", login: "ada@example.com", devices: [.init(name: "adas-studio", os: "macOS", online: true)], access: "allowed", role: "owner", studioOwner: true),
            Manage.Tailnet.Entry(key: "sam@example.com", name: "sam@example.com", login: "sam@example.com", devices: [laptop, phone], access: "allowed", role: "dev"),
            Manage.Tailnet.Entry(key: "kim@example.com", name: "kim@example.com", login: "kim@example.com", devices: [.init(name: "kims-pc", os: "windows", online: true)]),
            Manage.Tailnet.Entry(key: "lee@example.com", name: "lee@example.com", login: "lee@example.com", devices: [.init(name: "lees-desktop", os: "linux", online: false)], online: false, access: "denied"),
            Manage.Tailnet.Entry(key: "machine:build-box", kind: "machine", name: "build-box", tags: ["tag:buildbox"], os: "linux", access: "allowed", role: "viewer"),
            Manage.Tailnet.Entry(key: "machine:render-box", kind: "machine", name: "render-box", tags: ["tag:render"], os: "windows", online: false),
            Manage.Tailnet.Entry(key: "machine:sams-mini", kind: "machine", name: "sams-mini", tags: ["tag:sams-mini"], os: "macOS", access: "allowed", role: "dev", claimedBy: "sam@example.com"),
        ]
        if kind == "empty" { rows = [] }
        tailnet = Manage.Tailnet(name: "tail1234.ts.net", studio: "glassgames.tail1234.ts.net", hostTailnet: kind == "other" ? "tailhost.ts.net" : "tail1234.ts.net", sameTailnet: kind != "other", entries: rows)
        for e in rows { tailnetRoles[e.key] = e.role == "viewer" ? "viewer" : "dev" }
        switch kind {
        case "denied": allowAsk = AllowAsk(entry: rows[3], role: "dev")
        case "confirm": confirmingMove = true
        case "moving": move = .waiting(url: "https://login.tailscale.com/a/abc123def456")
        case "done": move = .done(tailnet: "tailhost.ts.net", notes: ["1 machine let in on the old tailnet was removed: machines are known by their node ID there.", "1 open invite code pointed at the old tailnet and was revoked: make new ones."])
        default: break
        }
    }

    private func seed() {
        let now = Date().timeIntervalSince1970
        invites = [Manage.Invite(id: "K7QM2D", code: nil, line: nil, prompt: nil, role: "dev", created: now - 3600, expires: now + 82_800, used: false)]
        requests = [
            Manage.Request(id: "r1", kind: "person", login: "sam@example.com", name: "Sam", machine: "sams-laptop", tags: nil, os: "macOS", role: "dev", check: "7F3A", at: now - 150),
            Manage.Request(id: "r2", kind: "machine", login: nil, name: nil, machine: "build-box", tags: ["tag:buildbox"], os: "windows", role: "dev", check: "Q2ZK", at: now - 60),
        ]
        for r in requests { requestRoles[r.id] = r.role ?? "dev" }
        people = Manage.People(
            people: ["ada@example.com": "owner", "sam@example.com": "dev", "kim@example.com": "viewer", "machine:build-box": "dev"],
            devices: ["tag:sams-mini": "sam@example.com"])
        // What `ggd host status --json` says, as the app reads it.
        status = Manage.statusLines([
            "ok": true,
            "service": ["loaded": "running", "running": true, "answering": true, "address": "127.0.0.1:8791"],
            "docker": ["reachable": true],
            "container": ["state": "running", "version": "0.2.5"],
            "tailscale": ["online": true, "loginNeeded": false, "dnsName": "glassgames.tail1234.ts.net"],
            "mirror": ["github": "example/my-game", "sha": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b", "at": (now - 120) * 1000],
            "people": 3,
            "supervisor": true,
        ]).map { StatusLine(text: $0.text, warn: $0.warn) }
        statusOK = true
        settings = Manage.Settings(layout: "minimal", window: "full", agent: "claude", bypass: false, ownWindows: true)
    }
}

// MARK: - Views

/// The app's home: the Manage studio window. A host has every section; someone who joined a studio has the three that
/// apply to them: Engine, Studio and Settings.
struct ManageView: View {
    @Environment(ManageModel.self) private var mm
    @Environment(SetupModel.self) private var setup
    @Environment(UpgradeModel.self) private var um
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var joined: Bool { setup.a.side == .join }
    private var sections: [ManageModel.Section] { joined ? ManageModel.Section.joined : ManageModel.Section.host }
    private var current: ManageModel.Section { sections.contains(mm.section) ? mm.section : .studio }

    var body: some View {
        HStack(spacing: 0) {
            Sidebar(sections: sections, current: current, title: joined ? "YOUR STUDIO" : "MANAGE STUDIO")
                .frame(width: 216)
                .zIndex(1)
            Rectangle().fill(Color.white.opacity(0.06)).frame(width: 1)
            GeometryReader { g in
                ZStack {
                    VStack(spacing: 0) {
                        UpdateBanner()
                        Group {
                            switch current {
                            case .games: GamesSection()
                            case .engine: EngineSection()
                            case .invites: InvitesSection()
                            case .requests: RequestsSection()
                            case .people: PeopleSection()
                            case .studio: StudioSection()
                            case .settings: SettingsSection()
                            }
                        }
                        .id(current)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    }
                    .frame(width: g.size.width, height: g.size.height, alignment: .top)
                    // Game Settings and Add a game: inset panels over the Games section.
                    if mm.editing != nil || mm.adding {
                        Color.black.opacity(0.4)
                            .onTapGesture { mm.editing = nil; mm.adding = false }
                            .transition(.opacity)
                        if let id = mm.editing { GameSettingsPanel(id: id, size: g.size).transition(reduceMotion ? .opacity : .scale(scale: 0.96).combined(with: .opacity)) }
                        else { AddGamePanel(size: g.size).transition(reduceMotion ? .opacity : .scale(scale: 0.96).combined(with: .opacity)) }
                    }
                    // The purchase: an inset panel over the section. It closes toward the badge at the sidebar's foot.
                    if um.panelOpen {
                        Color.black.opacity(0.4)
                            .transition(.opacity)
                        PurchasePanel(size: g.size)
                            .transition(reduceMotion ? .opacity : .asymmetric(
                                insertion: .scale(scale: 0.9, anchor: .bottomLeading).combined(with: .opacity),
                                removal: .scale(scale: 0.04, anchor: .bottomLeading).combined(with: .opacity)))
                    }
                }
            }
        }
        // Before anything goes to GitHub, the host says yes to exactly what will be sent.
        .alert("Invite on GitHub?", isPresented: Binding(get: { mm.confirming != nil }, set: { if !$0 { mm.confirming = nil } }), presenting: mm.confirming) { c in
            Button("Invite on GitHub") { Task { await mm.confirmGitHub(c) } }
            Button("Cancel", role: .cancel) {}
        } message: { c in Text(c.text) }
        .overlay {
            if Snapshot.active, let c = mm.confirming {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Invite on GitHub?").font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink)
                    Text(c.text).font(.system(size: 12.5)).foregroundStyle(GG.ink2).fixedSize(horizontal: false, vertical: true)
                    Text("ggd host invite \(c.role) \(Manage.GitHubAccess.flags(user: c.user, game: c.game).joined(separator: " "))").font(GG.mono).foregroundStyle(GG.ink3)
                    HStack { Spacer(); Text("Cancel").foregroundStyle(GG.ink2); Text("Invite on GitHub").foregroundStyle(GG.sage) }.font(.system(size: 12.5, weight: .medium))
                }
                .padding(18).frame(width: 420).raised()
            }
        }
        // A license saved here, or the badge pressed: the Engine tab.
        .onChange(of: um.engineTab) { _, _ in mm.section = .engine; mm.editing = nil; mm.adding = false }
        .onAppear { if let l = ManageNav.shared.take() { mm.show(l) } }
        .onChange(of: ManageNav.shared.surface) { _, _ in if let l = ManageNav.shared.take() { mm.show(l) } }
        .frame(width: 936, height: 640)
        .background { SceneGround() }
        .preferredColorScheme(.dark)
        .tint(GG.sage)
    }
}

private struct Sidebar: View {
    @Environment(ManageModel.self) private var mm
    var sections: [ManageModel.Section]
    var current: ManageModel.Section
    var title: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.system(size: 10.5, weight: .semibold)).kerning(1.2)
                .foregroundStyle(GG.ink3)
                .padding(.leading, 12).padding(.bottom, 8)
            ForEach(sections) { s in
                let on = current == s
                Button { mm.section = s } label: {
                    HStack(spacing: 9) {
                        Image(systemName: s.symbol).font(.system(size: 13, weight: .medium)).frame(width: 18)
                            .foregroundStyle(on ? GG.sage : GG.ink3)
                        Text(s.title).font(.system(size: 13, weight: on ? .semibold : .regular)).lineLimit(1)
                        Spacer(minLength: 0)
                        if s == .requests, !mm.requests.isEmpty {
                            Text("\(mm.requests.count)")
                                .font(.system(size: 10.5, weight: .semibold)).foregroundStyle(GG.engraved)
                                .padding(.horizontal, 6).padding(.vertical, 1).background(Capsule().fill(GG.amber))
                        }
                    }
                    .foregroundStyle(on ? GG.ink : GG.ink2)
                    .padding(.horizontal, 12).frame(height: 32)
                    .background {
                        if on { RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(0.07)) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            Spacer()
            EngineFoot()
                .padding(.bottom, 16)
        }
        .padding(.horizontal, 12).padding(.top, 34)
        .frame(maxHeight: .infinity, alignment: .top)
    }
}

/// A section's frame: title, one line about it, its content, then the one-line failure.
struct Pane<Content: View>: View {
    @Environment(ManageModel.self) private var mm
    @Environment(SetupModel.self) private var setup
    var section: ManageModel.Section
    var line: String
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(section.title).font(.system(size: 20, weight: .semibold)).foregroundStyle(GG.ink)
            Text(line).font(.system(size: 12.5)).foregroundStyle(GG.ink2).padding(.top, 3).padding(.bottom, 16)
            content
            Spacer(minLength: 0)
            if let e = mm.errors[section] {
                Label(e, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12.5)).foregroundStyle(GG.amber)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 10)
            }
        }
        .padding(.horizontal, 28).padding(.top, 28).padding(.bottom, 22)
        .task { if !(setup.a.side == .join && section == .studio) { await mm.refresh(section) } }
    }
}

private struct RolePicker: View {
    @Binding var role: String
    var roles: [(String, String)] = [("dev", "Dev"), ("viewer", "Viewer")]

    var body: some View {
        Picker("Role", selection: $role) {
            ForEach(roles, id: \.0) { Text($0.1).tag($0.0) }
        }
        .labelsHidden()
        .frame(width: 96)
    }
}

private func roleName(_ r: String) -> String { r.prefix(1).uppercased() + r.dropFirst() }

private func osName(_ s: String?) -> String? { Manage.osLabel(s) }

struct Empty: View {
    var symbol: String
    var text: String

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: symbol).font(.system(size: 22, weight: .regular)).foregroundStyle(GG.ink3)
            Text(text).font(.system(size: 13)).foregroundStyle(GG.ink2).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity).padding(.vertical, 30).padding(.horizontal, 20)
        .well(radius: 12)
    }
}

// MARK: Invites

private struct InvitesSection: View {
    @Environment(ManageModel.self) private var mm

    var body: some View {
        @Bindable var mm = mm
        Pane(section: .invites, line: mm.githubRepo == nil ? "A code lets one person ask to join. You approve them under Join requests." : "A code lets one person ask to join; add their GitHub username to give them the repo too. You approve them under Join requests.") {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 10) {
                    RolePicker(role: $mm.inviteRole)
                    // A game on GitHub: the person's GitHub username brings their repo access along, after a yes.
                    if let repo = mm.githubRepo {
                        TextField("GitHub username (optional)", text: $mm.inviteGitHub)
                            .textFieldStyle(.plain).font(.system(size: 12.5)).foregroundStyle(GG.ink)
                            .padding(.horizontal, 10).frame(width: 190, height: 30).well(radius: 8)
                            .help("Also invite them to \(repo) on GitHub (push for a dev, pull for a viewer). You confirm before it is sent.")
                            .onSubmit { Task { await mm.askInvite() } }
                    }
                    Button(mm.working.contains("invite") ? "Making…" : "New invite") { Task { await mm.askInvite() } }
                        .buttonStyle(SilverKey())
                        .disabled(mm.working.contains("invite"))
                    Spacer()
                }
                if let g = mm.githubResult[.invites] {
                    Label(g, systemImage: "checkmark.circle").font(.system(size: 12)).foregroundStyle(GG.ink2)
                }
                if let f = mm.fresh, let code = f.code { FreshInvite(invite: f, code: code) }
                Text("Open invites").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink)
                if mm.invites.isEmpty {
                    Empty(symbol: "ticket", text: "No open invites.")
                } else {
                    ScrollView {
                        VStack(spacing: 8) {
                            ForEach(mm.invites) { i in InviteRow(invite: i) }
                        }
                        .padding(.vertical, 2).padding(.horizontal, 1)
                    }
                    .scrollClipDisabled()
                }
            }
        }
    }
}

private struct FreshInvite: View {
    var invite: Manage.Invite
    var code: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center) {
                Text(code)
                    .font(.system(size: 26, weight: .semibold, design: .monospaced)).kerning(1)
                    .foregroundStyle(GG.sage).textSelection(.enabled)
                    .lineLimit(1).minimumScaleFactor(0.7)
                Spacer(minLength: 12)
                Button(copied ? "Copied" : "Copy code") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { copied = false }
                }
                .buttonStyle(GraphiteKey(compact: true))
            }
            .padding(14).well(radius: 10)
            Text("\(roleName(invite.role)) invite, expires \(Manage.when(invite.expires)). Send them this line:")
                .font(.system(size: 12)).foregroundStyle(GG.ink2)
            CommandWell(text: invite.line ?? "ggd join \(code)")
            if let prompt = invite.prompt {
                Text("Or they paste this into their coding agent:")
                    .font(.system(size: 12)).foregroundStyle(GG.ink2)
                CommandWell(text: prompt)
            }
        }
        .padding(16).raised()
    }
}

private struct InviteRow: View {
    @Environment(ManageModel.self) private var mm
    var invite: Manage.Invite

    var body: some View {
        let expired = invite.expires < Date().timeIntervalSince1970
        HStack(spacing: 12) {
            Text(roleName(invite.role))
                .font(.system(size: 11.5, weight: .semibold)).foregroundStyle(GG.sage)
                .padding(.horizontal, 9).padding(.vertical, 3)
                .background(Capsule().fill(GG.sage.opacity(0.12)))
            Text(invite.used == true ? "Used" : expired ? "Expired" : "Expires \(Manage.when(invite.expires))")
                .font(.system(size: 12.5)).foregroundStyle(GG.ink2)
            Text(invite.id).font(GG.mono).foregroundStyle(GG.ink3)
            Spacer()
            Button("Revoke") { Task { await mm.revoke(invite) } }
                .buttonStyle(GraphiteKey(compact: true))
                .disabled(mm.working.contains("revoke-\(invite.id)"))
        }
        .padding(.horizontal, 14).frame(height: 46)
        .raised(radius: 11)
    }
}

// MARK: Join requests

private struct RequestsSection: View {
    @Environment(ManageModel.self) private var mm

    var body: some View {
        Pane(section: .requests, line: "People and machines that typed an invite code. Nothing happens until you approve.") {
            if let g = mm.githubResult[.requests] {
                Label(g, systemImage: "checkmark.circle").font(.system(size: 12)).foregroundStyle(GG.ink2).padding(.bottom, 8)
            }
            if mm.requests.isEmpty {
                Empty(symbol: "tray", text: "Nobody is waiting. Share an invite code to bring someone in.")
            } else {
                ScrollView {
                    VStack(spacing: 8) {
                        ForEach(mm.requests) { r in RequestRow(request: r) }
                    }
                    .padding(.vertical, 2).padding(.horizontal, 1)
                }
                .scrollClipDisabled()
            }
        }
        .task { await mm.pollRequests() }
    }
}

private struct RequestRow: View {
    @Environment(ManageModel.self) private var mm
    var request: Manage.Request
    /// Their GitHub username, for a game on GitHub (optional): approving then sends the repo invite too, after a yes.
    @State private var github = ""

    var body: some View {
        @Bindable var mm = mm
        let role = Binding(get: { mm.requestRoles[request.id] ?? "dev" }, set: { mm.requestRoles[request.id] = $0 })
        let busy = mm.working.contains("request-\(request.id)")
        HStack(spacing: 12) {
            Image(systemName: request.isMachine ? "desktopcomputer" : "person.fill")
                .font(.system(size: 15)).foregroundStyle(GG.ink2).frame(width: 22)
            VStack(alignment: .leading, spacing: 3) {
                Text(request.who).font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink).lineLimit(1)
                Text(detail).font(.system(size: 12)).foregroundStyle(GG.ink2).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            RolePicker(role: role)
            if mm.githubRepo != nil, !request.isMachine {
                TextField("GitHub user", text: $github)
                    .textFieldStyle(.plain).font(.system(size: 12)).foregroundStyle(GG.ink)
                    .padding(.horizontal, 8).frame(width: 110, height: 28).well(radius: 8)
                    .help("Optional: also invite them to the game's GitHub repo. You confirm before it is sent.")
            }
            Button("Approve") { Task { await mm.askApprove(request, github: github) } }.buttonStyle(SilverKey())
            Button("Deny") { Task { await mm.deny(request) } }.buttonStyle(GraphiteKey(compact: true))
        }
        .disabled(busy)
        .padding(.horizontal, 14).frame(minHeight: 58)
        .raised(radius: 11)
    }

    private var detail: String {
        var parts = [request.isMachine ? "Machine" : "Person"]
        if request.isMachine {
            if let t = request.tags, !t.isEmpty { parts.append(t.joined(separator: ", ")) }
        } else if let m = request.machine { parts.append(m) }
        if let os = osName(request.os) { parts.append(os) }
        if let check = request.check { parts.append("check \(check)") }
        parts.append(Manage.when(request.at))
        return parts.joined(separator: " · ")
    }
}

// MARK: People

private struct PeopleSection: View {
    @Environment(ManageModel.self) private var mm
    @State private var removing: String?

    var body: some View {
        Pane(section: .people, line: "Everyone who may open the studio. A role change applies at once.") {
            if let p = mm.people {
                if p.people.isEmpty {
                    Empty(symbol: "person.2", text: "Nobody has access yet. Make an invite to bring someone in.")
                } else {
                    ScrollView {
                        VStack(spacing: 8) {
                            ForEach(p.people.keys.filter { !$0.hasPrefix("machine:") }.sorted(), id: \.self) { login in
                                PersonRow(login: login, role: p.people[login] ?? "viewer", machines: machines(of: login, p)) { removing = login }
                            }
                            // Machines let in by themselves (an approved join request from a tagged machine): that one
                            // machine, by its node ID; removing it is `ggd host people remove machine:NAME`.
                            let own = p.people.keys.filter { $0.hasPrefix("machine:") }.sorted()
                            if !own.isEmpty {
                                Text("Machines").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink)
                                    .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
                                ForEach(own, id: \.self) { key in
                                    HStack(spacing: 10) {
                                        Image(systemName: "desktopcomputer").foregroundStyle(GG.ink2).frame(width: 22)
                                        Text(key.dropFirst("machine:".count)).font(.system(size: 13)).foregroundStyle(GG.ink)
                                        Text(p.people[key] ?? "").font(GG.mono).foregroundStyle(GG.ink3)
                                        Spacer()
                                        Button("Remove") { removing = key }.buttonStyle(GraphiteKey(compact: true))
                                    }
                                    .padding(.horizontal, 14).frame(height: 44).raised(radius: 11)
                                }
                            }
                        }
                        .padding(.vertical, 2).padding(.horizontal, 1)
                    }
                    .scrollClipDisabled()
                }
            } else if mm.errors[.people] == nil {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.top, 40)
            }
        }
        .alert("Remove \(removing ?? "")?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })) {
            Button("Remove", role: .destructive) { if let l = removing { Task { await mm.remove(l) } }; removing = nil }
            Button("Cancel", role: .cancel) { removing = nil }
        } message: {
            Text("They lose access to the studio, and so do the machines claimed for them.")
        }
    }

    private func machines(of login: String, _ p: Manage.People) -> [String] {
        p.devices.filter { $0.value == login }.keys.sorted()
    }
}

private struct PersonRow: View {
    @Environment(ManageModel.self) private var mm
    var login: String
    var role: String
    var machines: [String]
    var onRemove: () -> Void

    var body: some View {
        let binding = Binding(get: { role }, set: { new in if new != role { Task { await mm.setRole(login, new) } } })
        HStack(spacing: 12) {
            Image(systemName: "person.fill").font(.system(size: 15)).foregroundStyle(GG.ink2).frame(width: 22)
            VStack(alignment: .leading, spacing: 3) {
                Text(login).font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink).lineLimit(1)
                if !machines.isEmpty {
                    Label(machines.joined(separator: ", "), systemImage: "desktopcomputer")
                        .font(.system(size: 12)).foregroundStyle(GG.ink2).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            RolePicker(role: binding, roles: [("viewer", "Viewer"), ("dev", "Dev"), ("owner", "Owner")])
            Button("Remove", action: onRemove).buttonStyle(GraphiteKey(compact: true))
        }
        .disabled(mm.working.contains("person-\(login)"))
        .padding(.horizontal, 14).frame(minHeight: 52)
        .raised(radius: 11)
    }
}

// MARK: Studio

private struct StudioSection: View {
    @Environment(ManageModel.self) private var mm
    @Environment(SetupModel.self) private var setup

    private var joined: Bool { setup.a.side == .join }

    var body: some View {
        Pane(section: .studio, line: joined ? "Your workspace on the shared studio." : "How the shared studio is doing, from ggd host status.") {
            ScrollViewReader { proxy in
            ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if !joined, setup.agentCardOpen { ConnectAgentCard() }
                // A new game is empty until the person's agent builds it with them.
                if !joined, setup.report?.standUp == true { BuildWithAgent() }
                if joined {
                    HStack(alignment: .firstTextBaseline, spacing: 9) {
                        Circle().fill(GG.sage).frame(width: 6, height: 6).offset(y: -1)
                        Text("You're in. Your workspace opens the studio on \(setup.joinStudio ?? "the shared studio") beside your copy of the game.")
                            .font(.system(size: 13)).foregroundStyle(GG.ink).fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).padding(16).raised()
                } else if let lines = mm.status {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(lines) { l in
                            HStack(alignment: .firstTextBaseline, spacing: 9) {
                                Circle().fill(l.warn ? GG.amber : GG.sage).frame(width: 6, height: 6).offset(y: -1)
                                Text(l.text).font(.system(size: 13)).foregroundStyle(l.warn ? GG.amber : GG.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).padding(16).raised()
                } else if mm.errors[.studio] == nil {
                    ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.top, 40)
                }
                HStack(spacing: 10) {
                    // The host's studio opens the game it opened last (or its first).
                    Button(joined ? "Open the workspace" : "Open the studio") {
                        Task {
                            if !joined, !mm.gamesLoaded { await mm.refreshGames() }
                            setup.openStudio(game: joined ? nil : mm.currentGame?.id)
                        }
                    }.buttonStyle(SilverKey())
                    if !joined { Button("Check again") { Task { await mm.refresh(.studio) } }.buttonStyle(GraphiteKey()) }
                }
                if !joined {
                    TailscaleCard().id("tailscale")
                    TailnetListCard().id("tailnet-list")
                }
            }
            .padding(.vertical, 6).padding(.horizontal, 6)
            }
            .padding(.horizontal, -6)
            // GG_TAILNET=...: the picture starts at the Tailscale card; GG_TAILNET_SCROLL=end at the foot of the list.
            .task {
                guard Snapshot.active, !joined, Env.process["GG_TAILNET"] != nil else { return }
                try? await Task.sleep(for: .milliseconds(300))
                if Env.process["GG_TAILNET_SCROLL"] == "end" { proxy.scrollTo("tailnet-list", anchor: .bottom) }
                else { proxy.scrollTo("tailscale", anchor: .top) }
            }
            }
        }
        .overlay {
            if Snapshot.active, !joined { TailnetSnapshotConfirm() }
        }
    }
}

// MARK: The studio's tailnet

/// The card "Tailscale": which tailnet the studio is on, and moving it to another.
private struct TailscaleCard: View {
    @Environment(ManageModel.self) private var mm

    var body: some View {
        @Bindable var mm = mm
        VStack(alignment: .leading, spacing: 10) {
            Text("Tailscale").font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink)
            if let t = mm.tailnet {
                Text(t.line).font(.system(size: 13)).foregroundStyle(GG.ink).fixedSize(horizontal: false, vertical: true)
                if let w = t.warning {
                    Label(w, systemImage: "exclamationmark.triangle.fill").font(.system(size: 12.5)).foregroundStyle(GG.amber)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            switch mm.move {
            case .idle:
                HStack { Button("Move to another tailnet…") { mm.confirmingMove = true }.buttonStyle(GraphiteKey(compact: true)); Spacer() }
            case .starting:
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Signing the studio out…").font(.system(size: 13)).foregroundStyle(GG.ink2) }
            case .waiting(let url):
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Waiting for the studio's sign-in").font(.system(size: 13)).foregroundStyle(GG.ink) }
                HStack(spacing: 10) {
                    if url != nil { Button("Open the sign-in page again") { mm.openMovePage() }.buttonStyle(GraphiteKey(compact: true)) }
                    Button("Cancel") { mm.cancelMove() }.buttonStyle(QuietKey())
                    Spacer()
                }
            case .done(let t, let notes):
                Label(TailnetMove.doneLine(t), systemImage: "checkmark.circle").font(.system(size: 13)).foregroundStyle(GG.ink)
                ForEach(notes, id: \.self) { n in
                    Text(n).font(.system(size: 12)).foregroundStyle(GG.ink2).fixedSize(horizontal: false, vertical: true)
                }
                HStack { Button("Done") { mm.move = .idle }.buttonStyle(QuietKey()); Spacer() }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(16).raised()
        .alert(TailnetMove.confirmTitle, isPresented: $mm.confirmingMove) {
            Button("Sign in with the browser") { Task { await mm.startMove() } }
            Button("Use an auth key file…") {
                if let f = mm.chooseAuthKeyFile() { Task { await mm.startMove(authKeyFile: f) } } else { mm.confirmingMove = false }
            }
            Button("Cancel", role: .cancel) {}
        } message: { Text(TailnetMove.confirmBody(from: mm.tailnet?.name)) }
    }
}

/// The card "Who's on the studio's tailnet": everyone the studio's machine sees, each at Deny until the host says Allow.
private struct TailnetListCard: View {
    @Environment(ManageModel.self) private var mm

    var body: some View {
        @Bindable var mm = mm
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Who's on the studio's tailnet").font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink)
                Text("Nobody gets in by being on the tailnet: everyone starts at Deny.").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
            }
            if let e = mm.tailnetError {
                Label(e, systemImage: "exclamationmark.triangle.fill").font(.system(size: 12.5)).foregroundStyle(GG.amber)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let t = mm.tailnet {
                if t.entries.isEmpty {
                    Text("Nobody else is on the studio's tailnet.").font(.system(size: 13)).foregroundStyle(GG.ink2).padding(.vertical, 6)
                } else {
                    VStack(spacing: 8) { ForEach(t.entries) { e in TailnetRow(entry: e) } }
                }
            } else if mm.tailnetError == nil {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.vertical, 8)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(16).raised()
        .alert(mm.allowAsk?.current.text ?? "", isPresented: Binding(get: { mm.allowAsk != nil }, set: { if !$0 { mm.allowAsk = nil } })) {
            Button(mm.allowAsk?.current.button ?? "Allow") { Task { await mm.confirmAllow() } }
            Button("Cancel", role: .cancel) { mm.allowAsk = nil }
        }
    }
}

private struct TailnetRow: View {
    @Environment(ManageModel.self) private var mm
    var entry: Manage.Tailnet.Entry

    var body: some View {
        let role = Binding(get: { mm.tailnetRoles[entry.key] ?? "dev" }, set: { mm.tailnetRoles[entry.key] = $0 })
        let choice = Binding<String>(get: { entry.isAllowed ? "allow" : "deny" }, set: { new in
            if new == "allow", !entry.isAllowed { mm.askAllow(entry) }
            else if new == "deny", entry.isAllowed { Task { await mm.deny(entry) } }
        })
        HStack(spacing: 12) {
            Image(systemName: entry.isMachine ? "desktopcomputer" : "person.fill")
                .font(.system(size: 14)).foregroundStyle(GG.ink2).frame(width: 20)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 7) {
                    Circle().fill(entry.online ? GG.sage : GG.ink3.opacity(0.6)).frame(width: 7, height: 7)
                        .help(entry.online ? "Online" : "Offline")
                    Text(entry.title).font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink).lineLimit(1).truncationMode(.middle)
                    if entry.studioOwner == true {
                        Text("signed the studio in").font(.system(size: 11)).foregroundStyle(GG.ink3).lineLimit(1).fixedSize()
                    }
                }
                if !entry.detail.isEmpty {
                    Text(entry.detail).font(.system(size: 12)).foregroundStyle(GG.ink2).lineLimit(1).truncationMode(.tail)
                }
            }
            Spacer(minLength: 8)
            if let label = entry.lockedLabel {
                Text(label).font(.system(size: 12)).foregroundStyle(GG.ink2).lineLimit(1).fixedSize()
            } else {
                if entry.isAllowed {
                    Text(roleName(entry.role ?? "dev")).font(.system(size: 12)).foregroundStyle(GG.ink2)
                } else {
                    RolePicker(role: role)
                }
                VStack(alignment: .trailing, spacing: 3) {
                    Picker("Access", selection: choice) {
                        Text("Allow").tag("allow"); Text("Deny").tag("deny")
                    }
                    .pickerStyle(.segmented).labelsHidden().frame(width: 128)
                    if let c = entry.denyCaption { Text(c).font(.system(size: 10.5)).foregroundStyle(GG.amber) }
                }
            }
        }
        .disabled(mm.working.contains("tailnet-\(entry.key)"))
        .padding(.horizontal, 14).frame(minHeight: 52)
        .raised(radius: 11)
    }
}

/// A snapshot has no alert sheets: the first confirmation of an Allow, and the move's, drawn inline (GG_TAILNET=denied).
private struct TailnetSnapshotConfirm: View {
    @Environment(ManageModel.self) private var mm

    var body: some View {
        if let a = mm.allowAsk {
            VStack(alignment: .leading, spacing: 8) {
                Text(a.current.text).font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink).fixedSize(horizontal: false, vertical: true)
                Text("Step \(a.step + 1) of \(a.steps.count)").font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                HStack { Spacer(); Text("Cancel").foregroundStyle(GG.ink2); Text(a.current.button).foregroundStyle(GG.sage) }.font(.system(size: 12.5, weight: .medium))
            }
            .padding(18).frame(width: 420).raised()
        } else if mm.confirmingMove {
            VStack(alignment: .leading, spacing: 8) {
                Text(TailnetMove.confirmTitle).font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink)
                Text(TailnetMove.confirmBody(from: mm.tailnet?.name)).font(.system(size: 12.5)).foregroundStyle(GG.ink2).fixedSize(horizontal: false, vertical: true)
                HStack { Spacer(); Text("Cancel").foregroundStyle(GG.ink2); Text("Use an auth key file…").foregroundStyle(GG.ink); Text("Sign in with the browser").foregroundStyle(GG.sage) }.font(.system(size: 12.5, weight: .medium))
            }
            .padding(18).frame(width: 440).raised()
        }
    }
}

/// Setup finishes without it, so the coding agent is offered here, once: Add to Claude Code changes the person's own
/// Claude config, so it waits for this click; Not now puts the card away (the same step adds it later).
struct ConnectAgentCard: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        let busy = m.running == "agent"
        HStack(alignment: .center, spacing: 14) {
            MetalTile(symbol: "link", size: 36)
            VStack(alignment: .leading, spacing: 3) {
                Text("Connect your coding agent").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink)
                Text("Add GlassGames to Claude Code, so your agent can look at the art, run the checks, and invite people for you.")
                    .font(.system(size: 12)).foregroundStyle(GG.ink2)
                    .fixedSize(horizontal: false, vertical: true)
                if let n = m.agentNote { Text(n).font(.system(size: 11.5)).foregroundStyle(GG.amber).fixedSize(horizontal: false, vertical: true) }
            }
            Spacer(minLength: 0)
            Button("Not now") { Task { await m.dismissAgent() } }.buttonStyle(QuietKey())
            Button(busy ? "Adding…" : "Add to Claude Code") { Task { await m.connectAgent() } }.buttonStyle(GraphiteKey(compact: true))
        }
        .padding(16)
        .raised()
        .disabled(busy)
    }
}

/// A new game is empty until the person's agent builds it with them, from the brief setup put in it (AGENTS.md).
private struct BuildWithAgent: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            MetalTile(symbol: "sparkles", size: 36)
            VStack(alignment: .leading, spacing: 3) {
                Text("Build it with your agent").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink)
                Text("Your game is empty. Your agent asks what you want to make, then sets it up with you.")
                    .font(.system(size: 12)).foregroundStyle(GG.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button("Open your agent") { m.openAgent() }.buttonStyle(GraphiteKey(compact: true))
        }
        .padding(16)
        .raised()
    }
}

// MARK: Settings

private struct SettingsSection: View {
    @Environment(ManageModel.self) private var mm

    private static let agents: [(String, String)] = [
        ("none", "None"), ("claude", "Claude Code"), ("codex", "Codex"), ("gemini", "Gemini CLI"),
        ("opencode", "OpenCode"), ("antigravity", "Antigravity"), ("hermes", "Hermes"),
    ]

    var body: some View {
        Pane(section: .settings, line: "How your workspace opens. Each change is saved as you make it.") {
            if let s = mm.settings {
                VStack(spacing: 0) {
                    row("Workspace layout") {
                        Picker("Layout", selection: bind("layout", s.layout ?? "standard")) {
                            Text("Minimal").tag("minimal"); Text("Standard").tag("standard"); Text("Verbose").tag("verbose")
                        }.pickerStyle(.segmented).labelsHidden().frame(width: 250)
                    }
                    divider
                    row("Window mode") {
                        Picker("Window", selection: bind("window", s.window ?? "half")) {
                            Text("Beside you").tag("half"); Text("Its own window").tag("full")
                        }.pickerStyle(.segmented).labelsHidden().frame(width: 250)
                    }
                    divider
                    row("Default agent") {
                        Picker("Agent", selection: bind("agent", s.agent ?? "none")) {
                            ForEach(Self.agents, id: \.0) { Text($0.1).tag($0.0) }
                        }.labelsHidden().frame(width: 160)
                    }
                    divider
                    row("Bypass permissions", note: "Starts the agent without its permission prompts.") {
                        Toggle("Bypass permissions", isOn: flag("bypass", s.bypass ?? false)).labelsHidden().toggleStyle(.switch)
                    }
                    divider
                    row("Keep other tools' panes out of the workspace window") {
                        Toggle("Keep other tools' panes out of the workspace window", isOn: flag("ownWindows", s.ownWindows ?? true)).labelsHidden().toggleStyle(.switch)
                    }
                    divider
                    UpdateSettingsRows()
                }
                .padding(.horizontal, 16).raised()
            } else if mm.errors[.settings] == nil {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.top, 40)
            }
        }
    }

    private var divider: some View { Rectangle().fill(Color.white.opacity(0.06)).frame(height: 1) }

    private func row<C: View>(_ title: String, note: String? = nil, @ViewBuilder _ control: () -> C) -> some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 13)).foregroundStyle(GG.ink).fixedSize(horizontal: false, vertical: true)
                if let note { Text(note).font(.system(size: 11.5)).foregroundStyle(GG.ink3) }
            }
            Spacer(minLength: 12)
            control()
        }
        .frame(minHeight: 50).padding(.vertical, 4)
    }

    private func bind(_ key: String, _ value: String) -> Binding<String> {
        Binding(get: { value }, set: { new in if new != value { Task { await mm.set(key, new) } } })
    }

    private func flag(_ key: String, _ value: Bool) -> Binding<Bool> {
        Binding(get: { value }, set: { new in if new != value { Task { await mm.set(key, new ? "true" : "false") } } })
    }
}
