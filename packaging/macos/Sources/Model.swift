import AppKit
import Observation
import SwiftUI

/// A person who may join the studio, and as what (hub.json's people: viewer, dev or owner).
struct Person: Codable, Equatable, Identifiable {
    var id = UUID()
    var login = ""
    var role = "dev"
}

/// What the person answered, kept between launches so the app can pick up where setup stands.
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
}

@MainActor @Observable
final class SetupModel {
    enum Step: String, CaseIterable {
        case welcome, install, side, game, invite, run, done

        var symbol: String {
            switch self {
            case .welcome: "sparkles"
            case .install: "terminal.fill"
            case .side: "point.3.connected.trianglepath.dotted"
            case .game: "gamecontroller.fill"
            case .invite: "envelope.open.fill"
            case .run: "gearshape.2.fill"
            case .done: "checkmark"
            }
        }
    }

    var step: Step = .welcome
    var a = Answers() { didSet { save() } }

    // Install
    var bundledVersion: String?
    var installedVersion: String?
    var installing = false
    /// A different ggd is already in ggd's place, and the person chose to keep it.
    var keepInstalled = false
    var addToPath = true
    /// "Open when installed": when setup finishes in this window, the studio opens in a Terminal window by itself.
    var openWhenInstalled = UserDefaults.standard.object(forKey: "openWhenInstalled") as? Bool ?? true {
        didSet { if !fake { UserDefaults.standard.set(openWhenInstalled, forKey: "openWhenInstalled") } }
    }
    /// The studio was opened for this window's setup already: once is enough.
    private var openedWhenInstalled = false
    var tools: [Tool] = []

    // Host
    var me: String?
    var glasswitness = false

    // Run
    var report: SetupReport?
    /// The step running now (by id), or "all" for a whole run.
    var running: String?
    var current: String?
    var log: [String] = []
    var failure: String?
    var showLog = false

    /// No program is run in a snapshot (GG_FAKE=1): the state is set by Snapshot.seed.
    let fake = Env.process["GG_FAKE"] == "1"

    /// Installing is wanted when there's no ggd in its place, or a different one the person hasn't chosen to keep.
    var needsInstall: Bool {
        installedVersion == nil || (!keepInstalled && bundledVersion != nil && installedVersion != bundledVersion)
    }

