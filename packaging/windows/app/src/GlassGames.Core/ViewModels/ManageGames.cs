using System.Text.Json;
using GlassGames.Engine;
using GlassGames.Manage;

namespace GlassGames.ViewModels;

/// <summary>
/// The Games tab (the Mac's Games.swift): the studio's games, your settings for each, and adding one. Every call is
/// <c>ggd games … --json</c> (src/games_cmd.ts); settings are yours alone.
/// </summary>
public sealed partial class ManageModel
{
    public IReadOnlyList<Game> Games { get; private set; } = [];
    public bool GamesLoaded { get; private set; }
    public GameOptions? GameOptions { get; private set; }
    /// <summary>The game whose Game Settings panel is open, and its assets' pictures for the hero picker.</summary>
    public string? Editing { get; private set; }
    public IReadOnlyList<AssetThumb> Assets { get; private set; } = [];
    /// <summary>The Add a game panel is open, on which page, and what was typed or picked in it.</summary>
    public bool Adding { get; set; }
    public string AddKind { get; set; } = "folder";
    public string AddFolder { get; set; } = "";
    public string AddName { get; set; } = "";
    public RepoChoice AddRepo { get; } = new();
    /// <summary>Games being added: a card each while ggd works (cloning, making), or why it failed.</summary>
    public List<PendingGame> Pending { get; } = [];
    /// <summary>Counts up when ggd drew a thumbnail again, so the cards load the new picture.</summary>
    public int ThumbRev { get; private set; }
    private bool _drawing;
    /// <summary>ggd allows a clone 30 minutes.</summary>
    public static readonly TimeSpan AddTimeout = TimeSpan.FromMinutes(30);

    /// <summary>The game the studio opens on without being told (the one opened last), else the first.</summary>
    public Game? CurrentGame => Games.FirstOrDefault(g => g.Current) ?? Games.FirstOrDefault();

    public Game? Game(string id) => Games.FirstOrDefault(g => g.Id == id);

    // MARK: Sample data

