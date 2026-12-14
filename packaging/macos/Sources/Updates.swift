import Foundation

// In-place updates for the Mac app, without the window. ggd does the finding, the downloading and every check (`ggd update
// app`, src/update.ts: the signature of SHA256SUMS against the release key, the disk image's hash, the image's and the
// app's codesign with Drycraf's team VL2TD4J8XF and notarization, Gatekeeper) and leaves the verified GlassGames.app in a
// private staging folder. This file takes it from there: it checks that app again where it sits, swaps it in for the
// running one, keeps the old one, and relaunches. No new signing key is involved, and no Sparkle.

/// A version as ggd prints it: "0.2.8", "ggd 0.2.8" or "v1.0.0-rc.1". Ordered by semver; a pre-release is below its release.
struct SemVer: Comparable, Equatable {
    let major: Int, minor: Int, patch: Int
    let pre: [String]

    init?(_ text: String) {
        let word = text.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }).last.map(String.init) ?? ""
        let s = word.hasPrefix("v") ? String(word.dropFirst()) : word
        let core = s.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? s
        let parts = core.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let nums = parts[0].split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        guard nums.count == 3, let a = nums[0], let b = nums[1], let c = nums[2] else { return nil }
        major = a; minor = b; patch = c
        pre = parts.count > 1 ? parts[1].split(separator: ".").map(String.init) : []
    }

    static func < (l: SemVer, r: SemVer) -> Bool {
        if (l.major, l.minor, l.patch) != (r.major, r.minor, r.patch) { return (l.major, l.minor, l.patch) < (r.major, r.minor, r.patch) }
        if l.pre.isEmpty || r.pre.isEmpty { return !l.pre.isEmpty && r.pre.isEmpty }
        for i in 0..<max(l.pre.count, r.pre.count) {
            guard i < l.pre.count else { return true }
            guard i < r.pre.count else { return false }
            if l.pre[i] == r.pre[i] { continue }
            if let x = Int(l.pre[i]), let y = Int(r.pre[i]) { return x < y }
            if Int(l.pre[i]) != nil { return true }
            if Int(r.pre[i]) != nil { return false }
            return l.pre[i] < r.pre[i]
        }
        return false
    }

    /// Whether the bundled ggd should replace the installed one: only a higher version does. A ggd the person updated
    /// themselves is never put back to the app's older one; a version that can't be read falls back to "different".
    static func bundledIsNewer(bundled: String?, installed: String?) -> Bool {
        guard let installed else { return true }
        guard let bundled else { return false }
        if let b = SemVer(bundled), let i = SemVer(installed) { return b > i }
        return bundled != installed
    }
}

enum AppUpdate {
    /// Drycraf's Apple Developer ID team: the same one ggd and the installer require.
    static let team = "VL2TD4J8XF"
    static let requirement = "=anchor apple generic and certificate leaf[subject.OU] = \"\(team)\" and notarized"

    /// `ggd update --check --json`.
    struct Info: Decodable, Equatable {
        var ok: Bool
        var current: String?
        var latest: String?
        var available: Bool?
        var notes: String?
        var notesUrl: String?
        var source: String?
        var error: String?
    }

    /// `ggd update app --json`: the verified app, or why nothing was staged.
    struct Staged: Decodable, Equatable {
        var ok: Bool
        var kind: String?
        var version: String?
        var staged: String?
        var available: Bool?
        var latest: String?
        var reason: String?
        var notes: String?
        var notesUrl: String?
        var error: String?
    }

    /// `ggd update settings --json`.
    struct Settings: Decodable, Equatable {
        var autoCheck: Bool
        var autoInstall: Bool
        var envOptOut: Bool?
    }

    static func decode<T: Decodable>(_ type: T.Type, _ r: RunResult) -> T? {
        guard let start = r.out.firstIndex(of: "{") else { return nil }
        return try? JSONDecoder().decode(T.self, from: Data(r.out[start...].utf8))
    }

    /// The ggd to ask: the one this app carries (its version is the app's), else the installed one.
    static var ggd: String? { Installer.bundled?.path ?? (FileManager.default.isExecutableFile(atPath: Installer.installed.path) ? Installer.installed.path : nil) }

    /// Whether a newer GlassGames exists. `force` is a person's "Check now"; otherwise ggd looks at most once a day and
    /// not at all when the settings or GGD_NO_UPDATE_CHECK say no.
    static func check(force: Bool) async -> Info? {
        guard let g = ggd else { return nil }
        return decode(Info.self, await Runner.run(g, ["update", "--check", "--json"] + (force ? [] : ["--if-due"])))
    }

    static func stage(auto: Bool) async -> Staged? {
        guard let g = ggd else { return nil }
        return decode(Staged.self, await Runner.run(g, ["update", "app", "--json"] + (auto ? ["--auto"] : [])))
    }

    static func settings() async -> Settings? {
        guard let g = ggd else { return nil }
        return decode(Settings.self, await Runner.run(g, ["update", "settings", "--json"]))
    }

