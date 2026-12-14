import AppKit
import SwiftUI

// The Studio Manager's update banner and its two settings. The work is in Updates.swift (and ggd update, src/update.ts).

/// What the window shows about an update.
@MainActor @Observable
final class UpdateModel {
    static let shared = UpdateModel()

    enum State: Equatable {
        case idle
        case available(version: String, notes: String, notesURL: String)
        case working(String)
        case failed(String)
    }

    var state: State = .idle
    var settings: AppUpdate.Settings?
    var notesOpen = false
    /// The version the person put off ("Not now"): the banner stays away until a newer one.
    private var dismissed: String?
    private var started = false

    /// At launch, and then once a day while the app stays open. Looks (ggd keeps it to once a day, and none when the setting
    /// is off), and, when the person asked for it, installs by itself while nobody is connected.
    func maintain() async {
        guard !Snapshot.active, !started else { return }
        started = true
        settings = await AppUpdate.settings()
        while !Task.isCancelled {
            await look(force: false)
            if case .available = state, settings?.autoInstall == true, settings?.autoCheck == true { await update(auto: true) }
            try? await Task.sleep(nanoseconds: 6 * 3600 * 1_000_000_000)
        }
    }

    func look(force: Bool) async {
        if case .working = state { return }
        guard let info = await AppUpdate.check(force: force) else {
            if force { state = .failed("Couldn't look for a new version.") }
            return
        }
        guard info.ok else {
            if force { state = .failed(info.error ?? "Couldn't look for a new version.") }
            return
        }
        if info.available == true, let v = info.latest, v != dismissed {
            state = .available(version: v, notes: info.notes ?? "", notesURL: info.notesUrl ?? "https://github.com/ozx4/glassgames/releases")
        } else if force, case .idle = state {
            state = .failed("GlassGames is up to date.")
        } else if info.available != true, case .available = state {
            state = .idle
        }
    }

    func notNow() {
        if case .available(let v, _, _) = state { dismissed = v }
        state = .idle
        notesOpen = false
    }

    /// Fetches, checks, swaps in and relaunches. Nothing changes until ggd and this app have both checked the new one.
    func update(auto: Bool = false) async {
        guard case .available = state else { return }
        let bundle = Bundle.main.bundleURL
        if let why = AppUpdate.cantSelfUpdate(bundle: bundle) {
            if !auto { state = .failed(why) }
            return
        }
        state = .working("Downloading and checking the update…")
        guard let r = await AppUpdate.stage(auto: auto) else { state = .failed("ggd isn't available to fetch the update."); return }
        guard r.ok else { state = .failed(r.error ?? "The update was refused."); return }
        guard let path = r.staged else {
            // An automatic try that held back (people are connected): the banner stays for the person to choose.
            state = .available(version: r.latest ?? "", notes: r.notes ?? "", notesURL: r.notesUrl ?? "https://github.com/ozx4/glassgames/releases")
            return
        }
        state = .working("Installing GlassGames \(r.version ?? "")…")
        let staged = URL(fileURLWithPath: path)
        do {
            do {
                try AppUpdate.swap(staged: staged, target: bundle)
            } catch AppUpdate.SwapError.needsAdmin {
                // The folder isn't the person's: macOS's own password sheet, never a silent failure.
                // The administrator script copies and verifies the app itself, as root, after the password: whatever was
                // checked before the sheet opened is not what it installs.
                state = .working("macOS needs your permission to update GlassGames in this folder…")
                try await Task.detached { try AppUpdate.swapAsAdmin(staged: staged, target: bundle) }.value
            }
        } catch AppUpdate.SwapError.failed(let why) {
            state = .failed("Couldn't update: \(why)")
            return
        } catch {
            state = .failed("Couldn't update: \(error.localizedDescription)")
            return
        }
        state = .working("GlassGames \(r.version ?? "") is installed. Reopening…")
        AppUpdate.relaunch(bundle)
        try? await Task.sleep(nanoseconds: 400_000_000)
        NSApp.terminate(nil)
    }

    func setAutoCheck(_ on: Bool) async { settings = await AppUpdate.setSettings(autoCheck: on) ?? settings }
    func setAutoInstall(_ on: Bool) async { settings = await AppUpdate.setSettings(autoInstall: on) ?? settings }

    /// Pictures of each state for review: GG_UPDATE=available|notes|working|failed.
    func seed() {
        settings = AppUpdate.Settings(autoCheck: Env.process["GG_UPDATE_CHECK"] != "off", autoInstall: Env.process["GG_UPDATE_AUTO"] == "on", envOptOut: false)
        switch Env.process["GG_UPDATE"] ?? "" {
        case "available", "notes":
            state = .available(version: "0.3.0", notes: "A faster studio start, sprite sheets that export with their frame timing, and a fix for co-devs who couldn't reopen the workspace after a restart.", notesURL: "https://github.com/ozx4/glassgames/releases/tag/v0.3.0")
            notesOpen = Env.process["GG_UPDATE"] == "notes"
        case "working": state = .working("Downloading and checking the update…")
        case "failed": state = .failed("Couldn't update: the new GlassGames isn't signed by Drycraf's Developer ID (VL2TD4J8XF) and notarized")
        default: break
        }
    }
}

