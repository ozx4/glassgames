import AppKit
import SwiftUI

// The Games section of the Manage window: one card for each game the studio holds, with its thumbnail (the hero resource
// ggd drew, at nearest-neighbor scale), name, repo and last activity, a key to open it in the studio and one for its Game
// Settings. Each call is `ggd games ... --json` through Manage.call (src/games_cmd.ts); settings are yours alone.

// MARK: - Model

extension ManageModel {
    /// The game the studio opens on without being told (the one opened last), else the first.
    var currentGame: Manage.Game? { games.first(where: \.current) ?? games.first }

    func game(_ id: String) -> Manage.Game? { games.first { $0.id == id } }

    /// Fake runs read ggd's own answers from a folder (list.json, settings-ID.json, assets-ID.json) when GG_GAMES_DIR names one.
    private func sample(_ file: String) -> [String: Any]? {
        guard let dir = Env.process["GG_GAMES_DIR"] else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: dir).appendingPathComponent(file)))) as? [String: Any]
    }

    func seedGames() {
        if let o = sample("list.json"), let g = try? Manage.decode([Manage.Game].self, o, key: "games") {
            games = g
        } else {
            games = [Manage.Game(id: "my-game", name: "My Game", repo: "/Users/you/GlassGames/my-game", github: "example/my-game", local: false, lastActivity: ISO8601DateFormatter().string(from: Date().addingTimeInterval(-7_200)), lastOpened: nil, current: true, thumbnail: nil, thumbnailKind: "placeholder", hero: nil, settings: Manage.GameSettings())]
        }
        gamesLoaded = true
        gameOptions = (sample("settings-\(games.first?.id ?? "").json").flatMap { try? Manage.decode(Manage.GameOptions.self, $0, key: "options") }) ?? .sample
        if let id = Env.process["GG_GAME_SETTINGS"], game(id) != nil {
            editing = id
            if let a = sample("assets-\(id).json"), let list = try? Manage.decode([Manage.AssetThumb].self, a, key: "assets") { assets = list }
        }
        if let add = Env.process["GG_GAME_ADD"], !add.isEmpty { adding = true }
        seedGitHub()
        // A snapshot of what a glassgames://manage link shows (GG_LINK=glassgames://manage/games/ID).
        if let u = Env.process["GG_LINK"].flatMap(URL.init(string:)), let l = ManageLink.parse(u) { show(l) }
    }

    /// Snapshots of the GitHub flow and the cards of games being added: GG_GH=fetching|missing|signedout|signingin|ready|create,
    /// GG_GAME_ADD=github to open the panel on it, and GG_ADD=working|taken|access|network|org|auth for a card in progress or failed.
    private func seedGitHub() {
        let g = github
        g.ghOwners = ["example", "example-studio"]
        g.ghRepos = [
            GHRepo(nameWithOwner: "example-studio/star-fall", isPrivate: true, description: "A small platformer about a falling star", pushedAt: "2026-12-14T09:00:00Z"),
            GHRepo(nameWithOwner: "example/moon-harbor", isPrivate: false, description: "Co-op harbor builder", pushedAt: "2026-12-12T09:00:00Z"),
            GHRepo(nameWithOwner: "example/sketches", isPrivate: false, description: nil, pushedAt: "2026-11-30T09:00:00Z"),
            GHRepo(nameWithOwner: "example-studio/tiny-tactics", isPrivate: true, description: "Turn-based, 8 by 8", pushedAt: "2026-11-02T09:00:00Z"),
        ]
        switch Env.process["GG_GH"] ?? "ready" {
        case "fetching": g.gh = .fetching
        case "missing": g.gh = .missing; g.ghNote = "Couldn't download it: no network."
        case "signedout": g.gh = .signedOut
        case "signingin": g.gh = .signingIn; g.ghCode = "A1B2-C3D4"
        case "create":
            g.gh = .ready; g.creating = true; g.newRepoNameText = "ember-keep"; g.newRepoDescription = "A keep that burns"; g.newOwnerChoice = "example-studio"
        default:
            g.gh = .ready; g.pickedRepo = "example/moon-harbor"
        }
        let raw: [String: (GameSource, String)] = [
            "taken": (.newGitHub(repo: "example/star-fall", isPublic: false, description: ""), "Couldn't make example/star-fall on GitHub: GraphQL: Name already exists on this account (createRepository)"),
            "access": (.github("example-studio/hidden-game"), "Couldn't clone example-studio/hidden-game: remote: Repository not found."),
            "network": (.github("example/moon-harbor"), "Couldn't clone example/moon-harbor: fatal: unable to access 'https://github.com/example/moon-harbor.git/': Could not resolve host: github.com"),
            "org": (.newGitHub(repo: "example-studio/ember-keep", isPublic: false, description: ""), "Couldn't make example-studio/ember-keep on GitHub: GraphQL: example-studio forbids you from creating private repositories"),
            "auth": (.github("example/moon-harbor"), "Couldn't clone example/moon-harbor: gh: To use GitHub CLI, run: gh auth login"),
        ]
        if let k = Env.process["GG_ADD"] {
            if let (src, msg) = raw[k] {
                var p = PendingGame(source: src, name: "")
                p.failure = GitHubError.plain(msg, repo: src.repo)
                pending = [p]
            } else {
                pending = [PendingGame(source: .github("example/moon-harbor"), name: "Moon Harbor")]
            }
        }
    }

    /// Reads the games; the pictures ggd hasn't drawn yet are drawn afterwards, and the cards change when they are.
    func refreshGames() async {
        do {
            games = try Manage.decode([Manage.Game].self, try await Manage.call(["games", "list"]), key: "games")
            gamesLoaded = true
            if gameOptions == nil, let first = games.first {
                gameOptions = try? Manage.decode(Manage.GameOptions.self, try await Manage.call(["games", "settings", first.id]), key: "options")
            }
            errors[.games] = nil
        } catch {
            errors[.games] = "Couldn't read your games: \(error.localizedDescription)"
            return
        }
        guard !drawing else { return }
        drawing = true
        defer { drawing = false }
        // The art may have changed: ggd draws a thumbnail again only when it did.
        if (try? await Manage.call(["games", "thumb"])) != nil, let o = try? await Manage.call(["games", "list"]), let g = try? Manage.decode([Manage.Game].self, o, key: "games") {
            games = g
            thumbRev += 1
        }
    }

    func openGame(_ g: Manage.Game, setup: SetupModel) {
        setup.openStudio(game: g.id)
    }

    /// Opens the Game Settings panel on a game, with its asset pictures for the hero picker.
    func editGame(_ g: Manage.Game) async {
        editing = g.id
        assets = []
        if fake { return }
        if let o = try? await Manage.call(["games", "settings", g.id]), let opts = try? Manage.decode(Manage.GameOptions.self, o, key: "options") { gameOptions = opts }
        if let o = try? await Manage.call(["games", "assets", g.id]), let list = try? Manage.decode([Manage.AssetThumb].self, o, key: "assets") { assets = list }
    }

    /// One setting, saved as it is made; a nil value goes back to the workspace's own setting.
    func setGame(_ id: String, _ key: String, _ value: String?) async {
        await act(.games, "save the setting", key: "game-\(id)-\(key)") {
            guard let i = games.firstIndex(where: { $0.id == id }) else { return }
            if fake {
                var s = games[i].settings
                switch key {
                case "layout": s.layout = value
                case "window": s.window = value
                case "tab": s.tab = value
                case "theme": s.theme = value
                case "agent": s.agent = value
                case "bypass": s.bypass = value.map { $0 == "true" }
                case "default": s.default = value.map { $0 == "true" }
                case "ownWindows": s.ownWindows = value.map { $0 == "true" }
                case "hero": s.hero = value; games[i].hero = value
                default: break
                }
                games[i].settings = s
                return
            }
            if key == "hero" {
                _ = try await Manage.call(["games", "hero", id, value ?? "none"])
                let o = try await Manage.call(["games", "list"])
                games = try Manage.decode([Manage.Game].self, o, key: "games")
                thumbRev += 1
                return
            }
            let o = try await Manage.call(value.map { ["games", "settings", id, "set", key, $0] } ?? ["games", "settings", id, "unset", key])
            games[i].settings = try Manage.decode(Manage.GameSettings.self, o, key: "settings")
        }
    }

    /// Adds a game: from a folder, as a new local workspace or from GitHub (a repo that exists, or a new one). The panel closes
    /// at once; a card shows ggd working (a clone can take a while) and, if it fails, why, in plain words.
    func addGame(_ source: GameSource, name: String) async {
        let p = PendingGame(source: source, name: name.trimmingCharacters(in: .whitespaces))
        pending.append(p)
        adding = false
        github.pickedRepo = ""; github.newRepoNameText = ""; github.newRepoDescription = ""
        errors[.games] = nil
        await run(p)
    }

    func retry(_ p: PendingGame) async {
        guard let i = pending.firstIndex(where: { $0.id == p.id }) else { return }
        pending[i].failure = nil
        await run(pending[i])
    }

    func dismiss(_ p: PendingGame) { pending.removeAll { $0.id == p.id } }

    private func run(_ p: PendingGame) async {
        if fake { return }
        do {
            let o = try await Manage.call(p.source.args(name: p.name))
            pending.removeAll { $0.id == p.id }
            await refreshGames()
            if let id = o["added"] as? String { await importGame(id) }
        } catch {
            if let i = pending.firstIndex(where: { $0.id == p.id }) {
                let said = error.localizedDescription
                pending[i].failure = p.source.repo != nil ? GitHubError.plain(said, repo: p.source.repo) : said
            }
        }
    }

    /// IMPORT HOOK: the game importer (`ggd games import ID --json`, branch game-import) reads a newly added game into the
    /// studio. Until that command is merged ggd answers "Unknown: games import" and this does nothing; once it is, this is
    /// the one place that calls it, after every successful add.
    func importGame(_ id: String) async {
        _ = try? await Manage.call(["games", "import", id])
    }
}

