using GlassGames.Engine;
using GlassGames.Setup;

namespace GlassGames.ViewModels;

/// <summary>
/// Pictures of a step for review, with no program run (the Mac's Snapshot.seed): GG_STEP is welcome, side, game, invite, run,
/// done or manage; GG_SIDE host or join; GG_STATE (run) is fresh, busy, waiting, tools, failed or complete; GG_GAME (game) is
/// local (the default) or github (GG_REPO=new shows the new-repo form); GG_STANDUP=1 adds the "Build it with your agent" card.
/// </summary>
public static class Demo
{
    public static bool Manage => Mode.Snapshot && (GgEnv.Get("GG_STEP") == "manage" || GgEnv.Get("GG_HOME") == "1");

    public static void Seed(SetupModel m)
    {
        var side = GgEnv.Get("GG_SIDE") == "join" ? Side.Join : Side.Host;
        m.BundledVersion = "ggd 0.2.7";
        m.A.Side = side;
        m.Tools =
        [
            new("git", "Git", Tool.Needs.Required, "reads and clones the game's repo", true, null),
            new("tailscale", "Tailscale", Tool.Needs.Required, "your team's private network", GgEnv.Get("GG_STATE") != "tools", null),
            new("claude", "Claude Code", Tool.Needs.Optional, "the agent beside the studio", true, null),
        ];
        if (side == Side.Join) m.Tools = m.Tools.Where(t => t.Need != Tool.Needs.Host).ToList();
        if ((GgEnv.Get("GG_GAME") ?? "local") == "local") { m.A.GameKind = "local"; m.A.LocalName = "my-game"; }
        else
        {
            m.A.GameKind = "github";
            m.A.Github = "example/my-game";
            m.Gh = SetupModel.GitHubState.Ready;
            m.GhRepos = [new("example/my-game", true, "A game made together"), new("example/platformer", false, "Jump and run"), new("example/tools", false, null)];
            m.GhOwners = ["example", "example-studio"];
            if (GgEnv.Get("GG_REPO") == "new") { m.A.NewRepo = true; m.A.NewRepoName = "my-next-game"; }
        }
        // GG_GH=fetching|missing|signedout|signingin|ready|create: the Add a game panel's GitHub page.
        if (GgEnv.NonEmpty("GG_GH") is { } gh)
        {
            m.GhRepos = [new("example-studio/star-fall", true, "A small platformer about a falling star"), new("example/moon-harbor", false, "Co-op harbor builder"), new("example/sketches", false, null), new("example-studio/tiny-tactics", true, "Turn-based, 8 by 8")];
            m.GhOwners = ["example", "example-studio"];
            m.Gh = gh switch
            {
                "fetching" => SetupModel.GitHubState.Unknown,
                "missing" => SetupModel.GitHubState.Missing,
                "signedout" => SetupModel.GitHubState.SignedOut,
                "signingin" => SetupModel.GitHubState.SigningIn,
                _ => SetupModel.GitHubState.Ready,
            };
            if (gh == "signingin") m.GhCode = "A1B2-C3D4";
            if (gh == "missing") m.GhNote = null;
        }
        m.A.HostLine = m.A.GameKind == "github" ? null : "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo studio:my-game";
        // The joiner's invite: the code alone (GG_INVITE=line shows the older line a host on an older ggd sends).
        m.A.JoinLine = "K7QM-2DXR-9PFA-3HWE";
        m.A.InvitePeek = new InvitePeek("K7QM-2DXR-9PFA-3HWE", "glassgames", "tail1234.ts.net", "example/my-game", "My Game", "dev", true);
        m.A.CloneDir = Path.Combine(GgEnv.Home, "Developer");
        if (GgEnv.Get("GG_LOCAL") == "1") m.A.InvitePeek = m.A.InvitePeek with { Repo = null, Game = null };
        if (GgEnv.Get("GG_INVITE") == "line")
            m.A.JoinLine = "curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo example/my-game --invite https://login.tailscale.com/admin/invite/AbCdEf123";
        var step = Enum.TryParse<SetupModel.Step>(GgEnv.Get("GG_STEP") ?? "welcome", ignoreCase: true, out var st) ? st : SetupModel.Step.Welcome;
        var manage = Manage;
        if (step is SetupModel.Step.Run or SetupModel.Step.Done || manage)
        {
            m.InstalledVersion = "ggd 0.2.7";
            SeedRun(m, side, manage ? "complete" : "waiting");
        }
        m.CurrentStep = manage ? SetupModel.Step.Done : step;
        m.Home = manage;
    }

