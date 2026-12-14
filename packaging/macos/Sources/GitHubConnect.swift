import AppKit
import SwiftUI

// Choosing a GitHub game: the GitHub CLI fetched if it is missing, signed in with its device code, then a repo picked from
// the person's and their organizations' repos, or a new one made. Setup's game step and the Games page's "Add a game" both
// use this one set of views and this one state machine; each brings its own model (GitHubChoosing).

enum GitHubConnectState { case unknown, fetching, missing, signedOut, signingIn, ready }

/// What the GitHub views and flow need from a model: the GitHub state, and the choice being made. Setup's answers
/// (SetupModel) and the Games page's panel (GitHubSession) keep their own.
@MainActor protocol GitHubChoosing: AnyObject, Observable {
    var gh: GitHubConnectState { get set }
    var ghCode: String? { get set }
    var ghRepos: [GHRepo] { get set }
    /// Where a new repo can go: the person's GitHub account, then their organizations.
    var ghOwners: [String] { get set }
    var ghLoading: Bool { get set }
    var ghNote: String? { get set }
    var repoQuery: String { get set }
    var ghLogin: GitHubCLI.Login? { get set }
    var isFake: Bool { get }
    /// The repo picked from the list or typed, OWNER/NAME.
    var pickedRepo: String { get set }
    var creatingRepo: Bool { get }
    func setCreatingRepo(_ on: Bool)
    var newOwnerChoice: String? { get set }
    var newRepoNameText: String { get set }
    var newRepoPublic: Bool { get set }
    var newRepoDescription: String { get set }
    /// Whether the new-repo form asks for a description (setup's path doesn't carry one).
    var asksDescription: Bool { get }
    /// The choice changed: anything made from the old one is stale.
    func choiceChanged()
}

extension GitHubChoosing {
    var newRepoOwner: String { newOwnerChoice ?? ghOwners.first ?? "" }
    /// The new repo's name as GitHub will have it (and its folder, ~/GlassGames/NAME).
    var newRepoFull: String { "\(newRepoOwner)/\(GameName.folder(newRepoNameText))" }
    /// The person already has a repo by that name: they pick it from the list instead.
    var newRepoTaken: Bool { ghRepos.contains { $0.nameWithOwner.lowercased() == newRepoFull.lowercased() } }

    func useNewRepo(_ on: Bool) {
        choiceChanged()
        withAnimation(.smooth(duration: 0.2)) { setCreatingRepo(on) }
    }

    func pickRepo(_ r: GHRepo) { choiceChanged(); pickedRepo = r.nameWithOwner }

    /// Looks at the GitHub CLI: installed, signed in, and then the person's repos.
    func checkGitHub() async {
        guard !isFake, gh != .signingIn else { return }
        if GitHubCLI.path == nil {
            // Choosing a GitHub game is the yes: ggd fetches the pinned GitHub CLI itself (no browser, no installer, no password).
            gh = .fetching
            ghNote = nil
            let r = await Deps.install("gh")
            if let p = r.path { GitHubCLI.managed = p }
            if GitHubCLI.path == nil { gh = .missing; ghNote = r.message; return }
        }
        if await GitHubCLI.signedIn() {
            gh = .ready
            if ghRepos.isEmpty { await loadRepos() }
        } else {
            gh = .signedOut
        }
    }

    func loadRepos() async {
        ghLoading = true
        defer { ghLoading = false }
        ghOwners = await GitHubCLI.owners()
        ghRepos = await GitHubCLI.repos(orgs: Array(ghOwners.dropFirst()))
        ghNote = ghRepos.isEmpty ? "No repos listed. Type owner/name below." : nil
        if let o = newOwnerChoice, !ghOwners.contains(o) { newOwnerChoice = nil }
    }

    /// `gh auth login --web`, its one-time code shown here; `gh auth status` is polled until it says signed in.
    func signInToGitHub() {
        guard !isFake, gh != .signingIn, let g = GitHubCLI.path else { return }
        gh = .signingIn
        ghCode = nil
        ghNote = nil
        let login = GitHubCLI.Login()
        ghLogin = login
        login.start(g) { [weak self] code in self?.ghCode = code }
        Task { @MainActor [weak self] in
            var endedAt: Date?
            while let self, self.gh == .signingIn, self.ghLogin === login {
                try? await Task.sleep(for: .seconds(2))
                if await GitHubCLI.signedIn() {
                    login.stop()
                    self.ghLogin = nil
                    self.ghCode = nil
                    self.gh = .ready
                    await self.loadRepos()
                    return
                }
                // gh ended without a sign-in (cancelled in the browser, or it failed): one more look, then say so.
                if !login.running {
                    if endedAt == nil { endedAt = Date() } else if Date().timeIntervalSince(endedAt!) > 4 {
                        self.gh = .signedOut
                        self.ghCode = nil
                        self.ghNote = "GitHub sign-in didn't finish. Try again."
                        return
                    }
                }
            }
        }
    }

    func stopGitHubSignIn() {
        ghLogin?.stop()
        ghLogin = nil
        if gh == .signingIn { gh = .signedOut; ghCode = nil }
    }
}

/// The Games page's "Add a game from GitHub": the same flow, with a choice of its own (nothing of setup's answers is touched).
@MainActor @Observable
final class GitHubSession: GitHubChoosing {
    var gh: GitHubConnectState = .unknown
    var ghCode: String?
    var ghRepos: [GHRepo] = []
    var ghOwners: [String] = []
    var ghLoading = false
    var ghNote: String?
    var repoQuery = ""
    var ghLogin: GitHubCLI.Login?
    let isFake = Env.process["GG_FAKE"] == "1"
    var pickedRepo = ""
    var creating = false
    var creatingRepo: Bool { creating }
    func setCreatingRepo(_ on: Bool) { creating = on }
    var newOwnerChoice: String?
    var newRepoNameText = ""
    var newRepoPublic = false
    var newRepoDescription = ""
    var asksDescription: Bool { true }
    func choiceChanged() {}

