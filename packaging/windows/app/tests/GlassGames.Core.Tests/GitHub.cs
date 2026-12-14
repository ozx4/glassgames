using GlassGames.Engine;
using GlassGames.Setup;
using GlassGames.ViewModels;

namespace GlassGames.Tests;

/// <summary>The GitHub picker's logic: the repo list, the owners, the sign-in code, how gh is found and run, and the flags setup gets.</summary>
internal static class GitHub
{
    public static async Task RunAsync()
    {
        var json = """
            [{"nameWithOwner":"ada/space-game","isPrivate":true,"description":"A game"},
             {"nameWithOwner":"ada/space-game","isPrivate":false,"description":null},
             {"nameWithOwner":"acme/tools","isPrivate":false,"description":"  "},
             {"nameWithOwner":"../evil","isPrivate":false},
             {"nameWithOwner":"-x/y","isPrivate":false},
             {"isPrivate":true},
             7]
            """;
        var repos = GitHubCli.ParseRepos(json);
        T.Check(repos.Select(r => r.NameWithOwner).SequenceEqual(["ada/space-game", "acme/tools"]), "github: only well-formed owner/name repos are listed, none twice");
        T.Check(repos[0].IsPrivate && repos[0].Description == "A game" && repos[1].Description is null, "github: private flag and description are read, a blank description is none");
        T.Check(GitHubCli.ParseRepos("not json").Count == 0 && GitHubCli.ParseRepos("{}").Count == 0 && GitHubCli.ParseRepos("").Count == 0, "github: anything but a list of repos is an empty list");
        T.Check(GitHubCli.Filter(repos, "").Count == 2 && GitHubCli.Filter(repos, " SPACE ").Single().NameWithOwner == "ada/space-game" && GitHubCli.Filter(repos, "a game").Count == 1 && GitHubCli.Filter(repos, "zzz").Count == 0, "github: the search matches name or description in any case");

        T.Check(GitHubCli.Owners("ada\n", "acme\nAda\n-bad\nwith space\nacme-2\n").SequenceEqual(["ada", "acme", "acme-2"]), "github: owners are the person first, then their organizations, valid names, none twice");
        T.Check(GitHubCli.Owners("", "").Count == 0, "github: no owners is an empty list");
        T.Check(GitHubCli.LoginCode("! First copy your one-time code: AB12-CD34\nPress Enter") == "AB12-CD34" && GitHubCli.LoginCode("one-time code: ab12-cd34") is null && GitHubCli.LoginCode("nothing") is null, "github: the sign-in code is read from gh's words");

        // Found the way ggd finds it: GH_BIN, else the PATH by a drive-rooted folder, never a relative one.
        var oldGet = GgEnv.Get;
        var oldLocate = GitHubCli.Locate;
        try
        {
            var self = Environment.ProcessPath ?? "";
            if (GitHubCli.IsAbsolute(self))
            {
                GgEnv.Get = n => n == "GH_BIN" ? self : null;
                T.Check(GitHubCli.Locate() == self, "github: GH_BIN names the program when it exists");
            }
            GgEnv.Get = n => n == "GH_BIN" ? "gh.exe" : null;
            T.Check(!GitHubCli.IsAbsolute("gh.exe") && !GitHubCli.IsAbsolute(@"..\gh.exe") && GitHubCli.IsAbsolute(@"C:\x\gh.exe"), "github: a GH_BIN that isn't an absolute path is not used");
            var asked = new List<string>();
            var found = Tools.Which("gh", @"bin;.;..\x;C:\Tools", [], p => { asked.Add(p); return p.StartsWith(@"C:\Tools") && p.EndsWith("gh.exe"); });
            T.Check(found is not null && asked.All(p => p.StartsWith(@"C:\Tools")), "github: gh is never looked for in a relative folder");
        }
        finally { GgEnv.Get = oldGet; GitHubCli.Locate = oldLocate; }

        // gh comes with GlassGames (the installer puts it in ggd\\gh\\bin): found there first, so a person never fetches it.
        var bundled = Path.Combine(Installer.BinDir, "gh", "bin", "gh.exe");
        T.Check(Tools.Gh(@"C:\Tools", p => p == bundled || (p.StartsWith(@"C:\Tools") && p.EndsWith("gh.exe"))) == bundled, "github: the gh the installer carries is used before one on the PATH");
        T.Check(Tools.Gh(@"C:\Tools", p => p.StartsWith(@"C:\Tools") && p.EndsWith("gh.exe")) is { } own && own.StartsWith(@"C:\Tools"), "github: with no bundled gh, the person's own is still found");
        T.Check(Tools.Gh(@"C:\Tools", _ => false) is null, "github: no gh anywhere is null");
        T.Check(Tools.Look(Side.Host, @"C:\Tools", _ => false).All(t => t.Id != "gh"), "github: gh is not in the tools list (it comes with GlassGames)");

        // ggd deps install's answer: ok, pending (finishing in the person's hands) or ggd's own words when it failed before printing JSON.
        var okDep = Ggd.ParseDep(new RunResult(0, "{\"id\":\"tailscale\",\"ok\":true,\"message\":\"Tailscale is installed.\"}\n", ""));
        var pendDep = Ggd.ParseDep(new RunResult(0, "{\"ok\":false,\"pending\":true,\"message\":\"Apple\"}\n", ""));
        var badDep = Ggd.ParseDep(new RunResult(1, "", "error: no\n"));
        T.Check(okDep.Ok && !okDep.Pending && okDep.Message == "Tailscale is installed." && pendDep.Pending && !pendDep.Ok && !badDep.Ok && badDep.Message == "error: no", "deps: ggd deps install's answer is read, and a failure before the JSON keeps ggd's words");

        // Run with an array of arguments, never from the current folder, no positional taken from a person's words.
        var psi = GitHubCli.Login.Start(@"C:\Tools\gh.exe");
        T.Check(psi.ArgumentList.SequenceEqual(["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"]) && psi.Arguments.Length == 0, "github: the sign-in's arguments are an array");
        T.Check(psi.WorkingDirectory == GgEnv.Home && psi.FileName == @"C:\Tools\gh.exe" && !psi.UseShellExecute, "github: gh runs by its absolute path from the person's home, with no shell");

        // The model, with gh stood in for.
        var oldExec = GitHubCli.Exec;
        var calls = new List<string>();
        try
        {
            GitHubCli.Locate = () => @"C:\Tools\gh.exe";
            GitHubCli.Exec = (gh, args) =>
            {
                calls.Add(gh + " " + string.Join(' ', args));
                var a = string.Join(' ', args);
                return Task.FromResult(a switch
                {
                    "auth status" => new RunResult(0, "", ""),
                    var x when x.StartsWith("repo list") => new RunResult(0, json, ""),
                    "api user --jq .login" => new RunResult(0, "ada\n", ""),
                    "api user/orgs --jq .[].login" => new RunResult(0, "acme\n", ""),
                    _ => new RunResult(1, "", "no"),
                });
            };
            var m = new SetupModel(AppSettings.Memory());
            m.A.Side = Side.Host;
            m.A.GameKind = "github";
            await m.CheckGitHubAsync();
            T.Check(m.Gh == SetupModel.GitHubState.Ready && m.GhRepos.Count == 2 && m.GhOwners.SequenceEqual(["ada", "acme"]), "github: signed in, the repos and owners are listed");
            T.Check(calls.All(c => c.StartsWith(@"C:\Tools\gh.exe ")) && calls.Contains(@"C:\Tools\gh.exe repo list --limit 200 --json nameWithOwner,isPrivate,description"), "github: every call runs gh by its absolute path, repos by the same command as the Mac");
            T.Check(!m.GameOK, "github: no repo picked yet");
            m.PickRepo(m.GhRepos[1]);
            T.Check(m.GameOK && m.AnswerFlags.SequenceEqual(["--host", "--no-open", "--github", "acme/tools", "--no-agent"]), "github: a picked repo becomes --github");

            m.UseNewRepo(true);
            T.Check(m.CreatingRepo && m.NewRepoOwner == "ada" && !m.GameOK, "github: a new repo starts with the person's own account and needs a name");
            m.A.NewRepoName = "My Cool Game!";
            T.Check(m.NewRepoFull == "ada/My-Cool-Game" && m.GameOK && m.GameRepo == "ada/My-Cool-Game", "github: the new repo's name is made the way setup makes it");
            T.Check(m.AnswerFlags.SequenceEqual(["--host", "--no-open", "--new-github", "ada/My-Cool-Game", "--no-agent"]), "github: a new repo becomes --new-github, private unless chosen");
            m.A.NewRepoPublic = true;
            m.A.NewRepoOwner = "acme";
            T.Check(m.AnswerFlags.SequenceEqual(["--host", "--no-open", "--new-github", "acme/My-Cool-Game", "--public", "--no-agent"]), "github: a public repo in an organization adds --public");
            m.A.NewRepoName = "tools";
            T.Check(m.NewRepoTaken && !m.GameOK, "github: a name the person already has can't be made again");
            m.A.NewRepoName = "-x";
            T.Check(m.NewRepoFull == "acme/x", "github: a leading dash in the name is dropped, so it can't become an option");
            m.A.NewRepoOwner = "-evil";
            T.Check(!m.GameOK && SetupModel.Guard(["--new-github", "-evil/x"]).Count == 0, "github: an owner that starts with a dash is refused");
            m.UseNewRepo(false);
            T.Check(!m.CreatingRepo && m.AnswerFlags.Contains("--github"), "github: back to the list, the picked repo is used again");

            // Signed out: the sign-in is offered, not the list.
            calls.Clear();
            GitHubCli.Exec = (gh, args) => Task.FromResult(new RunResult(1, "", "not logged in"));
            var out1 = new SetupModel(AppSettings.Memory()) { };
            out1.A.GameKind = "github";
            await out1.CheckGitHubAsync();
            T.Check(out1.Gh == SetupModel.GitHubState.SignedOut && out1.GhRepos.Count == 0, "github: signed out shows the sign-in");
            GitHubCli.Locate = () => null;
            var none = new SetupModel(AppSettings.Memory());
            await none.CheckGitHubAsync();
            T.Check(none.Gh == SetupModel.GitHubState.Missing, "github: with no gh at all the picker says the install is damaged (there is nothing to go and get)");
            T.Check((await GitHubCli.ReposAsync()).Count == 0 && (await GitHubCli.OwnersAsync()).Count == 0 && !await GitHubCli.SignedInAsync(), "github: with no gh, nothing is listed and nobody is signed in");
        }
        finally { GitHubCli.Exec = oldExec; GitHubCli.Locate = oldLocate; }
    }
}
