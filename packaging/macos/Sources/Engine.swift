import AppKit
import CryptoKit
import Foundation

// What the app does on the computer. Setup itself is `ggd setup`, the same engine the install script ends in and the
// agent command drives (src/setup.ts): this app is its third front door. It runs it with --yes --json, so the engine
// asks nothing, and every step that reaches outside this Mac runs only when a key here gives it its own flag.

/// `ggd setup --json`'s result (src/setup.ts, report()).
struct SetupReport: Decodable, Equatable {
    struct Step: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        let status: String
        let detail: String
        let command: String?
        let outward: Bool
        /// Setup is complete without it (the coding agent's step): it stays "needed" but never stops setup. Absent from an older ggd.
        var optional: Bool? = nil
        var isOptional: Bool { optional == true }
    }

    let mode: String?
    let complete: Bool
    let steps: [Step]
    let urls: [String]
    let next: String?
    /// The line a host sends a co-dev, once the game is known (absent from an older ggd).
    let joinLine: String?
    /// The game is new and nobody has stood it up yet: the person's agent starts from its brief (AGENTS.md).
    let standUp: Bool?

    init(mode: String?, complete: Bool, steps: [Step], urls: [String], next: String?, joinLine: String? = nil, standUp: Bool? = nil) {
        self.mode = mode; self.complete = complete; self.steps = steps; self.urls = urls; self.next = next; self.joinLine = joinLine; self.standUp = standUp
    }
}

/// What stopped setup, in the words of the step that is holding it: from `ggd setup status --json`'s step (its id, status
/// detail and command), never from a line the log happened to end on.
struct SetupStop: Equatable {
    let stepID: String
    let title: String
    /// The step's own detail, as the card's headline.
    let headline: String
    let command: String?
    /// The step needs the person (a button on the Setting up screen does it): the button's name, else nil.
    let button: String?

    /// The person's own part, by step: the button that does it (RunStep's JoinCard, the step row's menu).
    static func buttonFor(_ id: String) -> String? {
        switch id {
        case "tailscale": "Open Tailscale"
        case "host-reachable": "Accept Invite"
        case "agent": "Add to Claude Code"
        default: nil
        }
    }

    /// The step holding setup back: the first one that is needed, else the first that is blocked; an optional step
    /// (the coding agent's) never, and the finish step only when nothing before it is open (it says "N steps above").
    static func of(_ report: SetupReport?) -> SetupStop? {
        guard let steps = report?.steps, report?.complete != true else { return nil }
        let open = steps.filter { !$0.isOptional && $0.id != "finish" }
        let hold = open.first { $0.status == "needed" } ?? open.first { $0.status == "blocked" } ?? steps.first { $0.id == "finish" && ($0.status == "needed" || $0.status == "blocked") }
        guard let s = hold else { return nil }
        // The finish step needed and nothing above it open: the studio didn't pass its last check.
        let text = s.id == "finish" && s.status == "needed" ? "The studio didn't pass its last check: ggd host status says what is left." : s.detail
        return SetupStop(stepID: s.id, title: s.title, headline: sentence(text), command: s.command, button: buttonFor(s.id))
    }

    /// What the card says: the stopped step's headline when there is one, else the error's own words.
    static func headline(report: SetupReport?, failure: String?) -> String? {
        if let s = of(report) { return s.headline }
        return failure
    }

    private static func sentence(_ t: String) -> String {
        let x = t.trimmingCharacters(in: .whitespacesAndNewlines)
        return x.prefix(1).uppercased() + x.dropFirst()
    }
}

enum Env {
    static let process = ProcessInfo.processInfo.environment
    static let home = FileManager.default.homeDirectoryForCurrentUser

    /// The login shell's PATH: an app opened from the Finder gets only /usr/bin:/bin:/usr/sbin:/sbin, and setup runs
    /// git, gh, tailscale, docker and claude from wherever the person installed them.
    static let loginPath: String = {
        let shell = process["SHELL"].flatMap { $0.isEmpty ? nil : $0 } ?? "/bin/zsh"
        let p = Process()
        p.executableURL = URL(fileURLWithPath: shell)
        p.arguments = ["-l", "-c", "printf %s \"$PATH\""]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        var found = ""
        if (try? p.run()) != nil {
            let deadline = Date().addingTimeInterval(4)
            while p.isRunning && Date() < deadline { usleep(20_000) }
            if p.isRunning { p.terminate() } else { found = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "" }
        }
        let extra = ["/opt/homebrew/bin", "/usr/local/bin", "\(home.path)/.local/bin", "/Applications/Docker.app/Contents/Resources/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        var dirs: [String] = []
        for d in found.split(separator: ":").map(String.init) + extra where !d.isEmpty && !dirs.contains(d) { dirs.append(d) }
        return dirs.joined(separator: ":")
    }()

    static var pathDirs: [String] { loginPath.split(separator: ":").map(String.init) }

    /// The environment every program here runs with: the person's own, with the login PATH and ggd's folder on it.
    static func forChild() -> [String: String] {
        var e = process
        e["PATH"] = ([Installer.binDir.path] + pathDirs.filter { $0 != Installer.binDir.path }).joined(separator: ":")
        e["NO_COLOR"] = "1"
        return e
    }

    /// The program on the login PATH, else in one of `also` (a folder, or the program's own path, such as the
    /// Tailscale app's).
    static func which(_ name: String, also: [String] = []) -> String? {
        let fm = FileManager.default
        for d in pathDirs where fm.isExecutableFile(atPath: "\(d)/\(name)") { return "\(d)/\(name)" }
        for a in also {
            var dir: ObjCBool = false
            if fm.fileExists(atPath: a, isDirectory: &dir), !dir.boolValue, fm.isExecutableFile(atPath: a) { return a }
            if fm.isExecutableFile(atPath: "\(a)/\(name)") { return "\(a)/\(name)" }
        }
        return nil
    }
}

struct RunResult {
    let code: Int32
    let out: String
    let err: String
    /// The run was stopped because it took longer than its `timeout`.
    var timedOut = false
}

enum Runner {
    /// Runs a program to its end, handing each line it prints on stderr to `line` (on the main actor) as it comes. With a
    /// `timeout` a child still running after that many seconds gets SIGTERM, then SIGKILL `grace` seconds later, and the result
    /// says `timedOut`. Only the engine's calls set one; setup's steps can legitimately be long.
    static func run(_ exe: String, _ args: [String], cwd: URL? = nil, line: (@MainActor (String) -> Void)? = nil, env: [String: String] = [:], timeout: TimeInterval? = nil, grace: TimeInterval = 5) async -> RunResult {
        await withCheckedContinuation { (k: CheckedContinuation<RunResult, Never>) in
            let p = Process()
            p.executableURL = URL(fileURLWithPath: exe)
            p.arguments = args
            p.environment = Env.forChild().merging(env) { _, new in new }
            p.currentDirectoryURL = cwd ?? Env.home
            p.standardInput = FileHandle.nullDevice
            let out = Pipe(), err = Pipe()
            p.standardOutput = out
            p.standardError = err
            let group = DispatchGroup()
            var outData = Data(), errData = Data()
            let lock = NSLock()

            group.enter()
            DispatchQueue.global().async {
                let d = out.fileHandleForReading.readDataToEndOfFile()
                lock.lock(); outData = d; lock.unlock()
                group.leave()
            }
            group.enter()
            DispatchQueue.global().async {
                var pending = Data()
                let h = err.fileHandleForReading
                while true {
                    let chunk = h.availableData
                    if chunk.isEmpty { break }
                    lock.lock(); errData.append(chunk); lock.unlock()
                    pending.append(chunk)
                    while let nl = pending.firstIndex(of: 0x0a) {
                        let text = String(decoding: pending[pending.startIndex..<nl], as: UTF8.self)
                        pending.removeSubrange(pending.startIndex...nl)
                        if let line { Task { @MainActor in line(text) } }
                    }
                }
                if !pending.isEmpty, let line {
                    let text = String(decoding: pending, as: UTF8.self)
                    Task { @MainActor in line(text) }
                }
                group.leave()
            }
            do {
                try p.run()
            } catch {
                try? out.fileHandleForWriting.close()
                try? err.fileHandleForWriting.close()
                k.resume(returning: RunResult(code: 127, out: "", err: error.localizedDescription))
                return
            }
            var timedOut = false
            var timer: DispatchWorkItem?
            if let timeout {
                let item = DispatchWorkItem {
                    guard p.isRunning else { return }
                    lock.lock(); timedOut = true; lock.unlock()
                    p.terminate()
                    DispatchQueue.global().asyncAfter(deadline: .now() + grace) { if p.isRunning { kill(p.processIdentifier, SIGKILL) } }
                }
                timer = item
                DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: item)
            }
            DispatchQueue.global().async {
                p.waitUntilExit()
                timer?.cancel()
                lock.lock(); let late = timedOut; lock.unlock()
                // A grandchild that kept the pipes open must not hold a timed-out run for ever.
                if late { _ = group.wait(timeout: .now() + 2) } else { group.wait() }
                lock.lock(); let o = outData, e = errData, t = timedOut; lock.unlock()
                k.resume(returning: RunResult(code: p.terminationStatus, out: String(decoding: o, as: UTF8.self), err: String(decoding: e, as: UTF8.self), timedOut: t))
            }
        }
    }
}

enum EngineError: LocalizedError {
    case failed(String)
    var errorDescription: String? { if case .failed(let s) = self { return s }; return nil }
}

enum Engine {
    static var ggd: String { Installer.installed.path }

    static func version() async -> String? {
        guard FileManager.default.isExecutableFile(atPath: ggd) else { return nil }
        return named(await Runner.run(ggd, ["--version"]))
    }

    /// `ggd --version` prints the number alone: shown as "ggd 0.1.0".
    static func named(_ r: RunResult) -> String? {
        let v = r.out.trimmingCharacters(in: .whitespacesAndNewlines)
        guard r.code == 0, !v.isEmpty else { return nil }
        return v.hasPrefix("ggd") ? v : "ggd \(v)"
    }

