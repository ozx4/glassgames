import AppKit
import SwiftUI

// The "GlassGames Game Engine" window: buy the upgrade for $5 through the store, then unlock it with the signed
// license (EngineLicense in Engine.swift). The purchase lives here and on the website, never in a terminal.
//
// The store's contract: POST {store}/api/engine/checkout with {"from":"app"} answers {"url": ...}, the page to pay on.
// After paying, the website shows the license and a link, glassgames://engine/unlock?license=..., that opens this app.

@MainActor @Observable
final class UpgradeModel {
    static let shared = UpgradeModel()

    enum Phase: Equatable { case buy, waiting, unlocked(EngineLicense.Payload) }

    var phase: Phase = .buy
    /// One plain line about what went wrong, if anything.
    var error: String?
    var paste = ""
    var showPaste = false
    var working = false
    /// A development hint, from the store's public key: never used to trust a license.
    var hint: String?
    /// Counts up when something outside the window (the unlock link) wants it in front.
    var surface = 0
    private var checkoutURL: URL?

    let fake = Env.process["GG_FAKE"] == "1"

    init() {
        if fake, let s = Env.process["GG_ENGINE"] {
            seed(s)
        } else if !fake || Env.process["GG_LICENSE_FILE"] != nil {
            loadStored()
        }
    }

    // MARK: Demo states (GG_FAKE=1 GG_STEP=engine GG_ENGINE=buy|waiting|unlocked|error)

    private func seed(_ state: String) {
        switch state {
        case "waiting":
            phase = .waiting
        case "unlocked":
            phase = .unlocked(EngineLicense.Payload(v: 1, product: "glassgames-engine", sku: "engine", purchase: "9f3a1c7e52b04d68", iat: 1_796_900_000))
        case "error":
            error = "Couldn't reach the store: the connection was refused"
            hint = "Development: the store at http://127.0.0.1:8795 signs with a key this app doesn't have. Set GG_LICENSE_PUBKEY to match."
        default:
            break
        }
        // GG_PASTE=1 opens "I have a license" with a sample, and says it doesn't check out.
        if Env.process["GG_PASTE"] == "1" {
            showPaste = true
            paste = "gge1.eyJ2IjoxLCJwcm9kdWN0IjoiZ2xhc3NnYW1lcy1lbmdpbmUifQ.c2FtcGxl"
            error = EngineLicense.Failure.invalid.message
        }
    }

    // MARK: Stored license

    /// On launch: read the saved license and check it again.
    func loadStored() {
        guard let text = EngineLicense.stored() else { return }
        do { phase = .unlocked(try EngineLicense.verify(text)) } catch let f as EngineLicense.Failure {
            error = f == .noKey ? f.message : "The saved license doesn't check out."
        } catch {}
    }

    /// Checks a license, saves it if it is good, and shows the result. A license that doesn't verify is never kept.
    @discardableResult
    func unlock(_ text: String) -> Bool {
        do {
            let p = try EngineLicense.verify(text)
            try EngineLicense.save(text)
            phase = .unlocked(p)
            error = nil
            paste = ""
            showPaste = false
            return true
        } catch let f as EngineLicense.Failure {
            error = f.message
        } catch {
            self.error = "Couldn't save the license: \(error.localizedDescription)"
        }
        return false
    }

    /// The unlock link: only the exact scheme, host and path act; anything else is dropped without a word.
    func handle(_ url: URL) {
        guard let license = EngineLicense.license(fromUnlock: url) else { return }
        unlock(license)
        surface += 1
    }

    func remove() {
        EngineLicense.remove()
        phase = .buy
        error = nil
    }

    // MARK: Buying

    func buy() async {
        error = nil
        if fake { phase = .waiting; return }
        working = true
        defer { working = false }
        do {
            let url = try await Self.checkout()
            checkoutURL = url
            phase = .waiting
            NSWorkspace.shared.open(url)
        } catch {
            self.error = "Couldn't reach the store: \(Self.plain(error))"
        }
    }

    func reopenCheckout() {
        if let u = checkoutURL { NSWorkspace.shared.open(u) } else { Task { await buy() } }
    }

    func startOver() {
        phase = .buy
        error = nil
    }

    private static func plain(_ e: Error) -> String {
        if let s = e as? StoreError { return s.text }
        return e.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines).lowercasedFirst
    }

    struct StoreError: Error { var text: String }

    static func checkout() async throws -> URL {
        var req = URLRequest(url: EngineLicense.storeURL.appendingPathComponent("api/engine/checkout"), timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data(#"{"from":"app"}"#.utf8)
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else { throw StoreError(text: "the store answered \(code)") }
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let s = o["url"] as? String, let u = URL(string: s) else {
            throw StoreError(text: "the store's answer had no checkout page")
        }
        return try checkoutPage(u)
    }

    /// The page to open must be a secure web page (a local store, in development, may send a local one).
    static func checkoutPage(_ u: URL) throws -> URL {
        let local = ["127.0.0.1", "localhost"].contains(u.host ?? "")
        guard u.host != nil, u.scheme == "https" || (u.scheme == "http" && local) else {
            throw StoreError(text: "the store sent a page this app won't open")
        }
        return u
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

// MARK: - Views

struct UpgradeView: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Header()
            switch um.phase {
            case .unlocked(let p): UnlockedPane(payload: p)
            default: BuyPane()
            }
            if let e = um.error {
                Label(e, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12.5)).foregroundStyle(GG.amber)
                    .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 14)
            }
            if let h = um.hint, !isUnlocked {
                Text(h)
                    .font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 10)
            }
        }
        .padding(.horizontal, 32).padding(.top, 34).padding(.bottom, 28)
        .frame(width: 560, alignment: .topLeading)
        .fixedSize(horizontal: false, vertical: true)
        .background { SceneGround() }
        .preferredColorScheme(.dark)
        .tint(GG.sage)
        .task { await um.loadHint() }
    }

    private var isUnlocked: Bool { if case .unlocked = um.phase { true } else { false } }
}