    var flow: [Step] { [.welcome, .install, .side, a.side == .join ? .invite : .game, .run, .done] }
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
        withAnimation(.smooth(duration: 0.35)) { step = to }
        Task { await arrive() }
    }

    func next() {
        switch step {
        case .install where needsInstall:
            Task { await install() }
        case .run where report?.complete != true:
            Task { await runAll() }
        case .done:
            openStudio()
        default:
            go(flow[min(at + 1, flow.count - 1)])
        }
    }

    func back() { go(flow[max(at - 1, 0)]) }

    var canContinue: Bool {
        if running != nil || installing { return false }
        switch step {
        case .install: return bundledVersion != nil || installedVersion != nil
        case .side: return a.side != nil
        case .game: return (fake || a.newWorkspace || Checkout.isGit(URL(fileURLWithPath: a.repoPath))) && peopleOK
        case .invite:
            guard let j = join, j.inviteOK else { return false }
            return j.newWorkspace || j.fromStudio != nil || (j.repoOK && !a.cloneDir.isEmpty)
        default: return true
        }
    }

    var continueTitle: String {
        switch step {
        case .welcome: "Get Started"
        case .install: installedVersion == nil ? "Install" : (needsInstall ? "Update" : "Continue")
        case .run: report?.complete == true ? "Continue" : (report == nil ? "Set Up" : "Run Again")
        case .done: a.side == .join ? "Open Workspace" : "Open the Studio"
        default: "Continue"
        }
    }

    /// Where the app opens: at the end when setup is complete, else at the start.
    func launch() async {
        if fake { return }
        bundledVersion = await Installer.bundledVersion()
        installedVersion = await Engine.version()
        guard installedVersion != nil, a.side != nil, let r = try? await Engine.status(answerFlags) else { return }
        report = r
        if r.complete { step = .done }
    }

    /// What each step looks at when it is shown.
    func arrive() async {
        if fake { return }
        switch step {
        case .install:
            tools = Tool.look(side: a.side)
            if bundledVersion == nil { bundledVersion = await Installer.bundledVersion() }
            installedVersion = await Engine.version()
        case .side:
            tools = Tool.look(side: a.side)
        case .game:
            glasswitness = Env.which("glasswitness") != nil
            if me == nil { me = await TailnetSelf.login() }
        case .run:
            await refresh()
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
            if addToPath && !Installer.onPath { try Installer.addToPath() }
            installedVersion = await Engine.version()
            if installedVersion == nil { failure = "ggd was copied to \(Installer.installed.path) but doesn't run." }
        } catch {
            failure = error.localizedDescription
        }
    }

    // MARK: The answers, as ggd setup's flags

    /// Takes a person off the list. The caller passes the id it read first: a row's binding must not be read while the
    /// list is being changed (Swift aborts on the overlapping access; found live on 2026-12-12, the X on a row).
    func removePerson(_ id: Person.ID) { a.people.removeAll { $0.id == id } }

    var peopleOK: Bool {
        a.people.allSatisfy { $0.login.isEmpty || $0.login.range(of: "^[^\\s=,]+@[^\\s=,]+$", options: .regularExpression) != nil }
    }

    /// hub.json's people: this Mac's own login as the owner, and everyone added.
    var peopleFlag: String? {
        var list: [(String, String)] = []
        if let me { list.append((me, "owner")) }
        for p in a.people where !p.login.isEmpty && p.login != me { list.append((p.login, p.role)) }
        return list.isEmpty ? nil : list.map { "\($0.0)=\($0.1)" }.joined(separator: ",")
    }

    var answerFlags: [String] {
        switch a.side {
        case .host:
            var f = ["--host"] + (a.newWorkspace ? ["--new-workspace"] : ["--repo", a.repoPath]) + ["--tasks", a.tasks, "--hostname", a.hostname, "--no-open"]
            if !a.github.isEmpty && !a.newWorkspace { f += ["--github", a.github] }
            if let p = peopleFlag { f += ["--people", p] }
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

    func runAll() async { await perform("all", []) }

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
                if line.hasPrefix("== "), let s = self.report?.steps.first(where: { $0.title == String(line.dropFirst(3)) }) { self.current = s.id }
            }
        } catch {
            failure = error.localizedDescription
            showLog = true
        }
        // This run finished setup: with "Open when installed", on to the end and the studio opens.
        if !wasComplete, report?.complete == true, openWhenInstalled, !openedWhenInstalled {
            openedWhenInstalled = true
            running = nil
            go(.done)
            openStudio()
        }
    }

    func chooseKeyFileThenApply() {
        let panel = NSOpenPanel()
        panel.message = "Choose the file that holds a Tailscale API key. GlassGames reads it to write the policy, and never shows or stores the key."
        panel.prompt = "Use This Key"
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        guard panel.runModal() == .OK, let u = panel.url else { return }
        Task { await perform("tailscale-policy", ["--tailscale-api-key-file", u.path, "--apply-tailscale-policy"]) }
    }

    // MARK: The end

    /// The line each co-dev runs (src/host_core.ts, joinLines).
    var joinLineToSend: String {
        let from: String
        if !a.github.isEmpty && !a.newWorkspace { from = " --repo \(a.github)" }
        else if let name = localGameName { from = " --repo studio:\(name)" }
        else { from = " --new-workspace" }
        return "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join \(a.hostname)\(from)"
    }

    /// A host without GitHub: the game's folder name (its shared repo is NAME.git), from setup's repo step.
    var localGameName: String? {
        guard let detail = report?.steps.first(where: { $0.id == "repo" && $0.status == "done" })?.detail, detail.hasSuffix("(local: no GitHub)") else { return nil }
        let folder = String(detail.dropLast(" (local: no GitHub)".count))
        let name = (folder as NSString).lastPathComponent.replacingOccurrences(of: "[^A-Za-z0-9_.-]+", with: "-", options: .regularExpression)
        return name.isEmpty ? nil : name
    }

    /// `ggd open` in a Terminal window: setup's own record says which studio (the joiner's workspace on the shared
    /// studio, by its full name, beside their game folder; or the host's own), so the app never has to guess it.
    func openStudio() {
        if fake { return }
        TerminalWindow.open([Installer.installed.path, "open"], title: a.side == .join ? "GlassGames workspace" : "GlassGames studio")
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

    func pickRepo() {
        guard let p = chooseFolder("Choose your game's folder: the git checkout the team works in.", start: a.repoPath) else { return }
        a.newWorkspace = false
        a.repoPath = p
        a.github = Checkout.github(URL(fileURLWithPath: p)) ?? ""
    }
}