    /// Ready to add: a repo chosen, or a new one named and not already the person's.
    var ready: Bool {
        guard gh == .ready || isFake else { return false }
        return creating ? GameName.isRepo(newRepoFull) && !newRepoTaken : GameName.isRepo(pickedRepo)
    }

    /// What `ggd games add` is asked to do for the choice.
    var source: GameSource {
        creating ? .newGitHub(repo: newRepoFull, isPublic: newRepoPublic, description: newRepoDescription) : .github(pickedRepo.trimmingCharacters(in: .whitespaces))
    }

    func stop() { stopGitHubSignIn() }
}

// MARK: - The views

/// The GitHub step's body: fetching, sign-in with its code, or (signed in) the two modes.
struct GitHubConnectView<M: GitHubChoosing>: View {
    var m: M

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            switch m.gh {
            case .unknown:
                ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 60)
            case .fetching:
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Getting the GitHub command line tool…").font(.system(size: 12.5)).foregroundStyle(GG.ink2) }
                    .frame(maxWidth: .infinity, minHeight: 60)
            case .missing:
                // It is fetched by ggd (a pinned download, checked), so there is nothing to go and get: only a try again.
                Text("Couldn't get the GitHub command line tool.").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                if let n = m.ghNote, !n.isEmpty { Text(n).font(.system(size: 11.5)).foregroundStyle(GG.amber) }
                Button("Try again") { Task { await m.checkGitHub() } }.buttonStyle(GraphiteKey(compact: true))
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
                RepoModeSwitch(m: m)
                if m.creatingRepo { NewRepoForm(m: m) } else { RepoPicker(m: m) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .raised()
    }
}

/// The list of the person's repos (and their organizations'), newest activity first, with a search and a field to type one.
struct RepoPicker<M: GitHubChoosing>: View {
    @Bindable var m: M
    var listHeight: CGFloat = 150

    var body: some View {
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
                                Image(systemName: m.pickedRepo == r.nameWithOwner ? "checkmark.circle.fill" : (r.isPrivate ? "lock.fill" : "circle"))
                                    .foregroundStyle(m.pickedRepo == r.nameWithOwner ? GG.sage : GG.ink3).frame(width: 16)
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
            .frame(height: listHeight)
            .well(radius: 8)
            HStack(spacing: 10) {
                Text("Or type it").font(.system(size: 12, weight: .semibold)).foregroundStyle(GG.ink2)
                TextField("owner/name", text: $m.pickedRepo)
                    .textFieldStyle(.plain).font(GG.mono).foregroundStyle(GG.sage)
                    .padding(.horizontal, 9).padding(.vertical, 6).well(radius: 7)
            }
        }
    }
}

/// "Your repos" or "New repo": two keys cut into one well.
struct RepoModeSwitch<M: GitHubChoosing>: View {
    var m: M

    var body: some View {
        HStack(spacing: 3) {
            segment("Choose a repo", "list.bullet", on: !m.creatingRepo) { m.useNewRepo(false) }
            segment("Create a new repo", "plus", on: m.creatingRepo) { m.useNewRepo(true) }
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

/// A repo made on GitHub: its owner (the person, or one of their organizations), its name, who can see it and, where the
/// flow takes one, a description. The game starts in it with a brief, and the person's agent stands the game up from that.
struct NewRepoForm<M: GitHubChoosing>: View {
    @Bindable var m: M

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                if m.ghOwners.count > 1 {
                    Picker("Owner", selection: Binding(get: { m.newRepoOwner }, set: { m.newOwnerChoice = $0 })) {
                        ForEach(m.ghOwners, id: \.self) { Text($0).tag($0) }
                    }
                    .labelsHidden()
                    .fixedSize()
                } else if let only = m.ghOwners.first {
                    Text(only).font(GG.mono).foregroundStyle(GG.ink2)
                } else {
                    // gh couldn't list the owners: the person types theirs.
                    TextField("owner", text: Binding(get: { m.newOwnerChoice ?? "" }, set: { m.newOwnerChoice = $0.trimmingCharacters(in: .whitespaces) }))
                        .textFieldStyle(.plain).font(GG.mono).foregroundStyle(GG.sage)
                        .padding(.horizontal, 9).padding(.vertical, 7).well(radius: 7)
                        .frame(width: 150)
                }
                Text("/").font(GG.mono).foregroundStyle(GG.ink3)
                TextField("my-game", text: $m.newRepoNameText)
                    .textFieldStyle(.plain).font(GG.mono).foregroundStyle(GG.sage)
                    .padding(.horizontal, 9).padding(.vertical, 7).well(radius: 7)
            }
            if m.asksDescription {
                TextField("Description (optional)", text: $m.newRepoDescription)
                    .textFieldStyle(.plain).font(.system(size: 12.5)).foregroundStyle(GG.ink)
                    .padding(.horizontal, 9).padding(.vertical, 7).well(radius: 7)
            }
            Toggle(isOn: Binding(get: { !m.newRepoPublic }, set: { m.newRepoPublic = !$0 })) {
                Text(m.newRepoPublic ? "Public: anyone can see it" : "Private: only people you invite can see it").font(.system(size: 12)).foregroundStyle(GG.ink2)
            }
            .toggleStyle(.switch)
            .controlSize(.small)
            if m.newRepoTaken {
                Text("You have \(m.newRepoFull) already. Pick it under Choose a repo.")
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