/// A game being added: ggd is working on it, or it failed and says why.
struct PendingGame: Identifiable, Equatable {
    let id = UUID()
    var source: GameSource
    var name: String
    var failure: String?

    var title: String {
        if !name.isEmpty { return name }
        switch source {
        case .github(let r), .newGitHub(let r, _, _): return String(r.split(separator: "/").last ?? "New game")
        case .folder(let p): return (p as NSString).lastPathComponent
        case .newLocal: return "New game"
        }
    }
}

enum AddGameKind: String, CaseIterable, Identifiable {
    case folder, new, github
    var id: String { rawValue }
}

extension Manage.GameOptions {
    /// What a fake run offers when no ggd answer is at hand.
    static let sample = Manage.GameOptions(
        layouts: ["minimal", "standard", "verbose"], windows: ["half", "full"],
        tabs: ["overview", "claims", "features", "activity", "assets", "scenes", "world", "code"].map { .init(id: $0, label: $0.prefix(1).uppercased() + $0.dropFirst()) },
        themes: [.init(id: "slate", label: "Slate", blurb: "the studio's own grey and green-slate", swatch: ["#171A22", "#7792C6", "#E8ECF4"]),
                 .init(id: "midnight", label: "Midnight", blurb: "deep blue panels", swatch: ["#10172A", "#6C8EF5", "#E6ECFA"]),
                 .init(id: "ember", label: "Ember", blurb: "warm charcoal", swatch: ["#1E1A19", "#E8955A", "#F4EAE4"]),
                 .init(id: "moss", label: "Moss", blurb: "forest green", swatch: ["#141C17", "#8CCB7A", "#E8F2EA"])],
        agents: [.init(id: "none", label: "Shell", installed: true), .init(id: "claude", label: "Claude Code", installed: true), .init(id: "codex", label: "Codex", installed: false)])
}

