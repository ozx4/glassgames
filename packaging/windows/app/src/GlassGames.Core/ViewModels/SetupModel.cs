using System.Text.Json;
using GlassGames.Engine;
using GlassGames.Setup;

namespace GlassGames.ViewModels;

/// <summary>What the person answered, kept between launches so the app can pick up where setup stands.</summary>
public sealed class Answers
{
    public Side? Side { get; set; }
    public string Github { get; set; } = "";
    public string JoinLine { get; set; } = "";
    public string CloneDir { get; set; } = "";
    /// <summary>The host's game: "local" (a name, in ~\GlassGames\NAME) or "github" (OWNER/NAME in <see cref="Github"/>).</summary>
    public string? GameKind { get; set; }
    public string? LocalName { get; set; }
    /// <summary>Connect GitHub's "New repo": setup makes NewRepoOwner/NewRepoName on GitHub, instead of using a repo in the list.</summary>
    public bool? NewRepo { get; set; }
    public string? NewRepoOwner { get; set; }
    public string? NewRepoName { get; set; }
    public bool? NewRepoPublic { get; set; }
    /// <summary>The line setup printed for co-devs, when this window ran it.</summary>
    public string? HostLine { get; set; }
    /// <summary>What the invite code in <see cref="JoinLine"/> says (ggd join CODE --peek), kept so the window doesn't ask glassgames.dev again.</summary>
    public InvitePeek? InvitePeek { get; set; }
}

/// <summary>The setup flow: welcome, host or join, the game or the invite, then Setting up (the Mac's SetupModel).</summary>
public sealed class SetupModel
{
    public enum Step { Welcome, Side, Game, Invite, Run, Done }

    /// <summary>Something structural changed (a step, a card): the view draws again.</summary>
    public event Action? Changed;
    /// <summary>Only text was typed: the keys' state may change, the fields must not be redrawn.</summary>
    public event Action? Edited;

    private readonly AppSettings _settings;
    public readonly bool Fake = Mode.Fake;
    public Answers A { get; private set; } = new();

    public Step CurrentStep { get; set; } = Step.Welcome;
    /// <summary>Setup is complete and the Manage window is the app's home; false while setup runs (or runs again).</summary>
    public bool Home { get; set; }
    /// <summary>The first look at where setup stands, before anything is drawn.</summary>
    public bool Launching { get; set; }

    public string? BundledVersion { get; set; }
    public string? InstalledVersion { get; set; }
    public bool Installing { get; private set; }
    public IReadOnlyList<Tool> Tools { get; set; } = [];
    private bool _openedWhenInstalled;

    // The host's GitHub choice (the Mac's GitHubState).
    public enum GitHubState { Unknown, Missing, SignedOut, SigningIn, Ready }
    public GitHubState Gh { get; set; } = GitHubState.Unknown;
    /// <summary>The one-time code gh shows while the person signs in in the browser.</summary>
    public string? GhCode { get; set; }
    public IReadOnlyList<GHRepo> GhRepos { get; set; } = [];
    /// <summary>Where a new repo can go: the person's GitHub account, then their organizations.</summary>
    public IReadOnlyList<string> GhOwners { get; set; } = [];
    public bool GhLoading { get; set; }
    public string? GhNote { get; set; }
    public string RepoQuery { get; set; } = "";
    private GitHubCli.Login? _ghLogin;

    public SetupReport? Report { get; set; }
    /// <summary>The step running now (by id), or "all" for a whole run.</summary>
    public string? Running { get; set; }
    public string? Current { get; set; }
    public List<string> Log { get; } = [];
    public string? Failure { get; set; }
    public bool ShowLog { get; set; }
    /// <summary>The studio's Tailscale sign-in link, once setup has printed it; each distinct link is opened once.</summary>
    public string? SignInUrl { get; set; }
    private readonly HashSet<string> _openedUrls = [];
    /// <summary>Waiting for the person to approve the studio in the browser: setup runs again by itself until it is.</summary>
    public bool Approving { get; set; }
    public bool WaitingForTools { get; set; }
    /// <summary>What ggd said about installing a missing program (Tailscale), and whether that is running now.</summary>
    public string? ToolNote { get; set; }
    public bool InstallingTool { get; set; }

