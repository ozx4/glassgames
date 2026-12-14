using GlassGames.Engine;
using GlassGames.Manage;
using GlassGames.Setup;
using GlassGames.ViewModels;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace GlassGames.App;

/// <summary>
/// The Add a game panel's GitHub page (the setup flow's picker, on its own choice): gh missing, gh signed out, then the person's repos
/// to pick from or a new repo to make. The GitHub tool's state is setup's (one gh on this PC); the choice is the panel's.
/// </summary>
internal sealed class GitHubPicker(SetupModel setup, RepoChoice choice, Action edited)
{
    private StackPanel? _list;
    private TextBlock? _note;

    public FrameworkElement Build()
    {
        _list = null; _note = null;
        var s = new StackPanel { Spacing = 12 };
        switch (setup.Gh)
        {
            case SetupModel.GitHubState.Unknown:
                s.Children.Add(Spin("Looking at GitHub…"));
                break;
            case SetupModel.GitHubState.Missing:
                s.Children.Add(G.Text("GitHub's command line tool should have come with GlassGames, but it isn't here. Run the GlassGames installer again to put it back.", 12.5, G.Ink2, wrap: true));
                s.Children.Add(G.Key("Check again", () => _ = setup.CheckGitHubAsync(), G.KeyKind.Compact));
                s.Children.Add(Typed());
                break;
            case SetupModel.GitHubState.SignedOut:
                s.Children.Add(G.Text("Sign in to GitHub so your repos can be listed.", 12.5, G.Ink2, wrap: true));
                s.Children.Add(G.Key("Sign in to GitHub", setup.SignInToGitHub, G.KeyKind.Compact));
                if (setup.GhNote is { } n) s.Children.Add(G.Text(n, 12, G.Amber, wrap: true));
                s.Children.Add(Typed());
                break;
            case SetupModel.GitHubState.SigningIn:
                if (setup.GhCode is { } code)
                {
                    s.Children.Add(G.Text("Enter this code on GitHub", 12, G.Ink2));
                    s.Children.Add(G.Text(code, 26, G.Sage, semibold: true, mono: true));
                    s.Children.Add(G.Text("Your browser opens GitHub. Waiting for you to finish there.", 11.5, G.Ink3, wrap: true));
                }
                else s.Children.Add(Spin("Starting GitHub sign-in…"));
                s.Children.Add(G.Key("Cancel", setup.StopGitHubSignIn, G.KeyKind.Quiet));
                break;
            default:
                s.Children.Add(Parts.Segmented([("list", "Your repos"), ("new", "New repo")], choice.Creating ? "new" : "list", id => { choice.Creating = id == "new"; setup.Notify(); }));
                s.Children.Add(choice.Creating ? NewRepo() : Picker());
                break;
        }
        return G.Raised(s, 14, pad: new Thickness(16), shadow: false);
    }