    /// <summary>Fake runs read ggd's own answers from a folder (list.json, settings-ID.json, assets-ID.json) when GG_GAMES_DIR names one.</summary>
    private static JsonElement? Sample(string file)
    {
        if (GgEnv.NonEmpty("GG_GAMES_DIR") is not { } dir) return null;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(dir, file)));
            return doc.RootElement.Clone();
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { return null; }
    }

    private void SeedGames()
    {
        try { if (Sample("list.json") is { } o) Games = GamesJson.DecodeGames(o); } catch (GgdException) { }
        if (Games.Count == 0)
        {
            var at = DateTimeOffset.FromUnixTimeSeconds(Mode.Now().ToUnixTimeSeconds() - 7_200).ToString("o");
            Games =
            [
                new Game("my-game", "My Game", "C:\\Users\\you\\GlassGames\\my-game", "example/my-game", false, at, null, true, null, "placeholder", null, new GameSettings()),
                new Game("star-fall", "Star Fall", "C:\\Users\\you\\GlassGames\\star-fall", null, true, null, null, false, null, "placeholder", null, new GameSettings(Theme: "ember")),
            ];
        }
        GamesLoaded = true;
        try { GameOptions = Sample($"settings-{Games[0].Id}.json") is { } so ? GamesJson.DecodeOptions(so) : GameOptions.Sample; } catch (GgdException) { GameOptions = GameOptions.Sample; }
        if (GgEnv.NonEmpty("GG_GAME_SETTINGS") is { } id && Game(id) is not null)
        {
            Editing = id;
            try { if (Sample($"assets-{id}.json") is { } a) Assets = GamesJson.DecodeAssets(a); } catch (GgdException) { }
        }
        if (GgEnv.NonEmpty("GG_GAME_ADD") is { } add)
        {
            Adding = true;
            AddKind = add is "github" or "new" ? add : "folder";
            if (AddKind == "folder") AddFolder = "C:\\Users\\you\\Projects\\sky-ranch";
        }
        // GG_GH=create: the Add a game panel's GitHub page on a repo to make.
        if (GgEnv.Get("GG_GH") == "create")
        {
            AddRepo.Creating = true; AddRepo.Name = "ember-keep"; AddRepo.Owner = "example-studio"; AddRepo.Description = "A keep that burns";
        }
        else AddRepo.Repo = "example/moon-harbor";
        // GG_ADD=working|taken|access|network|org|auth: a card in progress, or failed.
        if (GgEnv.NonEmpty("GG_ADD") is { } k)
        {
            var raw = new Dictionary<string, (GameSource, string)>
            {
                ["taken"] = (new GameSource.NewGitHub("example/star-fall", false, ""), "Couldn't make example/star-fall on GitHub: GraphQL: Name already exists on this account (createRepository)"),
                ["access"] = (new GameSource.GitHub("example-studio/hidden-game"), "Couldn't clone example-studio/hidden-game: remote: Repository not found."),
                ["network"] = (new GameSource.GitHub("example/moon-harbor"), "Couldn't clone example/moon-harbor: fatal: unable to access 'https://github.com/example/moon-harbor.git/': Could not resolve host: github.com"),
                ["org"] = (new GameSource.NewGitHub("example-studio/ember-keep", false, ""), "Couldn't make example-studio/ember-keep on GitHub: GraphQL: example-studio forbids you from creating private repositories"),
                ["auth"] = (new GameSource.GitHub("example/moon-harbor"), "Couldn't clone example/moon-harbor: gh: To use GitHub CLI, run: gh auth login"),
            };
            if (raw.TryGetValue(k, out var r)) Pending.Add(new PendingGame(r.Item1, "") { Failure = GitHubError.Plain(r.Item2, r.Item1.Repo) });
            else Pending.Add(new PendingGame(new GameSource.GitHub("example/moon-harbor"), "Moon Harbor"));
        }
    }

    // MARK: Reading

    /// <summary>Reads the games; the pictures ggd hasn't drawn yet are drawn afterwards, and the cards change when they are.</summary>
    public async Task RefreshGamesAsync()
    {
        if (Fake) return;
        try
        {
            Games = GamesJson.DecodeGames(await Ggd.CallAsync("games", "list"));
            GamesLoaded = true;
            if (GameOptions is null && Games.Count > 0) GameOptions = await TryAsync(async () => GamesJson.DecodeOptions(await Ggd.CallAsync("games", "settings", "--", Games[0].Id)));
            Errors.Remove(Section.Games);
        }
        catch (GgdException e)
        {
            Errors[Section.Games] = $"Couldn't read your games: {e.Message}";
            Notify();
            return;
        }
        Notify();
        if (_drawing) return;
        _drawing = true;
        try
        {
            // The art may have changed: ggd draws a thumbnail again only when it did.
            await Ggd.CallAsync("games", "thumb");
            Games = GamesJson.DecodeGames(await Ggd.CallAsync("games", "list"));
            ThumbRev++;
        }
        catch (GgdException) { }
        finally { _drawing = false; }
        Notify();
    }

    private static async Task<T?> TryAsync<T>(Func<Task<T>> f) where T : class
    {
        try { return await f(); } catch (GgdException) { return null; }
    }

    /// <summary>Opens the Game Settings panel on a game, with its asset pictures for the hero picker.</summary>
    public async Task EditGameAsync(Game g)
    {
        Editing = g.Id;
        Assets = [];
        Notify();
        if (Fake) return;
        try { GameOptions = GamesJson.DecodeOptions(await Ggd.CallAsync("games", "settings", "--", g.Id)); }
        catch (GgdException e)
        {
            // No options, no panel: say why instead of a gear that does nothing.
            if (GameOptions is null) { Editing = null; Errors[Section.Games] = $"Couldn't read this game's settings: {e.Message}"; Notify(); return; }
        }
        if (await TryAsync(async () => GamesJson.DecodeAssets(await Ggd.CallAsync("games", "assets", "--", g.Id))) is { } list) Assets = list;
        Notify();
    }

    public void CloseSettings() { Editing = null; Errors.Remove(Section.Games); Notify(); }

    // MARK: Acting

    private static GameSettings With(GameSettings s, string key, string? v) => key switch
    {
        "layout" => s with { Layout = v },
        "window" => s with { Window = v },
        "tab" => s with { Tab = v },
        "theme" => s with { Theme = v },
        "agent" => s with { Agent = v },
        "bypass" => s with { Bypass = v is null ? null : v == "true" },
        "default" => s with { Default = v is null ? null : v == "true" },
        "ownWindows" => s with { OwnWindows = v is null ? null : v == "true" },
        "hero" => s with { Hero = v },
        _ => s,
    };

    private void Replace(string id, Func<Game, Game> f) => Games = [.. Games.Select(g => g.Id == id ? f(g) : g)];

    /// <summary>One setting, saved as it is made; a null value goes back to the workspace's own setting.</summary>
    public Task SetGameAsync(string id, string key, string? value) => Act(Section.Games, "save the setting", $"game-{id}-{key}", async () =>
    {
        if (Game(id) is null) return;
        if (Fake)
        {
            Replace(id, g => g with { Settings = With(g.Settings, key, value), Hero = key == "hero" ? value : g.Hero });
            return;
        }
        if (key == "hero")
        {
            await Ggd.CallAsync("games", "hero", "--", id, value ?? "none");
            Games = GamesJson.DecodeGames(await Ggd.CallAsync("games", "list"));
            ThumbRev++;
            return;
        }
        var o = value is null ? await Ggd.CallAsync("games", "settings", "--", id, "unset", key) : await Ggd.CallAsync("games", "settings", "--", id, "set", key, value);
        var s = GamesJson.DecodeSettings(o);
        Replace(id, g => g with { Settings = s });
    });

    /// <summary>Back to the workspace's own settings, for every key the panel shows.</summary>
    public async Task UseWorkspaceSettingsAsync(string id)
    {
        foreach (var k in new[] { "layout", "window", "tab", "theme", "agent", "bypass", "default" }) await SetGameAsync(id, k, null);
    }

    /// <summary>
    /// Adds a game: from a folder, as a new local workspace or from GitHub (a repo that exists, or a new one). The panel closes at once; a
    /// card shows ggd working (a clone can take a while) and, if it fails, why, in plain words.
    /// </summary>
    public async Task AddGameAsync(GameSource source, string name)
    {
        var p = new PendingGame(source, name.Trim());
        Pending.Add(p);
        Adding = false;
        AddRepo.Clear();
        AddName = "";
        Errors.Remove(Section.Games);
        Notify();
        await RunAddAsync(p);
    }

    public async Task RetryAsync(PendingGame p)
    {
        p.Failure = null;
        Notify();
        await RunAddAsync(p);
    }

    public void Dismiss(PendingGame p) { Pending.Remove(p); Notify(); }

    private async Task RunAddAsync(PendingGame p)
    {
        if (Fake) return;
        try
        {
            var o = await Ggd.CallAsync(AddTimeout, [.. p.Source.Args(p.Name)]);
            Pending.Remove(p);
            await RefreshGamesAsync();
            if (o.TryGetProperty("added", out var a) && a.ValueKind == JsonValueKind.String && a.GetString() is { } id) await ImportGameAsync(id);
        }
        catch (GgdException e)
        {
            p.Failure = e.Message == ManageJson.TookTooLong ? "That took too long (over 30 minutes), so it was stopped. A partly copied folder may be left in ~\\GlassGames: remove it, then try again."
                : p.Source.Repo is not null ? GitHubError.Plain(e.Message, p.Source.Repo) : e.Message;
            Notify();
        }
    }

    /// <summary>
    /// IMPORT HOOK (the Mac's, too): the game importer (<c>ggd games import ID --json</c>) reads a newly added game into the studio. Until
    /// that command is merged ggd answers "Unknown: games import" and this does nothing; once it is, this is the one place that calls it.
    /// </summary>
    public async Task ImportGameAsync(string id)
    {
        try { await Ggd.CallAsync("games", "import", "--", id); } catch (GgdException) { }
    }
}
