import AppKit
import SwiftUI
import WebKit

// GlassGames Engine and Membership, bought inside the Manage window: an inset panel over the current section holds the
// plans, then the site's checkout page (Stripe Embedded Checkout) in a web view. When the page says the payment is
// complete the app fetches the license from the store itself, saves it, closes the panel and shows the key in a card at
// the top of the section. EngineLicense and Membership in Engine.swift check the signatures; the store also emails the key.
//
// The page: {SITE}/engine/checkout/?plan=engine|monthly|annual&embed=app. On completion it posts
//   window.webkit.messageHandlers.glassgames.postMessage({event:"complete", sessionId:"cs_...", plan:"..."})
// The store: GET {store}/api/engine/license?session_id=... -> {"license": "gge1...."}
//            GET {store}/api/membership/license?session_id=... -> {"license": "ggm1....", "plan", "expires"}
//            POST {store}/api/membership/refresh {"license": ...} -> a fresh license, or 402 when it ended
// Both licenses answer 402 until the payment has cleared.

enum Plan: String, CaseIterable, Identifiable {
    case engine, monthly, annual
    var id: String { rawValue }
    var kind: StoreLink.Kind { self == .engine ? .engine : .membership }
    var isMembership: Bool { self != .engine }
}

/// The key, shown in a card at the top of the section after a purchase.
struct LicenseNote: Equatable {
    var plan: Plan
    var key: String
    /// A membership's plan name and its renewal date.
    var memberPlan: String?
    var ends: Date?
}

@MainActor @Observable
final class UpgradeModel {
    static let shared = UpgradeModel()

    enum Stage: Equatable { case offer, paying, finishing, billing }

    /// What this Mac has unlocked.
    var engine: EngineLicense.Payload?
    var member: Membership.Payload?
    /// A membership that ran out (its renewal failed or it was cancelled): shown plainly as ended.
    var ended: Membership.Payload?
    /// The subscription stopped renewing but its license still runs to the date shown.
    var stopping = false

    var plan: Plan = .engine
    /// The purchase panel over the section: plans, then the checkout page, then "Finishing…".
    var panelOpen = false
    var stage: Stage = .offer
    var pitchOpen = false
    /// Demo only: the pill shows whatever the saved choice says.
    var forcePill = false
    var badgePopover = false
    /// One plain line about what went wrong, if anything.
    var error: String?
    var paste = ""
    var showPaste = false
    /// A development hint, from the store's public key: never used to trust a license.
    var hint: String?
    /// Counts up when something outside the window (the unlock link) wants the app in front.
    var surface = 0
    /// The animation playing in the badge now.
    var unlocking: Plan?
    var unlockFrozen: Double?
    /// The key card at the top of the section.
    var note: LicenseNote?
    /// Billing (Delivery.swift): whether the Manage billing button shows, Stripe's portal page while the panel is on it, and a
    /// plain line when the store couldn't make one.
    var billingAvailable = false
    var billingBusy = false
    var billingError: String?
    var portal: URL?
    /// The installed engine (what `ggd engine status` says) and the install in progress.
    var engineStatus: EngineStatus?
    var installState: EngineInstall.State = .idle

    let fake = Env.process["GG_FAKE"] == "1"
    private var syncing = false
    /// One token per purchase: a late answer from an earlier purchase is ignored, so it can't tear down a newer one.
    private var token = UUID()
    /// Sessions being fetched right now by the panel; the quiet retry leaves them alone.
    private var inFlight: Set<String> = []
    /// How the last membership renewal went (kept between launches).
    var renewState: Membership.RenewState?
    private static let renewKey = "membership.renewState"
    private static let pendingKey = "purchase.pending"

    var engineUnlocked: Bool { engine != nil || member != nil }

    var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    /// A spring (a fade with Reduce Motion) for the panel and the card.
    func animate(_ body: () -> Void) {
        withAnimation(reduceMotion ? .easeInOut(duration: 0.25) : .spring(duration: 0.6, bounce: 0.16), body)
    }

    init() {
        if fake, let s = Env.process["GG_ENGINE"] {
            seed(s)
        } else if !fake || Env.process["GG_LICENSE_FILE"] != nil || Env.process["GG_MEMBERSHIP_FILE"] != nil {
            loadStored()
        }
    }

    // MARK: Demo states (GG_FAKE=1 GG_STEP=manage GG_ENGINE=pill|pitch|panel|plans|paying|finishing|done|unlocking|unlocked|member|ended|pastdue|trouble)

    static let sampleKey = "gge1.eyJ2IjoxLCJwcm9kdWN0IjoiZ2xhc3NnYW1lcy1lbmdpbmUiLCJza3UiOiJlbmdpbmUiLCJwdXJjaGFzZSI6IjlmM2ExYzdlNTJiMDRkNjgiLCJpYXQiOjE3OTY5MDAwMDB9.c2FtcGxlLXNpZ25hdHVyZS1mb3Itc2NyZWVuc2hvdHMtb25seQ"
    private static let sampleEngine = EngineLicense.Payload(v: 1, product: "glassgames-engine", sku: "engine", purchase: "9f3a1c7e52b04d68", iat: 1_796_900_000)
    private static func sampleMember(_ plan: String, exp: Int) -> Membership.Payload {
        Membership.Payload(v: 1, product: "glassgames-membership", plan: plan, member: "4be07a19c3d85f26", iat: exp - 365 * 86_400, exp: exp)
    }