// MARK: - Pictures

/// ggd's PNGs, read once for each file and time.
@MainActor enum ThumbCache {
    private static let cache = NSCache<NSString, NSImage>()

    static func image(_ path: String?) -> NSImage? {
        guard let path else { return nil }
        let mtime = ((try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        let key = "\(path)|\(mtime)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        guard let img = NSImage(contentsOfFile: path) else { return nil }
        cache.setObject(img, forKey: key)
        return img
    }
}

/// A game's picture, at the card's width, nearest neighbor: pixel art stays crisp. With none drawn yet, the initials on graphite.
struct GameThumb: View {
    @Environment(ManageModel.self) private var mm
    var game: Manage.Game

    var body: some View {
        let _ = mm.thumbRev
        Group {
            if let img = ThumbCache.image(game.thumbnail) {
                Image(nsImage: img).resizable().interpolation(.none).aspectRatio(16.0 / 9.0, contentMode: .fill)
            } else {
                ZStack {
                    Color(hex: 0x0d0f15)
                    Text(game.initials).font(.system(size: 54, weight: .bold, design: .monospaced)).foregroundStyle(GG.sage.opacity(0.85))
                }
            }
        }
        .aspectRatio(16.0 / 9.0, contentMode: .fit)
        .clipped()
    }
}

// MARK: - The section

struct GamesSection: View {
    @Environment(ManageModel.self) private var mm
    @Environment(SetupModel.self) private var setup

    private let columns = [GridItem(.flexible(), spacing: 16, alignment: .top), GridItem(.flexible(), spacing: 16, alignment: .top)]

    var body: some View {
        Pane(section: .games, line: "What you're working on. Open a game in the studio, or set how it opens.") {
            if setup.agentCardOpen { ConnectAgentCard().padding(.bottom, 12) }
            if !mm.gamesLoaded && mm.errors[.games] == nil {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.top, 40)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVGrid(columns: columns, spacing: 16) {
                            ForEach(mm.games) { g in GameCard(game: g).id(g.id) }
                            ForEach(mm.pending) { p in PendingCard(pending: p) }
                            AddGameCard().id("add")
                        }
                        .padding(.vertical, 6).padding(.horizontal, 10).padding(.bottom, 8)
                    }
                    // The cards' shadows have room inside the scroll area, so a scrolled card never covers the title above.
                    .padding(.horizontal, -10)
                    .onChange(of: mm.selectedGame) { _, id in if let id { withAnimation { proxy.scrollTo(id, anchor: .center) } } }
                    .task { if let id = mm.selectedGame { proxy.scrollTo(id, anchor: .center) } }
                    // A picture of the end of a long list (GG_GAMES_SCROLL=1, in a snapshot).
                    .task { if mm.fake, Env.process["GG_GAMES_SCROLL"] == "1" { try? await Task.sleep(for: .milliseconds(400)); proxy.scrollTo("add", anchor: .bottom) } }
                }
            }
        }
    }
}