    /// <summary>
    /// The person pressed "Install" on a missing program: ggd installs it (Windows: Tailscale's signed MSI, one UAC prompt, which
    /// is the only one). That press is the yes; nothing elevates before it. Setup carries on by itself once the program is found.
    /// </summary>
    public async Task InstallToolAsync(string id)
    {
        if (Fake || InstallingTool) return;
        InstallingTool = true; ToolNote = null; Notify();
        try { ToolNote = (await Ggd.InstallDepAsync(id)).Message; }
        finally { InstallingTool = false; Notify(); }
    }
    /// <summary>What the studio's engine is doing now (its programs downloading, its machine starting), from setup's own lines.</summary>
    public string? EnginePhase { get; set; }
    /// <summary>A host's PC has no WSL: waiting for the person to press "Allow GlassGames to install WSL" (the one Windows prompt follows).</summary>
    public bool NeedsWsl { get; set; }
    /// <summary>The person allowed it: setup runs with --allow-wsl from now on.</summary>
    public bool AllowWsl { get; set; }
    /// <summary>WSL is installed and Windows has to restart before the studio can start.</summary>
    public bool RestartNeeded { get; set; }

    /// <summary>Asked for a folder (the app shows the picker); null in a test.</summary>
    public Func<string, string, Task<string?>>? ChooseFolder { get; set; }

    public SetupModel(AppSettings settings)
    {
        _settings = settings;
        Launching = !Fake;
        if (!Fake && settings.Get("answers") is { } json)
        {
            try { A = JsonSerializer.Deserialize<Answers>(json, Json) ?? new(); } catch (JsonException) { }
        }
        if (A.CloneDir.Length == 0) A.CloneDir = GgEnv.Home;
    }

    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public void Save()
    {
        if (!Fake) _settings.Set("answers", JsonSerializer.Serialize(A, Json));
    }

    public void Notify() => Ui.Post(() => Changed?.Invoke());

    /// <summary>A typed answer: saved, and the keys' state looked at again.</summary>
    public void Edit(Action change)
    {
        change();
        Save();
        Ui.Post(() => Edited?.Invoke());
    }

    /// <summary>"Open when installed": when setup finishes in this window, the studio opens in a terminal window by itself.</summary>
    public bool OpenWhenInstalled
    {
        get => _settings.GetBool("openWhenInstalled") ?? true;
        set { if (!Fake) _settings.SetBool("openWhenInstalled", value); _openWhenFake = value; }
    }
    private bool _openWhenFake = true;
    public bool OpenWhenInstalledShown => Fake ? _openWhenFake : OpenWhenInstalled;

    /// <summary>ggd is installed when there's none in its place, or one that isn't this app's.</summary>
    /// <summary>No ggd, or one older than this app's. A newer one (the person ran <c>ggd update</c>) is left alone.</summary>
    public bool NeedsInstall => GlassGames.Updates.UpdateInstaller.BundledIsNewer(BundledVersion, InstalledVersion) && (InstalledVersion is null || !GlassGames.Updates.UpdateInstaller.RolledBack());

    public IEnumerable<Tool> MissingTools =>
        Tools.Where(t => !t.Found && (t.Need == Tool.Needs.Required || (t.Need == Tool.Needs.Host && A.Side != Side.Join)));

    /// <summary>Only what a person chooses has a screen: the side, the game (or the co-dev's line). The rest runs by itself.</summary>
    public IReadOnlyList<Step> Flow => [Step.Welcome, Step.Side, A.Side == Side.Join ? Step.Invite : Step.Game, Step.Run];

    public int At => Math.Max(0, Flow.ToList().IndexOf(CurrentStep));