    private static FrameworkElement Spin(string text) =>
        new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { new ProgressRing { Width = 14, Height = 14, IsActive = true }, G.Text(text, 12.5, G.Ink2) } };

    private FrameworkElement Typed() =>
        G.Well(Parts.Field(choice.Repo, "owner/name", v => { choice.Repo = v; edited(); }, mono: true, size: 13, fg: G.Sage), 8, new Thickness(11, 9, 11, 9));

    private FrameworkElement Picker()
    {
        var s = new StackPanel { Spacing = 8 };
        var query = "";
        s.Children.Add(G.Well(Parts.Field("", "Search your repos", v => { query = v; Fill(query); }, size: 13), 8, new Thickness(11, 8, 11, 8)));
        _list = new StackPanel { Spacing = 2 };
        Fill(query);
        s.Children.Add(new ScrollViewer { Content = _list, MaxHeight = 140, VerticalScrollBarVisibility = ScrollBarVisibility.Auto });
        var or = G.Text("Or type one that isn't listed:", 11.5, G.Ink3);
        or.Margin = new Thickness(0, 6, 0, 0);
        s.Children.Add(or);
        s.Children.Add(Typed());
        return s;
    }

    private void Fill(string query)
    {
        if (_list is null) return;
        _list.Children.Clear();
        if (setup.GhLoading) { _list.Children.Add(G.Text("Loading your repos…", 12.5, G.Ink2)); return; }
        var shown = GitHubCli.Filter(setup.GhRepos, query);
        foreach (var r in shown)
        {
            var picked = string.Equals(choice.Repo.Trim(), r.NameWithOwner, StringComparison.OrdinalIgnoreCase);
            var icon = G.Icon(picked ? "" : r.IsPrivate ? "" : "", 13, picked ? G.Sage : G.Ink3);
            icon.Width = 16;
            var name = G.Text(r.NameWithOwner, 13, picked ? G.Sage : G.Ink, mono: true);
            name.TextTrimming = TextTrimming.CharacterEllipsis;
            var text = Parts.VStack(1, name);
            if (r.Description is { } d)
            {
                var dt = G.Text(d, 11.5, G.Ink3);
                dt.TextTrimming = TextTrimming.CharacterEllipsis;
                text.Children.Add(dt);
            }
            text.Margin = new Thickness(10, 0, 0, 0);
            var pick = r;
            _list.Children.Add(G.Bare(new Border { Padding = new Thickness(8, 6, 8, 6), Child = Parts.Cols("auto *", icon, text) }, () => { choice.Repo = pick.NameWithOwner; setup.Notify(); }, 8));
        }
        if (shown.Count == 0)
        {
            var note = setup.GhNote ?? (query.Trim().Length == 0 ? null : "No repo matches.");
            if (note is not null) _list.Children.Add(G.Text(note, 12.5, G.Ink2, wrap: true));
        }
    }

    private FrameworkElement NewRepo()
    {
        var s = new StackPanel { Spacing = 10 };
        FrameworkElement owner = setup.GhOwners.Count > 0
            ? Parts.Picker(setup.GhOwners.Select(o => (o, o)).ToList(), choice.OwnerOr(setup.GhOwners), o => { choice.Owner = o; Note(); edited(); }, 150)
            : G.Well(Parts.Field(choice.Owner ?? "", "owner", v => { choice.Owner = v.Trim(); Note(); edited(); }, mono: true, size: 13), 8, new Thickness(11, 8, 11, 8));
        var name = G.Well(Parts.Field(choice.Name, "my-game", v => { choice.Name = v; Note(); edited(); }, mono: true, size: 13, fg: G.Sage), 8, new Thickness(11, 8, 11, 8));
        var row = Parts.Cols("auto 16 *", owner, G.Text("/", 15, G.Ink3), name);
        ((FrameworkElement)row.Children[1]).VerticalAlignment = VerticalAlignment.Center;
        s.Children.Add(row);
        s.Children.Add(G.Well(Parts.Field(choice.Description, "Description (optional)", v => choice.Description = v, size: 13), 8, new Thickness(11, 8, 11, 8)));
        var priv = new ToggleSwitch { IsOn = !choice.Public, OnContent = "Private: only people you invite can see it", OffContent = "Public: anyone can see it", FontSize = 12.5 };
        priv.Toggled += (_, _) => choice.Public = !priv.IsOn;
        s.Children.Add(priv);
        _note = G.Text("", 12, G.Ink3, wrap: true);
        s.Children.Add(_note);
        Note();
        return s;
    }

    private void Note()
    {
        if (_note is null) return;
        if (choice.Taken(setup.GhOwners, setup.GhRepos))
        {
            _note.Text = $"You have {choice.Full(setup.GhOwners)} already. Pick it under Your repos.";
            _note.Foreground = G.Amber;
        }
        else
        {
            _note.Text = choice.Name.Length == 0
                ? "GlassGames makes the repo and starts the game in it."
                : $"GlassGames makes {choice.Full(setup.GhOwners)} on GitHub and starts the game in ~\\GlassGames\\{GameName.Folder(choice.Name)}.";
            _note.Foreground = G.Ink3;
        }
    }
}
