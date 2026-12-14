import Foundation

// The pure parts of Delivery.swift (Foundation only, so check-engine.swift can compile them): the billing portal's address
// rules and request, and the engine install through ggd. Two things the License card does after a purchase:
//
//  * "Manage billing": the store (POST {store}/api/billing/portal, Authorization: License <key>) makes a Stripe Billing Portal
//    session for the license's customer, and the app shows its URL (https billing.stripe.com) in the same in-window panel the
//    purchase uses. The portal cancels at the end of the paid period, switches monthly or annual, or updates the card. When the
//    panel closes the app refreshes the license from the store, as it does when it comes forward.
//  * "Install the engine": `ggd engine install --yes --json` (src/engine_install.ts) fetches the engine the license entitles,
//    verifies it against the release-signed manifest, and puts `ggengine` on the PATH. The press is the person's yes. The app
//    never downloads, unpacks or trusts the engine itself; ggd does, and says how it went.

enum BillingLink {
    struct Failure: Error { var message: String }

    /// Stripe's portal address: https, the portal's host, no userinfo and no odd port. Anything else is never shown.
    static func isPortalURL(_ u: URL) -> Bool {
        u.scheme?.lowercased() == "https" && u.host?.lowercased() == "billing.stripe.com" && u.user == nil && u.password == nil && (u.port == nil || u.port == 443)
    }

    /// The page Stripe sends the person back to ({site}/membership/?billing=done): the panel's cue to close.
    static func isReturn(_ u: URL, site: URL = EngineLicense.siteURL) -> Bool {
        guard StoreLink.sameOrigin(scheme: u.scheme, host: u.host, port: u.port, as: site), u.path.hasPrefix("/membership"),
              let c = URLComponents(url: u, resolvingAgainstBaseURL: false) else { return false }
        return c.queryItems?.contains { $0.name == "billing" && $0.value == "done" } == true
    }

    /// The license to authorize with: the membership first, then the engine's. Read from the saved files each time.
    static func license() -> String? { EngineLicense.stored(at: Membership.file) ?? EngineLicense.stored() }

    private static func request(_ method: String, store: URL, license: String) -> URLRequest {
        var req = URLRequest(url: store.appendingPathComponent("api/billing/portal"), timeoutInterval: 20)
        req.httpMethod = method
        req.setValue("License \(license)", forHTTPHeaderField: "Authorization")
        return req
    }

    /// Whether the store has a billing account for this license (a membership always does; an engine purchase only with a customer).
    static func available(license: String, store: URL = EngineLicense.storeURL) async -> Bool {
        guard let (_, r) = try? await URLSession.shared.data(for: request("GET", store: store, license: license)) else { return false }
        return (r as? HTTPURLResponse)?.statusCode == 200
    }

    static func portalURL(license: String, store: URL = EngineLicense.storeURL) async throws -> URL {
        let data: Data, code: Int
        do {
            let (d, r) = try await URLSession.shared.data(for: request("POST", store: store, license: license))
            data = d; code = (r as? HTTPURLResponse)?.statusCode ?? 0
        } catch {
            throw Failure(message: "Couldn't reach the store: \(error.localizedDescription)")
        }
        return try parse(status: code, body: data)
    }

    static func parse(status: Int, body: Data) throws -> URL {
        switch status {
        case 200:
            guard let o = try? JSONSerialization.jsonObject(with: body) as? [String: Any], let s = o["url"] as? String, let u = URL(string: s), isPortalURL(u) else {
                throw Failure(message: "The store's answer wasn't a billing page.")
            }
            return u
        case 401: throw Failure(message: "The store doesn't accept this license.")
        case 404: throw Failure(message: "There's no billing account for this purchase.")
        case 429: throw Failure(message: "Too many tries: wait a minute.")
        default: throw Failure(message: "The store answered \(status).")
        }
    }
}

/// ggd's `--json` answer: one JSON object on one line of stdout (progress goes to stderr). It is the last stdout line that
/// begins with `{`, parsed whole. Never the last `{` character: the answers nest objects (`mcpConfig`), and a parse from
/// the innermost one fails ("ggd didn't answer." after Claude Code had in fact been connected, found live 2026-12-14).
enum GgdReply {
    /// The answer's line: the last stdout line that begins with `{`.
    static func line(_ out: String) -> String? {
        out.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.last(where: { $0.hasPrefix("{") })
    }

    static func object(_ out: String) -> [String: Any]? {
        guard let l = line(out) else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(l.utf8))) as? [String: Any]
    }
}

/// What `ggd engine status --json` and `install --json` say, as the app reads it.
struct EngineStatus: Equatable {
    var installed = false
    var version: String?
    var latest: String?
    var updateAvailable = false
    var mcp = false
    var path: String?

    static func parse(_ out: String) -> EngineStatus? {
        guard let o = GgdReply.object(out) else { return nil }
        return EngineStatus(installed: o["installed"] as? Bool ?? false, version: o["version"] as? String, latest: o["latest"] as? String,
                            updateAvailable: o["updateAvailable"] as? Bool ?? false, mcp: o["mcp"] as? Bool ?? false, path: o["path"] as? String)
    }
}

/// The answer of `ggd engine install|update|register --json`.
struct EngineReply: Equatable {
    var ok: Bool
    var message: String?
    /// "registered", "no-agent", "failed", "declined" or "not-asked" (absent when ggd didn't touch the agent).
    var mcp: String?
    /// The server's MCP settings as pretty JSON, to copy into an agent ggd couldn't find (`mcpConfig`).
    var mcpConfig: String?

