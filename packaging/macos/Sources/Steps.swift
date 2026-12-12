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
                    case .install: InstallStep()
                    case .side: SideStep()
                    case .game: GameStep()
                    case .invite: InviteStep()
                    case .run: RunStep()
                    case .done: DoneStep()
                    }
                }
                .id(m.step)
                .transition(reduceMotion ? .opacity : .asymmetric(
                    insertion: .opacity.combined(with: .scale(scale: 0.97)).combined(with: .offset(y: 8)),
                    removal: .opacity
                ))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if let f = m.failure {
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
                } else if m.step == .done {
                    Button("Run Setup Again") { m.go(.run) }.buttonStyle(QuietKey())
                }
            }
            Spacer()
            StepPips(count: m.flow.count, at: m.at)
            Spacer()
            Button { m.next() } label: {
                HStack(spacing: 8) {
                    if m.installing || m.running == "all" { ProgressView().controlSize(.small).tint(GG.engraved) }
                    Text(m.installing ? "Installing…" : m.running == "all" ? "Setting Up…" : m.continueTitle)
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
    @State private var shown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 40)
            MarkTile(size: 112)
                .scaleEffect(shown || reduceMotion ? 1 : 0.92)
                .opacity(shown || reduceMotion ? 1 : 0)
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

private struct InstallStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        VStack(spacing: 0) {
            StepHead(step: .install, title: "Install ggd", line: "The command behind the studio. It goes in your home folder, so nothing asks for your password.")
            ScrollView {
            VStack(spacing: 14) {
                HStack(spacing: 14) {
                    Image(systemName: "chevron.forward.square.fill")
                        .font(.system(size: 26))
                        .foregroundStyle(GG.sage)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(m.installedVersion ?? m.bundledVersion ?? "ggd").font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink)
                        Text(tilde(Installer.installed.path)).font(GG.mono).foregroundStyle(GG.ink3)
                    }
                    Spacer()
                    if m.installedVersion != nil && !m.needsInstall {
                        Label("Installed", systemImage: "checkmark.circle.fill").font(.system(size: 12.5, weight: .medium)).foregroundStyle(GG.sage)
                    } else if m.bundledVersion == nil && !m.fake {
                        Text("Not in this copy").font(.system(size: 12.5)).foregroundStyle(GG.amber)
                    }
                }
                // Another ggd is in its place: say which, and what installing does to it.
                if let have = m.installedVersion, m.needsInstall || m.keepInstalled, let bundled = m.bundledVersion {
                    Divider().overlay(Color.white.opacity(0.06))
                    HStack(spacing: 14) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(m.keepInstalled ? "Keeping \(have)" : "\(have) is here now").font(.system(size: 13, weight: .medium)).foregroundStyle(GG.ink)
                            Text(Installer.linkTarget.map { "It's a link to \(tilde($0)). Updating replaces the link with \(bundled)." } ?? "Updating replaces it with \(bundled).")
                                .font(.system(size: 11.5)).foregroundStyle(GG.ink3).fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer()
                        Button(m.keepInstalled ? "Update Instead" : "Keep Mine") { m.keepInstalled.toggle() }.buttonStyle(GraphiteKey(compact: true))
                    }
                    .padding(.leading, 40)
                }
                if !Installer.onPath || m.fake {
                    Divider().overlay(Color.white.opacity(0.06))
                    HStack(spacing: 14) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Add it to your PATH").font(.system(size: 13, weight: .medium)).foregroundStyle(GG.ink)
                            Text("One line in \(tilde(Installer.profile.path)), so a new terminal finds ggd.").font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                        }
                        Spacer()
                        Toggle("Add it to your PATH", isOn: $m.addToPath)
                            .toggleStyle(.switch)
                            .labelsHidden()
                            .tint(GG.sage)
                            .disabled(m.installedVersion != nil)
                    }
                    .padding(.leading, 40)
                }
            }
            .padding(18)
            .raised()
            .padding(.horizontal, 44)

            Text("On this Mac")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(GG.ink3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 62)
                .padding(.top, 22)
                .padding(.bottom, 8)
            VStack(spacing: 0) {
                ForEach(Array(m.tools.enumerated()), id: \.element.id) { i, t in
                    if i > 0 { Divider().overlay(Color.white.opacity(0.05)).padding(.leading, 46) }
                    ToolRow(tool: t)
                }
            }
            .padding(.vertical, 4)
            .raised()
            .padding(.horizontal, 44)
            .padding(.bottom, 12)
            }
            .scrollIndicators(.never)
        }
    }
}

