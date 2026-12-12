import AppKit
import SwiftUI

/// GlassGames for the Mac: the setup window the disk image opens. It installs ggd and walks through `ggd setup`, the
/// same steps the install script and the agent command take (src/setup.ts). Opened again later, it shows where
/// setup stands, and opens the studio.
@main
struct GlassGamesApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = SetupModel()

    init() { GG.registerFonts() }

    var body: some Scene {
        Window("GlassGames", id: "setup") {
            SetupView()
                .environment(model)
                .task {
                    if Snapshot.active { Snapshot.seed(model) } else { await model.launch() }
                    await model.arrive()
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentSize)
        .commands { CommandGroup(replacing: .newItem) {} }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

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
/// GG_STEP is welcome, install, side, game, invite, run or done; GG_SIDE host or join; GG_STATE (run) is fresh,
/// busy, waiting or complete; GG_INSTALLED (install) is 1 or older; GG_LOCAL=1 a team without GitHub (a new local
/// workspace); GG_DELAY the seconds to wait before the picture (1.2).
enum Snapshot {
    static var active: Bool { Env.process["GG_SNAPSHOT"] != nil }

    @MainActor static func seed(_ m: SetupModel) {
        let side = Side(rawValue: Env.process["GG_SIDE"] ?? "host") ?? .host
        m.bundledVersion = "ggd 0.1.0"
        m.a.side = side
        m.me = "ada@example.com"
        m.glasswitness = false
        m.tools = [
            Tool(id: "git", name: "Git", need: .required, does: "reads and clones the game's repo", found: true, get: nil),
            Tool(id: "tailscale", name: "Tailscale", need: .required, does: "your team's private network", found: true, get: nil),
            Tool(id: "docker", name: "Docker", need: .host, does: "runs the shared studio", found: false, get: URL(string: "https://www.docker.com/")),
            Tool(id: "gh", name: "GitHub CLI", need: .host, does: "invites your team to the repo", found: true, get: nil),
            Tool(id: "claude", name: "Claude Code", need: .optional, does: "the agent beside the studio", found: true, get: nil),
        ].filter { side == .host || $0.need != .host }
        m.a.repoPath = Env.home.appendingPathComponent("Games/my-game").path
        m.a.github = "example/my-game"
        m.a.people = [Person(login: "jun@example.com", role: "dev"), Person(login: "sam@example.com", role: "viewer")]
        m.a.joinLine = "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo example/my-game --invite https://login.tailscale.com/admin/invite/AbCdEf123"
        m.a.cloneDir = Env.home.appendingPathComponent("Developer").path
        if Env.process["GG_LOCAL"] == "1" {
            // A team without GitHub: the host starts a local workspace, and its line sends co-devs to one of their own.
            m.a.newWorkspace = true
            m.a.repoPath = ""
            m.a.github = ""
            m.a.joinLine = "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --new-workspace --invite https://login.tailscale.com/admin/invite/AbCdEf123"
        }
        let step = SetupModel.Step(rawValue: Env.process["GG_STEP"] ?? "welcome") ?? .welcome
        if step == .install && Env.process["GG_INSTALLED"] == "1" { m.installedVersion = "ggd 0.1.0" }
        if step == .install && Env.process["GG_INSTALLED"] == "older" { m.installedVersion = "ggd 0.0.9" }
        if step == .run || step == .done { m.installedVersion = "ggd 0.1.0"; seedRun(m, side) }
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
        if side == .host {
            steps = [
                s("repo", "Find the game's repo", "done", "~/Games/my-game (GitHub example/my-game)"),
                s("tasks", "Choose where tasks live", "done", "the built-in task list (the default)"),
                s("config", "Write hub.json", fresh ? "needed" : "done", fresh ? "no hub.json yet" : "hub.json is written and valid"),
                s("service", "Install the background service (the bridge)", fresh ? "blocked" : "done", fresh ? "needs hub.json first" : "the bridge service is running"),
                s("people", "Choose who may join", "done", "ada@example.com=owner, jun@example.com=dev, sam@example.com=viewer"),
                s("tailscale-policy", "Add the tailnet policy lines", state == "complete" ? "done" : "needed", state == "complete" ? "the policy has the studio's lines" : "the policy doesn't let your people reach the studio yet", outward: true),
                s("host-up", "Start the shared studio (ggd host up)", fresh ? "needed" : "done", fresh ? "not running" : "glassgames is up on your tailnet"),
                s("github-invites", "Invite each person to the game repo on GitHub", state == "complete" ? "done" : "needed", state == "complete" ? "jun and sam are invited" : "jun@example.com and sam@example.com aren't invited yet", outward: true),
                s("tailscale-share", "Share the studio's machine with each person", state == "complete" ? "done" : "needed", state == "complete" ? "shared" : "send each co-dev an invite link", outward: false),
                s("agent", "Add the GlassGames MCP server to Claude Code", state == "complete" ? "done" : "needed", state == "complete" ? "Claude Code has the glassgames MCP server" : "Claude Code doesn't have the glassgames MCP server", outward: true),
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
        m.report = SetupReport(mode: side.rawValue, complete: state == "complete", steps: steps, urls: state == "waiting" && side == .join ? ["https://login.tailscale.com/admin/invite/AbCdEf123"] : [], next: nil)
        if state == "busy" {
            m.running = "all"
            m.current = side == .host ? "config" : "clone"
            m.showLog = true
            m.log = ["$ ggd setup", "", "== Write hub.json", "Wrote ~/.config/glassgames/hub.json (project my-game, GitHub example/my-game)."]
        }
        if state == "waiting" && side == .host {
            m.showLog = true
            m.log = ["$ ggd setup", "", "== Start the shared studio (ggd host up)", "glassgames is up on your tailnet.", "", "== Add the tailnet policy lines",
                     "Add these lines to your tailnet policy (Access controls), or pass --apply-tailscale-policy:", "  \"grants\": [{ \"src\": [\"autogroup:member\"], \"dst\": [\"tag:glassgames\"], \"ip\": [\"22\"] }]"]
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
