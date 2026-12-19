import AppKit
import SwiftUI

/// The setup window: one step at a time, Back and the step's key along the foot.
struct SetupView: View {
    @Environment(SetupModel.self) private var m
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                Group {
                    switch m.step {
                    case .welcome: WelcomeStep()
                    case .side: SideStep()
                    case .game: GameStep()
                    case .invite: InviteStep()
                    case .run: RunStep()
                    case .done: Color.clear
                    }
                }
                .id(m.step)
                .transition(reduceMotion ? .opacity : .asymmetric(
                    insertion: .opacity.combined(with: .scale(scale: 0.97)).combined(with: .offset(y: 8)),
                    removal: .opacity
                ))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if let f = m.failure, m.step != .run {
                Label(f, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12.5))
                    .foregroundStyle(GG.amber)
                    .lineLimit(3)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 40)
                    .padding(.bottom, 6)
                    .transition(.opacity)
            }
            Footer()
        }
        .frame(width: 620, height: 700)
        .background { SceneGround() }
        .preferredColorScheme(.dark)
        .tint(GG.sage)
    }
}

private struct Footer: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        HStack {
            ZStack(alignment: .leading) {
                Color.clear.frame(width: 170, height: 1)
                if m.step != .welcome && m.step != .done {
                    Button("Back") { m.back() }.buttonStyle(GraphiteKey()).disabled(m.running != nil || m.installing)
                } else if m.step == .welcome, m.report?.complete == true {
                    // Setup run again from the menu: back to where it was home.
                    Button("Back to Manage") { m.home = true }.buttonStyle(QuietKey())
                }
            }
            Spacer()
            StepPips(count: m.flow.count, at: m.at)
            Spacer()
            Button { m.next() } label: {
                HStack(spacing: 8) {
                    if m.installing || m.running == "all" || m.approving || m.waitingForTools { ProgressView().controlSize(.small).tint(GG.engraved) }
                    Text(m.installing ? "Installing…" : (m.running == "all" || m.approving || m.waitingForTools) ? "Setting Up…" : m.continueTitle)
                }
            }
            .buttonStyle(SilverKey())
            .keyboardShortcut(.defaultAction)
            .disabled(!m.canContinue)
            .frame(width: 170, alignment: .trailing)
        }
        .padding(.horizontal, 28)
        .padding(.top, 14)
        .padding(.bottom, 24)
    }
}

/// Each step's head: its symbol struck in silver, a title, one line.
private struct StepHead: View {
    var step: SetupModel.Step
    var title: String
    var line: String

    var body: some View {
        VStack(spacing: 16) {
            MetalTile(symbol: step.symbol)
            VStack(spacing: 7) {
                Text(title).font(.system(size: 26, weight: .bold)).foregroundStyle(GG.ink)
                Text(line)
                    .font(.system(size: 13.5))
                    .foregroundStyle(GG.ink2)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 460)
            }
        }
        .padding(.top, 40)
        .padding(.bottom, 20)
    }
}

private func tilde(_ path: String) -> String {
    let h = Env.home.path
    return path.hasPrefix(h) ? "~" + path.dropFirst(h.count) : path
}

// MARK: - Welcome

private struct WelcomeStep: View {
    /// Under the startup animation the tile is simply there: the animation's circle reveals it and its particle settles
    /// onto the tile's hat, so the tile has no entrance of its own to compete with.
    @State private var shown = IntroPlayer.shared.playing
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 40)
            MarkTile(size: 112)
                .scaleEffect(shown || reduceMotion ? 1 : 0.92)
                .opacity(shown || reduceMotion ? 1 : 0)
                .onGeometryChange(for: CGPoint.self) { proxy in
                    let r = proxy.frame(in: .named(IntroPlayer.space))
                    return CGPoint(x: r.midX, y: r.midY)
                } action: { IntroPlayer.shared.tileCenter = $0 }
            Wordmark(size: 46).padding(.top, 34)
            Text("Build. Model. Play.")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(GG.ink)
                .padding(.top, 14)
            Text("Never leave the terminal again.")
                .font(.system(size: 13.5))
                .foregroundStyle(GG.ink2)
                .padding(.top, 4)
            Spacer(minLength: 30)
            Text("This puts ggd on your Mac, then hosts a studio for your team or joins you to one.")
                .font(.system(size: 12.5))
                .foregroundStyle(GG.ink3)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)
                .padding(.bottom, 8)
        }
        .onAppear { withAnimation(.smooth(duration: 0.7).delay(0.05)) { shown = true } }
    }
}