    /// `ggd setup status --json` for these answers (status never saves them, and runs nothing).
    static func status(_ answers: [String]) async throws -> SetupReport {
        try decode(await Runner.run(ggd, ["setup", "status", "--json"] + answers))
    }

    /// `ggd setup --yes --json` with these answers and flags: it runs every step that is needed and that it may, and
    /// says the rest.
    static func run(_ args: [String], line: @escaping @MainActor (String) -> Void) async throws -> SetupReport {
        try decode(await Runner.run(ggd, ["setup", "--yes", "--json"] + args, line: line))
    }

    /// The last complete JSON object in the text that decodes as a setup report (the report is the last thing setup prints):
    /// noise before or after it doesn't hide it. A report starts at the beginning of a line, so a stray brace mid-line in noise doesn't swallow it. One pass over the text, braces inside strings don't count, and each
    /// candidate is decoded once, only when its closing brace is found.
    static func lastObject(in text: String) -> String? {
        let chars = Array(text)
        var best: String?
        var starts: [Int] = []
        var inString = false, escaped = false
        for (i, c) in chars.enumerated() {
            if inString {
                if escaped { escaped = false } else if c == "\\" { escaped = true } else if c == "\"" { inString = false }
                continue
            }
            if c == "\"" { if !starts.isEmpty { inString = true } } else if c == "{" { if !starts.isEmpty || i == 0 || chars[i - 1] == "\n" { starts.append(i) } } else if c == "}", let open = starts.popLast() {
                // A top-level object closed: it is the report if it decodes (a nested one inside it is not a candidate).
                if starts.isEmpty {
                    let candidate = String(chars[open...i])
                    if (try? JSONDecoder().decode(SetupReport.self, from: Data(candidate.utf8))) != nil { best = candidate }
                }
            }
        }
        return best
    }

    private static func decode(_ r: RunResult) throws -> SetupReport {
        // The report is the JSON on stdout; a failure before it says why on stderr.
        if let json = lastObject(in: r.out), let rep = try? JSONDecoder().decode(SetupReport.self, from: Data(json.utf8)) { return rep }
        let why = r.err.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.last { !$0.isEmpty } ?? "ggd setup ended with code \(r.code)"
        throw EngineError.failed(why.replacingOccurrences(of: "error: ", with: ""))
    }
}

/// Puts ggd where the install script does (~/.local/bin, packaging/install.sh), never with sudo.
enum Installer {
    static var prefix: URL { Env.process["GG_PREFIX"].map { URL(fileURLWithPath: $0) } ?? Env.home.appendingPathComponent(".local") }
    static var binDir: URL { prefix.appendingPathComponent("bin") }
    static var installed: URL { binDir.appendingPathComponent("ggd") }

    /// The ggd this app carries (Contents/Helpers/ggd, signed on its own); GG_GGD names another for a test.
    static var bundled: URL? {
        if let p = Env.process["GG_GGD"] { return URL(fileURLWithPath: p) }
        let u = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/ggd")
        return FileManager.default.isExecutableFile(atPath: u.path) ? u : nil
    }

    static func bundledVersion() async -> String? {
        guard let b = bundled else { return nil }
        return Engine.named(await Runner.run(b.path, ["--version"]))
    }

    /// Copies ggd in beside the old one and swaps it in, so a running ggd is never half-written.
    static func install() throws {
        guard let src = bundled else { throw EngineError.failed("This copy of GlassGames carries no ggd to install.") }
        let fm = FileManager.default
        try fm.createDirectory(at: binDir, withIntermediateDirectories: true)
        let tmp = binDir.appendingPathComponent(".ggd.installing")
        try? fm.removeItem(at: tmp)
        try fm.copyItem(at: src, to: tmp)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tmp.path)
        _ = try fm.replaceItemAt(installed, withItemAt: tmp)
    }

    /// Where ggd's place links to, when it is a link (a developer's checkout, say): installing replaces the link.
    static var linkTarget: String? { try? FileManager.default.destinationOfSymbolicLink(atPath: installed.path) }

    static var onPath: Bool { Env.pathDirs.contains(binDir.path) }

    /// The file a new terminal reads its PATH from: ~/.zprofile for zsh (the Mac's own), ~/.bash_profile for bash.
    static var profile: URL {
        if let p = Env.process["GG_PROFILE"] { return URL(fileURLWithPath: p) }
        let shell = (Env.process["SHELL"] ?? "/bin/zsh") as NSString
        return Env.home.appendingPathComponent(shell.lastPathComponent == "bash" ? ".bash_profile" : ".zprofile")
    }

    static var profileLine: String {
        let dir = binDir.path.hasPrefix(Env.home.path) ? "$HOME" + binDir.path.dropFirst(Env.home.path.count) : binDir.path
        return "export PATH=\"\(dir):$PATH\""
    }

    /// Adds ggd's folder to the PATH in the profile, once.
    static func addToPath() throws {
        let f = profile
        let old = (try? String(contentsOf: f, encoding: .utf8)) ?? ""
        if old.contains(profileLine) { return }
        let text = old + (old.isEmpty || old.hasSuffix("\n") ? "" : "\n") + "\n# Added by GlassGames: ggd is in this folder.\n\(profileLine)\n"
        try text.write(to: f, atomically: true, encoding: .utf8)
    }
}

/// The programs GlassGames works with, found the way a terminal would find them.
struct Tool: Identifiable, Equatable {
    enum Need: String { case required = "Needed", host = "To host", optional = "Optional" }
    let id: String
    let name: String
    let need: Need
    let does: String
    let found: Bool
    let get: URL?

    /// Claude Code is on this Mac: the host's setup then adds the GlassGames MCP server to it.
    static var claudeInstalled: Bool { Env.which("claude", also: ["\(Env.home.path)/.claude/local"]) != nil }

    static func look(side: Side?) -> [Tool] {
        // Git without asking: /usr/bin/git is a stub that offers to install the developer tools when they aren't there.
        let clt = Runner.sync("/usr/bin/xcode-select", ["-p"]) == 0
        let git = clt || Env.which("git", also: []).map { $0 != "/usr/bin/git" } == true
        let tools: [Tool] = [
            Tool(id: "git", name: "Git", need: .required, does: "reads and clones the game's repo", found: git, get: nil),
            Tool(id: "tailscale", name: "Tailscale", need: .required, does: "your team's private network", found: Env.which("tailscale", also: ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) != nil, get: URL(string: "https://tailscale.com/download/mac")),
            Tool(id: "claude", name: "Claude Code", need: .optional, does: "the agent beside the studio", found: claudeInstalled, get: URL(string: "https://claude.com/product/claude-code")),
        ]
        return side == .join ? tools.filter { $0.need != .host } : tools
    }
}

extension Runner {
    /// A quick check that must not hang the window: the exit code, or -1 after two seconds.
    static func sync(_ exe: String, _ args: [String]) -> Int32 {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return -1 }
        let deadline = Date().addingTimeInterval(2)
        while p.isRunning && Date() < deadline { usleep(10_000) }
        if p.isRunning { p.terminate(); return -1 }
        return p.terminationStatus
    }
}

enum Side: String, Codable { case host, join }

/// The line a host sends (src/host_core.ts, joinLines): `curl … | sh -s -- --join HOST [--repo O/N] [--invite URL]`,
/// or the PowerShell one with the same flags. Read for its flags; nothing in it is run.
struct JoinLine: Equatable {
    var host = ""
    var repo = ""
    var invite = ""
    /// The host has no GitHub repo (its line says --new-workspace, or names no repo): the joiner starts a local workspace.
    var newWorkspace = false

    static let invitePrefix = "https://login.tailscale.com/admin/invite/"