    private func seed(_ state: String) {
        switch state {
        case "pill": forcePill = true
        case "pitch": forcePill = true; pitchOpen = true
        case "panel": panelOpen = true
        case "plans": panelOpen = true; plan = .annual
        case "paying": panelOpen = true; stage = .paying; forcePill = true
        case "finishing": panelOpen = true; stage = .finishing; forcePill = true
        case "done":
            if Env.process["GG_PLAN"] == "annual" {
                let m = Self.sampleMember("annual", exp: 1_828_436_000)
                member = m
                note = LicenseNote(plan: .annual, key: Self.sampleKey.replacingOccurrences(of: "gge1.", with: "ggm1."), memberPlan: "Annual", ends: m.ends)
            } else {
                engine = Self.sampleEngine
                note = LicenseNote(plan: .engine, key: Self.sampleKey)
            }
        case "unlocking": engine = Self.sampleEngine; unlocking = .engine; unlockFrozen = 0.7
        case "unlocked": engine = Self.sampleEngine
        case "member": member = Self.sampleMember("annual", exp: 1_828_436_000)
        case "ended": ended = Self.sampleMember("monthly", exp: 1_796_000_000)
        case "pastdue": member = Self.sampleMember("annual", exp: 1_828_436_000); renewState = .pastDue
        case "trouble": member = Self.sampleMember("monthly", exp: 1_797_300_000); renewState = .trouble
        default: break
        }
        badgePopover = Env.process["GG_POPOVER"] == "1"
        // GG_PASTE=1 opens "I have a license" with a sample, and says it doesn't check out.
        if Env.process["GG_PASTE"] == "1" {
            panelOpen = true
            showPaste = true
            paste = "gge1.eyJ2IjoxLCJwcm9kdWN0IjoiZ2xhc3NnYW1lcy1lbmdpbmUifQ.c2FtcGxl"
            error = EngineLicense.Failure.invalid.message
        }
        if Env.process["GG_ERROR"] == "1" {
            panelOpen = true
            error = "The payment page didn't load: the connection was refused"
        }
    }

    // MARK: The pill's reminder

    static let neverKey = "engine.pill.never", untilKey = "engine.pill.until"

    /// "No Thanks": put away for 7 days, or for good with "Never ask again". A snapshot stores nothing.
    func putAway(never forever: Bool) {
        let d = UserDefaults.standard
        let now = EnginePrompt.Choice(never: d.bool(forKey: Self.neverKey), until: d.double(forKey: Self.untilKey))
        let c = EnginePrompt.putAway(now, never: forever, snapshot: Snapshot.active)
        if !Snapshot.active { d.set(c.never, forKey: Self.neverKey); d.set(c.until, forKey: Self.untilKey) }
        pitchOpen = false
    }

    // MARK: The panel

    func open(_ p: Plan) {
        plan = p
        error = nil
        token = UUID()
        stage = .offer
        animate { panelOpen = true }
        NSApp.activate(ignoringOtherApps: true)
    }

    /// The billing panel: Stripe's portal in the same inset panel the purchase uses.
    func openBillingPanel() {
        error = nil
        token = UUID()
        stage = .billing
        animate { panelOpen = true }
        NSApp.activate(ignoringOtherApps: true)
    }

    func closePanel() {
        let wasBilling = stage == .billing
        error = nil
        token = UUID()
        animate { panelOpen = false }
        Task {
            try? await Task.sleep(for: .seconds(0.7))
            if !panelOpen { stage = .offer; portal = nil }
        }
        // A cancel or a plan switch in the portal changes the subscription: ask the store for the license it now allows.
        if wasBilling { Task { await sync(); await refreshBilling() } }
    }

    /// "Continue to payment": the panel grows into the checkout page.
    func proceed() {
        error = nil
        token = UUID()
        animate { stage = .paying }
    }

    /// The page said the payment is complete: finish up here, and close the panel with the key on screen.
    func completed(_ c: StoreLink.Complete) async {
        guard stage == .paying, let p = Plan(rawValue: c.plan) else { return }
        let mine = token
        pending(add: c.sessionId, plan: p)
        inFlight.insert(c.sessionId)
        defer { inFlight.remove(c.sessionId) }
        withAnimation(.easeOut(duration: 0.2)) { stage = .finishing }
        do {
            let license = try await Self.fetchLicense(session: c.sessionId, kind: p.kind)
            // If the panel was closed (or another purchase begun) meanwhile, the key is still saved, but nothing on screen
            // is touched.
            if unlock(license, quietly: mine != token) {
                pending(remove: c.sessionId)
            } else if mine == token {
                stage = .offer
            }
        } catch {
            let status = (error as? StoreError)?.status ?? 0
            if !PendingPurchases.keepAsking(afterStatus: status) { pending(remove: c.sessionId) }
            guard mine == token else { return }
            self.error = status == 400 || status == 404
                ? "We couldn't find that payment. If you were charged, use the key from your email."
                : "Your payment went through, but the key isn't here yet (\(Self.plain(error))). We'll keep trying, and the key is in your email."
        }
    }

    func checkoutFailed(_ why: String) {
        guard stage == .paying else { return }
        animate { stage = .offer }
        error = "The payment page didn't load: \(why)"
    }

    // MARK: Stored licenses

    /// Reads the saved licenses and checks them again (the app's first look, and again whenever it comes forward).
    func reload() {
        engine = nil
        if let text = EngineLicense.stored(), let key = EngineLicense.publicKey(), let p = EngineLicense.verify(text, key: key) { engine = p }
        member = nil
        ended = nil
        renewState = (UserDefaults.standard.string(forKey: Self.renewKey)).flatMap(Membership.RenewState.init(rawValue:))
        if let text = EngineLicense.stored(at: Membership.file), let key = EngineLicense.publicKey() {
            if let p = Membership.verify(text, key: key) { member = p } else if let p = Membership.read(text, key: key) { ended = p }
        }
    }

    func loadStored() {
        reload()
        if EngineLicense.stored() != nil, EngineLicense.publicKey() == nil { error = EngineLicense.Failure.noKey.message }
        else if EngineLicense.stored() != nil, engine == nil { error = "The saved license doesn't check out." }
    }