    private static void SeedRun(SetupModel m, Side side, string defaultState)
    {
        var state = GgEnv.Get("GG_STATE") ?? defaultState;
        static SetupStep S(string id, string title, string status, string detail, bool outward = false, bool optional = false, string? command = null) => new(id, title, status, detail, command, outward, optional);
        // GG_AGENT=1: Claude Code is here and the coding-agent step is still open (the Studio Manager's card).
        var agentOpen = GgEnv.Get("GG_AGENT") == "1";
        var fresh = state is "fresh" or "busy";
        var gameDetail = m.A.GameKind == "github" ? "~\\GlassGames\\my-game (GitHub example/my-game)" : "~\\GlassGames\\my-game (local)";
        List<SetupStep> steps = side == Side.Host
            ?
            [
                S("repo", "Find the game's repo", "done", gameDetail),
                S("tasks", "Choose where tasks live", "done", "the built-in task list (the default)"),
                S("config", "Write hub.json", fresh ? "needed" : "done", fresh ? "no hub.json yet" : "hub.json is written and valid"),
                S("service", "Install the background service (the bridge)", fresh ? "blocked" : "done", fresh ? "needs hub.json first" : "the bridge service is running"),
                S("people", "Choose who may join", "done", "ada@example.com=owner"),
                S("tailscale-policy", "Add the tailnet policy lines (a tagged studio only)", "skipped", "not needed: the studio is an ordinary machine on your tailnet"),
                S("host-up", "Start the shared studio (ggd host up)", fresh ? "needed" : state == "complete" ? "done" : "needed", fresh ? "not running" : state == "complete" ? "glassgames is up on your tailnet" : "waiting for you to approve the studio in your browser"),
                S("agent", "Connect your coding agent (the GlassGames MCP server in Claude Code)", fresh || agentOpen ? "needed" : "done", fresh || agentOpen ? "optional: Claude Code doesn't have the glassgames MCP server yet" : "Claude Code has the glassgames MCP server", true, true, "ggd setup --host --yes --only agent --add-claude-mcp"),
                S("finish", "Check the studio is ready", state == "complete" ? "done" : "needed", state == "complete" ? "check the studio is ready" : "after the rest"),
            ]
            :
            [
                S("tailscale", "Tailscale installed and signed in", "done", "signed in"),
                S("host-reachable", "The studio's machine is visible on your tailnet", state == "complete" ? "done" : "needed", state == "complete" ? "glassgames answers" : "glassgames isn't on your tailnet yet: accept the invite"),
                S("clone", "Clone the game's repo", fresh ? "needed" : "done", fresh ? "not cloned yet" : "~\\Developer\\my-game"),
                S("workspace", "Save the workspace settings for the shared studio", fresh ? "needed" : "done", fresh ? "not saved yet" : "saved"),
                S("agent", "Connect your coding agent (the GlassGames MCP server in Claude Code)", "skipped", "the plugin has its own", true, true),
                S("ssh-check", "Check the studio answers over SSH", state == "complete" ? "done" : "blocked", state == "complete" ? "studio@glassgames answers" : "needs the studio's machine first"),
                S("finish", "Open the workspace", state == "complete" ? "done" : "needed", "after the rest"),
            ];
        // GG_STATE=failed: the log's last line is the finish step's note, not the problem: the card must not show it.
        if (state is "blocked" or "failed")
            steps = [.. steps.Select(s => s.Id == "host-up" ? S("host-up", s.Title, "needed", "the studio's engine didn't start: ggd host up says more", false, false, "ggd setup --host --yes --only host-up") : s)];
        m.Report = new SetupReport(side == Side.Host ? "host" : "join", state == "complete", steps,
            state == "waiting" && side == Side.Join ? ["https://login.tailscale.com/admin/invite/AbCdEf123"] : [], null, null,
            GgEnv.Get("GG_STANDUP") == "1" ? true : null);
        if (state == "busy")
        {
            m.Running = "all";
            m.Current = side == Side.Host ? "config" : "clone";
            m.Log.AddRange(["$ ggd setup", "", "== Write hub.json", "Wrote ~/.config/glassgames/hub.json (project my-game)."]);
        }
        if (state == "tools") { m.Report = null; m.WaitingForTools = true; }
        if (state == "failed") m.Failure = "Invite people from the Studio Manager's Invites page, or ask your coding agent.";
        if (state == "waiting" && side == Side.Host)
        {
            m.ShowLog = true;
            m.SignInUrl = "https://login.tailscale.com/a/abc123def456";
            m.Approving = true;
            m.Log.AddRange(["$ ggd setup", "", "== Start the shared studio (ggd host up)", "Sign the studio's machine in to your tailnet: https://login.tailscale.com/a/abc123def456"]);
        }
    }
}