    /// <summary>An invite code typed in the Invite step: the code is all a joiner needs (owner, 2026-12-18: "I dont want them
    /// to have to exchange anything but the invite code"). Anything else there is read as the older line a host sent.</summary>
    public string? Code => InviteCode.Parse(A.JoinLine);
    /// <summary>What the typed code says, once ggd has opened it.</summary>
    public InvitePeek? Peek => Code is { } c && A.InvitePeek?.Code == c ? A.InvitePeek : null;
    public bool Peeking { get; private set; }
    public string? PeekError { get; private set; }
    /// <summary>The check value setup showed once it asked the host to let this person in.</summary>
    public string? JoinCheck { get; private set; }
    public JoinLine? Join => Code is null ? JoinLine.Parse(A.JoinLine) : null;
    /// <summary>The studio's Tailscale share to accept: the line's, or (for a code, which ggd keeps) the one setup reported.</summary>
    public string? InviteLink => Join?.Invite is { Length: > 0 } i ? i : Report?.Urls.FirstOrDefault(u => u.StartsWith(JoinLine.InvitePrefix, StringComparison.Ordinal));
    /// <summary>The studio this PC joins, from the code or the line.</summary>
    public string? JoinStudio => Peek?.Studio ?? Join?.Host;

    /// <summary>Open the typed code with ggd (<c>ggd join CODE --peek --json</c>): the studio, the game and the role, shown before going on.</summary>
    public async Task LookUpCodeAsync(Func<string, Task<(InvitePeek? Peek, string? Error)>>? peek = null)
    {
        PeekError = null;
        if (Code is not { } c || Peek is not null || Peeking || (Fake && peek is null)) return;
        Peeking = true;
        Ui.Post(() => Edited?.Invoke());
        try
        {
            var (p, err) = await (peek ?? Ggd.PeekAsync)(c);
            if (Code != c) return;
            if (p is not null) { A.InvitePeek = p; Save(); }
            else PeekError = err;
        }
        finally { Peeking = false; Ui.Post(() => Edited?.Invoke()); }
    }

    // MARK: Moving

    public void Go(Step to)
    {
        if (to != Step.Game) StopGitHubSignIn();
        Failure = null;
        Approving = false;
        CurrentStep = to;
        Notify();
        _ = ArriveAsync();
    }

    public void Next()
    {
        switch (CurrentStep)
        {
            case Step.Run when Report?.Complete != true: _ = SetUpAsync(); break;
            case Step.Done: OpenStudio(); break;
            default: Go(Flow[Math.Min(At + 1, Flow.Count - 1)]); break;
        }
    }

    public void Back() => Go(Flow[Math.Max(At - 1, 0)]);

    /// <summary>"Run Setup Again…": the setup flow from its start, for a change or a repair. It ends at home again.</summary>
    public void RunSetupAgain()
    {
        Home = false;
        Go(Step.Welcome);
    }

    // MARK: The host's game

    public string LocalFolder => GameName.Folder(A.LocalName ?? "");

    public bool GameOK => Fake || A.GameKind switch
    {
        "local" => LocalFolder.Length > 0,
        "github" => CreatingRepo ? GameName.IsRepo(NewRepoFull) && !NewRepoTaken : GameName.IsRepo(A.Github.Trim()),
        _ => false,
    };

    /// <summary>Connect GitHub, making a new repo rather than using one the person has.</summary>
    public bool CreatingRepo => A.GameKind == "github" && A.NewRepo == true;

    public string NewRepoOwner => A.NewRepoOwner is { Length: > 0 } o ? o : GhOwners.FirstOrDefault() ?? "";

    /// <summary>The new repo's name as GitHub will have it (and its folder, ~\GlassGames\NAME).</summary>
    public string NewRepoFull => $"{NewRepoOwner}/{GameName.Folder(A.NewRepoName ?? "")}";

    /// <summary>The person already has a repo by that name: they pick it from the list instead.</summary>
    public bool NewRepoTaken => GhRepos.Any(r => string.Equals(r.NameWithOwner, NewRepoFull, StringComparison.OrdinalIgnoreCase));

    /// <summary>The game's GitHub repo: the one picked, or the one setup makes.</summary>
    public string GameRepo => CreatingRepo ? NewRepoFull : A.Github.Trim();

    public IReadOnlyList<GHRepo> ShownRepos => GitHubCli.Filter(GhRepos, RepoQuery);

    public void UseNewRepo(bool on)
    {
        A.HostLine = null;
        A.NewRepo = on;
        Save();
        Notify();
    }