// MARK: - Install

private struct ToolRow: View {
    @Environment(SetupModel.self) private var m
    var tool: Tool

    var body: some View {
        HStack(spacing: 12) {
            StatusMark(status: tool.found ? "done" : (tool.need == .optional ? "skipped" : "needed"))
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(tool.name).font(.system(size: 13, weight: .medium)).foregroundStyle(GG.ink)
                    Text(tool.need.rawValue)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(GG.ink3)
                        .padding(.horizontal, 6).padding(.vertical, 1.5)
                        .overlay { Capsule().strokeBorder(Color.white.opacity(0.1), lineWidth: 1) }
                }
                Text(tool.does).font(.system(size: 11.5)).foregroundStyle(GG.ink3)
            }
            Spacer()
            if !tool.found {
                if tool.id == "git" || tool.id == "tailscale" {
                    // The press is the person's yes: ggd starts Apple's dialog (git) or opens Tailscale's signed installer.
                    Button(m.installingTool == tool.id ? "Installing…" : "Install") { Task { await m.installTool(tool.id) } }
                        .buttonStyle(GraphiteKey(compact: true)).disabled(m.installingTool != nil)
                } else if let u = tool.get {
                    Button("Get") { NSWorkspace.shared.open(u) }.buttonStyle(GraphiteKey(compact: true))
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
    }
}

// MARK: - Host or join

private struct SideStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        VStack(spacing: 0) {
            StepHead(step: .side, title: "Host or join?", line: "One Mac runs the team's studio. Everyone else joins it over your tailnet.")
            HStack(spacing: 16) {
                card(.host, "server.rack", "Host a studio", "This Mac runs the shared studio and the game's build for your team.", "Needs Tailscale")
                card(.join, "person.badge.plus", "Join a team", "Someone hosts it already and sent you a line to run.", "Needs Tailscale")
            }
            .padding(.horizontal, 44)
            Spacer(minLength: 0)
        }
    }

    private func card(_ side: Side, _ symbol: String, _ title: String, _ text: String, _ needs: String) -> some View {
        let chosen = m.a.side == side
        return Button {
            withAnimation(.smooth(duration: 0.25)) { m.a.side = side }
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    MetalTile(symbol: symbol, size: 40)
                    Spacer()
                    Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                        .font(.system(size: 18))
                        .foregroundStyle(chosen ? AnyShapeStyle(GG.silver) : AnyShapeStyle(GG.ink3))
                }
                Text(title).font(.system(size: 17, weight: .semibold)).foregroundStyle(GG.ink).padding(.top, 18)
                Text(text).font(.system(size: 12.5)).foregroundStyle(GG.ink2).fixedSize(horizontal: false, vertical: true).padding(.top, 6)
                Spacer(minLength: 14)
                Text(needs).font(.system(size: 11.5, weight: .medium)).foregroundStyle(GG.ink3)
            }
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .frame(height: 226)
            .contentShape(Rectangle())
            .raised(radius: 16, chosen: chosen)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}

// MARK: - The host's game

