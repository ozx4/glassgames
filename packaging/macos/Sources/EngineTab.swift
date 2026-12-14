import AppKit
import SwiftUI

// The Engine tab of the Manage window (docs/studio-manager.md, "The Engine tab"): buy GlassGames Engine, or, once something is
// bought, the license, the installed engine, the link to the coding agent and the license's actions. The purchase panel, the
// key card, the install row and Manage billing are the pieces in Upgrade.swift and Delivery.swift; the rules (what a new
// license installs, how ggd's answer is read) are in DeliveryCore.swift.

struct EngineSection: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        Pane(section: .engine, line: "A game engine your coding agent drives, start to finish.") {
            ScrollView(.vertical, showsIndicators: false) {
                Group {
                    if um.engineUnlocked || um.ended != nil { Bought() } else { NotBought() }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

private struct NotBought: View {
    @Environment(UpgradeModel.self) private var um

    private let points: [(String, String)] = [
        ("cube", "2D, isometric, hex and 3D games, in any language"),
        ("shippingbox", "The GlassGames Pack: over 100 ready-made pieces"),
        ("terminal", "An MCP server your coding agent drives, with screenshots"),
        ("equal.circle", "Deterministic, with replays you can verify"),
    ]

    var body: some View {
        @Bindable var um = um
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(points, id: \.1) { p in
                    HStack(spacing: 11) {
                        Image(systemName: p.0).font(.system(size: 13, weight: .medium)).frame(width: 20).foregroundStyle(GG.sage)
                        Text(p.1).font(.system(size: 13.5)).foregroundStyle(GG.ink)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading).padding(18).raised()
            Text("$5, once: the engine and the GlassGames Pack.").font(.system(size: 15, weight: .semibold)).foregroundStyle(GG.ink)
            HStack(spacing: 10) {
                Button("Buy GlassGames Engine") { um.open(.engine) }.buttonStyle(SilverKey())
                Button("Become a member") { um.open(.annual) }.buttonStyle(GraphiteKey())
            }
            LicenseDisclosure(open: $um.showPaste) {
                VStack(alignment: .leading, spacing: 10) {
                    TextField("gge1.… or ggm1.…", text: $um.paste, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(GG.mono).foregroundStyle(GG.sage)
                        .lineLimit(2...4)
                        .padding(10).well(radius: 10)
                    Button("Unlock") { um.unlock(um.paste) }
                        .buttonStyle(GraphiteKey())
                        .disabled(um.paste.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if let e = um.error {
                        Label(e, systemImage: "exclamationmark.triangle.fill").font(.system(size: 12.5)).foregroundStyle(GG.amber)
                            .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.top, 10)
            }
        }
    }
}

private struct Bought: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            // The key, only just after a license was saved here: it has its own ×.
            if let n = um.note { LicenseCard(note: n).transition(.opacity) }
            VStack(spacing: 0) {
                TabRow("License") { LicenseRow() }
                if um.engineUnlocked {
                    Rectangle().fill(Color.white.opacity(0.07)).frame(height: 1)
                    TabRow("Engine") { EngineInstallRow() }
                    Rectangle().fill(Color.white.opacity(0.07)).frame(height: 1)
                    TabRow("Coding agent") { CodingAgentRow() }
                }
            }
            .raised()
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                ManageBillingButton()
                if um.member == nil, um.engine != nil { Button("Become a member") { um.open(.annual) }.buttonStyle(GraphiteKey()) }
                if um.member == nil, um.engine == nil { Button("Renew membership") { um.open(.annual) }.buttonStyle(SilverKey()) }
                if um.member != nil || um.ended != nil {
                    Button("Remove membership") { um.removeMembership() }.buttonStyle(QuietKey())
                } else {
                    Button("Remove license") { um.remove() }.buttonStyle(QuietKey())
                }
            }
        }
    }
}

private struct TabRow<Content: View>: View {
    var label: String
    @ViewBuilder var content: Content
    init(_ label: String, @ViewBuilder content: () -> Content) { self.label = label; self.content = content() }

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Text(label).font(.system(size: 12)).foregroundStyle(GG.ink3).frame(width: 92, alignment: .leading)
            content.frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
    }
}

/// "GlassGames Engine" with its purchase id and date, or "GlassGames Member" with the plan and when it renews or ends.
private struct LicenseRow: View {
    @Environment(UpgradeModel.self) private var um

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let m = um.member {
                twoTone("GlassGames ", "Member").font(.system(size: 13.5, weight: .semibold))
                Text("\(m.plan == "annual" ? "Annual" : "Monthly") plan · \(um.stopping ? "Ends" : "Renews") \(m.ends.formatted(date: .long, time: .omitted))")
                    .font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                if let n = um.renewNote { Text(n).font(.system(size: 11.5)).foregroundStyle(GG.ink3).fixedSize(horizontal: false, vertical: true) }
            } else if let e = um.engine {
                twoTone("GlassGames ", "Engine").font(.system(size: 13.5, weight: .semibold))
                HStack(spacing: 8) {
                    Text(e.purchase).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(GG.sage)
                    Text(e.date.formatted(date: .long, time: .omitted)).font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                }
            } else if let m = um.ended {
                twoTone("GlassGames ", "Member").font(.system(size: 13.5, weight: .semibold))
                Text(um.renewNote ?? "Your membership ended on \(m.ends.formatted(date: .long, time: .omitted)).")
                    .font(.system(size: 12.5)).foregroundStyle(GG.ink2).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// Connected to Claude Code; or the button that connects it; or, with no Claude Code on this computer, the server to add by hand.
private struct CodingAgentRow: View {
    @Environment(UpgradeModel.self) private var um
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if um.engineStatus?.mcp == true {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(GG.sage)
                    Text("Connected to Claude Code").font(.system(size: 12.5)).foregroundStyle(GG.ink)
                }
            } else if let config = um.agentConfig {
                Text("Claude Code wasn't found. Add this server to your agent's MCP settings:")
                    .font(.system(size: 12.5)).foregroundStyle(GG.ink).fixedSize(horizontal: false, vertical: true)
                HStack(alignment: .top, spacing: 10) {
                    Text(config).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(GG.sage)
                        .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                    Button(copied ? "Copied" : "Copy") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(config, forType: .string)
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { copied = false }
                    }
                    .buttonStyle(GraphiteKey(compact: true))
                }
                .padding(10).well()
            } else if um.engineStatus?.installed == true {
                Button("Connect it to Claude Code") { Task { await um.connectAgent() } }.buttonStyle(GraphiteKey()).disabled(um.engineBusy)
            } else {
                Text("Connects once the engine is installed.").font(.system(size: 12.5)).foregroundStyle(GG.ink3)
            }
            if let f = um.agentFailure { Text(f).font(.system(size: 11.5)).foregroundStyle(GG.amber).fixedSize(horizontal: false, vertical: true) }
        }
    }
}
