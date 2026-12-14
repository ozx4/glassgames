using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using GlassGames.Engine;
using GlassGames.Setup;

namespace GlassGames.Manage;

/// <summary>Your own settings for a game; anything not set follows the workspace's settings (the Mac's Manage.GameSettings).</summary>
public sealed record GameSettings(string? Layout = null, string? Window = null, string? Tab = null, string? Theme = null, string? Agent = null,
    bool? Bypass = null, bool? Default = null, string? Hero = null, bool? OwnWindows = null);

/// <summary>One of the studio's games, as <c>ggd games list --json</c> has it.</summary>
public sealed record Game(string Id, string Name, string? Repo, string? Github, bool Local, string? LastActivity, string? LastOpened, bool Current,
    string? Thumbnail, string? ThumbnailKind, string? Hero, GameSettings Settings)
{
    /// <summary>"owner/name" for a GitHub game, else the folder's own name, else nothing.</summary>
    public string Where => Github ?? (Repo is { Length: > 0 } r ? r.TrimEnd('\\', '/').Split('\\', '/').Last() : "no folder yet");

    public string Initials => GamesJson.Initials(Name);
}

/// <summary>What a settings panel offers, from <c>ggd games settings GAME --json</c>.</summary>
public sealed record GameOptions(IReadOnlyList<string> Layouts, IReadOnlyList<string> Windows, IReadOnlyList<GameOptions.Choice> Tabs,
    IReadOnlyList<GameOptions.Theme> Themes, IReadOnlyList<GameOptions.AgentChoice> Agents)
{
    public sealed record Choice(string Id, string Label);
    public sealed record Theme(string Id, string Label, string Blurb, IReadOnlyList<string> Swatch);
    public sealed record AgentChoice(string Id, string Label, bool Installed);

    /// <summary>What a sample run offers when no ggd answer is at hand.</summary>
    public static GameOptions Sample { get; } = new(
        ["minimal", "standard", "verbose"], ["half", "full"],
        new[] { "overview", "claims", "features", "activity", "assets", "scenes", "world", "code" }.Select(t => new Choice(t, char.ToUpperInvariant(t[0]) + t[1..])).ToList(),
        [
            new("slate", "Slate", "the studio's own grey and green-slate", ["#171A22", "#7792C6", "#E8ECF4"]),
            new("midnight", "Midnight", "deep blue panels", ["#10172A", "#6C8EF5", "#E6ECFA"]),
            new("ember", "Ember", "warm charcoal", ["#1E1A19", "#E8955A", "#F4EAE4"]),
            new("moss", "Moss", "forest green", ["#141C17", "#8CCB7A", "#E8F2EA"]),
        ],
        [new("none", "Shell", true), new("claude", "Claude Code", true), new("codex", "Codex", false)]);
}

/// <summary>One asset of a game's art, with a small picture, for choosing the hero.</summary>
public sealed record AssetThumb(string Key, string Kind, string Name, string Path);

/// <summary>Where a game being added comes from, and the <c>ggd games add</c> words for it.</summary>
public abstract record GameSource
{
    public sealed record Folder(string Path) : GameSource;
    public sealed record NewLocal : GameSource;
    public sealed record GitHub(string RepoName) : GameSource;
    public sealed record NewGitHub(string RepoName, bool IsPublic, string Description) : GameSource;

    public IReadOnlyList<string> Args(string name)
    {
        var a = new List<string> { "games", "add" };
        // A value that starts with a dash ("--" as a name) is joined to its flag, so it is never read as the end of the options.
        void Opt(string flag, string value)
        {
            if (value.StartsWith('-')) a.Add($"{flag}={value}"); else a.AddRange([flag, value]);
        }
        switch (this)
        {
            case Folder f: Opt("--folder", f.Path); break;
            case NewLocal: a.Add("--new"); break;
            case GitHub g: Opt("--github", g.RepoName); break;
            case NewGitHub n:
                Opt("--new-github", n.RepoName);
                if (n.IsPublic) a.Add("--public");
                var d = n.Description.Trim();
                if (d.Length > 0) Opt("--description", GamesJson.Cut(d, 350));
                break;
        }
        if (name.Trim() is { Length: > 0 } nm) Opt("--name", nm);
        return a;
    }

    /// <summary>What the card says while ggd works: cloning, or making.</summary>
    public string Working => this switch
    {
        Folder => "Adding the folder…",
        NewLocal => "Starting a new workspace…",
        GitHub g => $"Cloning {g.RepoName} from GitHub…",
        NewGitHub n => $"Making {n.RepoName} on GitHub and starting the game…",
        _ => "",
    };

    /// <summary>The repo this adds, for error messages.</summary>
    public string? Repo => this switch { GitHub g => g.RepoName, NewGitHub n => n.RepoName, _ => null };
}

