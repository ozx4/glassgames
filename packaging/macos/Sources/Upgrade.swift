import AppKit
import SwiftUI
import WebKit

// GlassGames Engine and Membership: bought in the app (a Stripe Checkout page inside the sheet) or on the website, then
// unlocked by a signed license (EngineLicense and Membership in Engine.swift). Nothing here is a terminal.
//
// The store's contract (the engine's; the membership's has the same shape under /api/membership):
//   POST {store}/api/engine/checkout {"from":"app"}            -> {"url": ...}, the Checkout page
//   POST {store}/api/membership/checkout {"plan":..,"from":"app"}
//   GET  {store}/api/engine/license?session_id=cs_...          -> {"license": "gge1...."}, 402 until paid
//   GET  {store}/api/membership/license?session_id=cs_...      -> {"license": "ggm1....", "plan", "expires"}
//   POST {store}/api/membership/refresh {"license": ...}        -> a fresh license, or 402 when the membership ended
// The Checkout page ends on the site's /engine/thanks/ or /membership/thanks/ with session_id=cs_...; the sheet's web
// view cancels that navigation and fetches the license itself (StoreLink.session).

enum Plan: String, CaseIterable, Identifiable {
    case engine, monthly, annual
    var id: String { rawValue }
    var kind: StoreLink.Kind { self == .engine ? .engine : .membership }
    var isMembership: Bool { self != .engine }
}

@MainActor @Observable
final class UpgradeModel {
    static let shared = UpgradeModel()

    enum Stage: Equatable { case offer, starting, paying(URL), confirming }

    /// What this Mac has unlocked.
    var engine: EngineLicense.Payload?
    var member: Membership.Payload?
    /// A membership that ran out (its renewal failed or it was cancelled): shown plainly as ended.
    var ended: Membership.Payload?
    /// The subscription stopped renewing but its license still runs to the date shown.
    var stopping = false

    var plan: Plan = .engine
    var showSheet = false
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
    /// The animation playing now, for the engine or for the membership.
    var unlocking: Plan?
    var unlockFrozen: Double?
    private var pendingSession: (id: String, plan: Plan)?

    let fake = Env.process["GG_FAKE"] == "1"

    var engineUnlocked: Bool { engine != nil || member != nil }

    init() {
        if fake, let s = Env.process["GG_ENGINE"] {
            seed(s)
        } else if !fake || Env.process["GG_LICENSE_FILE"] != nil || Env.process["GG_MEMBERSHIP_FILE"] != nil {
            loadStored()
        }
    }

    // MARK: Demo states (GG_FAKE=1 GG_STEP=manage GG_ENGINE=pill|pitch|sheet|plans|checkout|unlocking|unlocked|member|ended)

    private static let sampleEngine = EngineLicense.Payload(v: 1, product: "glassgames-engine", sku: "engine", purchase: "9f3a1c7e52b04d68", iat: 1_796_900_000)
    private static func sampleMember(_ plan: String, exp: Int) -> Membership.Payload {
        Membership.Payload(v: 1, product: "glassgames-membership", plan: plan, member: "4be07a19c3d85f26", iat: exp - 365 * 86_400, exp: exp)
    }