private struct GameCard: View {
    @Environment(ManageModel.self) private var mm
    @Environment(SetupModel.self) private var setup
    var game: Manage.Game

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            GameThumb(game: game)
                .overlay(alignment: .topLeading) {
                    if game.current {
                        Text("Opens by default")
                            .font(.system(size: 10.5, weight: .semibold)).foregroundStyle(GG.engraved)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .background(Capsule().fill(GG.sage))
                            .padding(9)
                    }
                }
                .overlay(alignment: .bottom) { Rectangle().fill(Color.black.opacity(0.5)).frame(height: 1) }
            VStack(alignment: .leading, spacing: 4) {
                Text(game.name).font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink).lineLimit(1)
                HStack(spacing: 6) {
                    Image(systemName: game.local ? "folder" : "chevron.left.forwardslash.chevron.right").font(.system(size: 10.5)).foregroundStyle(GG.ink3)
                    Text(game.where_).font(.system(size: 12)).foregroundStyle(GG.ink2).lineLimit(1).truncationMode(.middle)
                }
                Text(Manage.activity(game)).font(.system(size: 11.5)).foregroundStyle(GG.ink3).lineLimit(1)
                HStack(spacing: 8) {
                    Button("Open in studio") { mm.openGame(game, setup: setup) }.buttonStyle(SilverKey())
                    Button { Task { await mm.editGame(game) } } label: {
                        Image(systemName: "gearshape").font(.system(size: 13, weight: .medium)).frame(width: 18, height: 18)
                    }
                    .buttonStyle(GraphiteKey(compact: true))
                    .help("Game settings")
                    .accessibilityLabel("Game settings for \(game.name)")
                    Spacer(minLength: 0)
                }
                .padding(.top, 8)
            }
            .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 14)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .raised(chosen: mm.selectedGame == game.id)
    }
}