    @discardableResult
    static func setSettings(autoCheck: Bool? = nil, autoInstall: Bool? = nil) async -> Settings? {
        guard let g = ggd else { return nil }
        var args = ["update", "settings", "--json"]
        if let autoCheck { args += ["--auto-check", autoCheck ? "on" : "off"] }
        if let autoInstall { args += ["--auto-install", autoInstall ? "on" : "off"] }
        return decode(Settings.self, await Runner.run(g, args))
    }

    /// Where ggd keeps its update state (src/update.ts, dirsFor): the rollback marker is there.
    static var stateDir: URL {
        let base = Env.process["XDG_DATA_HOME"].flatMap { $0.hasPrefix("/") ? URL(fileURLWithPath: $0) : nil } ?? Env.home.appendingPathComponent(".local/share")
        return base.appendingPathComponent("glassgames/update")
    }

    /// `ggd update --rollback` was run on purpose: the version it left and the one it went back to. While the marker is there
    /// the app does not put its own, newer ggd back; any later `ggd update` removes it.
    static func rollbackMarker(in dir: URL = stateDir) -> (from: String, to: String)? {
        guard let d = try? Data(contentsOf: dir.appendingPathComponent("rollback.json")),
              let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let from = j["from"] as? String, let to = j["to"] as? String else { return nil }
        return (from, to)
    }

    // MARK: where this app can replace itself

    /// Why this copy can't update itself, or nil when it can. From the disk image the app is read-only and from a
    /// translocated path it isn't where the person put it: either way they move it to Applications first.
    static func cantSelfUpdate(bundle: URL) -> String? {
        let p = bundle.standardizedFileURL.path
        if p.hasPrefix("/Volumes/") { return "GlassGames is running from the disk image. Drag it to Applications, open it there, and update from there." }
        if p.contains("/AppTranslocation/") { return "macOS opened GlassGames from a temporary place. Move it to Applications, open it from there, and update from there." }
        if !p.hasSuffix(".app") { return "This isn't a GlassGames app bundle, so it can't update itself." }
        return nil
    }

    // MARK: checking and swapping

