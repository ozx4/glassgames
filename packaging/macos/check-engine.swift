// The setup window's engine, checked against a real ggd, with nothing outside a throwaway folder touched:
//
//   packaging/macos/check-engine.sh [GGD]
//
// It installs ggd into the folder (as the Install step does), adds the PATH line twice (it must appear once), reads
// `ggd setup status --json` for a host and a joiner with the answers the window passes, records a step as the run
// step's keys do, and reads a host's line, a PowerShell line and a git config as the window does. The script sets
// HOME-free overrides: GG_GGD, GG_PREFIX, GG_PROFILE, and XDG_CONFIG_HOME for ggd's own state.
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

        print(failures == 0 ? "all passed" : "\(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }
}