    public void ChooseGame(string kind)
    {
        A.HostLine = null;
        A.GameKind = kind;
        Save();
        Notify();
        if (kind == "github") _ = CheckGitHubAsync();
    }

    /// <summary>Looks at the GitHub CLI: installed, signed in, and then the person's repos.</summary>
    public async Task CheckGitHubAsync()
    {
        if (Fake || Gh == GitHubState.SigningIn) return;
        if (GitHubCli.Path is null) Gh = GitHubState.Missing;
        else if (await GitHubCli.SignedInAsync())
        {
            Gh = GitHubState.Ready;
            Notify();
            if (GhRepos.Count == 0) await LoadReposAsync();
        }
        else Gh = GitHubState.SignedOut;
        Notify();
    }

    public async Task LoadReposAsync()
    {
        GhLoading = true;
        Notify();
        try
        {
            GhRepos = await GitHubCli.ReposAsync();
            GhNote = GhRepos.Count == 0 ? "No repos listed. Type owner/name below." : null;
            GhOwners = await GitHubCli.OwnersAsync();
            if (A.NewRepoOwner is { } o && !GhOwners.Contains(o)) A.NewRepoOwner = null;
        }
        finally { GhLoading = false; Notify(); }
    }

    public void PickRepo(GHRepo r)
    {
        A.HostLine = null;
        A.Github = r.NameWithOwner;
        Save();
        Notify();
    }

    /// <summary><c>gh auth login --web</c>, its one-time code shown here; <c>gh auth status</c> is polled until it says signed in.</summary>
    public void SignInToGitHub()
    {
        if (Fake || Gh == GitHubState.SigningIn || GitHubCli.Path is not { } g) return;
        Gh = GitHubState.SigningIn;
        GhCode = null;
        GhNote = null;
        var login = new GitHubCli.Login();
        _ghLogin = login;
        login.Begin(g, code => { GhCode = code; Notify(); });
        Notify();
        _ = Task.Run(async () =>
        {
            DateTime? endedAt = null;
            while (Gh == GitHubState.SigningIn && ReferenceEquals(_ghLogin, login))
            {
                await Task.Delay(TimeSpan.FromSeconds(2));
                if (await GitHubCli.SignedInAsync())
                {
                    login.Stop();
                    _ghLogin = null;
                    GhCode = null;
                    Gh = GitHubState.Ready;
                    await LoadReposAsync();
                    return;
                }
                // gh ended without a sign-in (cancelled in the browser, or it failed): one more look, then say so.
                if (!login.Running)
                {
                    endedAt ??= DateTime.UtcNow;
                    if ((DateTime.UtcNow - endedAt.Value).TotalSeconds > 4)
                    {
                        Gh = GitHubState.SignedOut;
                        GhCode = null;
                        GhNote = "GitHub sign-in didn't finish. Try again.";
                        Notify();
                        return;
                    }
                }
            }
        });
    }

    public void StopGitHubSignIn()
    {
        _ghLogin?.Stop();
        _ghLogin = null;
        if (Gh == GitHubState.SigningIn) { Gh = GitHubState.SignedOut; GhCode = null; Notify(); }
    }

    public bool CanContinue
    {
        get
        {
            if (Running is not null || Installing || Approving || WaitingForTools || NeedsWsl) return false;
            switch (CurrentStep)
            {
                case Step.Run: return Report?.Complete == true || Failure is not null || Stuck;
                case Step.Side: return A.Side is not null;
                case Step.Game: return GameOK;
                case Step.Invite:
                    if (Code is not null) return Peek is { } p && (!p.IsGitHub || A.CloneDir.Length > 0);
                    return Join is { InviteOK: true } j && (j.NewWorkspace || j.FromStudio is not null || (j.RepoOK && A.CloneDir.Length > 0));
                default: return true;
            }
        }
    }

    public string ContinueTitle => CurrentStep switch
    {
        Step.Welcome => "Get Started",
        Step.Run => Report?.Complete == true ? "Continue" : (Failure is not null || Stuck ? "Try Again" : "Setting Up…"),
        _ => "Continue",
    };

