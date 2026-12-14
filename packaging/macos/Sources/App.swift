import AppKit
import SwiftUI

/// GlassGames for the Mac: the setup window the disk image opens. It installs ggd and walks through `ggd setup`, the
/// same steps the install script and the agent command take (src/setup.ts). Opened again later, it shows where
/// setup stands, and opens the studio.
@main
struct GlassGamesApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = SetupModel()
    @State private var manage = ManageModel()
    @State private var upgrade = UpgradeModel.shared
    @Environment(\.openWindow) private var openWindow

    init() { GG.registerFonts() }

    var body: some Scene {
        Window("GlassGames", id: "setup") {
            Group {
                // GG_STEP=manage: the picture of the Manage window, drawn in place of the setup window.
                if Snapshot.manage { ManageView() } else if Snapshot.engine { UpgradeView() } else { SetupView() }
            }
                .environment(model)
                .environment(manage)
                .environment(upgrade)
                // The unlock link (glassgames://engine/unlock?...) brings the Upgrade window forward.
                .onChange(of: upgrade.surface, initial: true) { _, n in
                    if n > 0 { openWindow(id: "upgrade"); NSApp.activate(ignoringOtherApps: true) }
                }
                .task {
                    if Snapshot.active { Snapshot.seed(model) } else { await model.launch() }
                    await model.arrive()
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
            ManageCommands()
            UpgradeCommands()
        }

        Window("Manage studio", id: "manage") {
            ManageView()
                .environment(model)
                .environment(manage)
                .environment(upgrade)
        }
        .windowResizability(.contentSize)

        Window("GlassGames Game Engine", id: "upgrade") {
            UpgradeView()
                .environment(upgrade)
        }
        .windowResizability(.contentSize)
    }
}