    /// Checks a license (an engine's or a membership's), saves it if it is good, and shows the result. A license that
    /// doesn't verify is never kept.
    @discardableResult
    func unlock(_ text: String, quietly: Bool = false) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            guard let key = EngineLicense.publicKey() else { throw EngineLicense.Failure.noKey }
            if t.hasPrefix(Membership.prefix) {
                guard let p = Membership.verify(t, key: key) else {
                    if Membership.read(t, key: key) != nil { throw Failure.over }
                    throw EngineLicense.Failure.invalid
                }
                try EngineLicense.save(t, to: Membership.file)
                member = p
                ended = nil
                stopping = false
                celebrate(.init(plan: Plan(rawValue: p.plan) ?? .annual, key: t, memberPlan: p.plan == "annual" ? "Annual" : "Monthly", ends: p.ends), quietly: quietly)
            } else {
                let p = try EngineLicense.verify(t)
                try EngineLicense.save(t)
                engine = p
                celebrate(.init(plan: .engine, key: t), quietly: quietly)
            }
            return true
        } catch let f as EngineLicense.Failure {
            if !quietly { error = f.message }
        } catch Failure.over {
            if !quietly { error = "That membership has ended." }
        } catch {
            if !quietly { self.error = "Couldn't save the license: \(error.localizedDescription)" }
        }
        return false
    }

    private enum Failure: Error { case over }

    /// The panel closes (the badge plays its animation), then the key card opens at the top of the section.
    private func celebrate(_ n: LicenseNote, quietly: Bool) {
        // A late answer from an earlier purchase leaves the panel, and the payment in it, alone: only the key card shows.
        if quietly {
            animate { note = n }
            return
        }
        error = nil
        paste = ""
        showPaste = false
        stage = .offer
        token = UUID()
        unlocking = n.plan
        animate { panelOpen = false }
        let mine = token
        Task {
            try? await Task.sleep(for: .seconds(0.55))
            animate { note = n }
            try? await Task.sleep(for: .seconds(1.4))
            if mine == token { unlocking = nil }
        }
    }

    func dismissNote() { animate { note = nil } }

    /// The unlock link (the email's, or the site's): only the exact scheme, host and path act.
    func handle(_ url: URL) {
        guard let license = EngineLicense.license(fromUnlock: url) else { return }
        unlock(license)
        surface += 1
    }

    func remove() {
        EngineLicense.remove()
        engine = nil
        error = nil
    }

    func removeMembership() {
        EngineLicense.remove(at: Membership.file)
        setRenew(nil)
        member = nil
        ended = nil
        stopping = false
    }

    // MARK: Purchases waiting on their key

    private func pending(add id: String, plan: Plan) {
        guard !fake else { return }
        let d = UserDefaults.standard
        d.set(PendingPurchases.encode(PendingPurchases.remember(PendingPurchases.decode(d.data(forKey: Self.pendingKey)), id: id, plan: plan.rawValue)), forKey: Self.pendingKey)
    }

    private func pending(remove id: String) {
        guard !fake else { return }
        let d = UserDefaults.standard
        d.set(PendingPurchases.encode(PendingPurchases.forget(PendingPurchases.decode(d.data(forKey: Self.pendingKey)), id: id)), forKey: Self.pendingKey)
    }

    /// Asks again about each purchase that finished without its key, quietly; the card opens when one works.
    func retryPending() async {
        guard !fake else { return }
        let d = UserDefaults.standard
        let list = PendingPurchases.live(PendingPurchases.decode(d.data(forKey: Self.pendingKey)))
        d.set(PendingPurchases.encode(list), forKey: Self.pendingKey)
        for item in list {
            guard let p = Plan(rawValue: item.plan), !inFlight.contains(item.id) else { continue }
            inFlight.insert(item.id)
            defer { inFlight.remove(item.id) }
            do {
                let license = try await Self.fetchLicense(session: item.id, kind: p.kind, wait: 1)
                if unlock(license, quietly: panelOpen) { pending(remove: item.id) }
            } catch let e as StoreError {
                if !PendingPurchases.keepAsking(afterStatus: e.status) { pending(remove: item.id) }
            } catch {}
        }
        // A quiet retry's failures aren't shown.
        if !panelOpen { error = nil }
    }

    // MARK: The store

    private static func plain(_ e: Error) -> String {
        if let s = e as? StoreError { return s.text }
        return e.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines).lowercasedFirst
    }

    struct StoreError: Error {
        var text: String
        /// The store's HTTP status, or 0 when it didn't answer.
        var status = 0
    }

    /// The license for a paid session. It is ready on the first call almost always; on 402 this asks again every
    /// 250 ms for up to `wait` seconds.
    static func fetchLicense(session id: String, kind: StoreLink.Kind, wait: TimeInterval = 5) async throws -> String {
        guard StoreLink.isSession(id), var c = URLComponents(url: EngineLicense.storeURL.appendingPathComponent(kind.licensePath), resolvingAgainstBaseURL: false) else {
            throw StoreError(text: "the purchase id looks wrong", status: 400)
        }
        c.queryItems = [URLQueryItem(name: "session_id", value: id)]
        let deadline = Date().addingTimeInterval(wait)
        while true {
            var req = URLRequest(url: c.url!, timeoutInterval: 10)
            req.httpMethod = "GET"
            let data: Data, resp: URLResponse
            do { (data, resp) = try await URLSession.shared.data(for: req) } catch {
                throw StoreError(text: "the store didn't answer", status: 0)
            }
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if code == 200 {
                if let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let l = o["license"] as? String, !l.isEmpty { return l }
                throw StoreError(text: "the store's answer had no license", status: 200)
            }
            guard code == 402 else { throw StoreError(text: "the store answered \(code)", status: code) }
            guard Date() < deadline else { throw StoreError(text: "the payment hasn't cleared yet", status: 402) }
            try await Task.sleep(for: .milliseconds(250))
        }
    }

    // MARK: Staying in sync

    /// On launch, and whenever the app becomes active: the saved licenses are checked again, a membership near its end is
    /// renewed, and a purchase still waiting on its key is asked about. At most one runs at a time.
    func sync() async {
        guard !fake, !syncing else { return }
        syncing = true
        defer { syncing = false }
        reload()
        await refreshMembership()
        await retryPending()
    }

    /// And once an hour while the app is open.
    func maintain() async {
        guard !fake else { return }
        await sync()
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(3600))
            await sync()
        }
    }

    private static let askedKey = "membership.lastAsked"

    private func setRenew(_ r: Membership.RenewState?) {
        renewState = r
        guard !fake else { return }
        if let r { UserDefaults.standard.set(r.rawValue, forKey: Self.renewKey) } else { UserDefaults.standard.removeObject(forKey: Self.renewKey) }
    }

    /// The one calm line about renewing, if there is one.
    var renewNote: String? {
        guard let p = member ?? ended else { return nil }
        return Membership.renewalNote(renewState, exp: p.exp)
    }

    func refreshMembership() async {
        let now = Date()
        if let m = member, now.timeIntervalSince1970 >= TimeInterval(m.exp) { member = nil; ended = m }
        guard let p = member ?? ended, let text = EngineLicense.stored(at: Membership.file) else { return }
        let last = UserDefaults.standard.object(forKey: Self.askedKey) as? Date
        guard Membership.refreshDue(exp: p.exp, lastAsked: last, now: now) else { return }
        var req = URLRequest(url: EngineLicense.storeURL.appendingPathComponent("api/membership/refresh"), timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["license": text])
        // Whatever the answer (even none), the next ask is a day away.
        UserDefaults.standard.set(now, forKey: Self.askedKey)
        let data: Data?, code: Int
        if let (d, r) = try? await URLSession.shared.data(for: req) { data = d; code = (r as? HTTPURLResponse)?.statusCode ?? 0 } else { data = nil; code = 0 }
        switch Membership.outcome(status: code, body: data) {
        case .renewed:
            guard let data, let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let l = o["license"] as? String,
                  let key = EngineLicense.publicKey(), let fresh = Membership.verify(l, key: key), Membership.accepts(fresh: fresh, replacing: p),
                  (try? EngineLicense.save(l, to: Membership.file)) != nil else { setRenew(.trouble); return }
            member = fresh
            ended = nil
            stopping = false
            setRenew(nil)
        case .ended:
            setRenew(nil)
            if now.timeIntervalSince1970 >= TimeInterval(p.exp) { member = nil; ended = p } else { stopping = true }
        case .pastDue:
            setRenew(.pastDue)
        case .trouble:
            setRenew(.trouble)
        }
    }

    /// Development only: when the store signs with a key other than the one this app carries, say so.
    func loadHint() async {
        guard !fake, EngineLicense.storeURL.absoluteString != EngineLicense.productionStore else { return }
        var req = URLRequest(url: EngineLicense.storeURL.appendingPathComponent("api/engine/public-key"), timeoutInterval: 5)
        req.httpMethod = "GET"
        guard let (data, _) = try? await URLSession.shared.data(for: req),
              let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let key = o["key"] as? String, !key.isEmpty else { return }
        let host = EngineLicense.storeURL.host ?? "the store"
        if EngineLicense.keyText.isEmpty {
            hint = "Development: the store at \(host) signs with key \(key.prefix(12))…. Set GG_LICENSE_PUBKEY to it to check licenses."
        } else if EngineLicense.keyText != key {
            hint = "Development: the store at \(host) signs with a different key than GG_LICENSE_PUBKEY."
        }
    }
}