    /// <summary>Where the app opens: at home (Manage studio) when setup is complete, else at the start.</summary>
    public async Task LaunchAsync()
    {
        try
        {
            if (Fake) return;
            BundledVersion = await Installer.BundledVersionAsync();
            InstalledVersion = await Ggd.VersionAsync();
            Tools = Engine.Tools.Look(A.Side);
            if (InstalledVersion is null || A.Side is null || !(A.Side == Side.Join || GameOK)) return;
            try { Report = await Ggd.StatusAsync(AnswerFlags); } catch (GgdException) { return; }
            if (Report.Complete) { CurrentStep = Step.Done; Home = true; }
        }
        finally { Launching = false; Notify(); }
    }

    /// <summary>What each step looks at when it is shown.</summary>
    public async Task ArriveAsync()
    {
        if (Fake) return;
        switch (CurrentStep)
        {
            case Step.Side or Step.Welcome: Tools = Engine.Tools.Look(A.Side); break;
            case Step.Game when A.GameKind == "github": await CheckGitHubAsync(); break;
            case Step.Run: await SetUpAsync(); break;
        }
    }

    // MARK: Install

    public async Task InstallAsync()
    {
        Installing = true;
        Failure = null;
        Notify();
        try
        {
            await Task.Run(() => { Installer.Install(); if (!Installer.OnPath) Installer.AddToPath(); });
            InstalledVersion = await Ggd.VersionAsync();
            if (InstalledVersion is null) Failure = $"ggd was copied to {Installer.Installed} but doesn't run.";
        }
        catch (Exception e) when (e is GgdException or IOException or UnauthorizedAccessException) { Failure = e.Message; }
        finally { Installing = false; Notify(); }
    }

    // MARK: The answers, as ggd setup's flags

    /// <summary>
    /// The answers as setup's flags. A value that starts with a dash would be read by ggd as an option, so a set of answers
    /// with one is refused outright (no flags at all), and so is a clone folder that isn't a drive path.
    /// </summary>
    public IReadOnlyList<string> AnswerFlags => Guard(BuildFlags());

    private static readonly string[] ValueOptions = ["--name", "--github", "--new-github", "--join", "--repo", "--dir", "--invite", "--only", "--code"];

    public static IReadOnlyList<string> Guard(IReadOnlyList<string> f)
    {
        for (var i = 0; i + 1 < f.Count; i++)
            if (ValueOptions.Contains(f[i]) && (f[i + 1].Length == 0 || f[i + 1].StartsWith('-'))) return [];
        return f;
    }

    private IReadOnlyList<string> BuildFlags()
    {
        switch (A.Side)
        {
            case Side.Host:
            {
                // Only the game: the rest of setup has its defaults. Adding the MCP server to Claude Code changes the person's own
                // Claude config, so it is never passed here: it is optional, and its card in the Studio Manager asks.
                var f = new List<string> { "--host", "--no-open" };
                if (AllowWsl) f.Add("--allow-wsl");
                if (A.GameKind == "local") f.AddRange(["--new-workspace", "--name", LocalFolder]);
                else if (A.GameKind == "github" && CreatingRepo) { f.AddRange(["--new-github", NewRepoFull]); if (A.NewRepoPublic == true) f.Add("--public"); }
                else if (A.GameKind == "github") f.AddRange(["--github", A.Github.Trim()]);
                return f;
            }
            case Side.Join:
            {
                if (Code is { } c)
                {
                    // ggd opens the code itself (once per computer): only where a GitHub repo is cloned comes from here.
                    if (Peek is not { } p) return [];
                    var fc = new List<string> { "--code", c };
                    if (p.IsGitHub)
                    {
                        if (!(A.CloneDir.Length > 2 && char.IsAsciiLetter(A.CloneDir[0]) && A.CloneDir[1] == ':' && A.CloneDir[2] is '\\' or '/')) return [];
                        fc.AddRange(["--dir", Path.Combine(A.CloneDir, p.Repo!.Split('/').Last())]);
                    }
                    return fc;
                }
                if (Join is not { } j || !j.InviteOK) return [];
                var f = new List<string> { "--join", j.Host };
                if (j.NewWorkspace) f.Add("--new-workspace");
                else if (j.FromStudio is not null) f.AddRange(["--repo", j.Repo]);
                else
                {
                    if (!(A.CloneDir.Length > 2 && char.IsAsciiLetter(A.CloneDir[0]) && A.CloneDir[1] == ':' && A.CloneDir[2] is '\\' or '/')) return [];
                    f.AddRange(["--repo", j.Repo, "--dir", Path.Combine(A.CloneDir, j.Repo.Split('/').Last())]);
                }
                if (j.Invite.Length > 0) f.AddRange(["--invite", j.Invite]);
                return f;
            }
            default: return [];
        }
    }