    private func seed(_ state: String) {
        switch state {
        case "pill": forcePill = true
        case "pitch": forcePill = true; pitchOpen = true
        case "sheet": showSheet = true
        case "plans": showSheet = true; plan = .annual
        case "checkout": showSheet = true; stage = .paying(URL(string: "https://checkout.stripe.com/c/pay/cs_test_sample")!)
        case "unlocking": engine = Self.sampleEngine; unlocking = .engine; unlockFrozen = 0.78
        case "unlocked": engine = Self.sampleEngine
        case "member": member = Self.sampleMember("annual", exp: 1_828_436_000)
        case "ended": ended = Self.sampleMember("monthly", exp: 1_796_000_000)
        default: break
        }
        badgePopover = Env.process["GG_POPOVER"] == "1"
        // GG_PASTE=1 opens "I have a license" with a sample, and says it doesn't check out.
        if Env.process["GG_PASTE"] == "1" {
            showSheet = true
            showPaste = true
            paste = "gge1.eyJ2IjoxLCJwcm9kdWN0IjoiZ2xhc3NnYW1lcy1lbmdpbmUifQ.c2FtcGxl"
            error = EngineLicense.Failure.invalid.message
        }
        if Env.process["GG_ERROR"] == "1" {
            showSheet = true
            error = "Couldn't reach the store: the connection was refused"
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

    // MARK: Opening the sheet

    func open(_ p: Plan) {
        plan = p
        error = nil
        stage = .offer
        showSheet = true
        NSApp.activate(ignoringOtherApps: true)
    }

    func closeSheet() {
        showSheet = false
        stage = .offer
        error = nil
    }

    // MARK: Stored licenses

    /// On launch: read the saved licenses and check them again.
    func loadStored() {
        if let text = EngineLicense.stored() {
            do { engine = try EngineLicense.verify(text) } catch let f as EngineLicense.Failure {
                error = f == .noKey ? f.message : "The saved license doesn't check out."
            } catch {}
        }
        if let text = EngineLicense.stored(at: Membership.file), let key = EngineLicense.publicKey() {
            if let p = Membership.verify(text, key: key) { member = p } else if let p = Membership.read(text, key: key) { ended = p }
        }
    }

    /// Checks a license (an engine's or a membership's), saves it if it is good, and shows the result. A license that
    /// doesn't verify is never kept.
    @discardableResult
    func unlock(_ text: String) -> Bool {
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
                celebrate(.annual)
            } else {
                let p = try EngineLicense.verify(t)
                try EngineLicense.save(t)
                engine = p
                celebrate(.engine)
            }
            return true
        } catch let f as EngineLicense.Failure {
            error = f.message
        } catch Failure.over {
            error = "That membership has ended."
        } catch {
            self.error = "Couldn't save the license: \(error.localizedDescription)"
        }
        return false
    }

    private enum Failure: Error { case over }

    private func celebrate(_ p: Plan) {
        error = nil
        paste = ""
        showPaste = false
        showSheet = false
        stage = .offer
        pendingSession = nil
        unlocking = p
        Task {
            try? await Task.sleep(for: .seconds(1.9))
            unlocking = nil
        }
    }