private extension String {
    var lowercasedFirst: String { prefix(1).lowercased() + dropFirst() }
}

// MARK: - Wordmarks

/// "GlassGames" in ink and the product's name in gold: the two-tone mark of the pill, the sheet and the badge.
func twoTone(_ lead: String, _ accent: String) -> Text {
    Text(lead).foregroundStyle(GG.ink) + Text(accent).foregroundStyle(GG.gold)
}

/// Gold struck into a rounded tile: the badge the logo turns into on unlock.
struct GoldTile: View {
    var symbol: String
    var size: CGFloat = 96

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
        ZStack {
            shape.fill(LinearGradient(stops: [
                .init(color: Color(hex: 0xfbe3a0), location: 0),
                .init(color: Color(hex: 0xf0c15c), location: 0.45),
                .init(color: Color(hex: 0xc4953a), location: 0.56),
                .init(color: Color(hex: 0xe2b455), location: 1),
            ], startPoint: .top, endPoint: .bottom))
            shape.fill(RadialGradient(colors: [Color.white.opacity(0.8), Color.white.opacity(0)], center: UnitPoint(x: 0.3, y: -0.5), startRadius: 0, endRadius: size))
            shape.strokeBorder(LinearGradient(colors: [Color.white.opacity(0.9), Color.white.opacity(0), Color.black.opacity(0.2)], startPoint: .top, endPoint: .bottom), lineWidth: 1)
            Image(systemName: symbol)
                .font(.system(size: size * 0.42, weight: .semibold))
                .foregroundStyle(Color(hex: 0x3a2a08))
                .shadow(color: .white.opacity(0.5), radius: 0, y: 1)
        }
        .frame(width: size, height: size)
        .background { shape.inset(by: -1).fill(Color.black.opacity(0.7)) }
        .shadow(color: GG.gold.opacity(0.35), radius: 22)
        .shadow(color: .black.opacity(0.6), radius: 14, y: 10)
        .accessibilityHidden(true)
    }
}

// MARK: - The foot of the sidebar

/// The pill ("Buy GlassGames Engine", with "Or become a member" under it), or the badge once something is bought.
struct EngineFoot: View {
    @Environment(UpgradeModel.self) private var um
    @AppStorage("engine.pill.never") private var never = false
    @AppStorage("engine.pill.until") private var until = 0.0

    private var choice: EnginePrompt.Choice { Snapshot.active ? .init() : .init(never: never, until: until) }

    var body: some View {
        VStack(spacing: 7) {
            if um.member != nil {
                FootBadge(accent: "Member", symbol: "checkmark.seal.fill")
                if let n = um.renewNote { RenewNote(text: n) }
            } else if um.engine != nil {
                FootBadge(accent: "Engine", symbol: "checkmark.seal.fill")
            } else if um.ended != nil {
                FootBadge(accent: "Member", symbol: "clock.badge.exclamationmark", ended: true)
                if let n = um.renewNote { RenewNote(text: n) }
            } else if um.forcePill || EnginePrompt.showsPill(choice) {
                EnginePill()
                Button("Or become a member") { um.open(.annual) }
                    .buttonStyle(QuietKey())
                    .font(.system(size: 11.5))
            }
        }
    }

}

/// The one calm line about a membership that is renewing slowly.
private struct RenewNote: View {
    var text: String
    var body: some View {
        Text(text).font(.system(size: 11)).foregroundStyle(GG.ink3)
            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
    }
}