private struct ManageCommands: Commands {
    @Environment(\.openWindow) private var openWindow

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button("Manage Studio…") { openWindow(id: "manage") }
                .keyboardShortcut("m", modifiers: [.command, .shift])
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    /// `glassgames://` links arrive as an Apple event. Only the unlock link does anything (UpgradeModel.handle).
    func applicationWillFinishLaunching(_ notification: Notification) {
        NSAppleEventManager.shared().setEventHandler(self, andSelector: #selector(getURL(_:withReply:)), forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
    }

    @objc func getURL(_ event: NSAppleEventDescriptor, withReply reply: NSAppleEventDescriptor) {
        guard let s = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue, let url = URL(string: s) else { return }
        Task { @MainActor in UpgradeModel.shared.handle(url) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if Snapshot.active {
            NSApp.setActivationPolicy(.accessory)
            Snapshot.captureWhenDrawn()
        }
    }
}

/// Pictures of a step for review, with no program run (GG_FAKE):
///
///     GG_SNAPSHOT=/tmp/run.png GG_STEP=run GG_SIDE=host GG_FAKE=1 GlassGames.app/Contents/MacOS/GlassGames
///
/// GG_STEP is welcome, side, game, invite, run or done; GG_SIDE host or join; GG_STATE (run) is fresh, busy, waiting,
/// tools (a program missing), failed or complete; GG_GAME (game) is local (the default, "my-game"), github, gh-new (a new
/// repo), gh-new-taken, gh-missing, gh-signin or gh-code; GG_LOCAL=1 a joiner's line for a local game; GG_STANDUP=1
/// (done) a new game the agent stands up; GG_DELAY the seconds to wait before the picture (1.2).
///
/// The Game Engine window, with no store and no license file: GG_STEP=engine GG_ENGINE=buy|waiting|unlocked|error.
///
/// The Manage window, with sample data (GG_FAKE=1 runs no program):
///
///     GG_SNAPSHOT=/tmp/m.png GG_STEP=manage GG_MANAGE=invites|requests|people|studio|settings GG_FAKE=1 GlassGames.app/Contents/MacOS/GlassGames
enum Snapshot {
    static var active: Bool { Env.process["GG_SNAPSHOT"] != nil }
    static var manage: Bool { active && Env.process["GG_STEP"] == "manage" }
    static var engine: Bool { active && Env.process["GG_STEP"] == "engine" }

    @MainActor static func seed(_ m: SetupModel) {
        let side = Side(rawValue: Env.process["GG_SIDE"] ?? "host") ?? .host
        m.bundledVersion = "ggd 0.2.6"
        m.a.side = side
        m.tools = [
            Tool(id: "git", name: "Git", need: .required, does: "reads and clones the game's repo", found: true, get: nil),
            Tool(id: "tailscale", name: "Tailscale", need: .required, does: "your team's private network", found: true, get: nil),
            Tool(id: "docker", name: "Docker", need: .host, does: "runs the shared studio", found: false, get: URL(string: "https://www.docker.com/")),
            Tool(id: "gh", name: "GitHub CLI", need: .optional, does: "picks your game from your GitHub repos", found: true, get: nil),
            Tool(id: "claude", name: "Claude Code", need: .optional, does: "the agent beside the studio", found: true, get: nil),
        ].filter { side == .host || $0.need != .host }
        let game = Env.process["GG_GAME"] ?? "local"
        if game == "local" {
            m.a.gameKind = "local"
            m.a.localName = "my-game"
        } else {
            m.a.gameKind = "github"
            m.a.github = "example/my-game"
            m.gh = game == "gh-missing" ? .missing : game == "gh-signin" ? .signedOut : game == "gh-code" ? .signingIn : .ready
            if game == "gh-code" { m.ghCode = "A1B2-C3D4" }
            if game.hasPrefix("gh-new") {
                m.a.newRepo = true
                m.a.newRepoName = game == "gh-new-taken" ? "my-game" : "star-fall"
                m.ghOwners = ["example", "example-studio"]
            }
            m.ghRepos = [
                GHRepo(nameWithOwner: "example/my-game", isPrivate: true, description: "A small platformer"),
                GHRepo(nameWithOwner: "example/game-tools", isPrivate: false, description: "Build scripts"),
                GHRepo(nameWithOwner: "example/sketches", isPrivate: false, description: nil),
            ]
        }
        m.a.hostLine = m.a.gameKind == "github" ? nil : "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo studio:my-game"
        m.a.joinLine = "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo example/my-game --invite https://login.tailscale.com/admin/invite/AbCdEf123"
        m.a.cloneDir = Env.home.appendingPathComponent("Developer").path
        if Env.process["GG_LOCAL"] == "1" {
            // A host without GitHub: its line sends co-devs to a workspace of their own.
            m.a.joinLine = "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --new-workspace --invite https://login.tailscale.com/admin/invite/AbCdEf123"
        }
        let step = SetupModel.Step(rawValue: Env.process["GG_STEP"] ?? "welcome") ?? .welcome
        if step == .run || step == .done { m.installedVersion = "ggd 0.2.6"; seedRun(m, side) }
        m.step = step
    }

    @MainActor private static func seedRun(_ m: SetupModel, _ side: Side) {
        let state = Env.process["GG_STATE"] ?? "waiting"
        typealias S = SetupReport.Step
        func s(_ id: String, _ title: String, _ status: String, _ detail: String, outward: Bool = false) -> S {
            S(id: id, title: title, status: status, detail: detail, command: nil, outward: outward)
        }
        let fresh = state == "fresh" || state == "busy"
        var steps: [S]
        let gameDetail = m.a.gameKind == "github" ? "~/GlassGames/my-game (GitHub example/my-game)" : "~/GlassGames/my-game (local)"
        if side == .host {
            steps = [
                s("repo", "Find the game's repo", "done", gameDetail),
                s("tasks", "Choose where tasks live", "done", "the built-in task list (the default)"),
                s("config", "Write hub.json", fresh ? "needed" : "done", fresh ? "no hub.json yet" : "hub.json is written and valid"),
                s("service", "Install the background service (the bridge)", fresh ? "blocked" : "done", fresh ? "needs hub.json first" : "the bridge service is running"),
                s("people", "Choose who may join", "done", "ada@example.com=owner"),
                s("tailscale-policy", "Add the tailnet policy lines (a tagged studio only)", "skipped", "not needed: the studio is an ordinary machine on your tailnet"),
                s("host-up", "Start the shared studio (ggd host up)", fresh ? "needed" : (state == "complete" ? "done" : "needed"), fresh ? "not running" : (state == "complete" ? "glassgames is up on your tailnet" : "waiting for you to approve the studio in your browser")),
                s("github-invites", "Invite each person to the game repo on GitHub", "done", "nobody to invite"),
                s("tailscale-share", "Share the studio's machine with each person", "done", "nobody to share with"),
                s("agent", "Add the GlassGames MCP server to Claude Code", fresh ? "needed" : "done", "Claude Code has the glassgames MCP server"),
                s("finish", "Check the studio and get the line to send each co-dev", state == "complete" ? "done" : "needed", state == "complete" ? "the studio is healthy" : "after the rest"),
            ]
        } else {
            steps = [
                s("tailscale", "Tailscale installed and signed in", "done", "signed in"),
                s("host-reachable", "The studio's machine is visible on your tailnet", state == "complete" ? "done" : "needed", state == "complete" ? "glassgames answers" : "glassgames isn't on your tailnet yet: accept the invite"),
                s("clone", "Clone the game's repo", fresh ? "needed" : "done", fresh ? "not cloned yet" : "~/Developer/my-game"),
                s("workspace", "Save the workspace settings for the shared studio", fresh ? "needed" : "done", fresh ? "not saved yet" : "saved"),
                s("agent", "Add the GlassGames MCP server to Claude Code", "skipped", "the plugin has its own", outward: true),
                s("ssh-check", "Check the studio answers over SSH", state == "complete" ? "done" : "blocked", state == "complete" ? "studio@glassgames answers" : "needs the studio's machine first"),
                s("finish", "Open the workspace", state == "complete" ? "done" : "needed", "after the rest"),
            ]
        }
        m.report = SetupReport(mode: side.rawValue, complete: state == "complete", steps: steps, urls: state == "waiting" && side == .join ? ["https://login.tailscale.com/admin/invite/AbCdEf123"] : [], next: nil, standUp: Env.process["GG_STANDUP"] == "1" ? true : nil)
        if state == "busy" {
            m.running = "all"
            m.current = side == .host ? "config" : "clone"
            m.log = ["$ ggd setup", "", "== Write hub.json", "Wrote ~/.config/glassgames/hub.json (project my-game, GitHub example/my-game)."]
        }
        if state == "tools" {
            // Docker isn't here: the one thing setup waits on besides the approval.
            m.report = nil
            m.waitingForTools = true
        }
        if state == "failed" {
            m.failure = "host-up failed: Docker isn't running: open Docker, then try again"
        }
        if state == "waiting" && side == .host {
            m.showLog = true
            m.signInURL = "https://login.tailscale.com/a/abc123def456"
            m.approving = true
            m.log = ["$ ggd setup", "", "== Start the shared studio (ggd host up)", "Sign the studio's machine in to your tailnet: https://login.tailscale.com/a/abc123def456"]
        }
    }

    /// Draws the window into a picture once SwiftUI has laid it out, writes it and quits. The window's own drawing,
    /// so no screen-recording permission is involved.
    @MainActor static func captureWhenDrawn() {
        let delay = Double(Env.process["GG_DELAY"] ?? "") ?? 1.2
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            guard let out = Env.process["GG_SNAPSHOT"], let w = NSApp.windows.first(where: { $0.isVisible }), let frame = w.contentView?.superview else {
                FileHandle.standardError.write(Data("snapshot: no window\n".utf8)); exit(1)
            }
            let bounds = frame.bounds
            guard let rep = frame.bitmapImageRepForCachingDisplay(in: bounds) else { exit(1) }
            frame.cacheDisplay(in: bounds, to: rep)
            do {
                try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("snapshot: \(error.localizedDescription)\n".utf8)); exit(1)
            }
        }
    }
}