private struct GameStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        VStack(spacing: 0) {
            StepHead(step: .game, title: "Your game", line: "Start a local game with a name, or use GitHub: a repo you have, or a new one. The rest sets itself up.")
            HStack(spacing: 14) {
                choice("local", "folder.fill", "Local game", "A new game on this Mac. No GitHub needed.")
                choice("github", "arrow.triangle.branch", "Connect GitHub", "A repo you have, or a new one.")
            }
            .padding(.horizontal, 44)
            Group {
                if m.a.gameKind == "local" { LocalGame() }
                else if m.a.gameKind == "github" { GitHubConnectView(m: m) }
            }
            .padding(.horizontal, 44)
            .padding(.top, 16)
            Spacer(minLength: 0)
        }
    }

    private func choice(_ kind: String, _ symbol: String, _ title: String, _ text: String) -> some View {
        let chosen = m.a.gameKind == kind
        return Button { m.chooseGame(kind) } label: {
            HStack(spacing: 12) {
                MetalTile(symbol: symbol, size: 36)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.system(size: 15, weight: .semibold)).foregroundStyle(GG.ink)
                    Text(text).font(.system(size: 11.5)).foregroundStyle(GG.ink2).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 17))
                    .foregroundStyle(chosen ? AnyShapeStyle(GG.silver) : AnyShapeStyle(GG.ink3))
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .raised(radius: 14, chosen: chosen)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}

private struct LocalGame: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        VStack(alignment: .leading, spacing: 10) {
            TextField("my-game", text: $m.localNameText)
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .foregroundStyle(GG.ink)
                .padding(.horizontal, 11).padding(.vertical, 9)
                .well(radius: 8)
            HStack(spacing: 6) {
                Image(systemName: "folder").foregroundStyle(GG.ink3)
                Text(m.localFolder.isEmpty ? "~/GlassGames/…" : "~/GlassGames/\(m.localFolder)")
                    .font(GG.mono).foregroundStyle(m.localFolder.isEmpty ? GG.ink3 : GG.sage)
                    .lineLimit(1).truncationMode(.middle)
            }
            .font(.system(size: 12))
        }
        .padding(16)
        .raised()
    }
}

/// A key that copies text.
struct CopyKey: View {
    var text: String
    @State private var copied = false

    var body: some View {
        Button(copied ? "Copied" : "Copy") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { copied = false }
        }
        .buttonStyle(GraphiteKey(compact: true))
    }
}

// MARK: - The joiner's answers

private struct InviteStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        VStack(spacing: 0) {
            StepHead(step: .invite, title: "Your invite", line: "Type the invite code your host sent you. It's all you need.")
            VStack(alignment: .leading, spacing: 14) {
                TextField("", text: $m.a.joinLine, prompt: Text("XXXX-XXXX-XXXX-XXXX").foregroundStyle(GG.ink3.opacity(0.7)), axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(size: 20, weight: .medium, design: .monospaced))
                    .foregroundStyle(GG.sage)
                    .multilineTextAlignment(.center)
                    .lineLimit(1...3)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 12).padding(.vertical, 14)
                    .well()