private struct EnginePill: View {
    @Environment(UpgradeModel.self) private var um
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion || Snapshot.active)) { ctx in
            let t = ctx.date.timeIntervalSinceReferenceDate
            // The shimmer crosses in about a second and rests for the rest of each 3.6-second turn.
            let turn = (t.truncatingRemainder(dividingBy: 3.6)) / 3.6
            let sweep = Snapshot.active ? 0.5 : (reduceMotion ? -1 : turn * 2.4 - 0.2)
            let pulse = reduceMotion || Snapshot.active ? 0.6 : 0.5 + 0.5 * sin(t * 1.7)
            pill(sweep: sweep, pulse: pulse)
        }
        .frame(height: 36)
        .background { PitchAnchor() }
    }

    private func pill(sweep: Double, pulse: Double) -> some View {
        let shape = RoundedRectangle(cornerRadius: 13, style: .continuous)
        return HStack(spacing: 0) {
            Button { um.open(.engine) } label: {
                HStack(spacing: 7) {
                    Image(systemName: "sparkles").font(.system(size: 12.5, weight: .semibold)).foregroundStyle(GG.gold)
                    (Text("Buy ").foregroundStyle(GG.ink) + twoTone("GlassGames ", "Engine"))
                        .font(.system(size: 12, weight: .semibold))
                        .lineLimit(1).minimumScaleFactor(0.8)
                    Spacer(minLength: 0)
                }
                .padding(.leading, 11)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Buy GlassGames Engine")
            Button { um.pitchOpen.toggle() } label: {
                Image(systemName: "xmark").font(.system(size: 8.5, weight: .bold)).foregroundStyle(GG.ink2)
                    .frame(width: 26, height: 36).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("About GlassGames Engine")
        }
        .frame(height: 36)
        .background {
            ZStack {
                shape.fill(LinearGradient(colors: [Color(hex: 0x26232d), Color(hex: 0x1b1a20)], startPoint: .top, endPoint: .bottom))
                shape.fill(LinearGradient(colors: [Color(hex: 0x8f86d6).opacity(0.14), GG.gold.opacity(0.12)], startPoint: .leading, endPoint: .trailing))
                GeometryReader { g in
                    LinearGradient(colors: [.clear, Color.white.opacity(0.2), .clear], startPoint: .leading, endPoint: .trailing)
                        .frame(width: 56)
                        .rotationEffect(.degrees(12))
                        .offset(x: sweep * (g.size.width + 56) - 56, y: -6)
                        .frame(height: g.size.height + 12)
                        .opacity(sweep >= -0.1 && sweep <= 1.1 ? 1 : 0)
                }
                .clipShape(shape)
                shape.strokeBorder(LinearGradient(colors: [Color(hex: 0xa59ce0).opacity(0.7), GG.gold.opacity(0.85)], startPoint: .leading, endPoint: .trailing), lineWidth: 1)
            }
            .shadow(color: GG.gold.opacity(0.14 + 0.16 * pulse), radius: 9 + 4 * pulse)
        }
    }
}

/// The pitch for "Buy GlassGames Engine": a popover from the pill's × (inline in a snapshot, which can't show a popover).
private struct PitchAnchor: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        @Bindable var um = um
        Color.clear
            .popover(isPresented: Binding(get: { um.pitchOpen && !Snapshot.active }, set: { um.pitchOpen = $0 }), arrowEdge: .top) {
                PitchCard().background(Color(hex: 0x17171a))
            }
            .overlay(alignment: .bottomLeading) {
                if Snapshot.active && um.pitchOpen {
                    PitchCard()
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color(hex: 0x1b1b20)))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.white.opacity(0.1)))
                        .shadow(color: .black.opacity(0.6), radius: 18, y: 8)
                        .fixedSize()
                        .offset(y: -46)
                }
            }
    }
}

private struct PitchCard: View {
    @Environment(UpgradeModel.self) private var um
    @State private var never = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            twoTone("GlassGames ", "Engine").font(.system(size: 14, weight: .semibold))
            VStack(alignment: .leading, spacing: 4) {
                Text("A real game engine your coding agent drives, start to finish.")
                Text("Deterministic, with replays. $5, once.")
            }
            .font(.system(size: 12)).foregroundStyle(GG.ink2)
            .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button("Buy") { um.pitchOpen = false; um.open(.engine) }.buttonStyle(SilverKey())
                Button("No Thanks") { um.putAway(never: never) }.buttonStyle(GraphiteKey())
            }
            .padding(.top, 2)
            Toggle("Never ask again", isOn: $never)
                .toggleStyle(.checkbox)
                .font(.system(size: 12)).foregroundStyle(GG.ink2)
        }
        .padding(16)
        .frame(width: 270, alignment: .leading)
    }
}

/// What this Mac has: "GlassGames Engine" or "GlassGames Member" with a check, and a small status popover.
private struct FootBadge: View {
    @Environment(UpgradeModel.self) private var um
    var accent: String
    var symbol: String
    var ended = false

    var body: some View {
        @Bindable var um = um
        let shape = RoundedRectangle(cornerRadius: 13, style: .continuous)
        Button { um.badgePopover.toggle() } label: {
            HStack(spacing: 8) {
                Group {
                    if um.unlocking != nil, !ended { UnlockFlip() } else {
                        Image(systemName: symbol).font(.system(size: 13, weight: .semibold)).foregroundStyle(ended ? GG.amber : GG.gold)
                    }
                }
                .frame(width: 22, height: 22)
                (ended ? Text(um.renewState == .trouble ? "Renewal pending" : "Membership ended").foregroundStyle(GG.ink2) : twoTone("GlassGames ", accent))
                    .font(.system(size: 12, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.8)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 11).frame(height: 36).frame(maxWidth: .infinity)
            .background {
                shape.fill(Color.white.opacity(0.04))
                    .overlay { shape.strokeBorder(GG.gold.opacity(ended ? 0.25 : 0.55), lineWidth: 1) }
                    .shadow(color: GG.gold.opacity(ended ? 0 : 0.18), radius: 8)
            }
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .overlay { if um.unlocking != nil, !ended { UnlockRing() } }
        .popover(isPresented: Binding(get: { um.badgePopover && !Snapshot.active }, set: { um.badgePopover = $0 }), arrowEdge: .top) {
            BadgeStatus().background(Color(hex: 0x17171a))
        }
        .overlay(alignment: .bottomLeading) {
            if Snapshot.active && um.badgePopover {
                BadgeStatus()
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color(hex: 0x1b1b20)))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.white.opacity(0.1)))
                    .shadow(color: .black.opacity(0.6), radius: 18, y: 8)
                    .fixedSize()
                    .offset(y: -46)
            }
        }
    }
}