    private static func shell(_ exe: String, _ args: [String], timeout: TimeInterval = 120) -> (code: Int32, out: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        let o = Pipe()
        p.standardOutput = o
        p.standardError = o
        p.standardInput = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return (-1, "couldn't run \(exe)") }
        var data = Data()
        let reader = DispatchQueue.global()
        let group = DispatchGroup()
        group.enter()
        reader.async { data = o.fileHandleForReading.readDataToEndOfFile(); group.leave() }
        let deadline = Date().addingTimeInterval(timeout)
        while p.isRunning && Date() < deadline { usleep(20_000) }
        if p.isRunning { p.terminate() }
        group.wait()
        return (p.terminationStatus, String(decoding: data, as: UTF8.self))
    }

    /// The checks an app must pass before it replaces anything: a strict deep codesign by Drycraf's team, notarized, and
    /// Gatekeeper's yes. Returns why not, or nil. (ggd checked it once when it staged it; this is the look at the copy
    /// that is about to be installed.)
    static func verify(app: URL) -> String? {
        let a = shell("/usr/bin/codesign", ["--verify", "--deep", "--strict", app.path])
        if a.code != 0 { return "the new GlassGames doesn't pass codesign (\(a.out.trimmingCharacters(in: .whitespacesAndNewlines).prefix(160)))" }
        let b = shell("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--test-requirement=\(requirement)", app.path])
        if b.code != 0 { return "the new GlassGames isn't signed by Drycraf's Developer ID (\(team)) and notarized" }
        let c = shell("/usr/sbin/spctl", ["--assess", "--type", "execute", app.path])
        if c.code != 0 { return "Gatekeeper doesn't accept the new GlassGames" }
        return nil
    }

    enum SwapError: Error, Equatable {
        /// The folder the app is in isn't the user's to change: ask macOS for permission, the standard way.
        case needsAdmin
        case failed(String)
    }

    /// Where the replaced app is kept, so the person can put it back by hand.
    static var previousApp: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("GlassGames/previous/GlassGames.app")
    }

    /// Replaces `target` (the running app) with the verified `staged` one: a copy made beside it (so the last step is a
    /// rename on one volume), checked again, then two renames, the old one moved aside first and moved back if the second
    /// fails. The old app is kept in `previous`. Nothing is changed when any step before the renames fails.
    static func swap(staged: URL, target: URL, previous: URL = previousApp, verify check: (URL) -> String? = AppUpdate.verify(app:)) throws {
        let fm = FileManager.default
        let parent = target.deletingLastPathComponent()
        guard fm.fileExists(atPath: staged.path) else { throw SwapError.failed("the verified update is gone from \(staged.path)") }
        guard fm.isWritableFile(atPath: parent.path) else { throw SwapError.needsAdmin }
        let tag = ProcessInfo.processInfo.processIdentifier
        let new = parent.appendingPathComponent(".GlassGames.new-\(tag)")
        let old = parent.appendingPathComponent(".GlassGames.old-\(tag)")
        try? fm.removeItem(at: new)
        try? fm.removeItem(at: old)
        defer { try? fm.removeItem(at: new) }
        let cp = shell("/usr/bin/ditto", [staged.path, new.path])
        guard cp.code == 0 else { throw SwapError.failed("couldn't copy the update next to GlassGames (\(cp.out.prefix(160)))") }
        if let why = check(new) { throw SwapError.failed(why) }
        do { try fm.moveItem(at: target, to: old) } catch { throw SwapError.needsAdmin }
        do {
            try fm.moveItem(at: new, to: target)
        } catch {
            try? fm.moveItem(at: old, to: target)
            throw SwapError.failed("couldn't put the new GlassGames in place: \(error.localizedDescription)")
        }
        try? fm.createDirectory(at: previous.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? fm.removeItem(at: previous)
        if (try? fm.moveItem(at: old, to: previous)) == nil { try? fm.removeItem(at: old) }
    }

    /// POSIX single-quoting for the shell line an administrator prompt runs.
    static func shq(_ s: String) -> String { "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'" }

    /// The programs the administrator script runs, by absolute path (a test points them at stand-ins).
    struct AdminTools {
        var rm = "/bin/rm", mv = "/bin/mv", mkdir = "/bin/mkdir", ditto = "/usr/bin/ditto"
        var codesign = "/usr/bin/codesign", spctl = "/usr/sbin/spctl", chown = "/usr/sbin/chown"
        static let system = AdminTools()
    }

    /// The script macOS runs with administrator rights when the app's folder isn't the user's. It trusts nothing the user's
    /// account could have changed while the password sheet was open: root copies the staged app to `target.new`, VERIFIES that
    /// copy (codesign deep and strict, Drycraf's team and notarization, Gatekeeper) and gives up if it fails, makes it root's,
    /// and only then swaps with every step checked (`set -e`, never a `mv` into a folder that exists). The old app is kept
    /// in `previous`, as on the non-administrator path. Paths are ours (the staging folder, the running app), quoted.
    static func adminLine(staged: URL, target: URL, previous: URL, tools: AdminTools = .system) -> String {
        let t = shq(target.path), n = shq(target.path + ".new"), o = shq(target.path + ".old")
        let pv = shq(previous.path), pvDir = shq(previous.deletingLastPathComponent().path)
        let steps = [
            "set -e",
            "cleanup() { \(tools.rm) -rf \(n); }",
            "trap cleanup EXIT",
            "\(tools.rm) -rf \(n) \(o)",
            "[ ! -e \(n) ] || exit 1",
            "[ ! -e \(o) ] || exit 1",
            "\(tools.ditto) \(shq(staged.path)) \(n)",
            "\(tools.codesign) --verify --deep --strict \(n)",
            "\(tools.codesign) --verify --deep --strict \(shq("--test-requirement=" + requirement)) \(n)",
            "\(tools.spctl) --assess --type execute \(n)",
            "\(tools.chown) -R root:wheel \(n)",
            "[ -d \(t) ] || exit 1",
            "\(tools.mv) \(t) \(o)",
            "if [ -e \(t) ] || ! \(tools.mv) \(n) \(t); then \(tools.mv) \(o) \(t); exit 1; fi",
            "if [ -d \(pvDir) ]; then \(tools.rm) -rf \(pv) || true; if [ ! -e \(pv) ]; then \(tools.mv) \(o) \(pv) || \(tools.rm) -rf \(o) || true; else \(tools.rm) -rf \(o) || true; fi; else \(tools.rm) -rf \(o) || true; fi",
        ]
        return steps.joined(separator: "; ")
    }

    /// The AppleScript that runs it, which makes macOS show its own password sheet.
    static func adminScript(staged: URL, target: URL, previous: URL = previousApp, tools: AdminTools = .system) -> String {
        let line = adminLine(staged: staged, target: target, previous: previous, tools: tools).replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        return "do shell script \"\(line)\" with administrator privileges"
    }

    /// Runs the administrator script: macOS's password sheet (osascript), or `run` in a test (no privileges involved).
    static func swapAsAdmin(staged: URL, target: URL, previous: URL = previousApp, tools: AdminTools = .system, run: ((String) -> (code: Int32, out: String))? = nil) throws {
        // Made by the person, not by root: the old app lands in a folder they own.
        try? FileManager.default.createDirectory(at: previous.deletingLastPathComponent(), withIntermediateDirectories: true)
        let r = run?(adminLine(staged: staged, target: target, previous: previous, tools: tools))
            ?? shell("/usr/bin/osascript", ["-e", adminScript(staged: staged, target: target, previous: previous, tools: tools)], timeout: 300)
        if r.code != 0 {
            let text = r.out.trimmingCharacters(in: .whitespacesAndNewlines)
            throw SwapError.failed(text.contains("-128") || text.localizedCaseInsensitiveContains("canceled") ? "The update was cancelled: GlassGames is unchanged." : "macOS couldn't finish the update (\(text.prefix(160))): GlassGames is unchanged.")
        }
    }

    /// Opens the app again a moment after this one has quit.
    static func relaunch(_ app: URL) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "sleep 1; exec /usr/bin/open -n \"$0\"", app.path]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        try? p.run()
    }
}