    static func parse(_ out: String) -> EngineReply? {
        guard let o = GgdReply.object(out) else { return nil }
        var config: String?
        if let c = o["mcpConfig"], JSONSerialization.isValidJSONObject(c), let d = try? JSONSerialization.data(withJSONObject: c, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]) {
            config = String(data: d, encoding: .utf8)
        }
        return EngineReply(ok: o["ok"] as? Bool == true, message: o["message"] as? String, mcp: o["mcp"] as? String, mcpConfig: config)
    }

    /// Claude Code isn't on this computer: not a failure, the Coding agent row says so and shows `mcpConfig`.
    var agentMissing: Bool { mcp == "no-agent" }
    /// The line for a failed connection (`claude mcp add` failed), when there is one.
    var agentFailure: String? { mcp == "failed" ? (message ?? "Couldn't connect Claude Code.") : nil }
}

/// What a newly saved license does to the engine (docs/studio-manager.md, "Buying installs it"). Only a license newly saved
/// here asks; launch, reload and a membership's renewal never do, so an engine someone removed stays removed.
enum EngineAfterBuy: Equatable {
    case install, register, nothing

    /// `status` is `ggd engine status --json`, nil when ggd didn't answer (then the install, which says why it can't, is tried).
    static func decide(_ status: EngineStatus?) -> EngineAfterBuy {
        guard let s = status, s.installed else { return .install }
        return s.mcp ? .nothing : .register
    }
}

/// Whether a license being saved is new on this Mac. Only a new one buys (opens the Engine tab and installs): the quiet retry of
/// a purchase, or a click on the unlock link, brings the key already saved, and must not put back an engine someone removed.
enum LicenseNews {
    static func isNew(saved old: String?, incoming new: String) -> Bool {
        old?.trimmingCharacters(in: .whitespacesAndNewlines) != new.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum EngineInstall {
    /// How long ggd may take before the app stops it: an install or update (a download), and a status or register.
    static let installLimit: TimeInterval = 15 * 60
    static let quickLimit: TimeInterval = 60

    /// "ggd didn't finish in 15 minutes."
    static func timeoutLine(_ seconds: TimeInterval) -> String {
        let n = Int(seconds)
        return n >= 120 && n % 60 == 0 ? "ggd didn't finish in \(n / 60) minutes." : "ggd didn't finish in \(n) second\(n == 1 ? "" : "s")."
    }

    enum State: Equatable {
        case idle
        case working(percent: Int?, line: String)
        case failed(String)
    }

    /// "Downloading 40%" on ggd's stderr.
    static func percent(_ line: String) -> Int? {
        guard line.hasPrefix("Downloading "), line.hasSuffix("%"), let n = Int(line.dropFirst(12).dropLast()) else { return nil }
        return n
    }

    /// A build whose store is on this Mac (a test build) tells ggd so: GGD_ENGINE_STORE changes only where ggd asks. ggd still
    /// trusts only the release key and Drycraf's platform signature, so nothing is weakened. A development build may also give a
    /// test key (GG_ENGINE_TEST_PUBKEY, a file), which ggd treats as TEST MODE.
    private static func devArgs() -> (env: [String: String], args: [String]) {
        let store = EngineLicense.storeURL
        guard let host = store.host, ["127.0.0.1", "localhost"].contains(host), store.scheme == "http" else { return ([:], []) }
        var args: [String] = []
        if EngineLicense.bakedStore.isEmpty, let key = Env.process["GG_ENGINE_TEST_PUBKEY"], !key.isEmpty { args = ["--test-pubkey", key] }
        return (["GGD_ENGINE_STORE": store.absoluteString], args)
    }

    static func status() async -> EngineStatus? {
        let d = devArgs()
        let r = await Runner.run(Engine.ggd, ["engine", "status", "--json"] + d.args, env: d.env, timeout: quickLimit)
        return EngineStatus.parse(r.out)
    }

    /// install or update (`mcp`: also connect Claude Code, as a purchase does). Returns ggd's answer, and the failure text, or nil on success.
    static func run(_ verb: String, mcp: Bool = false, line: @escaping @MainActor (String) -> Void) async -> (failure: String?, reply: EngineReply?) {
        let d = devArgs()
        let r = await Runner.run(Engine.ggd, ["engine", verb, "--yes"] + (mcp ? ["--mcp"] : []) + ["--json"] + d.args, line: line, env: d.env, timeout: installLimit)
        return outcome(r.out, err: r.err, code: r.code, timedOut: r.timedOut, limit: installLimit)
    }

    static func outcome(_ out: String, err: String, code: Int32, timedOut: Bool = false, limit: TimeInterval = installLimit) -> (failure: String?, reply: EngineReply?) {
        if timedOut { return (timeoutLine(limit), nil) }
        guard let reply = EngineReply.parse(out) else {
            return ("ggd didn't answer (\(err.split(separator: "\n").last.map(String.init) ?? "code \(code)")).", nil)
        }
        return (reply.ok ? nil : (reply.message ?? "The engine wasn't installed."), reply)
    }

    /// `ggd engine register --yes`: connects Claude Code. With no Claude Code it answers ok:false with `mcp:"no-agent"`.
    static func register() async -> (failure: String?, reply: EngineReply?) {
        let r = await Runner.run(Engine.ggd, ["engine", "register", "--yes", "--json"], timeout: quickLimit)
        if r.timedOut { return (timeoutLine(quickLimit), nil) }
        guard let reply = EngineReply.parse(r.out) else { return ("ggd didn't answer.", nil) }
        return (reply.ok || reply.agentMissing ? nil : (reply.message ?? "Couldn't connect your agent."), reply)
    }
}