private struct ToolRow: View {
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
                if tool.id == "git" {
                    Button("Install") { _ = Runner.sync("/usr/bin/xcode-select", ["--install"]) }.buttonStyle(GraphiteKey(compact: true))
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
                card(.host, "server.rack", "Host a studio", "This Mac runs the shared studio and the game's build for your team.", "Needs Docker and Tailscale")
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

// MARK: - The host's answers

private struct GameStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        let repoURL = URL(fileURLWithPath: m.a.repoPath)
        let isGit = !m.a.repoPath.isEmpty && (m.fake || Checkout.isGit(repoURL))
        VStack(spacing: 0) {
            StepHead(step: .game, title: "Your game", line: "The studio follows this repo: its tasks, its art and its build.")
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    field("Game folder") {
                        HStack(spacing: 10) {
                            if m.a.newWorkspace {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("~/GlassGames/workspace-…").font(GG.mono).foregroundStyle(GG.sage)
                                    Text("A new local workspace, made when you set up. No GitHub needed: the studio's GitHub tab stays off.")
                                        .font(.system(size: 11.5)).foregroundStyle(GG.ink3).fixedSize(horizontal: false, vertical: true)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            } else {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(m.a.repoPath.isEmpty ? "Not chosen yet" : tilde(m.a.repoPath))
                                    .font(GG.mono).foregroundStyle(m.a.repoPath.isEmpty ? GG.ink3 : GG.sage).lineLimit(1).truncationMode(.middle)
                                if !m.a.repoPath.isEmpty {
                                    if !isGit {
                                        Text("This folder isn't a git checkout.").font(.system(size: 11.5)).foregroundStyle(GG.amber)
                                    } else if m.a.github.isEmpty {
                                        Text("No GitHub remote: the studio shows its bugs and pull requests through one.").font(.system(size: 11.5)).foregroundStyle(GG.amber)
                                    } else {
                                        Text("GitHub \(m.a.github)").font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                                    }
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            VStack(alignment: .trailing, spacing: 6) {
                                Button("Choose…") { m.pickRepo() }.buttonStyle(GraphiteKey(compact: true))
                                if !m.a.newWorkspace {
                                    Button("New Workspace") { withAnimation(.smooth(duration: 0.2)) { m.a.newWorkspace = true; m.a.repoPath = ""; m.a.github = "" } }
                                        .buttonStyle(GraphiteKey(compact: true))
                                        .help("No game repo yet, or no GitHub: start one in ~/GlassGames")
                                }
                            }
                        }
                    }
                    rule
                    field("Tasks") {
                        if m.glasswitness {
                            Picker("Tasks", selection: $m.a.tasks) {
                                Text("Built-in list").tag("list")
                                Text("GlassWitness").tag("glasswitness")
                            }
                            .pickerStyle(.segmented)
                            .labelsHidden()
                            .frame(width: 260)
                        } else {
                            Text("The built-in list").font(.system(size: 12.5)).foregroundStyle(GG.ink)
                        }
                    }
                    rule
                    field("Who may join") {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(m.me ?? "You, once this Mac is signed in to Tailscale")
                                    .font(.system(size: 12.5)).foregroundStyle(m.me == nil ? GG.ink3 : GG.ink)
                                Spacer()
                                Text("Owner").font(.system(size: 12)).foregroundStyle(GG.ink3)
                            }
                            .padding(.vertical, 2)
                            ForEach($m.a.people) { $p in
                                HStack(spacing: 8) {
                                    TextField("name@example.com", text: $p.login)
                                        .textFieldStyle(.plain)
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(GG.ink)
                                        .padding(.horizontal, 9).padding(.vertical, 6)
                                        .well(radius: 7)
                                    Picker("Role", selection: $p.role) {
                                        Text("Dev").tag("dev")
                                        Text("Viewer").tag("viewer")
                                        Text("Owner").tag("owner")
                                    }
                                    .labelsHidden()
                                    .frame(width: 92)
                                    Button { m.a.people.removeAll { $0.id == p.id } } label: { Image(systemName: "xmark") }
                                        .buttonStyle(QuietKey())
                                        .accessibilityLabel("Remove \(p.login)")
                                }
                            }
                            Button { m.a.people.append(Person()) } label: { Label("Add a Person", systemImage: "plus") }
                                .buttonStyle(GraphiteKey(compact: true))
                            Text("Their Tailscale logins. Devs push to the game; viewers watch.").font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                        }
                    }
                    rule
                    field("Studio name") {
                        TextField("glassgames", text: $m.a.hostname)
                            .textFieldStyle(.plain)
                            .font(GG.mono)
                            .foregroundStyle(GG.sage)
                            .padding(.horizontal, 9).padding(.vertical, 6)
                            .frame(width: 200)
                            .well(radius: 7)
                    }
                }
                .padding(.vertical, 6)
                .raised()
                .padding(.horizontal, 44)
                .padding(.bottom, 12)
            }
            .scrollIndicators(.never)
        }
    }

    private var rule: some View { Divider().overlay(Color.white.opacity(0.06)).padding(.horizontal, 16) }

    private func field<C: View>(_ label: String, @ViewBuilder _ content: () -> C) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 14) {
            Text(label).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(GG.ink2).frame(width: 104, alignment: .leading)
            content().frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
    }
}