/// A game ggd is adding: working (cloning, making the repo), or why it didn't work, with a way to try again.
private struct PendingCard: View {
    @Environment(ManageModel.self) private var mm
    var pending: PendingGame

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            GeometryReader { geo in
                ZStack {
                    Color(hex: 0x0d0f15)
                    if pending.failure == nil { ProgressView().controlSize(.regular) }
                    else { Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 26)).foregroundStyle(GG.amber) }
                }
                .frame(width: geo.size.width, height: geo.size.height)
            }
            .aspectRatio(16.0 / 9.0, contentMode: .fit)
            .layoutPriority(1)
            .overlay(alignment: .bottom) { Rectangle().fill(Color.black.opacity(0.5)).frame(height: 1) }
            VStack(alignment: .leading, spacing: 4) {
                Text(pending.title).font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink).lineLimit(1)
                if let why = pending.failure {
                    Text(why).font(.system(size: 12)).foregroundStyle(GG.amber).lineLimit(4).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 8) {
                        Button("Try again") { Task { await mm.retry(pending) } }.buttonStyle(GraphiteKey(compact: true))
                        Button("Dismiss") { mm.dismiss(pending) }.buttonStyle(QuietKey())
                        Spacer(minLength: 0)
                    }
                    .padding(.top, 6)
                } else {
                    Text(pending.source.working).font(.system(size: 12)).foregroundStyle(GG.ink2).lineLimit(2)
                    Text("It shows here when it is ready.").font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 14)
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .raised()
        .accessibilityElement(children: .combine)
    }
}

private struct AddGameCard: View {
    @Environment(ManageModel.self) private var mm

