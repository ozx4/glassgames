using System.Text.Json;
using GlassGames.Engine;
using GlassGames.Manage;
using GlassGames.ViewModels;

namespace GlassGames.Tests;

/// <summary>The Games tab's data: ggd's <c>games … --json</c> answers, the add commands, and the plain words for what goes wrong.</summary>
internal static class GamesTests
{
    private static JsonElement J(string s) { using var d = JsonDocument.Parse(s); return d.RootElement.Clone(); }

    public static void Run()
    {
        var list = GamesJson.DecodeGames(J("""
            {"games":[{"id":"my-game","name":"My Game","repo":"C:\\Users\\you\\GlassGames\\my-game","github":"example/my-game","local":false,"lastActivity":"2026-12-14T09:30:00.000Z","lastOpened":null,"current":true,"thumbnail":"C:\\t\\my-game.png","thumbnailKind":"hero","hero":"scene/intro","settings":{"layout":"verbose","bypass":true,"theme":"ember"}},
                       {"id":"star-fall","name":"Star Fall","repo":null,"github":null,"local":true,"lastActivity":null,"lastOpened":null,"current":false,"thumbnail":null,"thumbnailKind":null,"hero":null,"settings":{}}],"current":"my-game"}
            """));
        T.Check(list.Count == 2 && list[0] is { Id: "my-game", Current: true, Local: false, Hero: "scene/intro", ThumbnailKind: "hero" } && list[0].Settings == new GameSettings(Layout: "verbose", Theme: "ember", Bypass: true), "ggd games list --json is read, with your own settings");
        T.Check(list[0].Where == "example/my-game" && list[1].Where == "no folder yet" && list[1].Local && list[1].Settings == new GameSettings(), "a game's repo line: GitHub's name, or the folder, or nothing yet");
        T.Check(new Game("x", "X", "C:\\Users\\you\\GlassGames\\sky\\", null, true, null, null, false, null, null, null, new()).Where == "sky", "a folder game shows its folder's own name");
        T.Check(GamesJson.Initials("Moon Harbor") == "MH" && GamesJson.Initials("star-fall") == "SF" && GamesJson.Initials("Orbit") == "OR" && GamesJson.Initials("!!") == "GG" && GamesJson.Initials("X") == "X", "the placeholder's letters");
        var now = DateTimeOffset.Parse("2026-12-14T11:30:00Z");
        T.Check(GamesJson.Activity(list[0], now) == "Last activity 2 hours ago" && GamesJson.Activity(list[1], now) == "No folder on this PC yet" && GamesJson.Activity(list[0] with { LastActivity = null }, now) == "No activity yet", "the card's last-activity line");
        try { GamesJson.DecodeGames(J("""{"games":[{"name":"no id"}]}""")); T.Check(false, "a game with no id"); } catch (GgdException) { T.Check(true, "a game with no id is unreadable"); }

        var opts = GamesJson.DecodeOptions(J("""
            {"game":"my-game","name":"My Game","settings":{"theme":"ember"},"effective":{},"options":{"layouts":["minimal","standard"],"windows":["half","full"],"tabs":[{"id":"overview","label":"Overview"}],
             "themes":[{"id":"slate","label":"Slate","blurb":"grey","swatch":["#171A22","#7792C6","#E8ECF4"]}],"agents":[{"id":"none","label":"Shell","installed":true},{"id":"codex","label":"Codex","installed":false}]}}
            """));
        T.Check(opts.Layouts.Count == 2 && opts.Tabs[0] == new GameOptions.Choice("overview", "Overview") && opts.Themes[0].Swatch.Count == 3 && opts.Agents[1] is { Installed: false, Label: "Codex" }, "the settings panel's choices are read from ggd");
        T.Check(GamesJson.DecodeSettings(J("""{"settings":{"agent":"claude","default":true,"ownWindows":false,"tab":"code","window":"full","hero":"a/b"}}""")) == new GameSettings(Window: "full", Tab: "code", Agent: "claude", Default: true, Hero: "a/b", OwnWindows: false), "every key ggd games settings takes is read back");
        var assets = GamesJson.DecodeAssets(J("""{"game":"g","hero":null,"assets":[{"key":"scene/intro","kind":"scene","name":"Intro","path":"C:\\a.png"},{"key":"bad"}]}"""));
        T.Check(assets.Count == 1 && assets[0] == new AssetThumb("scene/intro", "scene", "Intro", "C:\\a.png"), "the hero picker's assets are read, and one with no picture is left out");

        // ggd games add, one command for each source.
        T.Check(string.Join(" ", new GameSource.Folder("C:\\g").Args(" Sky ")) == "games add --folder C:\\g --name Sky", "add: an existing folder");
        T.Check(string.Join(" ", new GameSource.GitHub("example/moon-harbor").Args("")) == "games add --github example/moon-harbor", "add: a GitHub repo");
        T.Check(string.Join("|", new GameSource.NewGitHub("example/ember-keep", true, "A keep\nthat burns").Args("")) == "games|add|--new-github|example/ember-keep|--public|--description|A keep\nthat burns", "add: a new public GitHub repo, with its description");
        T.Check(!new GameSource.NewGitHub("a/b", false, " ").Args("").Contains("--public") && !new GameSource.NewGitHub("a/b", false, " ").Args("").Contains("--description") && string.Join(" ", new GameSource.NewLocal().Args("")) == "games add --new", "add: a new private repo has neither flag; a new local game is --new");
        T.Check(new GameSource.NewGitHub("a/b", false, new string('x', 400)).Args("").Last().Length == 350, "a description is cut at 350 characters");
        T.Check(new PendingGame(new GameSource.GitHub("example/moon-harbor"), "").Title == "moon-harbor" && new PendingGame(new GameSource.Folder("C:\\x\\sky-ranch\\"), "").Title == "sky-ranch" && new PendingGame(new GameSource.NewLocal(), "Sky").Title == "Sky" && new PendingGame(new GameSource.NewLocal(), "").Title == "New game", "a pending card's title");
        T.Check(new GameSource.GitHub("a/b").Working == "Cloning a/b from GitHub…" && new GameSource.NewGitHub("a/b", false, "").Working == "Making a/b on GitHub and starting the game…" && new GameSource.Folder("x").Repo is null, "what a pending card says while ggd works");

        // The repo the panel picks or makes.
        var owners = new[] { "example", "example-studio" };
        var mine = new[] { new GHRepo("example/star-fall", true, null) };
        var c = new RepoChoice { Creating = true, Name = "Star Fall" };
        T.Check(c.Full(owners) == "example/" + GlassGames.Setup.GameName.Folder("Star Fall") && c.Taken(owners, mine) && !c.Ready(owners, mine), "a new repo named like one you already have is not ready");
        c.Owner = "example-studio";
        T.Check(c.Ready(owners, mine) && c.Source(owners) is GameSource.NewGitHub { IsPublic: false }, "under another owner it is ready");
        var typed = new RepoChoice { Repo = " example/moon-harbor " };
        T.Check(typed.Ready(owners, mine) && typed.Source(owners) is GameSource.GitHub { RepoName: "example/moon-harbor" } && !new RepoChoice { Repo = "nope" }.Ready(owners, mine), "a repo can be picked or typed");

        // Plain words for what went wrong.
        T.Check(GitHubError.Plain("Couldn't clone example-studio/hidden-game: remote: Repository not found.", "example-studio/hidden-game").StartsWith("You don't have access to example-studio/hidden-game"), "a repo that isn't there or isn't yours");
        T.Check(GitHubError.Plain("GraphQL: Name already exists on this account (createRepository)", "example/star-fall") == "example/star-fall already exists on GitHub. Choose it from the list, or pick another name.", "a name that is taken");
        T.Check(GitHubError.Plain("GraphQL: example-studio forbids you from creating private repositories").StartsWith("That organization doesn't let you create repos"), "an organization that forbids it");
        T.Check(GitHubError.Plain("fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com") == "Couldn't reach GitHub. Check your internet connection and try again." && GitHubError.Plain("gh: To use GitHub CLI, run: gh auth login").StartsWith("Your GitHub sign-in has ended"), "no network; signed out");
        T.Check(GitHubError.Plain("fatal: destination path 'x' already exists and is not an empty directory.").StartsWith("There is already a different folder"), "a folder that is in the way");
        T.Check(GitHubError.Plain("boom\nsecond").StartsWith("GitHub said: boom"), "anything else says GitHub's first line");

        // A name that is a bare "--" stays joined to its flag; descriptions and initials are cut by text elements.
        T.Check(new GameSource.NewLocal().Args("--").SequenceEqual(["games", "add", "--new", "--name=--"]) && new GameSource.Folder("-x").Args("").SequenceEqual(["games", "add", "--folder=-x"]), "add: a value that starts with a dash is joined to its flag");
        T.Check(Ggd.CallArgs(new GameSource.NewLocal().Args("--")).SequenceEqual(["games", "add", "--new", "--name=--", "--json"]), "and --json is still added at the end");
        var pair = "\U0001F600";
        T.Check(GamesJson.Cut(pair + pair, 1) == pair && GamesJson.Cut(pair + "ab", 2) == pair + "a" && GamesJson.Cut("é", 2) == "é", "cuts never split a surrogate pair");
        T.Check(new GameSource.NewGitHub("a/b", false, new string('x', 349) + pair + "yy").Args("").Last() == new string('x', 349) + pair, "a description cut at 350 keeps whole characters");
        T.Check(GlassGames.Setup.GameName.IsRepo("a/b") && !GlassGames.Setup.GameName.IsRepo("a/b\n"), "a repo name with a trailing newline is not a repo");

        // Every answer is the last stdout line that begins with "{": a progress line before it, errors included.
        var cloned = "Cloned a/b into D\n{\"added\":\"b\",\"name\":\"B\",\"repo\":null,\"github\":\"a/b\"}\n";
        T.Check(ManageJson.Object(0, cloned, "").GetProperty("added").GetString() == "b", "a progress line before the JSON doesn't break the answer");
        try { ManageJson.Object(1, "Cloning…\n{\"error\":\"Repository not found\"}\n", ""); T.Check(false, "error"); } catch (GgdException e) { T.Check(e.Message == "Repository not found", "an error answer after a progress line is read"); }
        try { ManageJson.Object(124, "", "timed out"); T.Check(false, "124"); } catch (GgdException e) { T.Check(e.Message == ManageJson.TookTooLong, "a run that hit its time limit says it took too long"); }
        T.Check(ManageModel.AddTimeout == TimeSpan.FromMinutes(30), "adding a game gets the 30 minutes ggd allows a clone");

        // The tabs (docs/studio-manager.md).
        T.Check(string.Join(",", Sections.Host.Select(s => s.Title())) == "Games,Engine,Invites,Join requests,People,Studio,Settings" && string.Join(",", Sections.Joined.Select(s => s.Title())) == "Engine,Studio,Settings", "the Manage window's tabs, as the spec has them");
        T.Check(Sections.Parse("engine") == Section.Engine && Sections.Parse("games") == Section.Games && Sections.Parse("nope") is null, "GG_MANAGE names the new tabs");
    }
}