// MARK: - The joiner's answers

private struct InviteStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        let j = m.join
        VStack(spacing: 0) {
            StepHead(step: .invite, title: "Your invite", line: "Paste the line your host sent you. It's read here, not run.")
            VStack(alignment: .leading, spacing: 14) {
                ZStack(alignment: .topLeading) {
                    if m.a.joinLine.isEmpty {
                        Text("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join …")
                            .font(GG.mono).foregroundStyle(GG.ink3.opacity(0.7))
                            .padding(.horizontal, 5).padding(.vertical, 1)
                            .allowsHitTesting(false)
                    }
                    TextEditor(text: $m.a.joinLine)
                        .font(GG.mono)
                        .foregroundStyle(GG.sage)
                        .scrollContentBackground(.hidden)
                        .frame(height: 64)
                }
                .padding(10)
                .well()

                VStack(spacing: 0) {
                    row("Studio", j?.host, ok: j != nil, missing: "the studio's machine name (--join)")
                    Divider().overlay(Color.white.opacity(0.05))
                    row("Game", j?.fromStudio.map { "\($0), shared through the studio" } ?? (j?.newWorkspace == true ? "a new local workspace in ~/GlassGames" : (j?.repo.isEmpty == false ? j?.repo : nil)), ok: j?.fromStudio != nil || j?.newWorkspace == true || j?.repoOK == true, missing: "the game's repo (--repo owner/name): ask your host")
                    Divider().overlay(Color.white.opacity(0.05))
                    row("Invite", j.flatMap { $0.invite.isEmpty ? nil : "Tailscale invite link" }, ok: j?.inviteOK == true && j?.invite.isEmpty == false,
                        missing: j?.inviteOK == false ? "that isn't a Tailscale invite link" : "none: your host may share the machine by email instead", optional: j?.inviteOK != false)
                    if j?.newWorkspace != true && j?.fromStudio == nil {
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
            }
            .padding(.horizontal, 44)
            Spacer(minLength: 0)
        }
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

private struct RunStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        let complete = m.report?.complete == true
        VStack(spacing: 0) {
            StepHead(step: .run, title: complete ? "All set" : "Set up",
                     line: complete ? "Every step is in place." : "Steps that are done are skipped. Anything that reaches outside this Mac waits for its own key.")
            VStack(spacing: 0) {
                if let r = m.report {
                    // The list opens at the first step that waits, so its key is in view.
                    let waiting = r.steps.first { $0.status == "needed" || $0.status == "blocked" }?.id
                    ScrollViewReader { proxy in
                        ScrollView {
                            VStack(spacing: 0) {
                                ForEach(Array(r.steps.enumerated()), id: \.element.id) { i, s in
                                    if i > 0 { Divider().overlay(Color.white.opacity(0.05)).padding(.leading, 46) }
                                    StepRow(step: s).id(s.id)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                        .scrollIndicators(.automatic)
                        .onAppear { if let waiting { proxy.scrollTo(waiting, anchor: .center) } }
                        .onChange(of: m.current) { if let c = m.current { withAnimation { proxy.scrollTo(c, anchor: .center) } } }
                        .onChange(of: waiting) { if let waiting { withAnimation { proxy.scrollTo(waiting, anchor: .center) } } }
                    }
                } else {
                    ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 120)
                }
            }
            .raised()
            .padding(.horizontal, 44)

            if let urls = m.report?.urls, !urls.isEmpty {
                HStack(spacing: 8) {
                    ForEach(urls, id: \.self) { u in
                        Button("Open \(URL(string: u)?.host ?? "link")") { if let url = URL(string: u) { NSWorkspace.shared.open(url) } }
                            .buttonStyle(GraphiteKey(compact: true))
                    }
                    Spacer()
                }
                .padding(.horizontal, 44)
                .padding(.top, 12)
            }

            HStack {
                Button { withAnimation(.smooth(duration: 0.25)) { m.showLog.toggle() } } label: {
                    Label("Details", systemImage: m.showLog ? "chevron.down" : "chevron.right")
                }
                .buttonStyle(QuietKey())
                Spacer()
                if !complete {
                    // Chosen before the run: when it finishes, the app goes on to the end and the studio opens.
                    Toggle(isOn: $m.openWhenInstalled) {
                        Text("Open when installed").font(.system(size: 12)).foregroundStyle(GG.ink2)
                    }
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                    .tint(GG.sage)
                    .help("When setup finishes, the studio opens in a Terminal window.")
                    .padding(.trailing, 14)
                }
                Button("Check Again") { Task { await m.refresh() } }.buttonStyle(QuietKey()).disabled(m.running != nil)
            }
            .padding(.horizontal, 48)
            .padding(.top, 12)

            if m.showLog {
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
                    .frame(height: 104)
                    .well()
                    .onChange(of: m.log.count) { proxy.scrollTo(min(m.log.count, 400) - 1, anchor: .bottom) }
                }
                .padding(.horizontal, 44)
                .padding(.top, 6)
                .transition(.opacity)
            }
            Spacer(minLength: 8)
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
        case (.host, "people"):
            Button("Nobody Yet") { Task { await m.perform("people", ["--done", "people"]) } }.buttonStyle(key)
        case (.host, "devices"):
            Button("Claim This Mac") { Task { await m.perform("devices", ["--claim-devices"]) } }.buttonStyle(key)
        case (.host, "tailscale-policy"):
            Menu {
                Button("Write It with an API Key…") { m.chooseKeyFileThenApply() }
                Button("Open the Policy Page") { NSWorkspace.shared.open(URL(string: "https://login.tailscale.com/admin/acls")!) }
                Divider()
                Button("I Added the Lines") { Task { await m.perform("tailscale-policy", ["--done", "tailscale-policy"]) } }
            } label: { Text("Add…") }
                .menuStyle(.button).buttonStyle(key).fixedSize()
        case (.host, "github-invites"):
            Button("Send Invites") { Task { await m.perform("github-invites", ["--invite-github"]) } }.buttonStyle(key)
        case (.host, "tailscale-share"):
            Button("Sent") { Task { await m.perform("tailscale-share", ["--done", "tailscale-share"]) } }.buttonStyle(key)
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
            if let invite = m.join?.invite, !invite.isEmpty, let u = URL(string: invite) {
                Button("Accept Invite") { NSWorkspace.shared.open(u) }.buttonStyle(key)
            }
        default:
            EmptyView()
        }
    }
}

// MARK: - Done

private struct DoneStep: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        VStack(spacing: 0) {
            if m.a.side == .join, let j = m.join {
                StepHead(step: .done, title: "You're in", line: "Your workspace opens the studio on \(j.host) beside your copy of the game, now or any time with:")
                CommandWell(text: "ggd open")
                    .padding(.horizontal, 44)
            } else {
                StepHead(step: .done, title: "Your studio is up", line: "Send each co-dev this line. It installs GlassGames and walks them through joining.")
                CommandWell(text: m.joinLineToSend).padding(.horizontal, 44)
                Text("An invite link also shares the studio's machine: ggd host invite dev --github NAME")
                    .font(.system(size: 11.5))
                    .foregroundStyle(GG.ink3)
                    .padding(.top, 12)
            }
            Spacer(minLength: 0)
        }
    }
}