    var body: some View {
        Button { mm.adding = true } label: {
            VStack(spacing: 12) {
                MetalTile(symbol: "plus", size: 44)
                Text("Add a game").font(.system(size: 14, weight: .semibold)).foregroundStyle(GG.ink)
                Text("From a folder, a new local workspace, or GitHub.").font(.system(size: 12)).foregroundStyle(GG.ink2).multilineTextAlignment(.center)
            }
            .padding(.horizontal, 14)
            // As tall as a game's card (its 16:9 picture and the lines under it): the window's width is fixed.
            .frame(maxWidth: .infinity, minHeight: 301)
            .background {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.14), style: StrokeStyle(lineWidth: 1.5, dash: [6, 5]))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Game Settings

/// The panel over the Games section: your settings for one game, each saved as you make it, and the hero resource picker.
struct GameSettingsPanel: View {
    @Environment(ManageModel.self) private var mm
    var id: String
    var size: CGSize

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        if let g = mm.game(id), let o = mm.gameOptions {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 0) {
                            Text("Game ").foregroundStyle(GG.ink)
                            Text("Settings").foregroundStyle(GG.sage)
                        }.font(.system(size: 22, weight: .semibold))
                        Text("How \(g.name) opens for you. Saved as you change it, and yours alone.")
                            .font(.system(size: 12.5)).foregroundStyle(GG.ink2).lineLimit(1)
                    }
                    Spacer()
                    Button("Done") { mm.editing = nil }.buttonStyle(SilverKey())
                }
                .padding(.horizontal, 26).padding(.top, 22).padding(.bottom, 12)
                ScrollView {
                    VStack(spacing: 0) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Hero resource").font(.system(size: 13)).foregroundStyle(GG.ink)
                            Text("The picture on this game's card: an asset or a scene from its art.").font(.system(size: 11.5)).foregroundStyle(GG.ink3)
                            HeroPicker(game: g)
                        }
                        .padding(.vertical, 12)
                        divider
                        row("Terminal layout") { segmented(g, "layout", o.layouts.map { ($0, $0.prefix(1).uppercased() + $0.dropFirst()) }, g.settings.layout ?? "minimal") }
                        divider
                        row("Window") { segmented(g, "window", [("half", "Beside you"), ("full", "Its own window")], g.settings.window ?? "half") }
                        divider
                        row("Opens on") {
                            Picker("Tab", selection: bind(g, "tab", g.settings.tab ?? "overview")) {
                                ForEach(o.tabs) { Text($0.label).tag($0.id) }
                            }.labelsHidden().frame(width: 170)
                        }
                        divider
                        row("Theme") {
                            HStack(spacing: 6) {
                                ForEach(o.themes) { t in ThemeChip(theme: t, on: (g.settings.theme ?? "slate") == t.id) { Task { await mm.setGame(g.id, "theme", t.id) } } }
                            }
                        }
                        divider
                        row("Default agent") {
                            Picker("Agent", selection: bind(g, "agent", g.settings.agent ?? "none")) {
                                ForEach(o.agents) { Text($0.installed ? $0.label : "\($0.label) (not installed)").tag($0.id) }
                            }.labelsHidden().frame(width: 200)
                        }
                        divider
                        row("Start the agent by default") { toggle(g, "default", g.settings.default ?? false) }
                        divider
                        row("Bypass permissions") { toggle(g, "bypass", g.settings.bypass ?? false) }
                    }
                    .padding(.horizontal, 18).raised()
                    .padding(.horizontal, 26).padding(.vertical, 4)
                }
                if let e = mm.errors[.games] {
                    Label(e, systemImage: "exclamationmark.triangle.fill").font(.system(size: 12.5)).foregroundStyle(GG.amber)
                        .lineLimit(2).padding(.horizontal, 26).padding(.top, 6)
                }
                HStack {
                    Button("Use my workspace settings") {
                        Task { for k in ["layout", "window", "tab", "theme", "agent", "bypass", "default"] { await mm.setGame(g.id, k, nil) } }
                    }.buttonStyle(GraphiteKey(compact: true))
                    Spacer()
                }
                .padding(.horizontal, 26).padding(.vertical, 12)
            }
            .frame(width: min(640, size.width - 36), height: min(size.height - 24, 616), alignment: .top)
            .background { shape.fill(Color(hex: 0x17171a)) }
            .overlay { shape.strokeBorder(LinearGradient(colors: [Color.white.opacity(0.13), Color.white.opacity(0.05)], startPoint: .top, endPoint: .bottom)) }
            .clipShape(shape)
            .shadow(color: .black.opacity(0.55), radius: 26, y: 14)
            .frame(width: size.width, height: size.height)
        }
    }

    private var divider: some View { Rectangle().fill(Color.white.opacity(0.06)).frame(height: 1) }

    private func row<C: View>(_ title: String, @ViewBuilder _ control: () -> C) -> some View {
        HStack(spacing: 14) {
            Text(title).font(.system(size: 13)).foregroundStyle(GG.ink).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 12)
            control()
        }
        .frame(minHeight: 36).padding(.vertical, 1)
    }

    private func bind(_ g: Manage.Game, _ key: String, _ value: String) -> Binding<String> {
        Binding(get: { value }, set: { new in if new != value { Task { await mm.setGame(g.id, key, new) } } })
    }

    private func segmented(_ g: Manage.Game, _ key: String, _ choices: [(String, String)], _ value: String) -> some View {
        Picker(key, selection: bind(g, key, value)) { ForEach(choices, id: \.0) { Text($0.1).tag($0.0) } }
            .pickerStyle(.segmented).labelsHidden().frame(width: 280)
    }

    private func toggle(_ g: Manage.Game, _ key: String, _ value: Bool) -> some View {
        Toggle(key, isOn: Binding(get: { value }, set: { new in if new != value { Task { await mm.setGame(g.id, key, new ? "true" : "false") } } })).labelsHidden().toggleStyle(.switch)
    }
}