    static func parse(_ text: String) -> JoinLine? {
        let words = text.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }).map { String($0).trimmingCharacters(in: CharacterSet(charactersIn: "'\"")) }
        var j = JoinLine()
        var i = 0
        while i < words.count {
            let w = words[i], v = i + 1 < words.count ? words[i + 1] : ""
            switch w {
            case "--join": j.host = v.lowercased(); i += 1
            case "--repo": j.repo = v; i += 1
            case "--invite": j.invite = v; i += 1
            case "--new-workspace": j.newWorkspace = true
            default: break
            }
            i += 1
        }
        if j.host.isEmpty, words.count == 1, words[0].range(of: "^[a-z0-9][a-z0-9-]{0,62}$", options: .regularExpression) != nil { j.host = words[0] }
        if j.repo.isEmpty { j.newWorkspace = true }
        return j.host.isEmpty ? nil : j
    }

    /// The game is shared through the studio (a host without GitHub): `--repo studio:NAME`, cloned into ~/GlassGames/NAME.
    var fromStudio: String? {
        guard repo.hasPrefix("studio:") else { return nil }
        let name = String(repo.dropFirst("studio:".count))
        return name.range(of: "^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$", options: .regularExpression) != nil && !name.hasSuffix(".git") ? name : nil
    }

    var inviteOK: Bool { invite.isEmpty || invite.hasPrefix(JoinLine.invitePrefix) }
    var repoOK: Bool { repo.range(of: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", options: .regularExpression) != nil }
}

/// An invite code as a person typed it (src/host_join.ts, parseCode): any case, dashes or spaces anywhere, O for 0 and I or
/// L for 1. The code is all a joiner needs: ggd opens it into the studio, the repo and the share link.
enum InviteCode {
    static let alphabet = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    /// The code as XXXX-XXXX-XXXX-XXXX, or nil when the text isn't one.
    static func parse(_ text: String) -> String? {
        let c = text.uppercased().filter { !$0.isWhitespace && $0 != "-" }
            .replacingOccurrences(of: "O", with: "0").replacingOccurrences(of: "I", with: "1").replacingOccurrences(of: "L", with: "1")
        guard c.count == 16, c.allSatisfy({ alphabet.contains($0) }) else { return nil }
        let chars = Array(c)
        return stride(from: 0, to: 16, by: 4).map { String(chars[$0..<$0 + 4]) }.joined(separator: "-")
    }
}

/// What a code says (`ggd join CODE --peek --json`): never its join token or share link, which stay with ggd.
struct InvitePeek: Codable, Equatable {
    var code: String
    var studio: String
    var tailnet: String?
    var repo: String?
    var game: String?
    var role: String
    var share: Bool
    var expires: Double?

    /// The game is shared through the studio (a host without GitHub): cloned into ~/GlassGames/NAME.
    var fromStudio: String? { repo.flatMap { JoinLine(host: studio, repo: $0).fromStudio } }
    var isGitHub: Bool { repo.map(GameName.isRepo) == true }
    /// No repo: the joiner starts a local workspace of their own.
    var newWorkspace: Bool { repo == nil }

    /// ggd's answer: {"ok":true,"invite":{…}} or {"ok":false,"error":"…"}; the last stdout line starting with {.
    static func read(_ r: RunResult) -> Result<InvitePeek, PeekError> {
        let line = r.out.split(separator: "\n").last { $0.hasPrefix("{") }.map(String.init) ?? ""
        struct Answer: Decodable { let ok: Bool; let invite: InvitePeek?; let error: String? }
        if let a = try? JSONDecoder().decode(Answer.self, from: Data(line.utf8)) {
            if a.ok, let p = a.invite { return .success(p) }
            return .failure(PeekError(text: a.error ?? "ggd couldn't read that code."))
        }
        let why = r.err.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.last { !$0.isEmpty }
        return .failure(PeekError(text: (why ?? "ggd couldn't read that code.").replacingOccurrences(of: "error: ", with: "")))
    }

    /// Asked of the ggd this app carries (the Invite step comes before setup installs it, and an older ggd has no --peek).
    static func look(_ code: String) async -> Result<InvitePeek, PeekError> {
        read(await Runner.run(Installer.bundled?.path ?? Engine.ggd, ["join", code, "--peek", "--json"], timeout: 60))
    }
}

struct PeekError: Error, Equatable { let text: String }

/// The game's GitHub repo, from its checkout's own config (no git needed to read it).
enum Checkout {
    static func isGit(_ dir: URL) -> Bool { FileManager.default.fileExists(atPath: dir.appendingPathComponent(".git").path) }

    static func github(_ dir: URL) -> String? {
        guard let cfg = try? String(contentsOf: dir.appendingPathComponent(".git/config"), encoding: .utf8) else { return nil }
        var inOrigin = false
        for raw in cfg.split(separator: "\n") {
            let l = raw.trimmingCharacters(in: .whitespaces)
            if l.hasPrefix("[") { inOrigin = l == "[remote \"origin\"]"; continue }
            guard inOrigin, l.hasPrefix("url") , let eq = l.firstIndex(of: "=") else { continue }
            let url = l[l.index(after: eq)...].trimmingCharacters(in: .whitespaces)
            for pre in ["https://github.com/", "git@github.com:", "ssh://git@github.com/"] where url.hasPrefix(pre) {
                var rest = String(url.dropFirst(pre.count))
                if rest.hasSuffix(".git") { rest.removeLast(4) }
                if rest.hasSuffix("/") { rest.removeLast() }
                return rest.split(separator: "/").count == 2 ? rest : nil
            }
        }
        return nil
    }
}

/// Opens a command in a new Terminal window: a .command file, which Terminal runs when it is opened.
enum TerminalWindow {
    static func open(_ argv: [String], title: String) {
        let dir = Env.home.appendingPathComponent("Library/Caches/dev.glassgames.setup")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("\(title).command")
        let quoted = argv.map { $0.range(of: "^[A-Za-z0-9_@%+=:,./-]+$", options: .regularExpression) != nil ? $0 : "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        let script = "#!/bin/zsh -l\nexport PATH=\"\(Installer.binDir.path):$PATH\"\nclear\nexec \(quoted.joined(separator: " "))\n"
        try? script.write(to: file, atomically: true, encoding: .utf8)
        try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path)
        NSWorkspace.shared.open(file)
    }
}

/// A game's folder name from what a person typed (src/setup.ts, gameFolderName): letters, digits, dots, dashes and
/// underscores; "" when nothing is left. The game lands in ~/GlassGames/<this>.
enum GameName {
    static func folder(_ typed: String) -> String {
        var t = typed.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "[^A-Za-z0-9_.-]+", with: "-", options: .regularExpression)
        t = t.replacingOccurrences(of: "^[.-]+|[.-]+$", with: "", options: .regularExpression)
        return String(t.prefix(60))
    }

    static func isRepo(_ s: String) -> Bool {
        s.range(of: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", options: .regularExpression) != nil
    }
}

/// What setup prints on stderr that the window acts on.
enum SetupLines {
    static let tailnetPrefix = "Sign the studio's machine in to your tailnet: "

    /// The studio's Tailscale sign-in link, from the line setup prints for it (only Tailscale's own login address).
    static func signInURL(_ line: String) -> String? {
        guard let r = line.range(of: tailnetPrefix) else { return nil }
        let u = line[r.upperBound...].trimmingCharacters(in: .whitespaces)
        return loginURL(u)
    }

    /// A link that may be opened as Tailscale's sign-in: https on login.tailscale.com, one word (the studio's move gives
    /// the same kind of link).
    static func loginURL(_ u: String) -> String? {
        guard u.hasPrefix("https://login.tailscale.com/"), !u.contains(" "), URL(string: u) != nil else { return nil }
        return u
    }

    /// What the studio's engine is doing, from the lines `ggd host up` prints while it sets the engine up: the programs
    /// fetched once (with their percent), the VM started (the first start fetches a Linux image), the studio's image
    /// built. Nil for any other line. The engine is GlassGames' own and automatic: nothing here asks the person for anything.
    static func enginePhase(_ line: String) -> String? {
        let t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("Setting up the studio's engine") { return "Setting up the studio's engine (once)" }
        if t.hasPrefix("Fetching "), let name = t.dropFirst("Fetching ".count).split(separator: " ").first { return "Downloading \(name) for the studio's engine" }
        if let r = t.range(of: #"^[a-z]+: [0-9]+%$"#, options: .regularExpression) {
            let parts = t[r].split(separator: ":")
            return "Downloading \(parts[0]) for the studio's engine (\(parts[1].trimmingCharacters(in: .whitespaces)))"
        }
        if t.hasPrefix("Starting the studio's engine (the first start") { return "Starting the studio's engine for the first time (a few minutes)" }
        if t.hasPrefix("Starting the studio's engine") { return "Starting the studio's engine" }
        if t.hasPrefix("Building the studio's image") { return "Building the studio's image (the first time takes a few minutes)" }
        return nil
    }

    /// The check value setup prints once it has asked the host to let this person in ("your check is 7F3A").
    static func check(_ line: String) -> String? {
        guard let r = line.range(of: #"your check is ([0-9A-Z]{4})\."#, options: .regularExpression) else { return nil }
        return String(line[r].dropFirst("your check is ".count).dropLast())
    }

    /// The line to send a co-dev, from the one setup prints after "Send each co-dev this line".
    static func joinLine(_ line: String) -> String? {
        let t = line.trimmingCharacters(in: .whitespaces)
        return t.hasPrefix("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join ") ? t : nil
    }

    /// The studio's machine name when setup runs it without a --hostname (src/host_core.ts, DEFAULT_HOSTNAME).
    static let defaultHost = "glassgames"

    static func buildJoinLine(repo: String) -> String {
        "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join \(defaultHost) --repo \(repo)"
    }
}

struct GHRepo: Decodable, Identifiable, Equatable {
    let nameWithOwner: String
    let isPrivate: Bool
    let description: String?
    /// ISO 8601: when it was last pushed to (gh's own order for "newest activity").
    var pushedAt: String? = nil
    var id: String { nameWithOwner }
}

/// What `ggd deps` puts in place for the person (the GitHub CLI, Apple's developer tools, Tailscale): the app asks ggd, which
/// downloads, verifies and installs, so the Mac and the command line share one code path (src/deps.ts). The app's own button
/// press is the yes (`--yes`).
enum Deps {
    struct Result: Equatable {
        var ok = false
        /// Started, and finishing in the person's hands (Apple's dialog or Installer).
        var pending = false
        var message = ""
        var path: String?
    }

    static func install(_ id: String) async -> Result {
        guard FileManager.default.isExecutableFile(atPath: Engine.ggd) else { return Result(message: "ggd isn't installed yet") }
        return parse(await Runner.run(Engine.ggd, ["deps", "install", id, "--yes", "--json"]))
    }

    /// The JSON line `ggd deps install --json` prints; anything else is a failure with ggd's own words.
    static func parse(_ r: RunResult) -> Result {
        let lines = r.out.split(separator: "\n").map(String.init)
        guard let last = lines.last(where: { $0.hasPrefix("{") }), let j = try? JSONSerialization.jsonObject(with: Data(last.utf8)) as? [String: Any] else {
            let why = r.err.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.last { !$0.isEmpty } ?? "ggd ended with code \(r.code)"
            return Result(message: why)
        }
        return Result(ok: j["ok"] as? Bool ?? false, pending: j["pending"] as? Bool ?? false, message: j["message"] as? String ?? "", path: j["path"] as? String)
    }
}

/// The GitHub CLI, run like every program here: arguments as an array, never a shell string.
enum GitHubCLI {
    /// The person's own gh, else the pinned one ggd fetched into GlassGames' tools folder (`ggd deps install gh`).
    nonisolated(unsafe) static var managed: String?
    static var path: String? { Env.which("gh") ?? managed }

    static func signedIn() async -> Bool {
        guard let g = path else { return false }
        return await Runner.run(g, ["auth", "status"]).code == 0
    }

    /// The person's repos, and each organization's they are in, newest activity first.
    static func repos(orgs: [String] = []) async -> [GHRepo] {
        guard let g = path else { return [] }
        let fields = "nameWithOwner,isPrivate,description,pushedAt"
        var lists: [[GHRepo]] = []
        for owner in [nil] + orgs.map({ Optional($0) }) {
            let r = await Runner.run(g, ["repo", "list"] + (owner.map { [$0] } ?? []) + ["--limit", owner == nil ? "200" : "100", "--json", fields])
            if r.code == 0, let list = try? JSONDecoder().decode([GHRepo].self, from: Data(r.out.utf8)) { lists.append(list) }
        }
        return merge(lists)
    }

    /// Several lists as one: none twice (by name, without case), the most recently pushed first, those never pushed last.
    static func merge(_ lists: [[GHRepo]]) -> [GHRepo] {
        var seen = Set<String>()
        let all = lists.flatMap { $0 }.filter { seen.insert($0.nameWithOwner.lowercased()).inserted }
        return all.enumerated().sorted { a, b in
            let (x, y) = (a.element.pushedAt ?? "", b.element.pushedAt ?? "")
            return x != y ? x > y : a.offset < b.offset
        }.map(\.element)
    }

    /// Where a new repo can go: the person's own account first, then their organizations.
    static func owners() async -> [String] {
        guard let g = path else { return [] }
        let me = await Runner.run(g, ["api", "user", "--jq", ".login"])
        let orgs = await Runner.run(g, ["api", "user/orgs", "--jq", ".[].login"])
        return owners(me: me.code == 0 ? me.out : "", orgs: orgs.code == 0 ? orgs.out : "")
    }

    /// The owners from gh's lines: each a GitHub name, the person's own first, none twice.
    static func owners(me: String, orgs: String) -> [String] {
        var seen = Set<String>()
        return (me.split(separator: "\n") + orgs.split(separator: "\n"))
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { $0.range(of: "^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$", options: .regularExpression) != nil && seen.insert($0.lowercased()).inserted }
    }

    /// `gh auth login --web`: it waits for Enter before it opens the browser, so Enter is written to its stdin.
    /// The one-time code it prints goes to `onCode`.
    final class Login: @unchecked Sendable {
        private let lock = NSLock()
        private var process: Process?

        var running: Bool { lock.lock(); defer { lock.unlock() }; return process?.isRunning ?? false }

        static func code(in text: String) -> String? {
            guard let r = text.range(of: "one-time code: *[A-Z0-9]{4}-[A-Z0-9]{4}", options: .regularExpression) else { return nil }
            return text[r].components(separatedBy: " ").last
        }

        func start(_ gh: String, onCode: @escaping @MainActor (String) -> Void) {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: gh)
            p.arguments = ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"]
            p.environment = Env.forChild()
            p.currentDirectoryURL = Env.home
            let inp = Pipe(), out = Pipe(), err = Pipe()
            p.standardInput = inp
            p.standardOutput = out
            p.standardError = err
            for pipe in [out, err] {
                final class Seen: @unchecked Sendable { var text = ""; var sent = false }
                let seen = Seen()
                pipe.fileHandleForReading.readabilityHandler = { h in
                    let d = h.availableData
                    if d.isEmpty { h.readabilityHandler = nil; return }
                    seen.text += String(decoding: d, as: UTF8.self)
                    if !seen.sent, let c = Login.code(in: seen.text) {
                        seen.sent = true
                        Task { @MainActor in onCode(c) }
                    }
                }
            }
            guard (try? p.run()) != nil else { return }
            lock.lock(); process = p; lock.unlock()
            try? inp.fileHandleForWriting.write(contentsOf: Data("\n".utf8))
        }

        func stop() {
            lock.lock(); let p = process; process = nil; lock.unlock()
            if let p, p.isRunning { p.terminate() }
        }
    }
}

// MARK: - Managing the studio (ggd host invite|requests|approve|deny|people, ggd settings)

/// What `ggd ... --json` returns for the Manage window. Every call exits 0 with an object, or nonzero with
/// `{"error":"message"}` on stdout.
enum Manage {
    struct Invite: Decodable, Equatable, Identifiable {
        let id: String
        /// Only the call that makes an invite returns its code (and the line to send); the list never does.
        let code: String?
        let line: String?
        /// The line for the joiner's coding agent (only with a new code).
        let prompt: String?
        let role: String
        let created: Double?
        let expires: Double
        let used: Bool?
        /// The GitHub repo invite that went with a new code (only when the host named the person's GitHub user).
        var github: GitHubAccess.Sent? = nil
        /// Why the GitHub invite didn't go, when it was asked for.
        var githubNote: String? = nil
    }

    /// The GitHub half of letting a person in: a collaborator invite to the game's repo, with the permission the role earns
    /// (push for a dev, pull for a viewer). Only ever sent when the host typed the person's GitHub username and confirmed
    /// (src/github_invite.ts has the same rules; ggd does the sending).
    enum GitHubAccess {
        struct Sent: Decodable, Equatable { let user: String; let repo: String; let permission: String }

        /// GitHub's own rule for a username (src/github_invite.ts, GH_USER): letters, digits and single dashes, 1 to 39, none leading, trailing or doubled.
        static func validUser(_ u: String) -> Bool { u.range(of: "^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$", options: .regularExpression) != nil }

        /// The flags that send it: the user and the game whose repo the confirmation named, so ggd invites to that repo and no other.
        static func flags(user: String?, game: String?) -> [String] {
            guard let user else { return [] }
            return ["--github", user] + (game.flatMap { $0.isEmpty ? nil : ["--game", $0] } ?? [])
        }

        static func permission(_ role: String) -> String { role == "viewer" ? "pull" : "push" }

        /// What the confirmation says before anything is sent to GitHub.
        static func confirmation(user: String, repo: String, role: String) -> String {
            "Invite \(user) to \(repo) on GitHub with \(permission(role)) access? GitHub emails them, and they accept it there."
        }

        /// What was sent, or why not, in a sentence, from an invite or approval answer's `github` and `githubNote`.
        static func note(sent: Sent?, note: String?) -> String? {
            if let s = sent { return "Invited \(s.user) to \(s.repo) on GitHub (\(s.permission)). GitHub emails them." }
            return note
        }
    }

    struct Request: Decodable, Equatable, Identifiable {
        let id: String
        /// "person" or "machine".
        let kind: String
        let login: String?
        let name: String?
        let machine: String?
        let tags: [String]?
        let os: String?
        let role: String?
        /// Four characters the joiner also sees: to confirm with them that the request is theirs.
        let check: String?
        let at: Double

        var isMachine: Bool { kind == "machine" }
        /// Who is asking: a person's login, else a machine's name.
        var who: String { login ?? machine ?? name ?? id }
    }

    struct People: Decodable, Equatable {
        /// login to role.
        let people: [String: String]
        /// tag to the login it is claimed for (a person's own tagged machines).
        let devices: [String: String]
        /// Machines let in by themselves, by node ID: their people key is "machine:NAME".

        init(people: [String: String], devices: [String: String] = [:]) { self.people = people; self.devices = devices }
        init(from d: Decoder) throws {
            let c = try d.container(keyedBy: Key.self)
            people = try c.decode([String: String].self, forKey: .people)
            devices = try c.decodeIfPresent([String: String].self, forKey: .devices) ?? [:]
        }
        private enum Key: String, CodingKey { case people, devices }
    }

    struct Settings: Decodable, Equatable {
        var layout: String?
        /// "half" (beside you) or "full" (its own window).
        var window: String?
        /// claude, codex, gemini, opencode, antigravity, hermes, or "none" (a shell); absent until chosen.
        var agent: String?
        var bypass: Bool?
        var ownWindows: Bool?
    }

    /// One of the studio's games, as `ggd games list --json` has it.
    struct Game: Decodable, Equatable, Identifiable {
        let id: String
        var name: String
        let repo: String?
        let github: String?
        /// No GitHub: a folder on this Mac.
        let local: Bool
        /// ISO 8601: the game's newest commit.
        let lastActivity: String?
        let lastOpened: String?
        /// The game the studio opens on without being told.
        let current: Bool
        /// A PNG ggd drew (the hero resource, or the placeholder), and which it is: hero, scene, animation or placeholder.
        var thumbnail: String?
        var thumbnailKind: String?
        var hero: String?
        var settings: GameSettings

        /// "owner/name" for a GitHub game, else the folder's own name, else nothing.
        var where_: String { github ?? repo.map { ($0 as NSString).lastPathComponent } ?? "no folder yet" }
        /// Up to two letters for a thumbnail the app has to draw itself (the ggd's one isn't there yet).
        var initials: String { Manage.initials(name) }
    }

    /// Your own settings for a game; anything not set follows the workspace's settings.
    struct GameSettings: Decodable, Equatable {
        var layout: String?
        var window: String?
        var tab: String?
        var theme: String?
        var agent: String?
        var bypass: Bool?
        var `default`: Bool?
        var hero: String?
        var ownWindows: Bool?
    }

    /// What a settings sheet offers, from `ggd games settings GAME --json`.
    struct GameOptions: Decodable, Equatable {
        struct Choice: Decodable, Equatable, Identifiable { let id: String; let label: String }
        struct Theme: Decodable, Equatable, Identifiable { let id: String; let label: String; let blurb: String; let swatch: [String] }
        struct Agent: Decodable, Equatable, Identifiable { let id: String; let label: String; let installed: Bool }
        let layouts: [String]
        let windows: [String]
        let tabs: [Choice]
        let themes: [Theme]
        let agents: [Agent]
    }

    /// One asset of a game's art, with a small picture, for choosing the hero.
    struct AssetThumb: Decodable, Equatable, Identifiable {
        let key: String
        /// "scene" or "animation".
        let kind: String
        let name: String
        let path: String
        var id: String { key }
    }

    /// The letters on a game's placeholder: the first of its first two words, else its first two letters.
    static func initials(_ name: String) -> String {
        let words = name.uppercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
        if words.count >= 2 { return String(words[0].prefix(1) + words[1].prefix(1)) }
        return String((words.first ?? "GG").prefix(2))
    }

    /// An ISO 8601 time from ggd ("2026-12-14T09:30:00.000Z").
    static func date(_ iso: String?) -> Date? {
        guard let iso else { return nil }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: iso) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: iso)
    }

    /// "Last activity 2 days ago", or what to say when the game has none.
    static func activity(_ g: Game, now: Date = Date()) -> String {
        guard let d = date(g.lastActivity) else { return g.repo == nil ? "No folder on this Mac yet" : "No activity yet" }
        return "Last activity \(when(d.timeIntervalSince1970, now: now))"
    }

    // MARK: Status lines

    struct Line: Equatable { let text: String; let warn: Bool }

    /// `ggd host status --json` as sentences a person reads: what is running, what isn't, and what to do. The keys this
    /// app knows come first, in order; any other key follows as "Name: value".
    static func statusLines(_ o: [String: Any], now: Date = Date()) -> [Line] {
        var out: [Line] = []
        func add(_ t: String, warn: Bool = false) { out.append(Line(text: plain(t), warn: warn)) }
        if let ok = o["ok"] as? Bool { add(ok ? "The studio is running." : "The studio isn't ready.", warn: !ok) }
        if let todo = o["todo"] as? String, !todo.isEmpty { add("To do: \(todo)", warn: true) }
        if let s = o["service"] as? [String: Any] {
            let running = (s["running"] as? Bool) == true, answering = (s["answering"] as? Bool) == true
            let at = (s["address"] as? String).map { " on \($0)" } ?? ""
            if running && answering { add("The background service is running and answering\(at).") }
            else if running { add("The background service is running, but nothing answers\(at).", warn: true) }
            else { add("The background service isn't running (\((s["loaded"] as? String) ?? "not loaded")).", warn: true) }
        }
        let dockerUp = ((o["docker"] as? [String: Any])?["reachable"] as? Bool) != false
        if o["docker"] is [String: Any] { add(dockerUp ? "Docker is running." : "Docker isn't reachable. Open Docker Desktop.", warn: !dockerUp) }
        if let c = o["container"] as? [String: Any] {
            let state = (c["state"] as? String) ?? "unknown"
            let stale = (c["stale"] as? Bool) == true
            let version = (c["version"] as? String).map { " (version \($0))" } ?? ""
            switch state {
            case "running": add("The studio container is running\(version)\(stale ? " and out of date" : "").", warn: stale)
            case "stopped": add("The studio container is stopped.", warn: true)
            case "missing": add(dockerUp ? "The studio container hasn't been made yet." : "The studio container can't be checked while Docker is off.", warn: true)
            default: add("The studio container is \(state).", warn: true)
            }
        }
        if let t = o["tailscale"] as? [String: Any] {
            let online = (t["online"] as? Bool) == true
            let host = (t["dnsName"] as? String).map { " as \($0)" } ?? ""
            if online { add("Tailscale is online\(host).") }
            else if (t["loginNeeded"] as? Bool) == true { add("Tailscale needs you to sign in.", warn: true) }
            else { add("Tailscale is offline.", warn: true) }
        } else if o.keys.contains("tailscale") {
            // Null: the studio container isn't running, so there is nothing to ask yet (its own line says so).
            add(((o["container"] as? [String: Any])?["state"] as? String) == "running" ? "Tailscale isn't answering yet." : "Tailscale can't be checked until the studio is running.", warn: ((o["container"] as? [String: Any])?["state"] as? String) == "running")
        }
        if let m = o["mirror"] as? [String: Any] {
            // at is in milliseconds. A game without GitHub is named "NAME (local)".
            let what = (m["github"] as? String) ?? "your game"
            let local = what.hasSuffix(" (local)")
            let from = local ? "the folder \(what.dropLast(" (local)".count))" : what
            if let at = (m["at"] as? NSNumber)?.doubleValue { add("Synced from \(from) \(when(at / 1000, now: now)).") }
            else { add("Synced from \(from).") }
        } else if o.keys.contains("mirror") {
            add("The game hasn't been synced into the studio yet.", warn: true)
        }
        if let p = o["people"] { add(peopleLine(p)) }
        if let sup = o["supervisor"] as? Bool { add(sup ? "It starts again by itself if it stops." : "It won't start again by itself: run ggd host up.", warn: !sup) }
        let known: Set<String> = ["ok", "todo", "service", "docker", "container", "tailscale", "mirror", "people", "supervisor"]
        for k in o.keys.sorted() where !known.contains(k) {
            guard let v = o[k], !(v is NSNull) else { continue }
            add("\(k.prefix(1).uppercased() + k.dropFirst()): \(describe(v))")
        }
        return out
    }

    private static func peopleLine(_ p: Any) -> String {
        switch p {
        case let n as NSNumber where CFGetTypeID(n) != CFBooleanGetTypeID():
            return n.intValue == 0 ? "Nobody may join yet." : "\(n) \(n.intValue == 1 ? "person" : "people") may join."
        case let d as [String: Any]:
            return d.isEmpty ? "Nobody may join yet." : "Who may join: " + d.keys.sorted().map { "\($0) (\(describe(d[$0]!)))" }.joined(separator: ", ")
        default: return "Who may join: \(describe(p))"
        }
    }

    private static func describe(_ v: Any) -> String {
        switch v {
        case let n as NSNumber where CFGetTypeID(n) == CFBooleanGetTypeID(): return n.boolValue ? "yes" : "no"
        case let n as NSNumber: return "\(n)"
        case let s as String: return s
        case let a as [Any]: return a.isEmpty ? "nobody" : a.map { describe($0) }.joined(separator: ", ")
        case let d as [String: Any]: return d.isEmpty ? "none" : d.keys.sorted().map { "\($0) \(describe(d[$0]!))" }.joined(separator: ", ")
        default: return "\(v)"
        }
    }

    /// Runs `ggd ARGS --json` and returns its object, or throws the command's own message (kept plain, with anything
    /// that looks like a token removed).
    static func call(_ args: [String]) async throws -> [String: Any] {
        let r = await Runner.run(Engine.ggd, args + ["--json"])
        return try object(r)
    }

    static func object(_ r: RunResult) throws -> [String: Any] {
        // Progress lines before the JSON (older ggd) don't matter: the last line that begins with { is the answer.
        let parsed = GgdReply.object(r.out)
        if r.code != 0 {
            if let e = parsed?["error"] as? String, !e.isEmpty { throw EngineError.failed(plain(e)) }
            let line = r.err.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
            throw EngineError.failed(plain(line ?? "ggd stopped with code \(r.code)"))
        }
        guard let parsed else { throw EngineError.failed("ggd gave an answer this app can't read") }
        return parsed
    }

    static func decode<T: Decodable>(_ type: T.Type, _ object: [String: Any], key: String? = nil) throws -> T {
        let value: Any = key.flatMap { object[$0] } ?? object
        guard JSONSerialization.isValidJSONObject(value) else { throw EngineError.failed("ggd gave an answer this app can't read") }
        do { return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: value)) }
        catch { throw EngineError.failed("ggd gave an answer this app can't read") }
    }

    /// One short plain line: no control characters, anything that looks like a token replaced, cut at 160 characters.
    static func plain(_ s: String) -> String {
        var t = s.unicodeScalars.map { $0.value < 32 || $0.value == 127 ? " " : String($0) }.joined()
        t = t.trimmingCharacters(in: .whitespaces)
        t = redact(t)
        if t.count > 160 { t = String(t.prefix(157)) + "…" }
        return t
    }

    /// Replaces what looks like a secret: a known key prefix, a bearer value, or a long run of key characters.
    static func redact(_ s: String) -> String {
        let patterns = [
            #"(?i)bearer\s+\S+"#,
            #"\b(?:tskey|ghp|gho|ghs|ghu|ghr|github_pat|sk|xox[a-z])[-_][A-Za-z0-9_-]{8,}"#,
            #"\b[A-Fa-f0-9]{32,}\b"#,
            #"[A-Za-z0-9_\-+/=]{28,}"#,
            #"(?i)(token|secret|password|key)\s*[=:]\s*\S+"#,
        ]
        var t = s
        for p in patterns {
            guard let re = try? NSRegularExpression(pattern: p) else { continue }
            t = re.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: "[hidden]")
        }
        return t
    }

    /// A time as a person says it: "in 23 hours", "2 minutes ago".
    static func when(_ unix: Double, now: Date = Date()) -> String {
        let secs = Int(unix - now.timeIntervalSince1970)
        let n = abs(secs)
        let (v, unit): (Int, String) = n < 5400 ? (max(1, (n + 30) / 60), "minute") : n < 129_600 ? ((n + 1800) / 3600, "hour") : ((n + 43_200) / 86_400, "day")
        let span = "\(v) \(unit)\(v == 1 ? "" : "s")"
        if n < 45 { return secs >= 0 ? "in a moment" : "just now" }
        return secs >= 0 ? "in \(span)" : "\(span) ago"
    }
}