/// A quiet bar at the top of the Manage window: one line, "What's new", and Update.
struct UpdateBanner: View {
    @Environment(UpdateModel.self) private var um
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            switch um.state {
            case .idle: EmptyView()
            case .available(let v, let notes, let url): available(v, notes, url)
            case .working(let t): line(icon: nil, text: t, tone: GG.ink2) { ProgressView().controlSize(.small) }
            case .failed(let t):
                line(icon: "exclamationmark.triangle.fill", text: t, tone: GG.amber) {
                    Button("Dismiss") { um.state = .idle }.buttonStyle(QuietKey())
                }
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: um.state)
    }

    private func available(_ v: String, _ notes: String, _ url: String) -> some View {
        line(icon: "arrow.down.circle", text: "GlassGames \(v) is available", tone: GG.ink) {
            HStack(spacing: 10) {
                Button("What's new") { um.notesOpen.toggle() }
                    .buttonStyle(GraphiteKey(compact: true))
                    .popover(isPresented: Binding(get: { um.notesOpen && !Snapshot.active }, set: { um.notesOpen = $0 }), arrowEdge: .bottom) { NotesCard(version: v, notes: notes, url: url) }
                Button("Not now") { um.notNow() }.buttonStyle(QuietKey())
                Button("Update") { Task { await um.update() } }.buttonStyle(SilverKey())
            }
        }
        .overlay(alignment: .topTrailing) {
            // A snapshot draws popovers in place.
            if Snapshot.active && um.notesOpen { NotesCard(version: v, notes: notes, url: url).padding(.trailing, 28).offset(y: 66) }
        }
        .zIndex(1)
    }

    private func line<T: View>(icon: String?, text: String, tone: Color, @ViewBuilder trailing: () -> T) -> some View {
        HStack(spacing: 10) {
            if let icon { Image(systemName: icon).font(.system(size: 14, weight: .medium)).foregroundStyle(tone == GG.amber ? GG.amber : GG.sage) }
            Text(text).font(.system(size: 13, weight: .medium)).foregroundStyle(tone).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 12)
            trailing()
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
        .raised(radius: 12)
        .padding(.horizontal, 28).padding(.top, 14)
        .transition(reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .top)))
    }
}

/// The release notes, in a card: the text the release carries, and where the rest is.
struct NotesCard: View {
    var version: String
    var notes: String
    var url: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("What's new in \(version)").font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink)
            // The notes are short by habit; a long one is cut here and the release page has the rest.
            Text(notes.isEmpty ? "This release has no notes yet." : notes)
                .font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                .lineLimit(14).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
            if let u = URL(string: url), u.scheme == "https", u.host == "github.com" {
                Button("Open the release page") { NSWorkspace.shared.open(u) }.buttonStyle(GraphiteKey(compact: true))
            }
        }
        .padding(16).frame(width: 340, alignment: .leading)
        .background { RoundedRectangle(cornerRadius: 12, style: .continuous).fill(GG.page) }
        .raised(radius: 12)
    }
}

/// The two settings, as rows of the Settings section.
struct UpdateSettingsRows: View {
    @Environment(UpdateModel.self) private var um

    var body: some View {
        if let s = um.settings {
            row("Check for updates automatically", note: s.envOptOut == true ? "GGD_NO_UPDATE_CHECK is set, so ggd doesn't look." : "Looks once a day. You can always choose Check for Updates.") {
                Toggle("Check for updates automatically", isOn: Binding(get: { s.autoCheck }, set: { n in Task { await um.setAutoCheck(n) } })).labelsHidden().toggleStyle(.switch)
            }
            divider
            row("Install updates automatically when nobody is connected", note: "Needs the check above. A studio you host is never restarted while someone is in it.") {
                Toggle("Install updates automatically when nobody is connected", isOn: Binding(get: { s.autoInstall }, set: { n in Task { await um.setAutoInstall(n) } })).labelsHidden().toggleStyle(.switch).disabled(!s.autoCheck)
            }
        }
    }

    private var divider: some View { Rectangle().fill(Color.white.opacity(0.06)).frame(height: 1) }

    private func row<C: View>(_ title: String, note: String? = nil, @ViewBuilder _ control: () -> C) -> some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 13)).foregroundStyle(GG.ink).fixedSize(horizontal: false, vertical: true)
                if let note { Text(note).font(.system(size: 11.5)).foregroundStyle(GG.ink3).fixedSize(horizontal: false, vertical: true) }
            }
            Spacer(minLength: 12)
            control()
        }
        .frame(minHeight: 50).padding(.vertical, 4)
    }
}

/// The app menu's "Check for Updates…".
struct UpdateCommands: Commands {
    var body: some Commands {
        CommandGroup(after: .appInfo) {
            Button("Check for Updates…") { Task { await UpdateModel.shared.look(force: true) } }
        }
    }
}