                VStack(spacing: 0) {
                    if m.code != nil || m.join == nil { codeRows } else { lineRows }
                    if cloneShown {
                        Divider().overlay(Color.white.opacity(0.05))
                        HStack(spacing: 12) {
                            Image(systemName: "folder.fill").foregroundStyle(GG.ink3).frame(width: 20)
                            Text("Clone into").font(.system(size: 12.5, weight: .semibold)).foregroundStyle(GG.ink2).frame(width: 76, alignment: .leading)
                            Text(tilde(m.a.cloneDir)).font(GG.mono).foregroundStyle(GG.sage).lineLimit(1).truncationMode(.middle)
                            Spacer()
                            Button("Choose…") {
                                if let p = m.chooseFolder("Choose where the game's repo is cloned.", start: m.a.cloneDir) { m.a.cloneDir = p }
                            }
                            .buttonStyle(GraphiteKey(compact: true))
                        }
                        .padding(.horizontal, 14).padding(.vertical, 10)
                    }
                }
                .raised()
                Text("Your host approves you before you're in. The code works once.")
                    .font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                    .frame(maxWidth: .infinity)
            }
            .padding(.horizontal, 44)
            Spacer(minLength: 0)
        }
        .task(id: m.a.joinLine) { await m.lookUpCode() }
    }

    /// The Clone into row: only for a game cloned from GitHub.
    private var cloneShown: Bool {
        if m.code != nil { return m.peek?.isGitHub == true }
        guard let j = m.join else { return false }
        return !j.newWorkspace && j.fromStudio == nil
    }

    /// What the code says, once ggd has opened it.
    @ViewBuilder private var codeRows: some View {
        let p = m.peek
        let waiting = m.code == nil ? "the code your host sent" : (m.peeking ? "looking up the code…" : (m.peekError ?? "looking up the code…"))
        row("Studio", p.map { $0.game.map { g in "\(g) at \(p!.studio)" } ?? $0.studio }, ok: p != nil, missing: waiting)
        Divider().overlay(Color.white.opacity(0.05))
        row("Game", p.map { p in p.fromStudio.map { "\($0), shared through the studio" } ?? (p.newWorkspace ? "a new local workspace in ~/GlassGames" : (p.repo ?? "")) }, ok: p != nil, missing: "comes with the code")
        Divider().overlay(Color.white.opacity(0.05))
        row("Joins as", p.map { "\($0.role), once your host approves you" }, ok: p != nil, missing: "comes with the code")
        if p?.share == true {
            Divider().overlay(Color.white.opacity(0.05))
            row("Tailscale", "accept the studio's share when it opens", ok: true, missing: "")
        }
    }

    /// The older line a host sent (an older ggd): read for its flags, never run.
    @ViewBuilder private var lineRows: some View {
        let j = m.join
        row("Studio", j?.host, ok: j != nil, missing: "the studio's machine name (--join)")
        Divider().overlay(Color.white.opacity(0.05))
        row("Game", j?.fromStudio.map { "\($0), shared through the studio" } ?? (j?.newWorkspace == true ? "a new local workspace in ~/GlassGames" : (j?.repo.isEmpty == false ? j?.repo : nil)), ok: j?.fromStudio != nil || j?.newWorkspace == true || j?.repoOK == true, missing: "the game's repo (--repo owner/name): ask your host")
        Divider().overlay(Color.white.opacity(0.05))
        row("Invite", j.flatMap { $0.invite.isEmpty ? nil : "Tailscale invite link" }, ok: j?.inviteOK == true && j?.invite.isEmpty == false,
            missing: j?.inviteOK == false ? "that isn't a Tailscale invite link" : "none: your host may share the machine by email instead", optional: j?.inviteOK != false)
    }

    private func row(_ label: String, _ value: String?, ok: Bool, missing: String, optional: Bool = false) -> some View {
        HStack(spacing: 12) {
            StatusMark(status: ok ? "done" : (optional ? "skipped" : "needed"))
            Text(label).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(GG.ink2).frame(width: 76, alignment: .leading)
            Text(value ?? missing)
                .font(value == nil ? .system(size: 12) : GG.mono)
                .foregroundStyle(value == nil ? GG.ink3 : GG.sage)
                .lineLimit(1)
            Spacer()
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }
}

// MARK: - Setting up