// MARK: - The Game Engine license

/// The Game Engine upgrade's license: `gge1.` + base64url(JSON payload) + `.` + base64url(Ed25519 signature over the
/// ASCII text `gge1.` + base64url(payload)). The store signs it; this app only checks it, with a public key it carries.
/// Nothing the store says at run time decides whether a license is good.
enum EngineLicense {
    /// The production store, and the public key (base64url of the raw 32 bytes) its licenses are signed against.
    /// The key is empty until the store's signing key exists; GG_LICENSE_PUBKEY stands in for it in development.
    static let productionStore = "https://glassgames.dev"
    static let productionKey = ""
    /// The store and site this build talks to, baked in by build-app.sh (its defaults are the production ones; a test build
    /// names the local ones). Empty only in a plain dev build (swiftc, Xcode), which may use GG_STORE_URL and GG_SITE_URL.
    static let bakedStore = ""
    static let bakedSite = ""
    static let devStore = "http://127.0.0.1:8795"
    /// The site that hosts the checkout page (the same host as the store in production).
    static let productionSite = "https://glassgames.dev"
    static let devSite = "http://127.0.0.1:4334"
    static let prefix = "gge1."
    static let scheme = "glassgames", hosts = ["engine", "membership"], path = "/unlock"

    struct Payload: Codable, Equatable {
        var v: Int
        var product: String
        var sku: String
        var purchase: String
        var iat: Int
        var date: Date { Date(timeIntervalSince1970: TimeInterval(iat)) }
    }