private struct BadgeStatus: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let m = um.member {
                twoTone("GlassGames ", "Member").font(.system(size: 14, weight: .semibold))
                VStack(alignment: .leading, spacing: 7) {
                    row("Plan", m.plan == "annual" ? "Annual" : "Monthly")
                    row(um.stopping ? "Ends" : "Renews", m.ends.formatted(date: .long, time: .omitted))
                }
                ManageBillingButton()
                EngineInstallRow()
                Button("Remove membership") { um.badgePopover = false; um.removeMembership() }.buttonStyle(QuietKey())
            } else if let e = um.engine {
                twoTone("GlassGames ", "Engine").font(.system(size: 14, weight: .semibold))
                VStack(alignment: .leading, spacing: 7) {
                    row("Purchase", e.purchase, mono: true)
                    row("Date", e.date.formatted(date: .long, time: .omitted))
                }
                EngineInstallRow()
                ManageBillingButton()
                Button("Become a member") { um.badgePopover = false; um.open(.annual) }.buttonStyle(GraphiteKey())
                Button("Remove license") { um.badgePopover = false; um.remove() }.buttonStyle(QuietKey())
            } else if let m = um.ended {
                twoTone("GlassGames ", "Member").font(.system(size: 14, weight: .semibold))
                Text(um.renewNote ?? "Your membership ended on \(m.ends.formatted(date: .long, time: .omitted)).")
                    .font(.system(size: 12)).foregroundStyle(GG.ink2).fixedSize(horizontal: false, vertical: true)
                Button("Renew membership") { um.badgePopover = false; um.open(.annual) }.buttonStyle(SilverKey())
                Button("Remove membership") { um.badgePopover = false; um.removeMembership() }.buttonStyle(QuietKey())
            }
        }
        .padding(16)
        .frame(width: 310, alignment: .leading)
    }

    private func row(_ label: String, _ value: String, mono: Bool = false) -> some View {
        HStack(spacing: 10) {
            Text(label).font(.system(size: 12)).foregroundStyle(GG.ink3).frame(width: 62, alignment: .leading)
            Text(value).font(mono ? GG.mono : .system(size: 12.5)).foregroundStyle(mono ? GG.sage : GG.ink)
        }
    }
}

// MARK: - The purchase panel

/// An inset raised panel over the current section (the sidebar stays): the plans, then, after "Continue to payment", the
/// site's checkout page in a web view, then "Finishing…". It grows from one to the next and closes toward the badge.
struct PurchasePanel: View {
    @Environment(UpgradeModel.self) private var um
    var size: CGSize

    private var paying: Bool { um.stage != .offer }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let full = CGSize(width: size.width - 36, height: size.height - 36)
        Group {
            switch um.stage {
            case .offer: Offer()
            case .paying: Paying()
            case .finishing: Finishing()
            case .billing: BillingPanelView()
            }
        }
        .frame(width: paying ? full.width : min(600, full.width), height: paying ? full.height : min(full.height, 560), alignment: .top)
        .background { shape.fill(Color(hex: 0x17171a)) }
        .overlay { shape.strokeBorder(LinearGradient(colors: [Color.white.opacity(0.13), Color.white.opacity(0.05)], startPoint: .top, endPoint: .bottom)) }
        .clipShape(shape)
        .shadow(color: .black.opacity(0.55), radius: 26, y: 14)
        .frame(width: size.width, height: size.height)
        .task { await um.loadHint() }
    }
}

private struct PanelTitle: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Group {
                um.plan.isMembership ? twoTone("Upgrade to GlassGames ", "Membership") : twoTone("Buy GlassGames ", "Engine")
            }
            .font(.system(size: 22, weight: .semibold))
            Text(um.plan.isMembership
                 ? "Everything in the engine, and every premium pack as it arrives, for as long as you are a member."
                 : "A real game engine for teams that build with coding agents: your agent drives it, start to finish.")
                .font(.system(size: 13)).foregroundStyle(GG.ink2)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct PanelError: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        if let e = um.error {
            Label(e, systemImage: "exclamationmark.triangle.fill")
                .font(.system(size: 12.5)).foregroundStyle(GG.amber)
                .lineLimit(3).fixedSize(horizontal: false, vertical: true)
        } else if let h = um.hint {
            Text(h).font(.system(size: 11.5)).foregroundStyle(GG.ink3).fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct Offer: View {
    @Environment(UpgradeModel.self) private var um

    private let points: [(String, String)] = [
        ("equal.circle", "Deterministic, with replays"),
        ("terminal", "A headless runner and an MCP server for your agent"),
        ("cube", "An isometric toolkit"),
        ("brain.head.profile", "Memory for your agents, through GlassWitness"),
    ]

    private var plans: [Plan] { um.engineUnlocked ? [.monthly, .annual] : Plan.allCases }

    var body: some View {
        @Bindable var um = um
        VStack(alignment: .leading, spacing: 0) {
            PanelTitle().padding(.horizontal, 28).padding(.top, 26)
            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(spacing: 8) { ForEach(plans) { PlanCard(plan: $0) } }
                    VStack(alignment: .leading, spacing: 7) {
                        ForEach(points, id: \.1) { p in
                            HStack(spacing: 10) {
                                Image(systemName: p.0).font(.system(size: 12, weight: .medium)).frame(width: 18).foregroundStyle(GG.sage)
                                Text(p.1).font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                            }
                        }
                    }
                    .padding(.leading, 2)
                    LicenseDisclosure(open: $um.showPaste) {
                        VStack(alignment: .leading, spacing: 10) {
                            TextField("gge1.… or ggm1.…", text: $um.paste, axis: .vertical)
                                .textFieldStyle(.plain)
                                .font(GG.mono).foregroundStyle(GG.sage)
                                .lineLimit(2...4)
                                .padding(10).well(radius: 10)
                            HStack {
                                Button("Unlock") { um.unlock(um.paste) }
                                    .buttonStyle(GraphiteKey())
                                    .disabled(um.paste.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                                Spacer()
                            }
                        }
                        .padding(.top, 10)
                    }
                }
                .padding(.horizontal, 28).padding(.top, 16).padding(.bottom, 8)
            }
            VStack(alignment: .leading, spacing: 12) {
                PanelError()
                Rectangle().fill(Color.white.opacity(0.07)).frame(height: 1)
                HStack {
                    Button("Cancel") { um.closePanel() }.buttonStyle(GraphiteKey()).keyboardShortcut(.cancelAction)
                    Spacer()
                    Button("Continue to payment") { um.proceed() }.buttonStyle(SilverKey())
                }
            }
            .padding(.horizontal, 28).padding(.top, 8).padding(.bottom, 22)
        }
    }
}

