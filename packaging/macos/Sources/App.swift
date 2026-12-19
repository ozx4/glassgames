import AppKit
import SwiftUI

/// GlassGames for the Mac: the setup window the disk image opens, and, once setup is complete, the Manage studio window
/// as the app's home. Opened again later, it goes straight to Manage (setup status says it is complete); "Run Setup
/// Again…" in the app menu brings the setup flow back for a change or a repair.
@main
struct GlassGamesApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = SetupModel()
    @State private var manage = ManageModel()
    @State private var upgrade = UpgradeModel.shared
    @State private var updates = UpdateModel.shared

    init() { GG.registerFonts() }

    var body: some Scene {
        Window("GlassGames", id: "setup") {
            AppRoot()
                .environment(model)
                .environment(manage)
                .environment(upgrade)
                .environment(updates)
                // The unlock link (glassgames://engine/unlock?...) brings the app forward.
                .onChange(of: upgrade.surface) { _, n in
                    if n > 0 { NSApp.activate(ignoringOtherApps: true) }
                }
                .task {
                    if Snapshot.active { Snapshot.seed(model) } else { await model.launch() }
                    await model.arrive()
                }
                .task { await upgrade.maintain() }
                .task { await updates.maintain() }
                // Coming forward checks the saved licenses again, renews a membership near its end, and asks about a
                // purchase still waiting on its key.
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                    Task { await upgrade.sync() }
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
            HomeCommands(model: model)
            UpgradeCommands(um: upgrade, model: model)
            UpdateCommands()
        }
    }
}

/// What the one window shows: nothing until the first look at setup is done, then Manage studio at home or the setup
/// flow. The purchase panel and the key card live inside Manage, so the window never changes for a purchase. The startup
/// animation (IntroView.swift) plays over that first moment, once per launch, and leaves nothing behind when it ends.
struct AppRoot: View {
    @Environment(SetupModel.self) private var m
    @Environment(UpgradeModel.self) private var um
    @State private var intro = IntroPlayer.shared

    var body: some View {
        Group {
            if m.launching {
                SceneGround().frame(width: 620, height: 700)
            } else if m.home {
                ManageView()
            } else {
                SetupView()
            }
        }
        // The app fades up and settles behind the animation; under it, the plain ground.
        .modifier(IntroDestination(player: intro, ready: !m.launching))
        .background { if intro.playing { SceneGround() } }
        // An overlay takes the window's size from what is under it, so the animation never changes the window's.
        .overlay {
            if intro.playing {
                IntroOverlay(player: intro, ready: !m.launching, welcome: !m.home && m.step == .welcome)
            }
        }
        .coordinateSpace(name: IntroPlayer.space)
        .navigationTitle(m.home ? (m.a.side == .join ? "Your studio" : "Manage studio") : "GlassGames")
    }
}

private struct HomeCommands: Commands {
    var model: SetupModel

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button("Manage Studio") { model.home = true }
                .keyboardShortcut("m", modifiers: [.command, .shift])
                .disabled(model.home || model.report?.complete != true)
            Button("Run Setup Again…") { model.runSetupAgain() }
                .disabled(model.launching)
            Divider()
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
        Task { @MainActor in UpgradeModel.shared.handle(url); ManageNav.shared.open(url) }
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
/// The Manage window, the app's home, with sample data (GG_FAKE=1 runs no program):
///
///     GG_SNAPSHOT=/tmp/m.png GG_STEP=manage GG_HOME=1 GG_MANAGE=invites|requests|people|studio|settings GG_FAKE=1 GlassGames.app/Contents/MacOS/GlassGames
///
/// GG_SIDE=join is the joiner's reduced Manage (Studio and Settings); GG_STANDUP=1 adds the "Build it with your agent" card.
/// The update banner and settings: GG_UPDATE=available|notes|working|failed (with GG_UPDATE_CHECK=off, GG_UPDATE_AUTO=on for the settings rows).
/// The startup animation (IntroView.swift), at a moment: add GG_INTRO_T=SECONDS to a Welcome or Manage picture (GG_FAKE=1
/// runs no program) and the cover is drawn as it is at that time over the step; GG_INTRO_REDUCED=1 draws the Reduce Motion
/// crossfade instead; GG_INTRO_FRAMES=DIR (with GG_INTRO_FPS and GG_INTRO_TO) writes every frame (render-intro.sh).
/// The engine and membership, in Manage, with no store and no license file (a snapshot draws the popovers in place, loads
/// no page, and stores no choice): GG_ENGINE=pill|pitch|panel|plans|paying|finishing|done|unlocking|unlocked|member|ended,
/// GG_PLAN=annual with done shows the member's card, and GG_POPOVER=1 draws the badge's status popover.
enum Snapshot {
    static var active: Bool { Env.process["GG_SNAPSHOT"] != nil }
    static var manage: Bool { active && (Env.process["GG_STEP"] == "manage" || Env.process["GG_HOME"] == "1") }