    enum Failure: Error, Equatable {
        /// This build carries no public key, so no license can be checked.
        case noKey
        case invalid
        var message: String {
            switch self {
            case .noKey: "This app isn't set up to check licenses yet."
            case .invalid: "That license doesn't check out."
            }
        }
    }

    // MARK: base64url without padding

    static func b64url(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /// Strict: only the base64url alphabet, no padding.
    static func unb64url(_ s: String) -> Data? {
        guard !s.isEmpty, s.utf8.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5a) || ($0 >= 0x61 && $0 <= 0x7a) || $0 == 0x2d || $0 == 0x5f }) else { return nil }
        var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        t += String(repeating: "=", count: (4 - t.count % 4) % 4)
        return Data(base64Encoded: t)
    }

    // MARK: Keys and the store

    /// The URL to use: the baked one when the build has one (the environment can't change it); only a build with nothing
    /// baked takes the environment's, else the development default. A URL must be https, or http on this Mac.
    static func resolve(baked: String, env: String?, fallback: String) -> URL {
        if !baked.isEmpty, let u = origin(baked) { return u }
        if baked.isEmpty, let e = env, !e.isEmpty, let u = origin(e) { return u }
        return URL(string: fallback)!
    }

    /// An http(s) origin with no userinfo, path, query or fragment; plain http only for this Mac.
    static func origin(_ s: String) -> URL? {
        guard let u = URL(string: s), let c = URLComponents(url: u, resolvingAgainstBaseURL: false), let scheme = c.scheme, let host = c.host, !host.isEmpty,
              c.user == nil, c.password == nil, c.query == nil, c.fragment == nil, c.path.isEmpty || c.path == "/" else { return nil }
        if scheme == "https" { return u }
        return scheme == "http" && ["127.0.0.1", "localhost"].contains(host) ? u : nil
    }

    static var storeURL: URL { resolve(baked: bakedStore, env: Env.process["GG_STORE_URL"], fallback: devStore) }

    /// The site origin: the checkout page's, and the only origin whose messages are accepted.
    static var siteURL: URL { resolve(baked: bakedSite, env: Env.process["GG_SITE_URL"], fallback: devSite) }

    /// The key text in use: the development override, else the one built in.
    static var keyText: String {
        // A build with the store's real key trusts only that key: the environment can stand in for it only in a
        // development build that has none (found in review: anyone who could set the app's environment could have made a
        // release trust a key of their own).
        if !productionKey.isEmpty { return productionKey }
        if let k = Env.process["GG_LICENSE_PUBKEY"], !k.isEmpty { return k }
        return productionKey
    }

    static func publicKey(_ text: String = keyText) -> Curve25519.Signing.PublicKey? {
        guard let raw = unb64url(text), raw.count == 32 else { return nil }
        return try? Curve25519.Signing.PublicKey(rawRepresentation: raw)
    }

    // MARK: Checking

    /// The signed body of a license with this prefix: well formed and signed by `key`. Nothing is read from it here.
    static func open(_ license: String, prefix: String, key: Curve25519.Signing.PublicKey) -> Data? {
        let text = license.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix(prefix) else { return nil }
        let parts = text.dropFirst(prefix.count).split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2, let body = unb64url(parts[0]), let sig = unb64url(parts[1]), sig.count == 64 else { return nil }
        let signed = Data((prefix + parts[0]).utf8)
        guard key.isValidSignature(sig, for: signed) else { return nil }
        return body
    }

    /// The payload, when the license is well formed, signed by `key`, and for this product. Otherwise nil.
    static func verify(_ license: String, key: Curve25519.Signing.PublicKey) -> Payload? {
        guard let body = open(license, prefix: prefix, key: key),
              let p = try? JSONDecoder().decode(Payload.self, from: body),
              p.v == 1, p.product == "glassgames-engine", p.sku == "engine", isPurchaseID(p.purchase), p.iat > 0 else { return nil }
        return p
    }

    /// Checks against the configured key; throws `.noKey` when there is none and `.invalid` when it doesn't check out.
    static func verify(_ license: String) throws -> Payload {
        guard let key = publicKey() else { throw Failure.noKey }
        guard let p = verify(license, key: key) else { throw Failure.invalid }
        return p
    }

    static func isPurchaseID(_ s: String) -> Bool {
        s.utf8.count == 16 && s.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
    }

    // MARK: The unlock link

    /// The license in `glassgames://engine/unlock?license=...` or `glassgames://membership/unlock?license=...` (either kind of
    /// license under either host; verification decides), and nothing else: any other scheme, host or path is refused.
    static func license(fromUnlock url: URL) -> String? {
        guard url.scheme == scheme, let h = url.host, hosts.contains(h), url.path == path,
              let c = URLComponents(url: url, resolvingAgainstBaseURL: false), c.user == nil, c.password == nil, c.port == nil,
              let v = c.queryItems?.first(where: { $0.name == "license" })?.value, !v.isEmpty, v.count < 4096 else { return nil }
        return v
    }

    // MARK: Storage

    static var file: URL {
        if let f = Env.process["GG_LICENSE_FILE"], !f.isEmpty { return URL(fileURLWithPath: f) }
        return Env.home.appendingPathComponent("Library/Application Support/GlassGames/engine-license")
    }

    /// Writes the license, readable by this person only.
    static func save(_ license: String, to url: URL = file) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let tmp = url.deletingLastPathComponent().appendingPathComponent(".engine-license.\(UUID().uuidString)")
        guard fm.createFile(atPath: tmp.path, contents: Data(license.trimmingCharacters(in: .whitespacesAndNewlines).utf8), attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        if fm.fileExists(atPath: url.path) { _ = try fm.replaceItemAt(url, withItemAt: tmp) } else { try fm.moveItem(at: tmp, to: url) }
    }

    static func stored(at url: URL = file) -> String? {
        guard let t = (try? String(contentsOf: url, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t
    }

    static func remove(at url: URL = file) { try? FileManager.default.removeItem(at: url) }
}

// MARK: - The membership license

/// The membership's license: `ggm1.` + base64url(JSON payload) + `.` + base64url(Ed25519 signature over `ggm1.` +
/// base64url(payload)), signed with the engine license's key. It is good only while now < exp, and a valid one also
/// counts as the engine being unlocked. The app asks the store for a fresh one when exp is near.
enum Membership {
    static let prefix = "ggm1."
    static let plans = ["monthly", "annual"]
    /// A license within this long of its end is refreshed, at most once a day.
    static let refreshWindow: TimeInterval = 7 * 86_400
    static let refreshEvery: TimeInterval = 86_400

    struct Payload: Codable, Equatable {
        var v: Int
        var product: String
        var plan: String
        var member: String
        var iat: Int
        var exp: Int
        var ends: Date { Date(timeIntervalSince1970: TimeInterval(exp)) }
    }

    /// The payload when the text is a well formed membership license signed by `key`, expired or not.
    static func read(_ license: String, key: Curve25519.Signing.PublicKey) -> Payload? {
        guard let body = EngineLicense.open(license, prefix: prefix, key: key),
              let p = try? JSONDecoder().decode(Payload.self, from: body),
              p.v == 1, p.product == "glassgames-membership", plans.contains(p.plan), EngineLicense.isPurchaseID(p.member),
              p.iat > 0, p.exp > p.iat else { return nil }
        return p
    }

    /// Valid only while now < exp.
    static func verify(_ license: String, key: Curve25519.Signing.PublicKey, now: Date = Date()) -> Payload? {
        guard let p = read(license, key: key), now.timeIntervalSince1970 < TimeInterval(p.exp) else { return nil }
        return p
    }

    /// Whether to ask the store for a fresh license: exp is within the window (or past), and the last ask was a day ago or never.
    static func refreshDue(exp: Int, lastAsked: Date?, now: Date = Date()) -> Bool {
        guard TimeInterval(exp) - now.timeIntervalSince1970 <= refreshWindow else { return false }
        guard let last = lastAsked else { return true }
        return now.timeIntervalSince(last) >= refreshEvery
    }

    /// What the store said to a refresh: a fresh license (200), "ended" (402), "Stripe is retrying the card" (409 with
    /// `{"status":"past_due"}`; the license stays good to its exp), or anything else (404, 5xx, no answer): trouble, asked
    /// again tomorrow.
    enum Outcome: Equatable { case renewed, ended, pastDue, trouble }

    static func outcome(status: Int, body: Data?) -> Outcome {
        switch status {
        case 200: return .renewed
        case 402: return .ended
        case 409:
            if let b = body, let o = try? JSONSerialization.jsonObject(with: b) as? [String: Any], o["status"] as? String == "past_due" { return .pastDue }
            return .trouble
        default: return .trouble
        }
    }

    /// A refreshed license must be the same member's; anyone else's is refused.
    static func accepts(fresh: Payload, replacing old: Payload) -> Bool { fresh.member == old.member }

    /// Where the last refresh left things, kept between launches.
    enum RenewState: String { case trouble, pastDue }

    /// The one calm line about renewing, or nil. Trouble shows only inside the last 3 days; a card Stripe is retrying shows
    /// while the license still runs.
    static func renewalNote(_ state: RenewState?, exp: Int, now: Date = Date()) -> String? {
        let left = TimeInterval(exp) - now.timeIntervalSince1970
        guard let state, left > -refreshWindow else { return nil }
        let date = Date(timeIntervalSince1970: TimeInterval(exp)).formatted(.dateTime.month(.wide).day().year().locale(Locale(identifier: "en_US")))
        switch state {
        case .pastDue: return left > 0 ? "Stripe is retrying your card. Your membership stays on until \(date)." : nil
        case .trouble: return left <= 3 * 86_400 ? "We couldn't renew your membership license yet. We'll try again." : nil
        }
    }

    static var file: URL {
        if let f = Env.process["GG_MEMBERSHIP_FILE"], !f.isEmpty { return URL(fileURLWithPath: f) }
        return Env.home.appendingPathComponent("Library/Application Support/GlassGames/membership-license")
    }
}

// MARK: - The checkout page, inside the app

/// The purchase runs on the site's own page (`{SITE}/engine/checkout/?plan=...&embed=app`, Stripe Embedded Checkout), in a
/// web view inside the Manage window. The page tells the app it is done with one message; everything that crosses
/// from the page is checked here, and the license itself is always fetched from the store, never taken from the page.
enum StoreLink {
    enum Kind {
        case engine, membership
        var licensePath: String { self == .engine ? "api/engine/license" : "api/membership/license" }
    }

    static let plans = ["engine", "monthly", "annual"]

    /// A Stripe Checkout session id: cs_test_… or cs_live_…
    static func isSession(_ s: String) -> Bool {
        guard s.hasPrefix("cs_test_") || s.hasPrefix("cs_live_"), s.utf8.count <= 200 else { return false }
        let rest = s.dropFirst(8)
        return rest.utf8.count >= 8 && rest.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5a) || ($0 >= 0x61 && $0 <= 0x7a) }
    }

    /// The page's address for a plan.
    static func checkoutPage(plan: String, site: URL = EngineLicense.siteURL) -> URL? {
        guard plans.contains(plan), var c = URLComponents(url: site, resolvingAgainstBaseURL: false) else { return nil }
        c.path = "/engine/checkout/"
        c.queryItems = [URLQueryItem(name: "plan", value: plan), URLQueryItem(name: "embed", value: "app")]
        return c.url
    }

    /// Scheme, host and port as one origin (the default port filled in), or nil for anything but http(s).
    private static func origin(scheme: String?, host: String?, port: Int?) -> String? {
        guard let s = scheme?.lowercased(), s == "https" || s == "http", let h = host?.lowercased(), !h.isEmpty else { return nil }
        let p = (port ?? 0) > 0 ? port! : (s == "https" ? 443 : 80)
        return "\(s)://\(h):\(p)"
    }

    static func sameOrigin(scheme: String?, host: String?, port: Int?, as site: URL) -> Bool {
        guard let a = origin(scheme: scheme, host: host, port: port), let b = origin(scheme: site.scheme, host: site.host, port: site.port) else { return false }
        return a == b
    }

    struct Complete: Equatable {
        var sessionId: String
        var plan: String
    }

    /// The page's one message: `{event:"complete", sessionId:"cs_...", plan:"engine"|"monthly"|"annual"}`, from a frame
    /// whose security origin is the site's. Any other origin, extra or missing key, unknown event or plan, or malformed
    /// session id is ignored. `expecting` is the plan the app asked the page for.
    static func completion(body: Any, frameScheme: String?, frameHost: String?, framePort: Int?, isMainFrame: Bool = true, site: URL = EngineLicense.siteURL, expecting: String? = nil) -> Complete? {
        guard isMainFrame, sameOrigin(scheme: frameScheme, host: frameHost, port: framePort, as: site),
              let o = body as? [String: Any], o.count == 3,
              o["event"] as? String == "complete",
              let id = o["sessionId"] as? String, isSession(id),
              let plan = o["plan"] as? String, plans.contains(plan), expecting == nil || expecting == plan else { return nil }
        return Complete(sessionId: id, plan: plan)
    }

    /// Where the checkout view may go. The page itself (the main frame) stays on the site and Stripe's own domains
    /// (https *.stripe.com and *.stripe.network). A frame inside the page may load any https address, as 3-D Secure and bank
    /// redirects need, plus about:blank, blob: and data: (never as the page). An address with userinfo is never allowed.
    static func allowsNavigation(_ url: URL, site: URL = EngineLicense.siteURL, mainFrame: Bool) -> Bool {
        guard url.user == nil, url.password == nil else { return false }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" { return url.absoluteString == "about:blank" }
        if scheme == "blob" || scheme == "data" { return !mainFrame }
        guard scheme == "https" || scheme == "http" else { return false }
        if sameOrigin(scheme: url.scheme, host: url.host, port: url.port, as: site) { return true }
        guard scheme == "https", let h = url.host?.lowercased() else { return false }
        if !mainFrame { return true }
        guard url.port == nil || url.port == 443 else { return false }
        return ["stripe.com", "stripe.network"].contains { h == $0 || h.hasSuffix("." + $0) }
    }
}