/// The header of the checkout: the plan and its price, and an × that cancels.
private struct Paying: View {
    @Environment(UpgradeModel.self) private var um

    private var line: String {
        switch um.plan { case .engine: "$5, once"; case .monthly: "$20 a month"; case .annual: "$15 a month, billed $180 a year" }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                (um.plan.isMembership ? twoTone("GlassGames ", "Membership") : twoTone("GlassGames ", "Engine")).font(.system(size: 14, weight: .semibold))
                Text(line).font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                Spacer()
                Button { um.closePanel() } label: {
                    Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(GG.ink2)
                        .frame(width: 28, height: 28).background(Circle().fill(Color.white.opacity(0.07))).contentShape(Circle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
                .accessibilityLabel("Cancel the purchase")
            }
            .padding(.horizontal, 20).frame(height: 52)
            Rectangle().fill(Color.white.opacity(0.07)).frame(height: 1)
            Group {
                if Snapshot.active {
                    // A picture loads nothing from the network: a placeholder stands where the page would be.
                    VStack(spacing: 10) {
                        Image(systemName: "creditcard").font(.system(size: 30, weight: .light)).foregroundStyle(GG.ink3)
                        Text("glassgames.dev checkout loads here").font(.system(size: 13.5, weight: .medium)).foregroundStyle(GG.ink2)
                        Text("Stripe Embedded Checkout, inside this panel.").font(.system(size: 12)).foregroundStyle(GG.ink3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(GG.well)
                } else if let url = StoreLink.checkoutPage(plan: um.plan.rawValue) {
                    CheckoutWeb(url: url, plan: um.plan.rawValue) { c in Task { await um.completed(c) } } onFail: { um.checkoutFailed($0) }
                } else {
                    Text("The checkout page's address isn't valid.").foregroundStyle(GG.amber).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
    }
}

private struct Finishing: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(spacing: 14) {
            Spacer()
            if um.error == nil {
                ProgressView().controlSize(.regular)
                Text("Finishing…").font(.system(size: 15, weight: .medium)).foregroundStyle(GG.ink)
                Text("Your payment went through. Getting your key.").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
            } else {
                Image(systemName: "checkmark.circle").font(.system(size: 30, weight: .light)).foregroundStyle(GG.sage)
                PanelError().frame(maxWidth: 420)
                Button("Close") { um.closePanel() }.buttonStyle(GraphiteKey()).padding(.top, 4)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }
}

// MARK: - The key, in the window

/// The license, at the top of the section after a purchase: the key, a Copy key, and where else it went.
struct LicenseCard: View {
    @Environment(UpgradeModel.self) private var um
    var note: LicenseNote
    @State private var copied = false

    var body: some View {
        let member = note.plan.isMembership
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: "checkmark.seal.fill").font(.system(size: 15)).foregroundStyle(GG.gold)
                Text(member ? "Welcome, member" : "You're all set").font(.system(size: 16, weight: .semibold)).foregroundStyle(GG.ink)
                if member, let p = note.memberPlan, let d = note.ends {
                    Text("\(p) plan, renews \(d.formatted(date: .long, time: .omitted))").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                }
                Spacer()
                Button { um.dismissNote() } label: {
                    Image(systemName: "xmark").font(.system(size: 9.5, weight: .bold)).foregroundStyle(GG.ink2)
                        .frame(width: 24, height: 24).contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss")
            }
            HStack(alignment: .top, spacing: 10) {
                Text(note.key)
                    .font(.system(size: 11, design: .monospaced)).foregroundStyle(GG.sage)
                    .lineLimit(3).truncationMode(.middle).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button(copied ? "Copied" : "Copy") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(note.key, forType: .string)
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { copied = false }
                }
                .buttonStyle(GraphiteKey(compact: true))
            }
            .padding(12).well()
            Text("We also emailed this to you.").font(.system(size: 12)).foregroundStyle(GG.ink3)
            EngineInstallRow()
            ManageBillingButton()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .raised(radius: 14)
        .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(GG.gold.opacity(0.5), lineWidth: 1) }
    }
}

/// "Manage billing": Stripe's portal (cancel, switch monthly or annual, update the card), when the store has a billing account.
struct ManageBillingButton: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if um.billingAvailable {
                Button { Task { await um.openBilling() } } label: {
                    HStack(spacing: 6) {
                        if um.billingBusy { ProgressView().controlSize(.small) }
                        Text("Manage billing")
                    }
                }
                .buttonStyle(GraphiteKey())
                .disabled(um.billingBusy)
                if let e = um.billingError { Text(e).font(.system(size: 11.5)).foregroundStyle(GG.amber).fixedSize(horizontal: false, vertical: true) }
            }
        }
        .task { await um.refreshBilling() }
    }
}

private struct PlanCard: View {
    @Environment(UpgradeModel.self) private var um
    var plan: Plan

    private var on: Bool { um.plan == plan }