    /// The unlock link: only the exact scheme, host and path act; anything else is dropped without a word.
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
        member = nil
        ended = nil
        stopping = false
    }

    // MARK: Paying

    var payTitle: String {
        switch stage {
        case .starting: "Opening…"
        case .confirming: "Confirming…"
        default: pendingSession == nil ? "Pay with Stripe" : "Check my purchase"
        }
    }

    var payEnabled: Bool { stage == .offer }

    func pay() async {
        error = nil
        if let s = pendingSession { await confirm(s.id, s.plan); return }
        if fake { stage = .paying(URL(string: "https://checkout.stripe.com/c/pay/cs_test_sample")!); return }
        stage = .starting
        let chosen = plan
        do {
            stage = .paying(try await Self.checkout(chosen))
        } catch {
            stage = .offer
            self.error = "Couldn't reach the store: \(Self.plain(error))"
        }
    }

    /// The Checkout page reached the thanks page: fetch the license, then unlock.
    func paid(session id: String) async {
        guard case .paying = stage else { return }
        await confirm(id, plan)
    }

    func checkoutFailed(_ why: String) {
        guard case .paying = stage else { return }
        stage = .offer
        error = why
    }

    private func confirm(_ id: String, _ p: Plan) async {
        stage = .confirming
        pendingSession = (id, p)
        do {
            let license = try await Self.fetchLicense(session: id, kind: p.kind)
            stage = .offer
            if !unlock(license) { stage = .offer }
        } catch {
            stage = .offer
            self.error = "Your payment went through, but the license isn't ready: \(Self.plain(error)). Try again in a minute, or paste the license from your receipt."
        }
    }

    // MARK: The store

    private static func plain(_ e: Error) -> String {
        if let s = e as? StoreError { return s.text }
        return e.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines).lowercasedFirst
    }

    struct StoreError: Error { var text: String }

    static func checkout(_ plan: Plan) async throws -> URL {
        var req = URLRequest(url: EngineLicense.storeURL.appendingPathComponent(plan.kind.checkoutPath), timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data((plan.isMembership ? #"{"plan":"\#(plan.rawValue)","from":"app"}"# : #"{"from":"app"}"#).utf8)
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else { throw StoreError(text: "the store answered \(code)") }
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let s = o["url"] as? String, let u = URL(string: s) else {
            throw StoreError(text: "the store's answer had no checkout page")
        }
        return try checkoutPage(u)
    }

    /// The page to show must be a secure web page (a local store, in development, may send a local one).
    static func checkoutPage(_ u: URL) throws -> URL {
        let local = ["127.0.0.1", "localhost"].contains(u.host ?? "")
        guard u.host != nil, u.scheme == "https" || (u.scheme == "http" && local) else {
            throw StoreError(text: "the store sent a page this app won't open")
        }
        return u
    }

    /// The license for a paid session. The store answers 402 until the payment has cleared: asks again for about 20 s.
    static func fetchLicense(session id: String, kind: StoreLink.Kind, wait: TimeInterval = 20) async throws -> String {
        guard StoreLink.isSession(id), var c = URLComponents(url: EngineLicense.storeURL.appendingPathComponent(kind.licensePath), resolvingAgainstBaseURL: false) else {
            throw StoreError(text: "the purchase id looks wrong")
        }
        c.queryItems = [URLQueryItem(name: "session_id", value: id)]
        let deadline = Date().addingTimeInterval(wait)
        while true {
            var req = URLRequest(url: c.url!, timeoutInterval: 15)
            req.httpMethod = "GET"
            let (data, resp) = try await URLSession.shared.data(for: req)
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if code == 200 {
                if let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let l = o["license"] as? String, !l.isEmpty { return l }
                throw StoreError(text: "the store's answer had no license")
            }
            guard code == 402 else { throw StoreError(text: "the store answered \(code)") }
            guard Date() < deadline else { throw StoreError(text: "the payment hasn't cleared yet") }
            try await Task.sleep(for: .seconds(1.5))
        }
    }

    // MARK: Keeping a membership fresh

    private static let askedKey = "membership.lastAsked"

    /// On launch and then hourly: a membership past its end shows as ended; one near its end (or past it) is renewed
    /// from the store, asking at most once a day.
    func maintain() async {
        guard !fake else { return }
        while !Task.isCancelled {
            await refreshMembership()
            try? await Task.sleep(for: .seconds(3600))
        }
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
        guard let (data, resp) = try? await URLSession.shared.data(for: req), let code = (resp as? HTTPURLResponse)?.statusCode else { return }
        if code == 200 {
            UserDefaults.standard.set(now, forKey: Self.askedKey)
            if let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let l = o["license"] as? String,
               let key = EngineLicense.publicKey(), let fresh = Membership.verify(l, key: key), (try? EngineLicense.save(l, to: Membership.file)) != nil {
                member = fresh
                ended = nil
                stopping = false
            }
        } else if code == 402 {
            UserDefaults.standard.set(now, forKey: Self.askedKey)
            if now.timeIntervalSince1970 >= TimeInterval(p.exp) { member = nil; ended = p } else { stopping = true }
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
            } else if um.engine != nil {
                FootBadge(accent: "Engine", symbol: "checkmark.seal.fill")
            } else if um.ended != nil {
                FootBadge(accent: "Member", symbol: "clock.badge.exclamationmark", ended: true)
            } else if um.forcePill || EnginePrompt.showsPill(choice) {
                EnginePill()
                Button("Or become a member") { um.open(.annual) }
                    .buttonStyle(QuietKey())
                    .font(.system(size: 11.5))
            }
        }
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
                Image(systemName: symbol).font(.system(size: 13, weight: .semibold)).foregroundStyle(ended ? GG.amber : GG.gold)
                (ended ? Text("Membership ended").foregroundStyle(GG.ink2) : twoTone("GlassGames ", accent))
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
                Button("Manage subscription (coming next)") {}.buttonStyle(GraphiteKey()).disabled(true)
                Button("Remove membership") { um.badgePopover = false; um.removeMembership() }.buttonStyle(QuietKey())
            } else if let e = um.engine {
                twoTone("GlassGames ", "Engine").font(.system(size: 14, weight: .semibold))
                VStack(alignment: .leading, spacing: 7) {
                    row("Purchase", e.purchase, mono: true)
                    row("Date", e.date.formatted(date: .long, time: .omitted))
                }
                Button("Install the engine (coming next)") {}.buttonStyle(GraphiteKey()).disabled(true)
                Button("Become a member") { um.badgePopover = false; um.open(.annual) }.buttonStyle(GraphiteKey())
                Button("Remove license") { um.badgePopover = false; um.remove() }.buttonStyle(QuietKey())
            } else if let m = um.ended {
                twoTone("GlassGames ", "Member").font(.system(size: 14, weight: .semibold))
                Text("Your membership ended on \(m.ends.formatted(date: .long, time: .omitted)).")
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

// MARK: - The sheet

/// "Buy GlassGames Engine" / "Upgrade to GlassGames Membership": plan cards, what the engine gives, "I have a license",
/// and Cancel and "Pay with Stripe" along the foot. Payment runs in a web view inside it.
struct EngineSheet: View {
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
            Group {
                um.plan.isMembership ? twoTone("Upgrade to GlassGames ", "Membership") : twoTone("Buy GlassGames ", "Engine")
            }
            .font(.system(size: 22, weight: .semibold))
            Text(um.plan.isMembership
                 ? "Everything in the engine, and every premium pack as it arrives, for as long as you are a member."
                 : "A real game engine for teams that build with coding agents: your agent drives it, start to finish.")
                .font(.system(size: 13)).foregroundStyle(GG.ink2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 6)

            Group {
                switch um.stage {
                case .paying(let url): checkout(url)
                case .confirming: confirming
                default: offer
                }
            }
            .padding(.top, 16)

            if let e = um.error {
                Label(e, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12.5)).foregroundStyle(GG.amber)
                    .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 12)
            }
            if let h = um.hint, um.error == nil {
                Text(h).font(.system(size: 11.5)).foregroundStyle(GG.ink3).fixedSize(horizontal: false, vertical: true).padding(.top, 10)
            }

            Rectangle().fill(Color.white.opacity(0.07)).frame(height: 1).padding(.top, 16)
            HStack {
                Button("Cancel") { um.closeSheet() }.buttonStyle(GraphiteKey()).keyboardShortcut(.cancelAction)
                Spacer()
                Button(um.payTitle) { Task { await um.pay() } }
                    .buttonStyle(SilverKey()).disabled(!um.payEnabled)
            }
            .padding(.top, 14)
        }
        .padding(.horizontal, 28).padding(.top, 26).padding(.bottom, 22)
        .frame(width: 540, alignment: .topLeading)
        .fixedSize(horizontal: false, vertical: true)
        .preferredColorScheme(.dark)
        .tint(GG.sage)
        .task { await um.loadHint() }
    }

    private var offer: some View {
        @Bindable var um = um
        return VStack(alignment: .leading, spacing: 14) {
            VStack(spacing: 8) {
                ForEach(plans) { p in PlanCard(plan: p) }
            }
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
    }

    private func checkout(_ url: URL) -> some View {
        Group {
            if Snapshot.active {
                // A picture of the sheet loads nothing from the network: a placeholder stands where the page would be.
                VStack(spacing: 10) {
                    Image(systemName: "creditcard").font(.system(size: 30, weight: .light)).foregroundStyle(GG.ink3)
                    Text("Stripe Checkout loads here").font(.system(size: 13.5, weight: .medium)).foregroundStyle(GG.ink2)
                    Text("Payment runs inside this window.").font(.system(size: 12)).foregroundStyle(GG.ink3)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background { RoundedRectangle(cornerRadius: 12, style: .continuous).fill(GG.well) }
            } else {
                CheckoutWeb(url: url, kind: um.plan.kind) { id in Task { await um.paid(session: id) } } onFail: { um.checkoutFailed($0) }
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
        }
        .frame(height: 330)
        .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.white.opacity(0.08)) }
    }

    private var confirming: some View {
        VStack(spacing: 12) {
            ProgressView().controlSize(.regular)
            Text("Confirming your purchase…").font(.system(size: 13.5)).foregroundStyle(GG.ink2)
        }
        .frame(maxWidth: .infinity).frame(height: 330)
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

/// The Stripe Checkout page. When it navigates to the site's thanks page (the store's origin, the right path, a session
/// id) the navigation is cancelled and the session id handed on; the license is fetched from the store, not the page.
private struct CheckoutWeb: NSViewRepresentable {
    var url: URL
    var kind: StoreLink.Kind
    var onSession: (String) -> Void
    var onFail: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(kind: kind, onSession: onSession, onFail: onFail) }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let v = WKWebView(frame: .zero, configuration: config)
        v.navigationDelegate = context.coordinator
        v.setValue(false, forKey: "drawsBackground")
        v.load(URLRequest(url: url))
        return v
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate {
        let kind: StoreLink.Kind
        let onSession: (String) -> Void
        let onFail: (String) -> Void
        private var done = false

        init(kind: StoreLink.Kind, onSession: @escaping (String) -> Void, onFail: @escaping (String) -> Void) {
            self.kind = kind; self.onSession = onSession; self.onFail = onFail
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if let u = navigationAction.request.url, let id = StoreLink.session(from: u, kind: kind) {
                decisionHandler(.cancel)
                if !done { done = true; onSession(id) }
                return
            }
            // A link that wants a window of its own does not get one: this is the only page.
            decisionHandler(navigationAction.targetFrame == nil ? .cancel : .allow)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            fail(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            fail(error)
        }

        private func fail(_ error: Error) {
            let e = error as NSError
            if e.domain == NSURLErrorDomain, e.code == NSURLErrorCancelled { return }
            if e.domain == "WebKitErrorDomain", e.code == 102 { return }
            onFail("The payment page didn't load: \(e.localizedDescription.lowercasedFirst)")
        }
    }
}

// MARK: - The unlock animation

/// About 1.5 seconds: the GlassGames tile turns over (a flat flip) into the gold badge, a ring of light leaves it, and the name settles
/// below. With Reduce Motion it is a plain fade.
struct UnlockOverlay: View {
    @Environment(UpgradeModel.self) private var um
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var t = 0.0
    var plan: Plan

    var body: some View {
        let p = um.unlockFrozen ?? t
        ZStack {
            Color.black.opacity(0.6 * min(1, p * 4)).ignoresSafeArea()
            VStack(spacing: 20) {
                ZStack {
                    if !reduceMotion {
                        Circle().strokeBorder(GG.gold.opacity(max(0, 0.7 - p * 0.7)), lineWidth: 3)
                            .frame(width: 96, height: 96).scaleEffect(1 + p * 1.1)
                    }
                    MetalTile(symbol: "gamecontroller", size: 96)
                        .opacity(p < 0.5 ? (reduceMotion ? 1 - p * 2 : 1) : 0)
                        .scaleEffect(x: reduceMotion ? 1 : max(0.001, cos(min(p, 0.5) * .pi)))
                    GoldTile(symbol: plan.isMembership ? "star.fill" : "checkmark.seal.fill", size: 96)
                        .opacity(p >= 0.5 ? (reduceMotion ? (p - 0.5) * 2 : 1) : 0)
                        .scaleEffect(x: reduceMotion ? 1 : max(0.001, -cos(max(p, 0.5) * .pi)))
                }
                .frame(width: 160, height: 160)
                VStack(spacing: 5) {
                    twoTone("GlassGames ", plan.isMembership ? "Member" : "Engine").font(.system(size: 24, weight: .semibold))
                    Text(plan.isMembership ? "Welcome. Your membership is active." : "Unlocked.")
                        .font(.system(size: 13)).foregroundStyle(GG.ink2)
                }
                .opacity(max(0, min(1, (p - 0.55) * 3)))
            }
        }
        .allowsHitTesting(false)
        .onAppear {
            guard um.unlockFrozen == nil else { return }
            withAnimation(reduceMotion ? .easeInOut(duration: 0.5) : .easeInOut(duration: 1.2)) { t = 1 }
        }
    }
}

struct UpgradeCommands: Commands {
    var um: UpgradeModel

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button("Buy GlassGames Engine…") { um.open(.engine) }.disabled(um.engineUnlocked)
            Button("Upgrade to GlassGames Membership…") { um.open(.annual) }.disabled(um.member != nil)
        }
    }
}