// MARK: - A purchase waiting on its license

struct PendingPurchase: Codable, Equatable {
    var id: String
    var plan: String
    var since: Double
}

/// A purchase that finished while the license couldn't be fetched (a dropped network, say) is remembered by its session
/// id and fetched again, quietly, on launch and whenever the app comes forward, until it works.
enum PendingPurchases {
    static let maxAge: TimeInterval = 30 * 86_400
    static let cap = 5

    static func remember(_ list: [PendingPurchase], id: String, plan: String, now: Date = Date()) -> [PendingPurchase] {
        guard StoreLink.isSession(id), StoreLink.plans.contains(plan) else { return list }
        var l = list.filter { $0.id != id }
        l.append(PendingPurchase(id: id, plan: plan, since: now.timeIntervalSince1970))
        return Array(l.suffix(cap))
    }

    static func forget(_ list: [PendingPurchase], id: String) -> [PendingPurchase] { list.filter { $0.id != id } }

    /// Those still worth asking about.
    static func live(_ list: [PendingPurchase], now: Date = Date()) -> [PendingPurchase] {
        list.filter { now.timeIntervalSince1970 - $0.since < maxAge && StoreLink.isSession($0.id) && StoreLink.plans.contains($0.plan) }
    }

    /// After the store's answer to a fetch: asking again later is right for "not yet" (402), a server error or no answer
    /// (0); a 400 or 404 means the store doesn't know the session, which asking again won't change.
    static func keepAsking(afterStatus code: Int) -> Bool { !(code == 400 || code == 404) }