    private var title: String {
        switch plan { case .engine: "GlassGames Engine"; case .monthly: "Membership, monthly"; case .annual: "Membership, annual" }
    }
    private var caption: String {
        switch plan {
        case .engine: "For your studio, yours to keep."
        case .monthly: "Includes the engine and every premium pack as they arrive."
        case .annual: "Billed $180 a year. Includes the engine and every premium pack as they arrive."
        }
    }
    private var price: String { plan == .engine ? "$5" : plan == .monthly ? "$20" : "$15" }
    private var unit: String { plan == .engine ? "once" : "a month" }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        Button { um.plan = plan } label: {
            HStack(alignment: .center, spacing: 12) {
                ZStack {
                    Circle().strokeBorder(on ? GG.gold : GG.ink3, lineWidth: 1.5).frame(width: 17, height: 17)
                    if on { Circle().fill(GG.gold).frame(width: 9, height: 9) }
                }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 8) {
                        Text(title).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(GG.ink)
                        if plan == .annual {
                            Text("Save 25%").font(.system(size: 10.5, weight: .bold)).foregroundStyle(GG.engraved)
                                .padding(.horizontal, 7).padding(.vertical, 2).background(Capsule().fill(GG.gold))
                        }
                    }
                    Text(caption).font(.system(size: 12)).foregroundStyle(GG.ink2)
                        .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 0) {
                    Text(price).font(.system(size: 20, weight: .semibold)).foregroundStyle(GG.ink)
                    Text(unit).font(.system(size: 11)).foregroundStyle(GG.ink3)
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .raised(radius: 12)
            .overlay { if on { shape.strokeBorder(GG.gold.opacity(0.85), lineWidth: 1.5) } }
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

private struct LicenseDisclosure<Content: View>: View {
    @Binding var open: Bool
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(.easeOut(duration: 0.15)) { open.toggle() } } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text("I have a license").font(.system(size: 12.5, weight: .medium))
                }
                .foregroundStyle(GG.ink2).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open { content }
        }
    }
}

// MARK: - Paying, inside the app

/// The site's checkout page (Stripe Embedded Checkout). It stays on the site and Stripe's domains; any other link opens in
/// the default browser. The page's one message, from the site's own origin, says the payment is complete.
private struct CheckoutWeb: NSViewRepresentable {
    var url: URL
    var plan: String
    var onComplete: (StoreLink.Complete) -> Void
    var onFail: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(plan: plan, onComplete: onComplete, onFail: onFail) }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(context.coordinator, name: "glassgames")
        let v = WKWebView(frame: .zero, configuration: config)
        v.navigationDelegate = context.coordinator
        v.setValue(false, forKey: "drawsBackground")
        v.load(URLRequest(url: url))
        return v
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}

    static func dismantleNSView(_ nsView: WKWebView, coordinator: Coordinator) {
        nsView.configuration.userContentController.removeScriptMessageHandler(forName: "glassgames")
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        let plan: String
        let onComplete: (StoreLink.Complete) -> Void
        let onFail: (String) -> Void
        private var done = false

        init(plan: String, onComplete: @escaping (StoreLink.Complete) -> Void, onFail: @escaping (String) -> Void) {
            self.plan = plan; self.onComplete = onComplete; self.onFail = onFail
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            let o = message.frameInfo.securityOrigin
            guard !done, let c = StoreLink.completion(body: message.body, frameScheme: o.protocol, frameHost: o.host, framePort: o.port, isMainFrame: message.frameInfo.isMainFrame, expecting: plan) else { return }
            done = true
            onComplete(c)
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let u = navigationAction.request.url else { decisionHandler(.cancel); return }
            let main = navigationAction.targetFrame?.isMainFrame ?? true
            if StoreLink.allowsNavigation(u, mainFrame: main) {
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
            // A link out of the page (terms, a receipt) opens in the browser; a frame the page made on its own is refused.
            if navigationAction.navigationType == .linkActivated, ["http", "https"].contains(u.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(u) }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail(error) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail(error) }

        private func fail(_ error: Error) {
            let e = error as NSError
            if e.domain == NSURLErrorDomain, e.code == NSURLErrorCancelled { return }
            if e.domain == "WebKitErrorDomain", e.code == 102 { return }
            onFail(e.localizedDescription.prefix(1).lowercased() + e.localizedDescription.dropFirst())
        }
    }
}

// MARK: - The badge's own animation

/// About 1.5 seconds, in the badge's place and nowhere else: the GlassGames tile turns over into the gold badge and a ring of
/// light leaves it. With Reduce Motion it is a plain fade.
private struct UnlockFlip: View {
    @Environment(UpgradeModel.self) private var um
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var t = 0.0

    var body: some View {
        let p = um.unlockFrozen ?? t
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        ZStack {
            shape.fill(GG.silver)
                .overlay { Image(systemName: "gamecontroller").font(.system(size: 11, weight: .semibold)).foregroundStyle(Color(hex: 0x24262b)) }
                .opacity(p < 0.5 ? (reduceMotion ? 1 - p * 2 : 1) : 0)
                .scaleEffect(x: reduceMotion ? 1 : max(0.001, cos(min(p, 0.5) * .pi)))
            shape.fill(LinearGradient(colors: [Color(hex: 0xfbe3a0), GG.gold, Color(hex: 0xc4953a)], startPoint: .top, endPoint: .bottom))
                .overlay { Image(systemName: "checkmark.seal.fill").font(.system(size: 12, weight: .semibold)).foregroundStyle(Color(hex: 0x3a2a08)) }
                .opacity(p >= 0.5 ? (reduceMotion ? (p - 0.5) * 2 : 1) : 0)
                .scaleEffect(x: reduceMotion ? 1 : max(0.001, -cos(max(p, 0.5) * .pi)))
        }
        .frame(width: 22, height: 22)
        .shadow(color: GG.gold.opacity(0.5 * p), radius: 6)
        .onAppear {
            guard um.unlockFrozen == nil else { return }
            withAnimation(reduceMotion ? .easeInOut(duration: 0.5) : .easeInOut(duration: 1.1)) { t = 1 }
        }
    }
}

/// A ring of light that leaves the badge as it unlocks.
private struct UnlockRing: View {
    @Environment(UpgradeModel.self) private var um
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var t = 0.0

    var body: some View {
        let p = um.unlockFrozen ?? t
        RoundedRectangle(cornerRadius: 13, style: .continuous)
            .strokeBorder(GG.gold.opacity(reduceMotion ? 0 : max(0, 0.8 - p * 0.8)), lineWidth: 2)
            .scaleEffect(x: 1 + p * 0.12, y: 1 + p * 0.5)
            .allowsHitTesting(false)
            .onAppear {
                guard um.unlockFrozen == nil else { return }
                withAnimation(.easeOut(duration: 1.2)) { t = 1 }
            }
    }
}

struct UpgradeCommands: Commands {
    var um: UpgradeModel
    var model: SetupModel

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button("Buy GlassGames Engine…") { um.open(.engine) }.disabled(um.engineUnlocked || !model.home)
            Button("Upgrade to GlassGames Membership…") { um.open(.annual) }.disabled(um.member != nil || !model.home)
        }
    }
}