/// <summary>A game being added: ggd is working on it, or it failed and says why.</summary>
public sealed class PendingGame(GameSource source, string name)
{
    public Guid Id { get; } = Guid.NewGuid();
    public GameSource Source { get; } = source;
    public string Name { get; } = name;
    public string? Failure { get; set; }

    public string Title => Name.Length > 0 ? Name : Source switch
    {
        GameSource.GitHub g => g.RepoName.Split('/').Last(),
        GameSource.NewGitHub n => n.RepoName.Split('/').Last(),
        GameSource.Folder f => f.Path.TrimEnd('\\', '/').Split('\\', '/').Last(),
        _ => "New game",
    };
}

/// <summary>The repo the Add a game panel's GitHub page picks or makes (the setup flow's choice, kept apart from setup's answers).</summary>
public sealed class RepoChoice
{
    public string Repo { get; set; } = "";
    public bool Creating { get; set; }
    public string? Owner { get; set; }
    public string Name { get; set; } = "";
    public bool Public { get; set; }
    public string Description { get; set; } = "";

    public string OwnerOr(IReadOnlyList<string> owners) => Owner is { Length: > 0 } o ? o : owners.FirstOrDefault() ?? "";

    /// <summary>The new repo's name as GitHub will have it.</summary>
    public string Full(IReadOnlyList<string> owners) => $"{OwnerOr(owners)}/{GameName.Folder(Name)}";

    public bool Taken(IReadOnlyList<string> owners, IEnumerable<GHRepo> mine) =>
        mine.Any(r => string.Equals(r.NameWithOwner, Full(owners), StringComparison.OrdinalIgnoreCase));

    public bool Ready(IReadOnlyList<string> owners, IEnumerable<GHRepo> mine) =>
        Creating ? GameName.IsRepo(Full(owners)) && !Taken(owners, mine) : GameName.IsRepo(Repo.Trim());

    public GameSource Source(IReadOnlyList<string> owners) =>
        Creating ? new GameSource.NewGitHub(Full(owners), Public, Description) : new GameSource.GitHub(Repo.Trim());

    public void Clear() { Repo = ""; Name = ""; Description = ""; Creating = false; }
}

/// <summary>What can go wrong adding a game from GitHub, said plainly: gh's and git's own messages are for developers (the Mac's GitHubError).</summary>
public static class GitHubError
{
    public static string Plain(string message, string? repo = null)
    {
        var m = message.ToLowerInvariant();
        var name = repo ?? "that repo";
        bool Has(params string[] words) => words.Any(m.Contains);
        if (Has("is already there", "destination path"))
            return "There is already a different folder with that name in ~\\GlassGames. Move it aside, or pick another name.";
        if (Has("already exists", "already on github", "name already exists", "name has already been taken"))
            return $"{name} already exists on GitHub. Choose it from the list, or pick another name.";
        if (Has("not permitted to create", "not allowed to create", "forbids you", "cannot create repositor", "can't create repositor", "repository creation", "creation of repositories"))
            return "That organization doesn't let you create repos. Ask one of its owners, or create it under your own account.";
        if (Has("could not resolve to a repository", "repository not found", "not found", "404", "permission denied", "403", "access denied", "write access", "must have admin rights", "remote: invalid username or password"))
            return $"You don't have access to {name}, or it doesn't exist. Check the name, or ask the owner to invite you.";
        if (Has("authentication", "gh auth login", "bad credentials", "401", "not logged in", "sign in"))
            return "Your GitHub sign-in has ended. Sign in again and try again.";
        if (Has("could not resolve host", "network is unreachable", "timed out", "timeout", "connection refused", "connection reset", "dial tcp", "no route to host", "offline", "unable to access", "tls", "ssl"))
            return "Couldn't reach GitHub. Check your internet connection and try again.";
        var first = message.Split('\n').Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0) ?? "something went wrong";
        return $"GitHub said: {Text.Plain(first)}";
    }
}

/// <summary>What <c>ggd games … --json</c> returns for the Games tab.</summary>
public static class GamesJson
{
    private const string Unreadable = "ggd gave an answer this app can't read";