private struct ThemeChip: View {
    var theme: Manage.GameOptions.Theme
    var on: Bool
    var pick: () -> Void

    var body: some View {
        Button(action: pick) {
            HStack(spacing: 6) {
                HStack(spacing: -4) {
                    ForEach(Array(theme.swatch.enumerated()), id: \.offset) { _, hex in
                        Circle().fill(Color(hex: UInt32(hex.dropFirst(), radix: 16) ?? 0x888888)).frame(width: 13, height: 13)
                            .overlay { Circle().strokeBorder(Color.white.opacity(0.25), lineWidth: 1) }
                    }
                }
                Text(theme.label).font(.system(size: 12, weight: on ? .semibold : .regular)).foregroundStyle(on ? GG.ink : GG.ink2)
            }
            .padding(.horizontal, 9).frame(height: 28)
            .background {
                Capsule().fill(on ? Color.white.opacity(0.08) : Color.clear)
                    .overlay { Capsule().strokeBorder(on ? GG.sage : Color.white.opacity(0.1), lineWidth: on ? 1.5 : 1) }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .help(theme.blurb)
        .accessibilityLabel("\(theme.label) theme\(on ? ", selected" : "")")
    }
}

/// The game's assets as small pictures, in a row; the chosen one has a silver rim. The first tile goes back to the automatic one.
private struct HeroPicker: View {
    @Environment(ManageModel.self) private var mm
    var game: Manage.Game

    var body: some View {
        let chosen = game.settings.hero ?? game.hero
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                tile(selected: chosen == nil, label: "Automatic: the first scene, else the first animation") {
                    ZStack {
                        Color(hex: 0x0d0f15)
                        VStack(spacing: 4) {
                            Image(systemName: "wand.and.stars").font(.system(size: 18)).foregroundStyle(GG.sage)
                            Text("Auto").font(.system(size: 10.5, weight: .medium)).foregroundStyle(GG.ink2)
                        }
                    }
                } pick: { Task { await mm.setGame(game.id, "hero", nil) } }
                ForEach(mm.assets) { a in
                    tile(selected: chosen == a.key, label: a.name) {
                        if let img = ThumbCache.image(a.path) {
                            Image(nsImage: img).resizable().interpolation(.none).aspectRatio(contentMode: .fit).background(Color(hex: 0x0d0f15))
                        } else { Color(hex: 0x0d0f15) }
                    } pick: { Task { await mm.setGame(game.id, "hero", a.key) } }
                }
                if mm.assets.isEmpty {
                    Text("No art to choose from yet.").font(.system(size: 12)).foregroundStyle(GG.ink3).padding(.leading, 6)
                }
            }
            .padding(6)
        }
        .frame(height: 80)
        .well(radius: 10)
    }

    private func tile<V: View>(selected: Bool, label: String, @ViewBuilder _ content: () -> V, pick: @escaping () -> Void) -> some View {
        Button(action: pick) {
            content()
                .frame(width: 66, height: 66)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay { RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(selected ? Color(hex: 0xe2e5ee) : Color.white.opacity(0.08), lineWidth: selected ? 2 : 1) }
                .shadow(color: selected ? Color(hex: 0xe2e5ee).opacity(0.25) : .clear, radius: 8)
        }
        .buttonStyle(.plain)
        .focusEffectDisabled()
        .help(label)
        .accessibilityLabel("\(label)\(selected ? ", selected" : "")")
    }
}