    // MARK: Running setup

    public async Task RefreshAsync()
    {
        if (Fake || Running is not null) return;
        try { Report = await Ggd.StatusAsync(AnswerFlags); } catch (GgdException e) { Failure = e.Message; }
        Notify();
    }

    public async Task RunAllAsync()
    {
        await PerformAsync("all", []);
        await WaitForApprovalAsync();
    }

    /// <summary>
    /// Everything, by itself, from the moment the Setting up screen shows: ggd installed (or updated to this app's), any
    /// missing program waited for, then setup run, and run again while the studio waits for its approval. Only an approval, a
    /// program to install or a failure needs the person.
    /// </summary>
    public async Task SetUpAsync()
    {
        if (Fake || Running is not null || Installing || WaitingForTools || Approving) return;
        Failure = null;
        BundledVersion ??= await Installer.BundledVersionAsync();
        InstalledVersion = await Ggd.VersionAsync();
        if (NeedsInstall)
        {
            await InstallAsync();
            if (Failure is not null) return;
        }
        Tools = Engine.Tools.Look(A.Side);
        if (MissingTools.Any())
        {
            WaitingForTools = true;
            Notify();
            try
            {
                while (MissingTools.Any())
                {
                    await Task.Delay(TimeSpan.FromSeconds(3));
                    if (CurrentStep != Step.Run) return;
                    Tools = Engine.Tools.Look(A.Side);
                    Notify();
                }
            }
            finally { WaitingForTools = false; }
        }
        await RefreshAsync();
        if (CurrentStep != Step.Run || Failure is not null) return;
        if (Report?.Complete == true) { Finished(); return; }
        await RunAllAsync();
    }

    /// <summary>What the Setting up screen says is happening, in the person's words.</summary>
    public string Phase
    {
        get
        {
            if (Installing) return "Installing GlassGames on this PC";
            if (WaitingForTools) return $"Waiting for {string.Join(" and ", MissingTools.Select(t => t.Name))} to be installed";
            if (NeedsWsl) return "Waiting for you to allow WSL";
            if (RestartNeeded) return "Restart Windows to finish";
            if (Running is not null && EnginePhase is { } phase && (Current is null or "host-up")) return phase;
            if (ApprovalPending) return "Waiting for you to approve the studio in your browser";
            if (Failure is not null) return "Setup stopped";
            var id = Current ?? Report?.Steps.FirstOrDefault(s => s.Status == "needed" && !s.Optional)?.Id;
            return id switch
            {
                "repo" => "Getting your game ready",
                "tasks" or "config" or "service" => "Getting the studio ready",
                "people" or "devices" => "Setting who can join",
                "host-up" => "Starting your studio",
                "agent" => "Finishing up",
                "finish" => "Checking everything",
                "approval" => JoinCheck is { } check ? $"Waiting for your host to let you in (your check is {check})" : "Asking your host to let you in",
                "tailscale" => "Checking Tailscale",
                "host-reachable" => "Finding the studio on your tailnet",
                "clone" => "Getting your copy of the game",
                "workspace" or "ssh-check" => "Connecting to the studio",
                _ => Report?.Complete == true ? "All set" : "Setting up",
            };
        }
    }

    /// <summary>Setup ran and stopped short of done with nothing running or waited on: the key runs it again.</summary>
    public bool Stuck => Report is not null && !Report.Complete && Running is null && !Installing && !WaitingForTools && !NeedsWsl && !Approving;