/// Setting up: it runs by itself from the moment it shows. On it, only what needs the person: the studio's approval, a
/// program to install, an invite to accept, or what stopped it. The steps and the log are under Details.
private struct RunStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        let complete = m.report?.complete == true
        let busy = m.installing || m.running != nil || m.approving || m.waitingForTools
        VStack(spacing: 0) {
            StepHead(step: .run, title: complete ? "All set" : (m.failure != nil ? "Setup stopped" : "Setting up"),
                     line: complete ? "Your studio is ready." : "GlassGames sets everything up by itself. Anything that needs you shows up here.")
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 10) {
                    StatusMark(status: complete ? "done" : (m.failure != nil ? "needed" : "blocked"), busy: busy)
                    Text(m.phase).font(.system(size: 14, weight: .medium)).foregroundStyle(GG.ink)
                    Spacer()
                }
                ProgressView(value: m.progress).progressViewStyle(.linear).tint(GG.sage)
            }
            .padding(18)
            .raised()
            .padding(.horizontal, 44)

            VStack(spacing: 12) {
                if m.approvalPending { ApproveCard() }
                if m.waitingForTools { ToolsCard() }
                if m.a.side == .join, let steps = m.report?.steps {
                    ForEach(steps.filter { ($0.id == "tailscale" || $0.id == "host-reachable") && ($0.status == "needed" || $0.status == "blocked") }) { s in
                        JoinCard(step: s)
                    }
                }
                // What stopped setup, in the words of the step holding it (never the log's last line). A joiner's own part
                // (Tailscale, the invite) has its card above, with the button; no second card for it.
                let stop = SetupStop.of(m.report)
                let ownCard = m.a.side == .join && (stop?.stepID == "tailscale" || stop?.stepID == "host-reachable")
                if m.failure != nil || (m.stuck && stop != nil && !ownCard && !m.approvalPending && !m.waitingForTools) {
                    FailureCard(headline: SetupStop.headline(report: m.report, failure: m.failure) ?? "Setup stopped", stop: stop)
                }
            }
            .padding(.horizontal, 44)
            .padding(.top, 14)

            Spacer(minLength: 8)

            HStack {
                Button { withAnimation(.smooth(duration: 0.25)) { m.showLog.toggle() } } label: {
                    Label("Details", systemImage: m.showLog ? "chevron.down" : "chevron.right")
                }
                .buttonStyle(QuietKey())
                Spacer()
                if !complete {
                    // When it finishes, the app goes on to the end and the workspace opens.
                    Toggle(isOn: $m.openWhenInstalled) {
                        Text("Open when installed").font(.system(size: 12)).foregroundStyle(GG.ink2)
                    }
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                    .tint(GG.sage)
                    .help("When setup finishes, the workspace opens: in Rex, cmux or tmux when this Mac has one.")
                }
            }
            .padding(.horizontal, 48)

            if m.showLog { RunDetails().padding(.horizontal, 44).padding(.top, 6).transition(.opacity) }
        }
        .padding(.bottom, 6)
    }
}

/// The one thing a host does in setup: approve the studio's machine in the browser setup opened.
private struct ApproveCard: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        HStack(spacing: 14) {
            MetalTile(symbol: "person.badge.key", size: 36)
            VStack(alignment: .leading, spacing: 3) {
                Text("Approve the studio in your browser").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink)
                Text("Tailscale opened in your browser. Approve the studio there, and setup carries on by itself.")
                    .font(.system(size: 12)).foregroundStyle(GG.ink2).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button("Open Again") { m.openSignInAgain() }.buttonStyle(GraphiteKey(compact: true))
        }
        .padding(16)
        .raised()
    }
}

/// A program the chosen side needs, missing here: its Get key; setup looks again every few seconds and goes on.
private struct ToolsCard: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Install what's missing").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink).padding(.horizontal, 14)
            Text("Setup carries on by itself once it's installed.").font(.system(size: 12)).foregroundStyle(GG.ink2).padding(.horizontal, 14)
            if let n = m.toolNote { Text(n).font(.system(size: 11.5)).foregroundStyle(GG.ink3).padding(.horizontal, 14) }
            ForEach(m.missingTools) { ToolRow(tool: $0) }
        }
        .padding(.vertical, 12)
        .raised()
    }
}

/// A co-dev's own part: signing in to Tailscale, or accepting the studio's invite.
private struct JoinCard: View {
    @Environment(SetupModel.self) private var m
    var step: SetupReport.Step

    var body: some View {
        HStack(spacing: 14) {
            MetalTile(symbol: step.id == "tailscale" ? "network" : "envelope.open.fill", size: 36)
            VStack(alignment: .leading, spacing: 3) {
                Text(step.id == "tailscale" ? "Sign in to Tailscale" : "Accept the studio's invite").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink)
                Text(step.id == "tailscale" ? "Open Tailscale and sign in, then try again." : "Open the invite, accept it in your browser, then try again.")
                    .font(.system(size: 12)).foregroundStyle(GG.ink2)
            }
            Spacer(minLength: 0)
            if step.id == "tailscale" {
                Button("Open Tailscale") {
                    let app = URL(fileURLWithPath: "/Applications/Tailscale.app")
                    NSWorkspace.shared.open(FileManager.default.fileExists(atPath: app.path) ? app : URL(string: "https://tailscale.com/download/mac")!)
                }
                .buttonStyle(GraphiteKey(compact: true))
            } else if let invite = m.inviteLink, let u = URL(string: invite) {
                Button("Open Invite") { NSWorkspace.shared.open(u) }.buttonStyle(GraphiteKey(compact: true))
            }
        }
        .padding(16)
        .raised()
    }
}