// MARK: - Add a game

struct AddGamePanel: View {
    @Environment(ManageModel.self) private var mm
    @Environment(SetupModel.self) private var setup
    var size: CGSize
    @State private var kind: AddGameKind = Env.process["GG_GAME_ADD"] == "github" ? .github : .folder
    @State private var folder = ""
    @State private var name = ""

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let gh = mm.github
        let ready = kind == .folder ? !folder.isEmpty : kind == .github ? gh.ready : true
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 0) { Text("Add a ").foregroundStyle(GG.ink); Text("game").foregroundStyle(GG.sage) }.font(.system(size: 22, weight: .semibold))
                Text("The studio keeps each game's tasks, ideas, art and settings apart.").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
            }
            Picker("From", selection: $kind) {
                Text("A folder here").tag(AddGameKind.folder); Text("New local workspace").tag(AddGameKind.new); Text("From GitHub").tag(AddGameKind.github)
            }.pickerStyle(.segmented).labelsHidden()
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    switch kind {
                    case .folder:
                        HStack {
                            Text(folder.isEmpty ? "No folder chosen" : folder).font(.system(size: 12.5)).foregroundStyle(folder.isEmpty ? GG.ink3 : GG.ink).lineLimit(1).truncationMode(.middle)
                            Spacer()
                            Button("Choose…") { if let p = setup.chooseFolder("Choose the game's folder (a git checkout).", start: folder) { folder = p } }.buttonStyle(GraphiteKey(compact: true))
                        }
                        .padding(.horizontal, 12).frame(height: 40).well(radius: 9)
                    case .new:
                        Text("A new game folder with a first commit, in ~/GlassGames. Your agent stands it up with you.").font(.system(size: 12.5)).foregroundStyle(GG.ink2)
                    case .github:
                        // The same GitHub flow as setup's: the tool fetched if missing, the sign-in code, then a repo to choose or make.
                        GitHubConnectView(m: gh)
                    }
                    if kind != .github || gh.gh == .ready {
                        TextField(kind == .new ? "Name (optional)" : "Name (optional: the folder's or repo's own)", text: $name).textFieldStyle(.plain).font(.system(size: 13)).padding(.horizontal, 12).frame(height: 40).well(radius: 9)
                    }
                }
                .padding(.vertical, 2)
            }
            Spacer(minLength: 0)
            HStack(spacing: 10) {
                Button(kind == .github && gh.creating ? "Create the repo and add the game" : "Add the game") { Task { await mm.addGame(source(), name: name) } }.buttonStyle(SilverKey()).disabled(!ready)
                Button("Cancel") { gh.stop(); mm.adding = false }.buttonStyle(GraphiteKey())
                Spacer()
            }
        }
        .padding(26)
        .frame(width: min(580, size.width - 36), height: min(size.height - 24, kind == .github ? 612 : 420), alignment: .top)
        .background { shape.fill(Color(hex: 0x17171a)) }
        .overlay { shape.strokeBorder(LinearGradient(colors: [Color.white.opacity(0.13), Color.white.opacity(0.05)], startPoint: .top, endPoint: .bottom)) }
        .clipShape(shape)
        .shadow(color: .black.opacity(0.55), radius: 26, y: 14)
        .frame(width: size.width, height: size.height)
        // Choosing GitHub is the yes to fetching its tool: the check runs once the panel shows it.
        .onDisappear { gh.stop() }
        .task(id: kind) { if kind == .github, gh.gh == .unknown || gh.gh == .missing { await gh.checkGitHub() } }
    }

    private func source() -> GameSource {
        switch kind {
        case .folder: return .folder(folder)
        case .new: return .newLocal
        case .github: return mm.github.source
        }
    }
}