    /// <summary>How far setup is: the steps done or not needed, of all of them.</summary>
    public double Progress
    {
        get
        {
            if (Report?.Steps is not { Count: > 0 } all) return Installing ? 0.05 : 0;
            if (Report.Complete) return 1;
            // The optional coding-agent step isn't part of the way to done.
            var steps = all.Where(s => !s.Optional).ToList();
            return (double)steps.Count(s => s.Status is "done" or "skipped") / Math.Max(steps.Count, 1);
        }
    }

    /// <summary>The studio waits for its approval in the browser: the one thing setup needs from a host.</summary>
    public bool ApprovalPending => A.Side == Side.Host && SignInUrl is not null && Report?.Complete != true && Report?.Step("host-up")?.Status != "done";

    /// <summary>Setup is complete: on to the end, and the workspace opens ("Open when installed").</summary>
    public void Finished()
    {
        if (CurrentStep != Step.Run) return;
        Go(Step.Done);
        Home = true;
        if (OpenWhenInstalled && !_openedWhenInstalled)
        {
            _openedWhenInstalled = true;
            OpenStudio();
        }
        Notify();
    }

    /// <summary>
    /// The studio's machine signs in to Tailscale by a browser approval. When setup stopped only for that, it runs again
    /// every 10 seconds, for up to 15 minutes.
    /// </summary>
    private async Task WaitForApprovalAsync()
    {
        if (Fake || A.Side != Side.Host || SignInUrl is null || !StoppedForSignIn) return;
        Approving = true;
        Notify();
        try
        {
            var deadline = DateTimeOffset.UtcNow.AddMinutes(15);
            while (Approving && StoppedForSignIn && DateTimeOffset.UtcNow < deadline)
            {
                await Task.Delay(TimeSpan.FromSeconds(10));
                if (!Approving || CurrentStep != Step.Run) return;
                await PerformAsync("all", []);
            }
        }
        finally { Approving = false; Notify(); }
    }

    /// <summary>The run ended without failing and left only the studio's start and check undone.</summary>
    private bool StoppedForSignIn =>
        Failure is null && Report is { Complete: false } r &&
        r.Steps.Any(s => (s.Id is "host-up" or "finish") && s.Status is not ("done" or "skipped"));

    /// <summary>A line setup printed on stderr: the studio's sign-in link (opened once each), and the line for co-devs.</summary>
    public void Watch(string line)
    {
        if (SetupLines.ReachedElevation(line)) _elevated = true;
        if (SetupLines.EnginePhase(line) is { } phase) EnginePhase = phase;
        if (SetupLines.NeedsWslConsent(line)) NeedsWsl = true;
        if (SetupLines.NeedsRestart(line)) RestartNeeded = true;
        if (SetupLines.SignInUrl(line) is { } u)
        {
            SignInUrl = u;
            if (_openedUrls.Add(u)) Opener.Url(u);
        }
        else if (SetupLines.JoinLine(line) is { } l) A.HostLine = l;
        else if (SetupLines.Check(line) is { } check) JoinCheck = check;
    }

    public void OpenSignInAgain()
    {
        if (SignInUrl is { } u) Opener.Url(u);
    }

    /// <summary>The person pressed "Allow GlassGames to install WSL": setup runs again with --allow-wsl (Windows asks once, then it carries on).</summary>
    private bool _elevated;

    /// <summary>
    /// A run ended. The Allow answer was for one run's one prompt: when that run reached the prompt (and whichever way it
    /// went, a Yes, a No or a failure), the next run asks again rather than carrying the permission along.
    /// </summary>
    public void RunEnded()
    {
        if (_elevated) AllowWsl = false;
        _elevated = false;
    }

    public async Task AllowWslAsync()
    {
        AllowWsl = true;
        NeedsWsl = false;
        Notify();
        await RunAllAsync();
    }

