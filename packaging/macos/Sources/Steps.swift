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
                    if m.installing || m.running == "all" || m.approving { ProgressView().controlSize(.small).tint(GG.engraved) }
                    Text(m.installing ? "Installing…" : (m.running == "all" || m.approving) ? "Setting Up…" : m.continueTitle)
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
                else if m.a.gameKind == "github" { GitHubGame() }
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

private struct GitHubGame: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        VStack(alignment: .leading, spacing: 12) {
            switch m.gh {
            case .unknown:
                ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 60)
            case .missing:
                Text("This needs the GitHub command line tool.").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                HStack(spacing: 10) {
                    Button("Get GitHub CLI") { NSWorkspace.shared.open(URL(string: "https://cli.github.com")!) }.buttonStyle(GraphiteKey(compact: true))
                    Button("Check again") { Task { await m.checkGitHub() } }.buttonStyle(GraphiteKey(compact: true))
                }
            case .signedOut:
                Text("Sign in to GitHub so your repos can be listed.").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                if let n = m.ghNote { Text(n).font(.system(size: 11.5)).foregroundStyle(GG.amber) }
                Button("Sign in to GitHub") { m.signInToGitHub() }.buttonStyle(GraphiteKey(compact: true))
            case .signingIn:
                VStack(spacing: 10) {
                    if let code = m.ghCode {
                        Text("Enter this code on GitHub").font(.system(size: 12)).foregroundStyle(GG.ink2)
                        HStack(spacing: 14) {
                            Text(code).font(.system(size: 30, weight: .bold, design: .monospaced)).foregroundStyle(GG.sage).textSelection(.enabled)
                            CopyKey(text: code)
                        }
                        Text("Your browser opens GitHub. Waiting for you to finish there.").font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                    } else {
                        HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Starting GitHub sign-in…").font(.system(size: 12.5)).foregroundStyle(GG.ink2) }
                    }
                    Button("Cancel") { m.stopGitHubSignIn() }.buttonStyle(QuietKey())
                }
                .frame(maxWidth: .infinity)
            case .ready:
                RepoModeSwitch()
                if m.creatingRepo { NewRepoForm() } else { RepoPicker() }
            }
        }
        .padding(16)
        .raised()
    }
}

/// Connect GitHub's list of the person's repos, with a search and a field to type one.
private struct RepoPicker: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        VStack(alignment: .leading, spacing: 12) {
            let q = m.repoQuery.trimmingCharacters(in: .whitespaces).lowercased()
            let shown = m.ghRepos.filter { q.isEmpty || $0.nameWithOwner.lowercased().contains(q) || ($0.description ?? "").lowercased().contains(q) }
            TextField("Search your repos", text: $m.repoQuery)
                .textFieldStyle(.plain).font(.system(size: 12.5)).foregroundStyle(GG.ink)
                .padding(.horizontal, 9).padding(.vertical, 6).well(radius: 7)
            ScrollView {
                VStack(spacing: 0) {
                    if m.ghLoading {
                        ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 60)
                    }
                    ForEach(shown) { r in
                        Button { m.pickRepo(r) } label: {
                            HStack(spacing: 8) {
                                Image(systemName: m.a.github == r.nameWithOwner ? "checkmark.circle.fill" : (r.isPrivate ? "lock.fill" : "circle"))
                                    .foregroundStyle(m.a.github == r.nameWithOwner ? GG.sage : GG.ink3).frame(width: 16)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(r.nameWithOwner).font(.system(size: 12.5, weight: .medium)).foregroundStyle(GG.ink)
                                    if let d = r.description, !d.isEmpty {
                                        Text(d).font(.system(size: 11)).foregroundStyle(GG.ink3).lineLimit(1)
                                    }
                                }
                                Spacer()
                            }
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if !m.ghLoading, shown.isEmpty, let n = m.ghNote ?? (q.isEmpty ? nil : "No repo matches.") {
                        Text(n).font(.system(size: 11.5)).foregroundStyle(GG.ink3).padding(12)
                    }
                }
            }
            .frame(height: 150)
            .well(radius: 8)
            HStack(spacing: 10) {
                Text("Or type it").font(.system(size: 12, weight: .semibold)).foregroundStyle(GG.ink2)
                TextField("owner/name", text: $m.a.github)
                    .textFieldStyle(.plain).font(GG.mono).foregroundStyle(GG.sage)
                    .padding(.horizontal, 9).padding(.vertical, 6).well(radius: 7)
            }
        }
    }
}

