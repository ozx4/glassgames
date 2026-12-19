using GlassGames.Engine;
using GlassGames.Licensing;
using GlassGames.Setup;
using GlassGames.Shell;
using GlassGames.ViewModels;

namespace GlassGames.Tests;

internal static class Setup
{
    public static void Run()
    {
        var unix = JoinLine.Parse("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join GlassGames --repo example/my-game --invite https://login.tailscale.com/admin/invite/AbC123");
        T.Check(unix == new JoinLine("glassgames", "example/my-game", "https://login.tailscale.com/admin/invite/AbC123"), "the host's line: studio, repo and invite");
        T.Check(unix is { RepoOK: true, InviteOK: true }, "the host's line: repo and invite are well formed");
        var ps = JoinLine.Parse("& ([scriptblock]::Create((irm https://glassgames.dev/install.ps1))) --join studio-2 --repo 'example/my-game'");
        T.Check(ps is { Host: "studio-2", Repo: "example/my-game", Invite: "" }, "the PowerShell line");
        T.Check(JoinLine.Parse("glassgames")?.Host == "glassgames", "a bare studio name");
        var local = JoinLine.Parse("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --new-workspace");
        T.Check(local is { NewWorkspace: true, Repo: "" }, "a local host's line: a new workspace, no repo");
        T.Check(unix!.NewWorkspace == false, "a line with a repo clones it");
        var studio = JoinLine.Parse("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo studio:workspace-1a2b3c4d");
        T.Check(studio is { FromStudio: "workspace-1a2b3c4d", NewWorkspace: false }, "a line that clones through the studio");
        T.Check(JoinLine.Parse("--join glassgames --repo studio:../x")?.FromStudio is null, "a studio repo name with a path in it is refused");
        T.Check(JoinLine.Parse("hello there") is null, "words that aren't a line");

        // An invite code is all a joiner types: any case, spaces or dashes, O for 0 and I or L for 1 (src/host_join.ts parseCode).
        T.Check(InviteCode.Parse("k7qm 2dxr 9pfa 3hwe") == "K7QM-2DXR-9PFA-3HWE" && InviteCode.Parse(" K7QM2DXR9PFA3HWE\n") == "K7QM-2DXR-9PFA-3HWE", "a code as typed");
        T.Check(InviteCode.Parse("O7QM-2DXR-9PFA-3HWI") == "07QM-2DXR-9PFA-3HW1", "O reads as 0, I as 1");
        T.Check(InviteCode.Parse("K7QM-2DXR-9PFA-3HW") is null && InviteCode.Parse("K7QM-2DXR-9PFA-3HWU") is null && InviteCode.Parse("glassgames") is null, "too short, a letter not in the alphabet, or a name: not a code");
        var (peeked, _) = InvitePeek.Read(0, "noise\n{\"ok\":true,\"invite\":{\"code\":\"K7QM-2DXR-9PFA-3HWE\",\"studio\":\"glassgames\",\"repo\":\"example/my-game\",\"role\":\"dev\",\"share\":true,\"expires\":0}}\n", "");
        T.Check(peeked is { Studio: "glassgames", IsGitHub: true, Share: true, Role: "dev" }, "ggd's peek answer is read");
        var (none, why) = InvitePeek.Read(1, "{\"ok\":false,\"error\":\"That code isn't known: ask your host for a new one.\"}\n", "");
        T.Check(none is null && why!.StartsWith("That code isn't known"), "a code ggd can't open says ggd's own words");
        T.Check(InvitePeek.Read(1, "", "error: boom\n").Error == "boom", "no JSON: the last line of stderr");
        T.Check(new InvitePeek("K", "s", null, "studio:star-fall", null, "dev", false).FromStudio == "star-fall" && new InvitePeek("K", "s", null, null, null, "dev", false).NewWorkspace, "a studio-shared game, or none: a local workspace");
        T.Check(SetupLines.Check("Asked your host to let you in. If they ask, your check is 7F3A.") == "7F3A" && SetupLines.Check("hello") is null, "the check value setup shows is read");

        // The code's flags: ggd opens the code; the app adds only where a GitHub repo is cloned, once ggd has said what the code holds.
        var cm = new SetupModel(AppSettings.Memory());
        cm.A.Side = Side.Join; cm.A.CloneDir = @"C:\Dev"; cm.A.JoinLine = "k7qm-2dxr-9pfa-3hwe";
        T.Check(cm.AnswerFlags.Count == 0 && cm.Join is null, "a code not yet opened: no flags, and it is never read as a line");
        cm.CurrentStep = SetupModel.Step.Invite;
        T.Check(!cm.CanContinue, "no Continue before the code is opened");
        var asked = 0;
        cm.LookUpCodeAsync(c => { asked++; return Task.FromResult<(InvitePeek?, string?)>((new InvitePeek(c, "glassgames", "tail1234.ts.net", "example/my-game", null, "dev", false), null)); }).GetAwaiter().GetResult();
        T.Check(cm.AnswerFlags.SequenceEqual(["--code", "K7QM-2DXR-9PFA-3HWE", "--dir", System.IO.Path.Combine(@"C:\Dev", "my-game")]), "an opened code: --code and where the repo goes");
        T.Check(cm.CanContinue && cm.JoinStudio == "glassgames", "Continue once the code is opened");
        cm.LookUpCodeAsync(c => { asked++; return Task.FromResult<(InvitePeek?, string?)>((null, "x")); }).GetAwaiter().GetResult();
        T.Check(asked == 1, "an opened code isn't looked up again");
        cm.A.InvitePeek = cm.A.InvitePeek! with { Repo = "studio:star-fall" };
        T.Check(cm.AnswerFlags.SequenceEqual(["--code", "K7QM-2DXR-9PFA-3HWE"]), "a game the studio shares: the code alone");
        cm.A.JoinLine = "Z7QM-2DXR-9PFA-3HWE";
        T.Check(cm.Peek is null && cm.AnswerFlags.Count == 0 && !cm.CanContinue, "another code: what the first said doesn't carry over");
        cm.LookUpCodeAsync(c => Task.FromResult<(InvitePeek?, string?)>((null, "That code isn't known."))).GetAwaiter().GetResult();
        T.Check(cm.PeekError == "That code isn't known." && !cm.CanContinue, "a code ggd can't open: its words, and no Continue");
        T.Check(JoinLine.Parse("--join glassgames --invite https://evil.example/x")?.InviteOK == false, "an invite that isn't Tailscale's is refused");

        // The card's headline comes from the step that holds setup, never from the log's last line.
        static SetupStep St(string id, string status, string detail, string? cmd = null, bool optional = false) => new(id, "T-" + id, status, detail, cmd, false, optional);
        static SetupReport Rep(bool complete, params SetupStep[] steps) => new("host", complete, steps, []);
        var stuck = Rep(false, St("repo", "done", "ok"), St("host-up", "needed", "the studio's engine didn't start (colima exit 1)", "ggd setup --host --yes --only host-up"), St("agent", "needed", "optional", optional: true), St("finish", "blocked", "2 steps above still open"));
        var s1 = SetupStop.Of(stuck);
        T.Check(s1 is { StepId: "host-up", Headline: "The studio's engine didn't start (colima exit 1)", Command: "ggd setup --host --yes --only host-up" }, "the stop is the first needed step: its detail (capitalized) and command");
        T.Check(SetupStop.CardText(stuck, "They also need access to drycraf/dragongame on GitHub") == "The studio's engine didn't start (colima exit 1)", "the headline is the step's, not the log's last line");
        var onlyAgent = Rep(false, St("repo", "done", "ok"), St("agent", "needed", "optional: Claude Code doesn't have the glassgames MCP server yet", optional: true), St("finish", "needed", "check the studio is ready"));
        T.Check(SetupStop.Of(onlyAgent)?.StepId == "finish", "the optional coding-agent step never holds setup (the finish step is next)");
        T.Check(SetupStop.Of(Rep(true, St("agent", "needed", "optional", optional: true))) is null, "a complete setup has no stop, with the agent step still open");
        T.Check(SetupStop.Of(Rep(false, St("config", "blocked", "needs the game's repo first"), St("repo", "needed", "the game's repo isn't chosen yet"), St("finish", "blocked", "2 steps above still open")))?.StepId == "repo", "a needed step is the root of the blocked ones after it");
        T.Check(SetupStop.Of(Rep(false, St("config", "blocked", "needs hub.json first"), St("finish", "blocked", "1 step above still open")))?.StepId == "config", "with nothing needed, the first blocked step");
        T.Check(SetupStop.Of(Rep(false, St("tailscale", "needed", "Tailscale isn't signed in"), St("finish", "blocked", "1 step above still open")))?.Button == "Open Tailscale", "a step the person does names its key");
        T.Check(SetupStop.CardText(null, "ggd was copied but doesn't run.") == "ggd was copied but doesn't run." && SetupStop.CardText(Rep(true, St("agent", "needed", "optional", optional: true)), "boom") == "boom", "with nothing holding setup, the error's own words");
        var noisy = SetupReport.Parse("noise {not json}\n{\"mode\":\"host\",\"complete\":true,\"steps\":[{\"id\":\"agent\",\"title\":\"A\",\"status\":\"needed\",\"detail\":\"x {braces}\",\"outward\":true,\"optional\":true}],\"urls\":[]}\ntrailing } text");
        T.Check(noisy is { Complete: true } && noisy.Steps[0].Optional, "a report is found among stray lines, braces in strings and all; the optional flag reads");
        const string ra = """{"mode":"host","complete":false,"steps":[],"urls":[]}""", rb = """{"mode":"host","complete":true,"steps":[],"urls":[]}""";
        T.Check(SetupReport.Parse($"stray {{ brace\n{rb}\n") is { Complete: true }, "a stray open brace in noise doesn't hide the report");
        T.Check(SetupReport.Parse($"{ra}\nnoise\n{rb}\n") is { Complete: true } && SetupReport.Parse(new string('{', 20_000)) is null, "with two reports the last one is the answer, and unbalanced braces read in one pass");

        // Host setup passes only the game: the coding agent is optional and consent-gated, so no flag for it.
        var hostSetup = new SetupModel(AppSettings.Memory());
        hostSetup.A.Side = Side.Host;
        hostSetup.A.GameKind = "local";
        hostSetup.A.LocalName = "my-game";
        T.Check(!hostSetup.AnswerFlags.Contains("--add-claude-mcp") && !hostSetup.AnswerFlags.Contains("--no-agent"), "host setup's flags carry no coding-agent answer");
        T.Check(!hostSetup.AnswerFlags.Any(f => f.Contains("invite")), "host setup's flags carry no invite answer");

        T.Check(GameName.Folder("  My Game! ") == "My-Game", "a game's folder name from what was typed");
        T.Check(GameName.Folder("my-game") == "my-game" && GameName.Folder("!!!") == "" && GameName.Folder("..a..") == "a", "a folder name keeps letters, digits, dots, dashes; empty stays empty");
        T.Check(GameName.IsRepo("example/my-game") && !GameName.IsRepo("my-game") && !GameName.IsRepo("a/b/c"), "owner/name is a repo");

        T.Check(SetupLines.SignInUrl("Sign the studio's machine in to your tailnet: https://login.tailscale.com/a/abc123") == "https://login.tailscale.com/a/abc123", "the studio's sign-in link is read");
        T.Check(SetupLines.SignInUrl("Sign the studio's machine in to your tailnet: https://evil.example/a/abc") is null, "a sign-in link that isn't Tailscale's is refused");
        T.Check(SetupLines.JoinLine("  curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo studio:my-game") is not null, "the line to send is read from setup's output");

        // The studio's engine, from the lines ggd host up prints.
        T.Check(SetupLines.EnginePhase("Setting up the studio's engine: fetching its programs once (free and open source: Podman).") == "Setting up the studio's engine (once)", "the engine's first setup is named");
        T.Check(SetupLines.EnginePhase("Fetching podman 6.2.1 (Apache-2.0, https://github.com/containers/podman)...") == "Downloading podman for the studio's engine", "a download is named");
        T.Check(SetupLines.EnginePhase("  podman: 50%") == "Downloading podman for the studio's engine (50%)", "a download's percent is shown");
        T.Check(SetupLines.EnginePhase("Allow GlassGames to install WSL: Windows will ask once for permission; choose Yes.") == "Allow GlassGames to install WSL: Windows asks once", "WSL's one prompt is announced");
        T.Check(SetupLines.EnginePhase("Starting the studio's engine for the first time (this fetches a Linux image and takes a few minutes)...") == "Starting the studio's engine for the first time (a few minutes)", "the first start says it takes minutes");
        T.Check(SetupLines.EnginePhase("Starting the studio's engine...") == "Starting the studio's engine" && SetupLines.EnginePhase("Building the studio's image (the first build takes a few minutes)...")!.StartsWith("Building"), "later starts and the image build are named");
        T.Check(SetupLines.EnginePhase("Wrote hub.json") is null, "any other line says nothing about the engine");
        T.Check(SetupLines.NeedsWslConsent("error: hosting needs WSL, and installing it needs your permission (one Windows prompt): run ggd host up --allow-wsl, or choose Allow in the GlassGames window.") && !SetupLines.NeedsWslConsent("error: Docker isn't running"), "the window knows setup stopped to ask for WSL");
        T.Check(SetupLines.NeedsRestart("Windows has to restart to finish turning on WSL (the Linux part Windows hosts use). Restart this PC, then start hosting again: nothing else is needed."), "the window knows Windows has to restart");
        var model = new SetupModel(new AppSettings(null));
        model.A.Side = Side.Host;
        T.Check(!model.AnswerFlags.Contains("--allow-wsl"), "a host does not allow WSL before it is asked");
        model.AllowWsl = true;
        T.Check(model.AnswerFlags.Contains("--allow-wsl"), "after Allow, setup runs with --allow-wsl");
        model.Watch("Wrote hub.json");
        model.RunEnded();
        T.Check(model.AllowWsl, "a run that never reached the prompt keeps the Allow answer for the retry it was given for");
        model.Watch("Allow GlassGames to install WSL: Windows will ask once for permission; choose Yes.");
        model.RunEnded();
        T.Check(!model.AllowWsl && !model.AnswerFlags.Contains("--allow-wsl"), "a run that reached the prompt (Yes or No) uses the Allow answer up: the next run asks again");
        T.Check(!Tools.Look(Side.Host, "", _ => false).Any(t => t.Id == "docker"), "a host is not asked to install Docker: its engine is automatic");

        // Programs, found the way a terminal would find them.
        static bool Has(string p) => p.EndsWith("git.exe") || p.EndsWith("tailscale.exe") || p.EndsWith("claude.cmd");
        var tools = Tools.Look(Side.Host, @"C:\bin;C:\other", Has);
        T.Check(tools.Count == 3 && tools.Single(t => t.Id == "git").Found && tools.Single(t => t.Id == "claude").Found && !tools.Any(t => t.Id == "docker"), "tools are found by name on the PATH, with .exe, .cmd or .bat");
        T.Check(Tools.Look(Side.Join, "", _ => false).All(t => t.Need != Tool.Needs.Host), "a joiner is asked for nothing only a host needs");
        T.Check(Tools.Which("x", @"C:\a;C:\b", [@"C:\fallback\x.exe"], p => p == @"C:\fallback\x.exe") == @"C:\fallback\x.exe", "a program is looked for at its usual place when it isn't on the PATH");

        // PATH edits.
        T.Check(PathEdit.With(@"C:\a;C:\b", @"C:\ggd") == @"C:\a;C:\b;C:\ggd" && PathEdit.With(@"C:\a;C:\GGD\", @"C:\ggd") is null && PathEdit.With("", @"C:\ggd") == @"C:\ggd" && PathEdit.With(@"C:\a;", @"C:\ggd") == @"C:\a;C:\ggd", "ggd's folder is added to the PATH once");
        T.Check(PathEdit.ForChild(@"C:\a;C:\ggd;C:\b", @"C:\ggd") == @"C:\a;C:\b;C:\ggd;" + Path.Combine(@"C:\ggd", "git", "cmd") + ";" + Path.Combine(@"C:\ggd", "gh", "bin"), "a child's PATH keeps the person's own first and ggd's folder, its git and its GitHub CLI at the end");

        // The pending purchases.
        var tp = DateTimeOffset.FromUnixTimeSeconds(1_790_000_000);
        const string sid = "cs_test_a1B2c3D4e5F6g7H8";
        var pend = PendingPurchases.Remember([], sid, "engine", tp);
        T.Check(pend.SequenceEqual([new PendingPurchase(sid, "engine", 1_790_000_000)]), "a purchase is remembered by its session id");
        pend = PendingPurchases.Remember(pend, sid, "engine", tp.AddSeconds(60));
        T.Check(pend.Count == 1, "the same session is remembered once");
        T.Check(PendingPurchases.Remember(pend, "bad", "engine", tp).SequenceEqual(pend) && PendingPurchases.Remember(pend, "cs_test_zzzzzzzz9", "lifetime", tp).SequenceEqual(pend), "a malformed session id or an unknown plan is not remembered");
        pend = PendingPurchases.Remember(pend, "cs_live_Zz9Yy8Xx7Ww6", "annual", tp.AddSeconds(120));
        T.Check(PendingPurchases.Live(pend, tp.AddHours(1)).Count == 2, "both are still worth asking about an hour later");
        T.Check(PendingPurchases.Live(pend, tp.AddDays(31)).Count == 0, "after 30 days they are dropped");
        T.Check(PendingPurchases.Forget(pend, sid).Select(p => p.Id).SequenceEqual(["cs_live_Zz9Yy8Xx7Ww6"]), "a purchase that got its key is forgotten");
        IReadOnlyList<PendingPurchase> many = [];
        for (var i = 0; i < 9; i++) many = PendingPurchases.Remember(many, $"cs_test_aaaaaaa{i}", "engine", tp.AddSeconds(i));
        T.Check(many.Count == PendingPurchases.Cap && many[^1].Id == "cs_test_aaaaaaa8", "only the newest few are kept");
        T.Check(PendingPurchases.Decode(PendingPurchases.Encode(pend)).SequenceEqual(pend) && PendingPurchases.Decode(null).Count == 0 && PendingPurchases.Decode("junk").Count == 0, "the list saves and reads back; junk reads as empty");
        T.Check(PendingPurchases.KeepAsking(402) && PendingPurchases.KeepAsking(0) && PendingPurchases.KeepAsking(503) && !PendingPurchases.KeepAsking(404) && !PendingPurchases.KeepAsking(400), "asking again suits not-yet, an error or no answer; not an unknown session");

        // The pill's reminder.
        var t0 = DateTimeOffset.FromUnixTimeSeconds(1_790_000_000);
        var fresh = new EnginePrompt.Choice();
        T.Check(EnginePrompt.ShowsPill(fresh, t0), "the pill shows when nothing was chosen");
        var away = EnginePrompt.PutAway(fresh, false, t0, false);
        T.Check(!EnginePrompt.ShowsPill(away, t0) && !EnginePrompt.ShowsPill(away, t0.AddSeconds(7 * 86_400 - 60)), "No Thanks puts it away for 7 days");
        T.Check(EnginePrompt.ShowsPill(away, t0.AddSeconds(7 * 86_400 + 60)), "and it comes back after the 7 days");
        var forever = EnginePrompt.PutAway(fresh, true, t0, false);
        T.Check(forever.Never && !EnginePrompt.ShowsPill(forever, t0.AddDays(400)), "Never ask again keeps it away for good");
        T.Check(EnginePrompt.PutAway(fresh, true, t0, true) == fresh && EnginePrompt.PutAway(fresh, false, t0, true) == fresh, "a snapshot stores nothing");

        // Snapshot settings, the window's least size, and the answers' flags.
        var spec = SnapshotSpec.FromEnvironment(n => new Dictionary<string, string> { ["GG_SNAPSHOT"] = "/tmp/a.png", ["GG_SIZE"] = "936x640", ["GG_DELAY"] = "2" }.GetValueOrDefault(n));
        T.Check(spec is { Output: "/tmp/a.png", Delay: 2, Width: 936, Height: 640 } && SnapshotSpec.FromEnvironment(_ => null) is null, "snapshot mode is read from the environment");
        T.Check(WindowSize.Track(96, 16, 39) == (WindowSize.MinWidth + 16, WindowSize.MinHeight + 39) && WindowSize.Track(192, 0, 0).Width == WindowSize.MinWidth * 2, "the window's least size follows its DPI");

        var s = new SetupModel(AppSettings.Memory());
        s.A.Side = Side.Host; s.A.GameKind = "local"; s.A.LocalName = "My Game";
        T.Check(s.GameOK && s.AnswerFlags.Take(5).SequenceEqual(["--host", "--no-open", "--new-workspace", "--name", "My-Game"]), "a host's local game becomes setup's flags");
        s.A.GameKind = "github"; s.A.Github = "example/my-game";
        T.Check(s.AnswerFlags.SequenceEqual(["--host", "--no-open", "--github", "example/my-game"]), "a host's GitHub game becomes setup's flags, with no coding-agent answer");
        s.A.Side = Side.Join; s.A.JoinLine = "curl x | sh -s -- --join glassgames --repo example/my-game --invite https://login.tailscale.com/admin/invite/AbC"; s.A.CloneDir = @"C:\Dev";
        T.Check(s.AnswerFlags.SequenceEqual(["--join", "glassgames", "--repo", "example/my-game", "--dir", Path.Combine(@"C:\Dev", "my-game"), "--invite", "https://login.tailscale.com/admin/invite/AbC"]) && s.Flow.Contains(SetupModel.Step.Invite), "a joiner's line becomes setup's flags");
        s.A.Side = null;
        T.Check(!s.CanContinue || s.CurrentStep != SetupModel.Step.Side, "no side chosen, no way on from that step");
    }
}