private struct Header: View {
    var body: some View {
        HStack(alignment: .center, spacing: 16) {
            MetalTile(symbol: "gamecontroller", size: 56)
            VStack(alignment: .leading, spacing: 3) {
                Text("GlassGames Game Engine").font(.system(size: 22, weight: .semibold)).foregroundStyle(GG.ink)
                Text("An upgrade for the GlassGames app").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
            }
        }
        .padding(.bottom, 20)
    }
}

private struct BuyPane: View {
    @Environment(UpgradeModel.self) private var um

    private let points: [(String, String)] = [
        ("equal.circle", "Deterministic, with replays"),
        ("terminal", "A headless runner"),
        ("cube", "An isometric toolkit"),
        ("brain.head.profile", "Memory for your agents, through GlassWitness"),
    ]

    var body: some View {
        @Bindable var um = um
        VStack(alignment: .leading, spacing: 16) {
            Text("A real game engine for teams that build with coding agents.")
                .font(.system(size: 14)).foregroundStyle(GG.ink)
                .fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 9) {
                ForEach(points, id: \.1) { p in
                    HStack(spacing: 10) {
                        Image(systemName: p.0).font(.system(size: 12.5, weight: .medium)).frame(width: 20).foregroundStyle(GG.sage)
                        Text(p.1).font(.system(size: 13)).foregroundStyle(GG.ink2)
                    }
                }
            }
            .padding(16).frame(maxWidth: .infinity, alignment: .leading).raised(radius: 12)

            if um.phase == .waiting {
                HStack(alignment: .top, spacing: 10) {
                    ProgressView().controlSize(.small).padding(.top, 1)
                    Text("Finish paying in your browser; this window unlocks when you come back with your license.")
                        .font(.system(size: 13)).foregroundStyle(GG.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 10) {
                    Button("Open the page again") { um.reopenCheckout() }.buttonStyle(GraphiteKey())
                    Button("Start over") { um.startOver() }.buttonStyle(QuietKey())
                    Spacer()
                }
            } else {
                HStack(spacing: 14) {
                    Button(um.working ? "Opening…" : "Buy") { Task { await um.buy() } }
                        .buttonStyle(SilverKey()).disabled(um.working)
                    Text("$5, once").font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink)
                    Spacer()
                }
            }

            Disclosure(title: "I have a license", open: $um.showPaste) {
                VStack(alignment: .leading, spacing: 10) {
                    TextField("gge1.…", text: $um.paste, axis: .vertical)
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
}

private struct Disclosure<Content: View>: View {
    var title: String
    @Binding var open: Bool
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(.easeOut(duration: 0.15)) { open.toggle() } } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text(title).font(.system(size: 12.5, weight: .medium))
                }
                .foregroundStyle(GG.ink2).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open { content }
        }
    }
}

private struct UnlockedPane: View {
    @Environment(UpgradeModel.self) private var um
    @State private var confirm = false
    var payload: EngineLicense.Payload

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.seal.fill").font(.system(size: 16)).foregroundStyle(GG.sage)
                    Text("Unlocked").font(.system(size: 16, weight: .semibold)).foregroundStyle(GG.ink)
                }
                VStack(alignment: .leading, spacing: 8) {
                    row("Purchase", Text(payload.purchase).font(GG.mono).foregroundStyle(GG.sage))
                    row("Date", Text(payload.date.formatted(date: .long, time: .omitted)).font(.system(size: 13)).foregroundStyle(GG.ink))
                }
            }
            .padding(18).frame(maxWidth: .infinity, alignment: .leading).raised(radius: 12)

            VStack(alignment: .leading, spacing: 6) {
                Button("Install the engine (coming next)") {}
                    .buttonStyle(SilverKey()).disabled(true)
                Text("The next update installs the engine and its pack.")
                    .font(.system(size: 12)).foregroundStyle(GG.ink3)
            }

            HStack {
                Button("Remove license") { confirm = true }.buttonStyle(QuietKey())
                Spacer()
            }
        }
        .confirmationDialog("Remove the license from this Mac?", isPresented: $confirm) {
            Button("Remove license", role: .destructive) { um.remove() }
        } message: {
            Text("You can unlock again any time with the license from your purchase.")
        }
    }

    private func row(_ label: String, _ value: Text) -> some View {
        HStack(spacing: 12) {
            Text(label).font(.system(size: 12.5)).foregroundStyle(GG.ink3).frame(width: 70, alignment: .leading)
            value
        }
    }
}

struct UpgradeCommands: Commands {
    @Environment(\.openWindow) private var openWindow

    var body: some Commands {
        CommandGroup(after: .appSettings) {
            Button("GlassGames Game Engine…") { openWindow(id: "upgrade"); NSApp.activate(ignoringOtherApps: true) }
        }
    }
}