/// "Your repos" or "New repo": two keys cut into one well.
private struct RepoModeSwitch: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        HStack(spacing: 3) {
            segment("Your repos", "list.bullet", on: !m.creatingRepo) { m.useNewRepo(false) }
            segment("New repo", "plus", on: m.creatingRepo) { m.useNewRepo(true) }
        }
        .padding(3)
        .well(radius: 9)
    }

    private func segment(_ title: String, _ symbol: String, on: Bool, _ act: @escaping () -> Void) -> some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        return Button(action: act) {
            Label(title, systemImage: symbol)
                .font(.system(size: 12, weight: on ? .semibold : .regular))
                .foregroundStyle(on ? GG.ink : GG.ink3)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
                .background {
                    if on { shape.fill(GG.graphite).overlay { shape.strokeBorder(Color.white.opacity(0.12), lineWidth: 1) } }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// A repo setup makes on GitHub: its owner (the person, or one of their organizations), its name, and who can see it.
/// The game starts in it with a brief, and the person's agent stands the game up from that.
private struct NewRepoForm: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                if m.ghOwners.count > 1 {
                    Picker("Owner", selection: Binding(get: { m.newRepoOwner }, set: { m.a.newRepoOwner = $0 })) {
                        ForEach(m.ghOwners, id: \.self) { Text($0).tag($0) }
                    }
                    .labelsHidden()
                    .fixedSize()
                } else if let only = m.ghOwners.first {
                    Text(only).font(GG.mono).foregroundStyle(GG.ink2)
                } else {
                    // gh couldn't list the owners: the person types theirs.
                    TextField("owner", text: Binding(get: { m.a.newRepoOwner ?? "" }, set: { m.a.newRepoOwner = $0.trimmingCharacters(in: .whitespaces) }))
                        .textFieldStyle(.plain).font(GG.mono).foregroundStyle(GG.sage)
                        .padding(.horizontal, 9).padding(.vertical, 7).well(radius: 7)
                        .frame(width: 150)
                }
                Text("/").font(GG.mono).foregroundStyle(GG.ink3)
                TextField("my-game", text: $m.newRepoNameText)
                    .textFieldStyle(.plain).font(GG.mono).foregroundStyle(GG.sage)
                    .padding(.horizontal, 9).padding(.vertical, 7).well(radius: 7)
            }
            Toggle(isOn: Binding(get: { m.a.newRepoPublic != true }, set: { m.a.newRepoPublic = !$0 })) {
                Text("Private: only people you invite can see it").font(.system(size: 12)).foregroundStyle(GG.ink2)
            }
            .toggleStyle(.switch)
            .controlSize(.small)
            if m.newRepoTaken {
                Text("You have \(m.newRepoFull) already. Pick it under Your repos.")
                    .font(.system(size: 11.5)).foregroundStyle(GG.amber)
            } else {
                Text(m.newRepoNameText.isEmpty
                    ? "GlassGames makes the repo, starts the game in it, and opens your agent to build the game with you."
                    : "GlassGames makes \(m.newRepoFull) on GitHub, starts the game in ~/GlassGames/\(GameName.folder(m.newRepoNameText)), and opens your agent to build the game with you.")
                    .font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.top, 2)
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
                     line: complete ? "Every step is in place." : "Steps that are done are skipped. This takes a few minutes the first time.")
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

            // Only while the studio waits for its sign-in: once it is up, something else is what's left.
            if m.a.side == .host, !complete, m.signInURL != nil, m.report?.steps.first(where: { $0.id == "host-up" })?.status != "done" {
                HStack(spacing: 10) {
                    if m.approving { ProgressView().controlSize(.small) } else { Image(systemName: "person.badge.key").foregroundStyle(GG.ink3) }
                    Text("Approve the studio in your browser").font(.system(size: 13, weight: .medium)).foregroundStyle(GG.ink)
                    Spacer()
                    Button("Open Again") { m.openSignInAgain() }.buttonStyle(GraphiteKey(compact: true))
                }
                .padding(.horizontal, 44)
                .padding(.top, 12)
            }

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
                Button("Check Again") { Task { await m.refresh() } }.buttonStyle(QuietKey()).disabled(m.running != nil || m.approving)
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
        case (.host, "github-invites"):
            Button("Send Invites") { Task { await m.perform("github-invites", ["--invite-github"]) } }.buttonStyle(key)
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
                StepHead(step: .done, title: "Your studio is up", line: "Open it, or invite someone to join.")
                VStack(spacing: 14) {
                    if m.report?.standUp == true { BuildWithAgent() }
                    InviteSomeone()
                }
                .padding(.horizontal, 44)
            }
            Spacer(minLength: 0)
        }
    }
}

/// A new game is empty until the person's agent builds it with them, from the brief setup put in it (AGENTS.md).
private struct BuildWithAgent: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            MetalTile(symbol: "sparkles", size: 36)
            VStack(alignment: .leading, spacing: 3) {
                Text("Build it with your agent").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink)
                Text("Your game is empty. Your agent asks what you want to make, then sets it up with you.")
                    .font(.system(size: 12)).foregroundStyle(GG.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button("Open your agent") { m.openAgent() }.buttonStyle(GraphiteKey(compact: true))
        }
        .padding(16)
        .raised()
    }
}

private struct InviteSomeone: View {
    @Environment(SetupModel.self) private var m

    var body: some View {
        @Bindable var m = m
        VStack(alignment: .leading, spacing: 12) {
            Text("Invite someone").font(.system(size: 13, weight: .semibold)).foregroundStyle(GG.ink)
            HStack(spacing: 8) {
                TextField("Their Tailscale login, like name@example.com", text: $m.inviteLogin)
                    .textFieldStyle(.plain).font(.system(size: 12.5)).foregroundStyle(GG.ink)
                    .padding(.horizontal, 9).padding(.vertical, 7).well(radius: 7)
                    .onSubmit { Task { await m.invite() } }
                Picker("Role", selection: $m.inviteRole) {
                    Text("Dev").tag("dev")
                    Text("Viewer").tag("viewer")
                }
                .labelsHidden()
                .frame(width: 92)
                Button(m.inviting ? "Inviting…" : "Invite") { Task { await m.invite() } }
                    .buttonStyle(GraphiteKey(compact: true))
                    .disabled(!m.inviteOK || m.inviting)
            }
            if let n = m.inviteNote {
                Text(n).font(.system(size: 12)).foregroundStyle(m.inviteLine == nil ? GG.amber : GG.ink2)
            }
            if let l = m.inviteLine { CommandWell(text: l) }
        }
        .padding(16)
        .raised()
    }
}