/// What stopped setup, from the step that holds it, and that the key below runs it again.
private struct FailureCard: View {
    var headline: String
    var stop: SetupStop?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(GG.amber).font(.system(size: 15))
            VStack(alignment: .leading, spacing: 4) {
                Text(headline).font(.system(size: 12.5, weight: .medium)).foregroundStyle(GG.ink).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                if let s = stop {
                    Text("Step: \(s.title)").font(.system(size: 11.5)).foregroundStyle(GG.ink2)
                    if let c = s.command { Text(c).font(.system(size: 11, design: .monospaced)).foregroundStyle(GG.ink3).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
                    if let b = s.button { Text("This one needs you: use the \u{201C}\(b)\u{201D} key.").font(.system(size: 11.5)).foregroundStyle(GG.sage) }
                }
                Text("Try Again runs setup from where it stopped. Details has the whole log.").font(.system(size: 11.5)).foregroundStyle(GG.ink3)
            }
            Spacer(minLength: 0)
        }
        .padding(16)
        .raised()
    }
}

/// Under Details: every step of setup, and the log.
private struct RunDetails: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        VStack(spacing: 8) {
            if let r = m.report {
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(Array(r.steps.enumerated()), id: \.element.id) { i, s in
                            if i > 0 { Divider().overlay(Color.white.opacity(0.05)).padding(.leading, 46) }
                            StepRow(step: s)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .frame(height: 150)
                .raised()
            }
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 1) {
                        ForEach(Array(m.log.suffix(400).enumerated()), id: \.offset) { i, l in
                            Text(l.isEmpty ? " " : l)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(l.hasPrefix("$ ") ? GG.sage : (l.hasPrefix("== ") ? GG.ink : GG.ink2))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .id(i)
                        }
                    }
                    .padding(10)
                }
                .frame(height: 90)
                .well()
                .onChange(of: m.log.count) { proxy.scrollTo(min(m.log.count, 400) - 1, anchor: .bottom) }
            }
        }
    }
}

private struct StepRow: View {
    @Environment(SetupModel.self) private var m
    var step: SetupReport.Step

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            StatusMark(status: step.status, busy: m.current == step.id)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(step.title).font(.system(size: 13, weight: .medium)).foregroundStyle(step.status == "skipped" ? GG.ink3 : GG.ink)
                    if step.outward && step.status != "done" && step.status != "skipped" {
                        Image(systemName: "arrow.up.forward.circle").font(.system(size: 11)).foregroundStyle(GG.ink3)
                            .help("Reaches outside this Mac: it runs only with its own key.")
                    }
                }
                Text(step.detail).font(.system(size: 11.5)).foregroundStyle(GG.ink3).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if step.status == "needed" || step.status == "blocked" { actions.disabled(m.running != nil) }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
    }

    /// The step's own keys: the ones that reach outside this Mac, or record what the person did by hand.
    @ViewBuilder private var actions: some View {
        let key = GraphiteKey(compact: true)
        switch (m.a.side, step.id) {
        case (_, "agent"):
            Menu {
                Button("Add to Claude Code") { Task { await m.perform("agent", ["--add-claude-mcp"]) } }
                Button("Skip: the Plugin Is Installed") { Task { await m.perform("agent", ["--no-agent"]) } }
            } label: { Text("Add…") }
                .menuStyle(.button).buttonStyle(key).fixedSize()
        case (.join, "tailscale"):
            Button("Open Tailscale") {
                let app = URL(fileURLWithPath: "/Applications/Tailscale.app")
                NSWorkspace.shared.open(FileManager.default.fileExists(atPath: app.path) ? app : URL(string: "https://tailscale.com/download/mac")!)
            }
            .buttonStyle(key)
        case (.join, "host-reachable"):
            if let invite = m.inviteLink, let u = URL(string: invite) {
                Button("Accept Invite") { NSWorkspace.shared.open(u) }.buttonStyle(key)
            }
        default:
            EmptyView()
        }
    }
}
