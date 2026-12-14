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

/// What `ggd engine status --json` and `install --json` say, as the app reads it.
struct EngineStatus: Equatable {
    var installed = false
    var version: String?
    var latest: String?
    var updateAvailable = false
    var mcp = false

    static func parse(_ out: String) -> EngineStatus? {
        guard let start = out.firstIndex(of: "{"), let o = try? JSONSerialization.jsonObject(with: Data(out[start...].utf8)) as? [String: Any] else { return nil }
        return EngineStatus(installed: o["installed"] as? Bool ?? false, version: o["version"] as? String, latest: o["latest"] as? String,
                            updateAvailable: o["updateAvailable"] as? Bool ?? false, mcp: o["mcp"] as? Bool ?? false)
    }
}

enum EngineInstall {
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
        let r = await Runner.run(Engine.ggd, ["engine", "status", "--json"] + d.args, env: d.env)
        return EngineStatus.parse(r.out)
    }

    /// install or update. Returns the failure text, or nil on success.
    static func run(_ verb: String, line: @escaping @MainActor (String) -> Void) async -> String? {
        let d = devArgs()
        let r = await Runner.run(Engine.ggd, ["engine", verb, "--yes", "--json"] + d.args, line: line, env: d.env)
        guard let start = r.out.lastIndex(of: "{"), let o = try? JSONSerialization.jsonObject(with: Data(r.out[start...].utf8)) as? [String: Any] else {
            return "ggd didn't answer (\(r.err.split(separator: "\n").last.map(String.init) ?? "code \(r.code)"))."
        }
        if o["ok"] as? Bool == true { return nil }
        return (o["message"] as? String) ?? "The engine wasn't installed."
    }

    static func register() async -> String? {
        let r = await Runner.run(Engine.ggd, ["engine", "register", "--yes", "--json"])
        guard let start = r.out.lastIndex(of: "{"), let o = try? JSONSerialization.jsonObject(with: Data(r.out[start...].utf8)) as? [String: Any] else { return "ggd didn't answer." }
        return o["ok"] as? Bool == true ? nil : (o["message"] as? String) ?? "Couldn't connect your agent."
    }
}