    @MainActor static func seed(_ m: SetupModel) {
        let side = Side(rawValue: Env.process["GG_SIDE"] ?? "host") ?? .host
        m.bundledVersion = "ggd 0.3.0"
        m.a.side = side
        m.tools = [
            Tool(id: "git", name: "Git", need: .required, does: "reads and clones the game's repo", found: true, get: nil),
            Tool(id: "tailscale", name: "Tailscale", need: .required, does: "your team's private network", found: Env.process["GG_STATE"] != "tools", get: URL(string: "https://tailscale.com/download/mac")),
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
        // The joiner's invite: the code alone (GG_INVITE=line shows the older line a host on an older ggd sends).
        m.a.joinLine = "K7QM-2DXR-9PFA-3HWE"
        m.a.invitePeek = InvitePeek(code: "K7QM-2DXR-9PFA-3HWE", studio: "glassgames", tailnet: "tail1234.ts.net", repo: "example/my-game", game: "My Game", role: "dev", share: true, expires: nil)
        m.a.cloneDir = Env.home.appendingPathComponent("Developer").path
        if Env.process["GG_LOCAL"] == "1" {
            // A host without GitHub: its code sends co-devs to a workspace of their own.
            m.a.invitePeek?.repo = nil
            m.a.invitePeek?.game = nil
        }
        if Env.process["GG_INVITE"] == "line" {
            m.a.joinLine = "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo example/my-game --invite https://login.tailscale.com/admin/invite/AbCdEf123"
        }
        let step = SetupModel.Step(rawValue: Env.process["GG_STEP"] ?? "welcome") ?? .welcome
        if step == .run || step == .done || manage { m.installedVersion = "ggd 0.3.0"; seedRun(m, side, defaultState: manage ? "complete" : "waiting") }
        m.step = manage ? .done : step
        m.home = manage
        UpdateModel.shared.seed()
    }

    @MainActor private static func seedRun(_ m: SetupModel, _ side: Side, defaultState: String) {
        let state = Env.process["GG_STATE"] ?? defaultState
        typealias S = SetupReport.Step
        func s(_ id: String, _ title: String, _ status: String, _ detail: String, outward: Bool = false, optional: Bool = false, command: String? = nil) -> S {
            S(id: id, title: title, status: status, detail: detail, command: command, outward: outward, optional: optional ? true : nil)
        }
        // GG_AGENT=1: Claude Code is here and the coding-agent step is still open (the Studio Manager's card).
        let agentOpen = Env.process["GG_AGENT"] == "1"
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
                s("agent", "Connect your coding agent (the GlassGames MCP server in Claude Code)", fresh || agentOpen ? "needed" : "done", fresh || agentOpen ? "optional: Claude Code doesn't have the glassgames MCP server yet" : "Claude Code has the glassgames MCP server", outward: true, optional: true, command: "ggd setup --host --yes --only agent --add-claude-mcp"),
                s("finish", "Check the studio is ready", state == "complete" ? "done" : "needed", state == "complete" ? "check the studio is ready" : "after the rest"),
            ]
        } else {
            steps = [
                s("tailscale", "Tailscale installed and signed in", "done", "signed in"),
                s("host-reachable", "The studio's machine is visible on your tailnet", state == "complete" ? "done" : "needed", state == "complete" ? "glassgames answers" : "glassgames isn't on your tailnet yet: accept the invite"),
                s("clone", "Clone the game's repo", fresh ? "needed" : "done", fresh ? "not cloned yet" : "~/Developer/my-game"),
                s("workspace", "Save the workspace settings for the shared studio", fresh ? "needed" : "done", fresh ? "not saved yet" : "saved"),
                s("agent", "Connect your coding agent (the GlassGames MCP server in Claude Code)", "skipped", "the plugin has its own", outward: true, optional: true),
                s("ssh-check", "Check the studio answers over SSH", state == "complete" ? "done" : "blocked", state == "complete" ? "studio@glassgames answers" : "needs the studio's machine first"),
                s("finish", "Open the workspace", state == "complete" ? "done" : "needed", "after the rest"),
            ]
        }
        // GG_STATE=blocked: setup stopped on a required step (not on the optional coding agent, and not on the log's last line).
        if state == "blocked" || state == "failed" {
            steps = steps.map { $0.id == "host-up" ? s("host-up", $0.title, "needed", "the studio's engine didn't start (colima exit 1): ggd host up says more", command: "ggd setup --host --yes --only host-up") : $0 }
        }
        m.report = SetupReport(mode: side.rawValue, complete: state == "complete", steps: steps, urls: state == "waiting" && side == .join ? ["https://login.tailscale.com/admin/invite/AbCdEf123"] : [], next: nil, standUp: Env.process["GG_STANDUP"] == "1" ? true : nil)
        if state == "busy" {
            m.running = "all"
            m.current = side == .host ? "config" : "clone"
            m.log = ["$ ggd setup", "", "== Write hub.json", "Wrote ~/.config/glassgames/hub.json (project my-game, GitHub example/my-game)."]
            // GG_ENGINE=1: the studio's engine is downloading (the first host start).
            if Env.process["GG_ENGINE"] == "1" && side == .host {
                m.current = "host-up"
                m.enginePhase = "Downloading lima for the studio's engine (50%)"
                m.log = ["$ ggd setup", "", "== Start the shared studio (ggd host up)", "Container engine: Colima, GlassGames' own (free and open source).", "Fetching lima 2.2.1 (Apache-2.0, https://github.com/lima-vm/lima)...", "  lima: 50%"]
            }
        }
        if state == "tools" {
            // Tailscale isn't here: the one thing setup waits on besides the approval.
            m.report = nil
            m.waitingForTools = true
        }
        if state == "failed" {
            // The log's last line is the finish step's note, not the problem: the card must not show it.
            m.failure = "Invite people from the Studio Manager's Invites page, or ask your coding agent."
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
            if let dir = Env.process["GG_INTRO_FRAMES"] { captureIntroFrames(frame, into: dir); return }
            do {
                try picture(of: frame).write(to: URL(fileURLWithPath: out))
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("snapshot: \(error.localizedDescription)\n".utf8)); exit(1)
            }
        }
    }

    @MainActor private static func picture(of frame: NSView) throws -> Data {
        let bounds = frame.bounds
        guard let rep = frame.bitmapImageRepForCachingDisplay(in: bounds) else { throw CocoaError(.fileWriteUnknown) }
        frame.cacheDisplay(in: bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
        return png
    }

    /// The startup animation as numbered pictures (GG_INTRO_FRAMES=DIR, GG_INTRO_FPS=30 by default, GG_INTRO_TO=seconds,
    /// default the whole run), one per frame of the clock, for packaging/macos/render-intro.sh to make a video of.
    /// The clock is the picture's own: each frame is drawn for its time t, so nothing depends on how fast this Mac is.
    @MainActor private static func captureIntroFrames(_ frame: NSView, into dir: String) {
        let fps = Double(Env.process["GG_INTRO_FPS"] ?? "") ?? 30
        let reduced = Env.process["GG_INTRO_REDUCED"] == "1"
        let to = Double(Env.process["GG_INTRO_TO"] ?? "") ?? ((reduced ? IntroReducedBeats.standard.total : IntroBeats.standard.total) + 0.1)
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let count = Int((to * fps).rounded(.down)) + 1
        var i = 0
        func next() {
            guard i < count else { exit(0) }
            IntroPlayer.shared.show(Double(i) / fps)
            // Let SwiftUI lay the frame out and draw it before it is read.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
                do {
                    try picture(of: frame).write(to: URL(fileURLWithPath: dir).appendingPathComponent(String(format: "f%04d.png", i)))
                } catch {
                    FileHandle.standardError.write(Data("snapshot: \(error.localizedDescription)\n".utf8)); exit(1)
                }
                i += 1
                next()
            }
        }
        next()
    }
}