    private static string? S(JsonElement o, string k) => o.ValueKind == JsonValueKind.Object && o.TryGetProperty(k, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
    private static bool? B(JsonElement o, string k) => o.ValueKind == JsonValueKind.Object && o.TryGetProperty(k, out var p) && p.ValueKind is JsonValueKind.True or JsonValueKind.False ? p.GetBoolean() : null;

    public static GameSettings Settings(JsonElement o) => new(S(o, "layout"), S(o, "window"), S(o, "tab"), S(o, "theme"), S(o, "agent"), B(o, "bypass"), B(o, "default"), S(o, "hero"), B(o, "ownWindows"));

    private static Game ReadGame(JsonElement e)
    {
        if (e.ValueKind != JsonValueKind.Object || S(e, "id") is not { } id || S(e, "name") is not { } name) throw new GgdException(Unreadable);
        var settings = e.TryGetProperty("settings", out var s) && s.ValueKind == JsonValueKind.Object ? Settings(s) : new GameSettings();
        return new Game(id, name, S(e, "repo"), S(e, "github"), B(e, "local") ?? (S(e, "github") is null), S(e, "lastActivity"), S(e, "lastOpened"), B(e, "current") ?? false,
            S(e, "thumbnail"), S(e, "thumbnailKind"), S(e, "hero"), settings);
    }

    public static IReadOnlyList<Game> DecodeGames(JsonElement o)
    {
        if (!o.TryGetProperty("games", out var a) || a.ValueKind != JsonValueKind.Array) throw new GgdException(Unreadable);
        return a.EnumerateArray().Select(ReadGame).ToList();
    }

    /// <summary>The settings a <c>games settings</c> answer holds under "settings" (your own, not the effective ones).</summary>
    public static GameSettings DecodeSettings(JsonElement o) =>
        o.TryGetProperty("settings", out var s) && s.ValueKind == JsonValueKind.Object ? Settings(s) : throw new GgdException(Unreadable);

    public static GameOptions DecodeOptions(JsonElement o)
    {
        if (!o.TryGetProperty("options", out var p) || p.ValueKind != JsonValueKind.Object) throw new GgdException(Unreadable);
        IReadOnlyList<string> Strings(string k) => p.TryGetProperty(k, out var a) && a.ValueKind == JsonValueKind.Array ? a.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList() : [];
        IEnumerable<JsonElement> Objs(string k) => p.TryGetProperty(k, out var a) && a.ValueKind == JsonValueKind.Array ? a.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.Object) : [];
        return new GameOptions(Strings("layouts"), Strings("windows"),
            Objs("tabs").Where(t => S(t, "id") is not null).Select(t => new GameOptions.Choice(S(t, "id")!, S(t, "label") ?? S(t, "id")!)).ToList(),
            Objs("themes").Where(t => S(t, "id") is not null).Select(t => new GameOptions.Theme(S(t, "id")!, S(t, "label") ?? S(t, "id")!, S(t, "blurb") ?? "",
                t.TryGetProperty("swatch", out var sw) && sw.ValueKind == JsonValueKind.Array ? sw.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList() : [])).ToList(),
            Objs("agents").Where(t => S(t, "id") is not null).Select(t => new GameOptions.AgentChoice(S(t, "id")!, S(t, "label") ?? S(t, "id")!, B(t, "installed") ?? false)).ToList());
    }

    public static IReadOnlyList<AssetThumb> DecodeAssets(JsonElement o)
    {
        if (!o.TryGetProperty("assets", out var a) || a.ValueKind != JsonValueKind.Array) throw new GgdException(Unreadable);
        return a.EnumerateArray().Where(x => S(x, "key") is not null && S(x, "path") is not null)
            .Select(x => new AssetThumb(S(x, "key")!, S(x, "kind") ?? "", S(x, "name") ?? S(x, "key")!, S(x, "path")!)).ToList();
    }

    /// <summary>The letters on a game's placeholder: the first of its first two words, else its first two letters.</summary>
    public static string Initials(string name)
    {
        var words = Regex.Split(name.ToUpperInvariant(), "[^\\p{L}\\p{N}]+").Where(w => w.Length > 0).ToList();
        if (words.Count >= 2) return Cut(words[0], 1) + Cut(words[1], 1);
        return Cut(words.FirstOrDefault() ?? "GG", 2);
    }

    /// <summary>The first <paramref name="n"/> characters as a person counts them (text elements: a surrogate pair is never split).</summary>
    public static string Cut(string s, int n)
    {
        var e = StringInfo.GetTextElementEnumerator(s);
        var sb = new System.Text.StringBuilder();
        for (var i = 0; i < n && e.MoveNext(); i++) sb.Append((string)e.Current);
        return sb.ToString();
    }

    /// <summary>An ISO 8601 time from ggd ("2026-12-14T09:30:00.000Z"), as Unix seconds.</summary>
    public static double? Seconds(string? iso) =>
        DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var d) ? d.ToUnixTimeSeconds() : null;

    /// <summary>"Last activity 2 days ago", or what to say when the game has none.</summary>
    public static string Activity(Game g, DateTimeOffset now) =>
        Seconds(g.LastActivity) is { } s ? $"Last activity {Text.When(s, now)}" : g.Repo is null ? "No folder on this PC yet" : "No activity yet";
}