    static func encode(_ l: [PendingPurchase]) -> Data { (try? JSONEncoder().encode(l)) ?? Data() }
    static func decode(_ d: Data?) -> [PendingPurchase] { d.flatMap { try? JSONDecoder().decode([PendingPurchase].self, from: $0) } ?? [] }
}

// MARK: - The buy offer's reminder

/// "Buy GlassGames Engine" in the sidebar can be put away for a week, or for good. A snapshot (a picture for review)
/// never stores a choice.
enum EnginePrompt {
    static let snoozeDays = 7

    struct Choice: Equatable {
        var never = false
        /// Epoch seconds before which the pill stays away.
        var until: Double = 0
    }

    static func showsPill(_ c: Choice, now: Date = Date()) -> Bool {
        !c.never && now.timeIntervalSince1970 >= c.until
    }

    /// The choice after "No Thanks": away for 7 days, or for good with "Never ask again". Unchanged in a snapshot.
    static func putAway(_ c: Choice, never: Bool, now: Date = Date(), snapshot: Bool) -> Choice {
        if snapshot { return c }
        if never { return Choice(never: true, until: c.until) }
        return Choice(never: c.never, until: now.addingTimeInterval(Double(snoozeDays) * 86_400).timeIntervalSince1970)
    }
}


/// `glassgames://manage` (the site's "Login to Management Studio"): the Studio Manager's home, the Games page, once setup is
/// complete. `glassgames://manage/games/ID` also picks that game's card. Anything else, and anything with a user, port,
/// query or fragment, is not this link and does nothing beyond bringing the app forward.
enum ManageLink: Equatable {
    case home
    case game(String)

