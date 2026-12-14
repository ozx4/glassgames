import AppKit
import SwiftUI
import WebKit

// The Engine tab's billing and install actions and the Engine row; the rules are in DeliveryCore.swift.

extension UpgradeModel {
    /// The Manage billing button's visibility: a membership always; an engine license only when the store has a customer for it.
    func refreshBilling() async {
        if fake { return }
        guard let l = BillingLink.license() else { billingAvailable = false; return }
        billingAvailable = member != nil || ended != nil ? true : await BillingLink.available(license: l)
    }

    func openBilling() async {
        guard !billingBusy, let l = BillingLink.license() else { return }
        billingBusy = true
        billingError = nil
        defer { billingBusy = false }
        do {
            let url = try await BillingLink.portalURL(license: l)
            portal = url
            openBillingPanel()
        } catch let f as BillingLink.Failure {
            billingError = f.message
        } catch {
            billingError = error.localizedDescription
        }
    }

    func refreshEngine() async {
        guard !fake else { return }
        if let s = await EngineInstall.status() {
            engineStatus = s
            if s.mcp { agentConfig = nil; agentFailure = nil }
        }
    }

    /// The Install the engine and Update buttons: the person's press, which is also the yes to connecting Claude Code.
    func installEngine(update: Bool) async {
        if case .working = installState { return }
        installState = .working(percent: nil, line: update ? "Updating…" : "Starting…")
        await runInstall(update ? "update" : "install", mcp: true)
    }

    private func runInstall(_ verb: String, mcp: Bool) async {
        let r = await EngineInstall.run(verb, mcp: mcp) { [weak self] line in
            if let p = EngineInstall.percent(line) { self?.installState = .working(percent: p, line: "Downloading \(p)%") }
        }
        applyAgent(r.reply)
        await refreshEngine()
        installState = r.failure.map { .failed($0) } ?? .idle
    }

    /// What ggd said about the agent: Claude Code missing (with the settings to add by hand), or a failed connection.
    private func applyAgent(_ reply: EngineReply?) {
        guard let reply else { return }
        agentConfig = reply.agentMissing ? reply.mcpConfig : nil
        agentFailure = reply.agentFailure
    }

    /// An engine run (install, update, connect) is in flight: another press waits.
    var engineBusy: Bool { if case .working = installState { return true } else { return false } }

    func connectAgent() async {
        if engineBusy { return }
        installState = .working(percent: nil, line: "Connecting to Claude Code…")
        defer { if case .working = installState { installState = .idle } }
        agentFailure = nil
        let r = await EngineInstall.register()
        applyAgent(r.reply)
        if let f = r.failure { agentFailure = f }
        await refreshEngine()
    }

    /// A license was just saved here: install the engine and connect Claude Code, or just connect it, or nothing.
    func installAfterBuy() async {
        guard !fake else { return }
        if case .working = installState { return }
        installState = .working(percent: nil, line: "Starting…")
        let status = await EngineInstall.status()
        if let status { engineStatus = status }
        switch EngineAfterBuy.decide(status) {
        case .install: await runInstall("install", mcp: true)
        case .register: installState = .idle; await connectAgent()
        case .nothing: installState = .idle
        }
    }
}

/// The Engine row: "Install the engine" with its progress, or the installed version with its path and Update, and the failure in one line.
struct EngineInstallRow: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if case .working = um.installState {
                EmptyView()
            } else if let s = um.engineStatus, s.installed {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(GG.sage)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Engine \(s.version ?? "") is installed").font(.system(size: 12.5)).foregroundStyle(GG.ink)
                        if let path = s.path { Text(path).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(GG.ink3).lineLimit(1).truncationMode(.middle) }
                    }
                }
                if s.updateAvailable, let latest = s.latest { action("Update to \(latest)", update: true) }
            } else {
                action("Install the engine", update: false)
            }
            if case .working(let p, let line) = um.installState {
                if let p { ProgressView(value: Double(p), total: 100).tint(GG.gold) } else { ProgressView().controlSize(.small) }
                Text(line).font(.system(size: 11.5)).foregroundStyle(GG.ink3)
            } else if case .failed(let why) = um.installState {
                Text(why).font(.system(size: 11.5)).foregroundStyle(GG.amber).fixedSize(horizontal: false, vertical: true)
            }
        }
        .task { await um.refreshEngine() }
    }

    private func action(_ title: String, update: Bool) -> some View {
        let busy: Bool = { if case .working = um.installState { return true } else { return false } }()
        return Button(title) { Task { await um.installEngine(update: update) } }.buttonStyle(GraphiteKey()).disabled(busy)
    }
}

/// The billing panel: Stripe's portal in a web view, closed by its X or by Stripe's return to the site.
struct BillingPanelView: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                twoTone("GlassGames ", um.member != nil || um.ended != nil ? "Membership" : "Engine").font(.system(size: 14, weight: .semibold))
                Text("Billing").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                Spacer()
                Button { um.closePanel() } label: {
                    Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(GG.ink2)
                        .frame(width: 28, height: 28).background(Circle().fill(Color.white.opacity(0.07))).contentShape(Circle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
                .accessibilityLabel("Close billing")
            }
            .padding(.horizontal, 20).frame(height: 52)
            Rectangle().fill(Color.white.opacity(0.07)).frame(height: 1)
            if let url = um.portal {
                PortalWeb(url: url) { um.closePanel() }
            } else {
                Text("No billing page.").foregroundStyle(GG.amber).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }
}

private struct PortalWeb: NSViewRepresentable {
    var url: URL
    var onDone: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onDone: onDone) }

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
        let onDone: () -> Void
        init(onDone: @escaping () -> Void) { self.onDone = onDone }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let u = navigationAction.request.url else { decisionHandler(.cancel); return }
            let main = navigationAction.targetFrame?.isMainFrame ?? true
            // Stripe sends the person back to the site when they choose "Return": that is the cue to close.
            if main, BillingLink.isReturn(u) { decisionHandler(.cancel); onDone(); return }
            // The page stays on Stripe (https *.stripe.com, the checkout rules): the same navigation policy as the purchase panel.
            if StoreLink.allowsNavigation(u, mainFrame: main), !StoreLink.sameOrigin(scheme: u.scheme, host: u.host, port: u.port, as: EngineLicense.siteURL) {
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
            if navigationAction.navigationType == .linkActivated, ["http", "https"].contains(u.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(u) }
        }
    }
}