    /// <summary>One step's own key: <c>--only STEP</c> with the flag that lets it reach outside this PC.</summary>
    public async Task PerformAsync(string id, IReadOnlyList<string> flags)
    {
        if (Fake || Running is not null) return;
        Running = id;
        Current = id == "all" ? null : id;
        Failure = null;
        EnginePhase = null;
        NeedsWsl = false;
        RestartNeeded = false;
        Log.Add("");
        Log.Add($"$ ggd setup {(id == "all" ? "" : $"--only {id} ")}{string.Join(' ', flags)}".TrimEnd());
        Notify();
        var wasComplete = Report?.Complete == true;
        try
        {
            IEnumerable<string> only = id == "all" ? [] : ["--only", id];
            Report = await Ggd.RunAsync([.. AnswerFlags, .. only, .. flags], line => Ui.Post(() =>
            {
                Log.Add(line);
                Watch(line);
                if (line.StartsWith("== ", StringComparison.Ordinal) && Report?.Steps.FirstOrDefault(s => s.Title == line[3..]) is { } s) Current = s.Id;
                Changed?.Invoke();
            }));
        }
        catch (GgdException e)
        {
            Failure = e.Message;
            ShowLog = true;
        }
        Running = null;
        Current = null;
        RunEnded();
        // This run finished setup: on to the end, and with "Open when installed" the workspace opens.
        if (!wasComplete && Report?.Complete == true) Finished();
        Notify();
    }

    // MARK: The coding agent (optional)

    /// <summary>Why the last Add to Claude Code didn't take, in the step's own words.</summary>
    public string? AgentNote { get; private set; }

    /// <summary>
    /// The Studio Manager's "Connect your coding agent" card shows while the agent step is open: Claude Code is here, and
    /// the person hasn't connected it or said not now.
    /// </summary>
    public bool AgentCardOpen => A.Side == Side.Host && Report?.Step("agent")?.Status == "needed";

    /// <summary>Adds the glassgames MCP server to Claude Code (--only agent --add-claude-mcp): the person's click is the yes.</summary>
    public Task ConnectAgentAsync() => AnswerAgentAsync(["--add-claude-mcp"], "done");

    /// <summary>Not now: the card is dismissed (--no-agent records it); the same flag adds it later.</summary>
    public Task DismissAgentAsync() => AnswerAgentAsync(["--no-agent"], "skipped");

    private async Task AnswerAgentAsync(IReadOnlyList<string> flags, string now)
    {
        AgentNote = null;
        if (Fake && Report is { } r)
        {
            Report = r with { Steps = [.. r.Steps.Select(s => s.Id == "agent" ? s with { Status = now } : s)] };
            Notify();
            return;
        }
        await PerformAsync("agent", flags);
        if (Failure is not null) await RefreshAsync();
        // Still open after the person said yes: say what the step said (claude mcp add's own failure line).
        if (AgentCardOpen && now == "done")
            AgentNote = Log.LastOrDefault(l => l.StartsWith("claude mcp add failed", StringComparison.Ordinal) || l.StartsWith("Not added", StringComparison.Ordinal)) ?? "Claude Code didn't take it. Details has the log.";
        Notify();
    }

    // MARK: Opening

    /// <summary>
    /// The workspace in the person's own terminal app, laid out with the agent beside the studio (<c>ggd workspace launch</c>).
    /// With none of them, the studio in a PowerShell window, and for a host's new game the agent in another.
    /// </summary>
    public void OpenStudio()
    {
        if (Fake) return;
        var side = A.Side;
        var standUp = Report?.StandUp == true;
        _ = Task.Run(async () =>
        {
            if ((await Runner.RunAsync(Installer.Installed, ["workspace", "launch", "--json"])).Code == 0) return;
            Opener.Terminal([Installer.Installed, "open"], side == Side.Join ? "GlassGames workspace" : "GlassGames studio");
            if (side == Side.Host && standUp) OpenAgent();
        });
    }

    /// <summary>A game of a studio that holds several: its workspace, opened with your settings for it (<c>ggd games open</c>).</summary>
    public void OpenGame(string id)
    {
        if (Fake) return;
        _ = Task.Run(async () =>
        {
            if ((await Runner.RunAsync(Installer.Installed, ["games", "open", id, "--json"], timeout: TimeSpan.FromSeconds(60))).Code == 0) return;
            Opener.Terminal([Installer.Installed, "studio", "--game", id], "GlassGames studio");
        });
    }

    public void OpenAgent()
    {
        if (!Fake) Opener.Terminal([Installer.Installed, "workspace", "agent-pane"], "GlassGames agent");
    }
}