    /// A game id as ggd has them (src/config.ts GAME_ID): lowercase letters, digits and dashes, at most 40, not starting with a dash.
    static func validID(_ s: String) -> Bool { s.range(of: #"\A[a-z0-9][a-z0-9-]{0,39}\z"#, options: .regularExpression) != nil }

    static func parse(_ url: URL) -> ManageLink? {
        guard url.scheme == "glassgames", url.host == "manage",
              let c = URLComponents(url: url, resolvingAgainstBaseURL: false),
              c.user == nil, c.password == nil, c.port == nil, c.query == nil, c.fragment == nil else { return nil }
        let parts = c.path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        switch parts {
        case [""], ["", ""], ["", "games"], ["", "games", ""]: return .home
        case let p where p.count == 3 && p[0] == "" && p[1] == "games" && validID(p[2]): return .game(p[2])
        default: return nil
        }
    }
}


/// What can go wrong adding a game from GitHub, said plainly: gh's and git's own messages are for developers.
enum GitHubError {
    /// `repo` is OWNER/NAME when known. The person's own words for it: what happened and what they can do.
    static func plain(_ message: String, repo: String? = nil) -> String {
        let m = message.lowercased()
        let name = repo ?? "that repo"
        func has(_ words: String...) -> Bool { words.contains { m.contains($0) } }
        if has("is already there", "destination path") {
            return "There is already a different folder with that name in ~/GlassGames. Move it aside, or pick another name."
        }
        if has("already exists", "already on github", "name already exists", "name has already been taken") {
            return "\(name) already exists on GitHub. Choose it from the list, or pick another name."
        }
        if has("not permitted to create", "not allowed to create", "forbids you", "cannot create repositor", "can't create repositor", "repository creation", "creation of repositories") {
            return "That organization doesn't let you create repos. Ask one of its owners, or create it under your own account."
        }
        if has("could not resolve to a repository", "repository not found", "not found", "404", "permission denied", "403", "access denied", "write access", "must have admin rights", "remote: invalid username or password") {
            return "You don't have access to \(name), or it doesn't exist. Check the name, or ask the owner to invite you."
        }
        if has("authentication", "gh auth login", "bad credentials", "401", "not logged in", "sign in") {
            return "Your GitHub sign-in has ended. Sign in again and try again."
        }
        if has("could not resolve host", "network is unreachable", "timed out", "timeout", "connection refused", "connection reset", "dial tcp", "no route to host", "offline", "unable to access", "tls", "ssl") {
            return "Couldn't reach GitHub. Check your internet connection and try again."
        }
        let first = message.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? "something went wrong"
        return "GitHub said: \(Manage.plain(first))"
    }
}

/// Where a game being added comes from, and the `ggd games add` words for it.
enum GameSource: Equatable {
    case folder(String)
    case newLocal
    case github(String)
    case newGitHub(repo: String, isPublic: Bool, description: String)

    func args(name: String) -> [String] {
        var a = ["games", "add"]
        switch self {
        case .folder(let p): a += ["--folder", p]
        case .newLocal: a += ["--new"]
        case .github(let r): a += ["--github", r]
        case .newGitHub(let r, let pub, let d):
            a += ["--new-github", r]
            if pub { a += ["--public"] }
            let desc = d.trimmingCharacters(in: .whitespacesAndNewlines)
            if !desc.isEmpty { a += ["--description", String(desc.prefix(350))] }
        }
        let n = name.trimmingCharacters(in: .whitespaces)
        if !n.isEmpty { a += ["--name", n] }
        return a
    }

    /// What the card says while ggd works: cloning, or making.
    var working: String {
        switch self {
        case .folder: return "Adding the folder…"
        case .newLocal: return "Starting a new workspace…"
        case .github(let r): return "Cloning \(r) from GitHub…"
        case .newGitHub(let r, _, _): return "Making \(r) on GitHub and starting the game…"
        }
    }

    /// The repo this adds, for error messages.
    var repo: String? {
        switch self {
        case .github(let r), .newGitHub(let r, _, _): return r
        default: return nil
        }
    }
}


// MARK: - The studio's tailnet (`ggd host tailnet`, `ggd host tailscale move`)

extension Manage {
    /// `ggd host tailnet --json`: who the studio's machine sees on its tailnet, and whether each may come in.
    struct Tailnet: Decodable, Equatable {
        struct Device: Decodable, Equatable {
            let name: String
            let os: String?
            let online: Bool
        }

        struct Entry: Decodable, Equatable, Identifiable {
            let key: String
            /// "person" or "machine".
            let kind: String
            let name: String
            let login: String?
            let nodeId: String?
            let tags: [String]?
            let os: String?
            let devices: [Device]
            let online: Bool
            /// "allowed", "denied" (the host set Deny) or "default" (nobody has said: it is Deny).
            var access: String
            var role: String?
            let claimedBy: String?
            let studioOwner: Bool?

            var id: String { key }
            var isMachine: Bool { kind == "machine" }
            var isAllowed: Bool { access == "allowed" }
            /// Who the row is: a person's login, else a machine's name.
            var title: String { (isMachine ? nil : login) ?? name }
            /// A person's device names, or a machine's tags and OS.
            var detail: String {
                if isMachine { return ((tags ?? []) + [Manage.osLabel(os)].compactMap { $0 }).joined(separator: " · ") }
                return devices.map(\.name).joined(separator: ", ")
            }
            /// A Deny the host set reads apart from the default Deny: "you set it" (allowing it again takes two more yeses).
            var denyCaption: String? { access == "denied" ? "you set it" : nil }
            /// Why this row can't be changed here, in a label; nil when Allow and Deny work.
            var lockedLabel: String? {
                if role == "owner" { return "Owner: change in People" }
                if let c = claimedBy, !c.isEmpty { return "Comes in as \(c)" }
                return nil
            }

            private enum CodingKeys: String, CodingKey { case key, kind, name, login, nodeId, tags, os, devices, online, access, role, claimedBy, studioOwner }
            init(from d: Decoder) throws {
                let c = try d.container(keyedBy: CodingKeys.self)
                key = try c.decode(String.self, forKey: .key)
                kind = try c.decode(String.self, forKey: .kind)
                name = try c.decode(String.self, forKey: .name)
                login = try c.decodeIfPresent(String.self, forKey: .login)
                nodeId = try c.decodeIfPresent(String.self, forKey: .nodeId)
                tags = try c.decodeIfPresent([String].self, forKey: .tags)
                os = try c.decodeIfPresent(String.self, forKey: .os)
                devices = try c.decodeIfPresent([Device].self, forKey: .devices) ?? []
                online = try c.decodeIfPresent(Bool.self, forKey: .online) ?? false
                access = try c.decodeIfPresent(String.self, forKey: .access) ?? "default"
                role = try c.decodeIfPresent(String.self, forKey: .role)
                claimedBy = try c.decodeIfPresent(String.self, forKey: .claimedBy)
                studioOwner = try c.decodeIfPresent(Bool.self, forKey: .studioOwner)
            }
            init(key: String, kind: String = "person", name: String, login: String? = nil, tags: [String]? = nil, os: String? = nil, devices: [Device] = [], online: Bool = true, access: String = "default", role: String? = nil, claimedBy: String? = nil, studioOwner: Bool? = nil) {
                self.key = key; self.kind = kind; self.name = name; self.login = login; self.nodeId = nil; self.tags = tags; self.os = os
                self.devices = devices; self.online = online; self.access = access; self.role = role; self.claimedBy = claimedBy; self.studioOwner = studioOwner
            }
        }

        let name: String?
        let studio: String?
        /// This computer's own tailnet; absent when it has no Tailscale signed in.
        let hostTailnet: String?
        let sameTailnet: Bool?
        var entries: [Entry]

        init(name: String?, studio: String?, hostTailnet: String? = nil, sameTailnet: Bool? = nil, entries: [Entry]) {
            self.name = name; self.studio = studio; self.hostTailnet = hostTailnet; self.sameTailnet = sameTailnet; self.entries = entries
        }

        /// "The studio is on TAILNET as DNSNAME."
        var line: String {
            switch (name, studio) {
            case let (n?, s?): return "The studio is on \(n) as \(s)."
            case let (n?, nil): return "The studio is on \(n)."
            case let (nil, s?): return "The studio is \(s)."
            default: return "The studio is signed in to Tailscale."
            }
        }

        /// Shown when this computer is on another tailnet than the studio.
        var warning: String? {
            guard sameTailnet == false, let h = hostTailnet else { return nil }
            return "This computer is on \(h), so its devices can't reach the studio."
        }
    }

    /// An OS name as a person reads it; nil for none.
    static func osLabel(_ s: String?) -> String? {
        guard let s, !s.isEmpty else { return nil }
        switch s.lowercased() {
        case "macos", "darwin": return "macOS"
        case "windows": return "Windows"
        case "linux": return "Linux"
        default: return s
        }
    }
}

/// The confirmations before Allow: one for anyone, and for someone the host set to Deny two in all. Nothing is allowed
/// until the last one is said yes to; nothing here ever allows by itself.
enum TailnetAllow {
    struct Step: Equatable { let text: String; let button: String }

    /// The confirmations for allowing `e` as `role`, in order.
    static func steps(_ e: Manage.Tailnet.Entry, role: String) -> [Step] {
        let who = e.title
        let tail = e.isMachine ? "Only this machine comes in; others with its tags don't." : "They can join the studio from any device signed in as them."
        // Someone the host set to Deny: exactly two yeses in all, the second one naming the role; the usual question is dropped.
        if e.access == "denied" {
            return [Step(text: "You set \(who) to Deny. Allow them anyway?", button: "Allow anyway"),
                    Step(text: "Are you sure? \(who) gets into the studio as \(role).", button: "Yes, allow")]
        }
        return [Step(text: "Allow \(who) as \(role)? \(tail)", button: "Allow")]
    }

    /// The ggd arguments once every step is said yes to.
    static func args(_ e: Manage.Tailnet.Entry, role: String) -> [String] {
        ["host", "tailnet", "allow", e.key, "--role", role == "viewer" ? "viewer" : "dev"] + (e.access == "denied" ? ["--after-deny"] : [])
    }

    static func denyArgs(_ e: Manage.Tailnet.Entry) -> [String] { ["host", "tailnet", "deny", e.key] }
}

/// Moving the studio to another tailnet: what `ggd host tailscale move --no-wait --json` says, and when to stop waiting.
enum TailnetMove {
    static let confirmTitle = "Move the studio to another tailnet?"
    static func confirmBody(from tailnet: String?) -> String {
        "The studio signs out of \(tailnet ?? "its tailnet") and signs in again with the account you choose. Everyone in the studio is disconnected; machines allowed on \(tailnet ?? "its tailnet") and open invite codes are removed."
    }
    static let pollEvery: TimeInterval = 3
    static let giveUpAfter: TimeInterval = 15 * 60

    struct Reply: Equatable {
        let from: String?
        /// "sign-in", "done" or "waiting".
        let state: String
        /// The sign-in page, only when it is Tailscale's own.
        let url: String?
        let tailnet: String?
        let dnsName: String?
        let notes: [String]

        init?(_ o: [String: Any]) {
            guard let m = o["move"] as? [String: Any], let st = m["state"] as? String else { return nil }
            from = m["from"] as? String
            state = st
            url = (m["url"] as? String).flatMap(SetupLines.loginURL)
            tailnet = m["tailnet"] as? String
            dnsName = m["dnsName"] as? String
            notes = ((m["notes"] as? [Any]) ?? []).compactMap { $0 as? String }.map(Manage.plain)
        }
    }

    enum Next: Equatable { case keepWaiting, done(tailnet: String), giveUp }

    /// After one `ggd host status --json`: done once the studio is online on a tailnet other than the one it left.
    static func decide(from: String?, status: [String: Any]?, elapsed: TimeInterval) -> Next {
        if let t = status?["tailscale"] as? [String: Any], (t["online"] as? Bool) == true,
           let now = t["tailnet"] as? String, !now.isEmpty, now != from { return .done(tailnet: now) }
        return elapsed >= giveUpAfter ? .giveUp : .keepWaiting
    }

    static func doneLine(_ tailnet: String) -> String { "The studio is on \(tailnet) now." }
}
