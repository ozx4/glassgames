using GlassGames.Engine;
using GlassGames.Setup;
using GlassGames.ViewModels;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace GlassGames.App;

/// <summary>The setup window: one step at a time, Back and the step's key along the foot (the Mac's Steps.swift).</summary>
internal sealed class SetupView
{
    private readonly SetupModel _m;
    private Button? _continue;
    private Border? _joinTable;
    private TextBlock? _folder;

    public SetupView(SetupModel m) => _m = m;

    public FrameworkElement Build()
    {
        _continue = null; _joinTable = null; _folder = null;
        var root = new Grid { MaxWidth = 620, HorizontalAlignment = HorizontalAlignment.Stretch, VerticalAlignment = VerticalAlignment.Stretch };
        root.RowDefinitions.Add(new RowDefinition());
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var body = _m.CurrentStep switch
        {
            SetupModel.Step.Welcome => Welcome(),
            SetupModel.Step.Side => SideStep(),
            SetupModel.Step.Game => Game(),
            SetupModel.Step.Invite => Invite(),
            SetupModel.Step.Run => Run(),
            _ => new Grid(),
        };
        root.Children.Add(_m.CurrentStep is SetupModel.Step.Run or SetupModel.Step.Game ? new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto } : body);
        if (_m.Failure is { } f && _m.CurrentStep != SetupModel.Step.Run)
        {
            var w = Parts.Warn(f);
            w.Margin = new Thickness(40, 0, 40, 6);
            Grid.SetRow(w, 1);
            root.Children.Add(w);
        }
        var foot = Footer();
        Grid.SetRow(foot, 2);
        root.Children.Add(foot);
        G.FadeIn(body);
        return root;
    }

    /// <summary>Typed text changed: the keys' state, and the few things that follow what was typed, without a redraw.</summary>
    public void Live()
    {
        if (_continue is not null) _continue.IsEnabled = _m.CanContinue;
        if (_folder is not null)
        {
            var f = _m.LocalFolder;
            _folder.Text = f.Length == 0 ? "~\\GlassGames\\…" : $"~\\GlassGames\\{f}";
            _folder.Foreground = f.Length == 0 ? G.Ink3 : G.Sage;
        }
        if (_joinTable is not null) _joinTable.Child = JoinRows();
        NewRepoNote();
    }

    private FrameworkElement Footer()
    {
        var g = new Grid { Margin = new Thickness(28, 14, 28, 24) };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(170) });
        g.ColumnDefinitions.Add(new ColumnDefinition());
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(170) });
        var step = _m.CurrentStep;
        if (step is not (SetupModel.Step.Welcome or SetupModel.Step.Done))
        {
            var back = G.Key("Back", _m.Back, G.KeyKind.Graphite, _m.Running is null && !_m.Installing);
            back.HorizontalAlignment = HorizontalAlignment.Left;
            g.Children.Add(back);
        }
        else if (step == SetupModel.Step.Welcome && _m.Report?.Complete == true)
        {
            var b = G.Key("Back to Manage", () => { _m.Home = true; _m.Notify(); }, G.KeyKind.Quiet);
            b.HorizontalAlignment = HorizontalAlignment.Left;
            g.Children.Add(b);
        }
        var pips = Parts.Pips(_m.Flow.Count, _m.At);
        Grid.SetColumn(pips, 1);
        g.Children.Add(pips);

        var busy = _m.Installing || _m.Running == "all" || _m.Approving || _m.WaitingForTools;
        var label = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Center };
        if (busy) label.Children.Add(new ProgressRing { Width = 14, Height = 14, IsActive = true, Foreground = G.Engraved, VerticalAlignment = VerticalAlignment.Center });
        label.Children.Add(new TextBlock { Text = _m.Installing ? "Installing…" : busy ? "Setting Up…" : _m.ContinueTitle, VerticalAlignment = VerticalAlignment.Center });
        _continue = G.Key(label, _m.Next, G.KeyKind.Silver, _m.CanContinue);
        _continue.HorizontalAlignment = HorizontalAlignment.Right;
        _continue.MinWidth = 120;
        Grid.SetColumn(_continue, 2);
        g.Children.Add(_continue);
        return g;
    }

    private static FrameworkElement Head(string glyph, string title, string line)
    {
        var s = new StackPanel { Spacing = 16, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 40, 0, 20) };
        var tile = G.MetalTile(glyph);
        tile.HorizontalAlignment = HorizontalAlignment.Center;
        s.Children.Add(tile);
        var t = new StackPanel { Spacing = 7, HorizontalAlignment = HorizontalAlignment.Center };
        var h = G.Text(title, 26, G.Ink, bold: true);
        h.HorizontalAlignment = HorizontalAlignment.Center;
        t.Children.Add(h);
        var l = G.Text(line, 13.5, G.Ink2, wrap: true);
        l.TextAlignment = TextAlignment.Center;
        l.MaxWidth = 460;
        t.Children.Add(l);
        s.Children.Add(t);
        return s;
    }

    // MARK: Welcome

    private FrameworkElement Welcome()
    {
        var s = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 0, 0, 24) };
        var tile = Parts.MarkTile(112);
        tile.HorizontalAlignment = HorizontalAlignment.Center;
        s.Children.Add(tile);
        var w = Parts.Wordmark(46);
        w.Margin = new Thickness(0, 34, 0, 0);
        s.Children.Add(w);
        var a = G.Text("Build. Model. Play.", 16, G.Ink);
        a.FontWeight = FontWeights.Medium;
        a.HorizontalAlignment = HorizontalAlignment.Center;
        a.Margin = new Thickness(0, 14, 0, 0);
        s.Children.Add(a);
        var b = G.Text("Never leave the terminal again.", 13.5, G.Ink2);
        b.HorizontalAlignment = HorizontalAlignment.Center;
        b.Margin = new Thickness(0, 4, 0, 0);
        s.Children.Add(b);
        var c = G.Text("This puts ggd on your PC, then hosts a studio for your team or joins you to one.", 12.5, G.Ink3, wrap: true);
        c.TextAlignment = TextAlignment.Center;
        c.MaxWidth = 380;
        c.Margin = new Thickness(0, 60, 0, 0);
        s.Children.Add(c);
        return s;
    }

    // MARK: Host or join

    private FrameworkElement SideStep()
    {
        var g = new Grid { ColumnSpacing = 16, Margin = new Thickness(44, 0, 44, 0) };
        g.ColumnDefinitions.Add(new ColumnDefinition());
        g.ColumnDefinitions.Add(new ColumnDefinition());
        var host = SideCard(Setup.Side.Host, "", "Host a studio", "This computer runs the shared studio and the game's build for your team.", "Needs Tailscale; sets up its own engine");
        var join = SideCard(Setup.Side.Join, "", "Join a team", "Someone hosts it already and sent you a line to run.", "Needs Tailscale");
        Grid.SetColumn(join, 1);
        g.Children.Add(host);
        g.Children.Add(join);
        return Parts.VStack(0, Head("", "Host or join?", "One computer runs the team's studio. Everyone else joins it over your tailnet."), g);
    }

    private FrameworkElement SideCard(Setup.Side side, string glyph, string title, string text, string needs)
    {
        var chosen = _m.A.Side == side;
        var top = Parts.Cols("auto *  auto", G.MetalTile(glyph, 40), new Border(), G.Icon(chosen ? "" : "", 18, chosen ? G.Br(0xe3e5ec) : G.Ink3));
        var s = new StackPanel { Spacing = 0 };
        s.Children.Add(top);
        s.Children.Add(Pad(G.Text(title, 17, G.Ink, semibold: true), 18, 0));
        s.Children.Add(Pad(G.Text(text, 12.5, G.Ink2, wrap: true), 6, 0));
        var pad = Pad(G.Text(needs, 11.5, G.Ink3, semibold: true), 22, 0);
        s.Children.Add(pad);
        var card = G.Raised(new Border { Padding = new Thickness(18), Height = 226, Child = s }, 16, chosen);
        var b = G.Bare(card, () => _m.Edit(() => { _m.A.Side = side; _m.Notify(); }), 16);
        b.HorizontalAlignment = HorizontalAlignment.Stretch;
        return b;
    }

    private static FrameworkElement Pad(FrameworkElement e, double top, double bottom)
    {
        e.Margin = new Thickness(0, top, 0, bottom);
        return e;
    }

    // MARK: The host's game

    private FrameworkElement Game()
    {
        var choices = new Grid { ColumnSpacing = 14, Margin = new Thickness(44, 0, 44, 0) };
        choices.ColumnDefinitions.Add(new ColumnDefinition());
        choices.ColumnDefinitions.Add(new ColumnDefinition());
        var a = Choice("local", "", "Local game", "A new game on this PC. No GitHub needed.");
        var b = Choice("github", "", "Connect GitHub", "A repo you have, or a new one.");
        Grid.SetColumn(b, 1);
        choices.Children.Add(a);
        choices.Children.Add(b);
        var s = Parts.VStack(0, Head("", "Your game", "Start a local game with a name, or use GitHub: a repo you have, or a new one. The rest sets itself up."), choices);
        if (_m.A.GameKind == "local") s.Children.Add(Wrap(LocalGame()));
        else if (_m.A.GameKind == "github") s.Children.Add(Wrap(GitHubGame()));
        return s;
    }

    private static FrameworkElement Wrap(FrameworkElement e)
    {
        e.Margin = new Thickness(44, 16, 44, 0);
        return e;
    }

    private FrameworkElement Choice(string kind, string glyph, string title, string text)
    {
        var chosen = _m.A.GameKind == kind;
        var texts = Parts.VStack(3, G.Text(title, 15, G.Ink, semibold: true), G.Text(text, 11.5, G.Ink2, wrap: true));
        texts.VerticalAlignment = VerticalAlignment.Center;
        var row = Parts.Cols("auto * auto", G.MetalTile(glyph, 36), texts, G.Icon(chosen ? "" : "", 17, chosen ? G.Br(0xe3e5ec) : G.Ink3));
        ((FrameworkElement)row.Children[1]).Margin = new Thickness(12, 0, 8, 0);
        var b = G.Bare(G.Raised(new Border { Padding = new Thickness(14), Child = row }, 14, chosen), () => _m.ChooseGame(kind), 14);
        b.HorizontalAlignment = HorizontalAlignment.Stretch;
        return b;
    }

    private FrameworkElement LocalGame()
    {
        var name = Parts.Field(_m.A.LocalName ?? "", "my-game", v => _m.Edit(() => _m.A.LocalName = v));
        _folder = G.Text(_m.LocalFolder.Length == 0 ? "~\\GlassGames\\…" : $"~\\GlassGames\\{_m.LocalFolder}", 12, _m.LocalFolder.Length == 0 ? G.Ink3 : G.Sage, mono: true);
        _folder.TextTrimming = TextTrimming.CharacterEllipsis;
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        row.Children.Add(G.Icon("", 13, G.Ink3));
        row.Children.Add(_folder);
        return G.Raised(new StackPanel { Spacing = 10, Children = { G.Well(name, 8, new Thickness(11, 9, 11, 9)), row } }, 14, pad: new Thickness(16));
    }

    // The GitHub picker (the Mac's GitHubGame, RepoPicker and NewRepoForm): gh missing, gh signed out, then the person's repos or a new one.

    private StackPanel? _repoList;
    private TextBlock? _newRepoNote;

    private FrameworkElement GitHubGame()
    {
        _repoList = null; _newRepoNote = null;
        var s = new StackPanel { Spacing = 12 };
        switch (_m.Gh)
        {
            case SetupModel.GitHubState.Unknown:
                s.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { new ProgressRing { Width = 14, Height = 14, IsActive = true }, G.Text("Looking at GitHub…", 12.5, G.Ink2) } });
                break;
            case SetupModel.GitHubState.Missing:
                // The GitHub CLI comes with GlassGames (the installer puts it beside ggd), so there is nothing to go and get: if it is
                // gone, the install is damaged, and running the installer again puts it back.
                s.Children.Add(G.Text("GitHub's command line tool should have come with GlassGames, but it isn't here. Run the GlassGames installer again to put it back.", 12.5, G.Ink2, wrap: true));
                s.Children.Add(G.Key("Check again", () => _ = _m.CheckGitHubAsync(), G.KeyKind.Compact));
                s.Children.Add(TypedRepo());
                break;
            case SetupModel.GitHubState.SignedOut:
                s.Children.Add(G.Text("Sign in to GitHub so your repos can be listed.", 12.5, G.Ink2, wrap: true));
                s.Children.Add(G.Key("Sign in to GitHub", _m.SignInToGitHub, G.KeyKind.Compact));
                if (_m.GhNote is { } n) s.Children.Add(G.Text(n, 12, G.Amber, wrap: true));
                s.Children.Add(TypedRepo());
                break;
            case SetupModel.GitHubState.SigningIn:
                if (_m.GhCode is { } code)
                {
                    s.Children.Add(G.Text("Enter this code on GitHub", 12, G.Ink2));
                    s.Children.Add(G.Text(code, 26, G.Sage, semibold: true, mono: true));
                    s.Children.Add(G.Text("Your browser opens GitHub. Waiting for you to finish there.", 11.5, G.Ink3, wrap: true));
                }
                else s.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { new ProgressRing { Width = 14, Height = 14, IsActive = true }, G.Text("Starting GitHub sign-in…", 12.5, G.Ink2) } });
                s.Children.Add(G.Key("Cancel", _m.StopGitHubSignIn, G.KeyKind.Quiet));
                break;
            default:
                s.Children.Add(Parts.Segmented([("list", "Your repos"), ("new", "New repo")], _m.CreatingRepo ? "new" : "list", id => _m.UseNewRepo(id == "new")));
                s.Children.Add(_m.CreatingRepo ? NewRepoForm() : RepoPicker());
                break;
        }
        return G.Raised(s, 14, pad: new Thickness(16));
    }

    /// <summary>When the list can't be had, a repo can still be typed.</summary>
    private FrameworkElement TypedRepo() =>
        G.Well(Parts.Field(_m.A.Github, "owner/name", v => _m.Edit(() => _m.A.Github = v), mono: true, size: 13, fg: G.Sage), 8, new Thickness(11, 9, 11, 9));

    private FrameworkElement RepoPicker()
    {
        var s = new StackPanel { Spacing = 8 };
        s.Children.Add(G.Well(Parts.Field(_m.RepoQuery, "Search your repos", v => { _m.RepoQuery = v; FillRepos(); }, size: 13), 8, new Thickness(11, 8, 11, 8)));
        _repoList = new StackPanel { Spacing = 2 };
        FillRepos();
        s.Children.Add(new ScrollViewer { Content = _repoList, MaxHeight = 140, VerticalScrollBarVisibility = ScrollBarVisibility.Auto });
        s.Children.Add(G.Text("Or type one that isn't listed:", 11.5, G.Ink3));
        s.Children.Add(TypedRepo());
        return s;
    }

    private void FillRepos()
    {
        if (_repoList is null) return;
        _repoList.Children.Clear();
        if (_m.GhLoading) { _repoList.Children.Add(G.Text("Loading your repos…", 12.5, G.Ink2)); return; }
        var shown = _m.ShownRepos;
        foreach (var r in shown)
        {
            var picked = string.Equals(_m.A.Github.Trim(), r.NameWithOwner, StringComparison.OrdinalIgnoreCase);
            var icon = G.Icon(picked ? "\uE73E" : r.IsPrivate ? "\uE72E" : "\uEA3A", 13, picked ? G.Sage : G.Ink3);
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
            var row = Parts.Cols("auto *", icon, text);
            text.Margin = new Thickness(10, 0, 0, 0);
            var pick = r;
            var b = G.Bare(new Border { Padding = new Thickness(8, 6, 8, 6), Child = row }, () => _m.PickRepo(pick), 8);
            _repoList.Children.Add(b);
        }
        if (shown.Count == 0)
        {
            var q = _m.RepoQuery.Trim();
            var note = _m.GhNote ?? (q.Length == 0 ? null : "No repo matches.");
            if (note is not null) _repoList.Children.Add(G.Text(note, 12.5, G.Ink2, wrap: true));
        }
    }

    /// <summary>A repo setup makes on GitHub: its owner (the person, or one of their organizations), its name, and who can see it.</summary>
    private FrameworkElement NewRepoForm()
    {
        var s = new StackPanel { Spacing = 10 };
        FrameworkElement owner = _m.GhOwners.Count > 0
            ? Parts.Picker(_m.GhOwners.Select(o => (o, o)).ToList(), _m.NewRepoOwner, o => _m.Edit(() => _m.A.NewRepoOwner = o), 150)
            : G.Well(Parts.Field(_m.A.NewRepoOwner ?? "", "owner", v => _m.Edit(() => _m.A.NewRepoOwner = v.Trim()), mono: true, size: 13), 8, new Thickness(11, 8, 11, 8));
        var name = G.Well(Parts.Field(_m.A.NewRepoName ?? "", "my-game", v => _m.Edit(() => _m.A.NewRepoName = v), mono: true, size: 13, fg: G.Sage), 8, new Thickness(11, 8, 11, 8));
        s.Children.Add(Parts.Cols("auto 16 *", owner, G.Text("/", 15, G.Ink3), name));
        ((FrameworkElement)((Grid)s.Children[0]).Children[1]).VerticalAlignment = VerticalAlignment.Center;
        var priv = new ToggleSwitch { IsOn = _m.A.NewRepoPublic != true, OnContent = "Private: only people you invite can see it", OffContent = "Public: anyone can see it", FontSize = 12.5 };
        priv.Toggled += (_, _) => _m.Edit(() => _m.A.NewRepoPublic = !priv.IsOn);
        s.Children.Add(priv);
        _newRepoNote = G.Text("", 12, G.Ink3, wrap: true);
        s.Children.Add(_newRepoNote);
        NewRepoNote();
        return s;
    }

    private void NewRepoNote()
    {
        if (_newRepoNote is null) return;
        var name = _m.A.NewRepoName ?? "";
        if (_m.NewRepoTaken)
        {
            _newRepoNote.Text = $"You have {_m.NewRepoFull} already. Pick it under Your repos.";
            _newRepoNote.Foreground = G.Amber;
        }
        else
        {
            _newRepoNote.Text = name.Length == 0
                ? "GlassGames makes the repo and starts the game in it."
                : $"GlassGames makes {_m.NewRepoFull} on GitHub and starts the game in ~\\GlassGames\\{GameName.Folder(name)}.";
            _newRepoNote.Foreground = G.Ink3;
        }
    }

    // MARK: The joiner's answers

    private FrameworkElement Invite()
    {
        var code = Parts.Field(_m.A.JoinLine, "XXXX-XXXX-XXXX-XXXX", v => { _m.Edit(() => _m.A.JoinLine = v); _ = _m.LookUpCodeAsync(); }, mono: true, size: 20, fg: G.Sage);
        code.TextAlignment = TextAlignment.Center;
        code.HorizontalAlignment = HorizontalAlignment.Stretch;
        _joinTable = new Border { Child = JoinRows() };
        var s = new StackPanel { Spacing = 14, Margin = new Thickness(44, 0, 44, 0) };
        s.Children.Add(G.Well(code, 10, new Thickness(12, 14, 12, 14)));
        s.Children.Add(_joinTable);
        var note = G.Text("Your host approves you before you're in. The code works once.", 11.5, G.Ink3);
        note.HorizontalAlignment = HorizontalAlignment.Center;
        s.Children.Add(note);
        // A code saved from an earlier launch, not yet opened here.
        _ = _m.LookUpCodeAsync();
        return Parts.VStack(0, Head("", "Your invite", "Type the invite code your host sent you. It's all you need."), s);
    }

    private FrameworkElement JoinRows()
    {
        var rows = new StackPanel();
        bool clone;
        if (_m.Code is not null || _m.Join is null)
        {
            // What the code says, once ggd has opened it.
            var p = _m.Peek;
            var waiting = _m.Code is null ? "the code your host sent" : _m.Peeking ? "looking up the code…" : _m.PeekError ?? "looking up the code…";
            rows.Children.Add(Row("Studio", p is null ? null : p.Game is { } g ? $"{g} at {p.Studio}" : p.Studio, p is not null, waiting));
            rows.Children.Add(G.Divider(0.05));
            var game = p is null ? null : p.FromStudio is { } fs ? $"{fs}, shared through the studio" : p.NewWorkspace ? "a new local workspace in ~\\GlassGames" : p.Repo;
            rows.Children.Add(Row("Game", game, p is not null, "comes with the code"));
            rows.Children.Add(G.Divider(0.05));
            rows.Children.Add(Row("Joins as", p is null ? null : $"{p.Role}, once your host approves you", p is not null, "comes with the code"));
            if (p?.Share == true)
            {
                rows.Children.Add(G.Divider(0.05));
                rows.Children.Add(Row("Tailscale", "accept the studio's share when it opens", true, ""));
            }
            clone = p?.IsGitHub == true;
        }
        else
        {
            // The older line a host sent (an older ggd): read for its flags, never run.
            var j = _m.Join!;
            rows.Children.Add(Row("Studio", j.Host, true, "the studio's machine name (--join)"));
            rows.Children.Add(G.Divider(0.05));
            var game = j.FromStudio is { } fs ? $"{fs}, shared through the studio" : j.NewWorkspace ? "a new local workspace in ~\\GlassGames" : j.Repo is { Length: > 0 } r ? r : null;
            rows.Children.Add(Row("Game", game, j.FromStudio is not null || j.NewWorkspace || j.RepoOK, "the game's repo (--repo owner/name): ask your host"));
            rows.Children.Add(G.Divider(0.05));
            rows.Children.Add(Row("Invite", j.Invite.Length > 0 ? "Tailscale invite link" : null, j is { InviteOK: true, Invite.Length: > 0 },
                !j.InviteOK ? "that isn't a Tailscale invite link" : "none: your host may share the machine by email instead", optional: j.InviteOK));
            clone = !j.NewWorkspace && j.FromStudio is null;
        }
        if (clone)
        {
            rows.Children.Add(G.Divider(0.05));
            var path = G.Text(_m.A.CloneDir, 12, G.Sage, mono: true);
            path.TextTrimming = TextTrimming.CharacterEllipsis;
            path.VerticalAlignment = VerticalAlignment.Center;
            var choose = G.Key("Choose…", async () =>
            {
                if (_m.ChooseFolder is { } pick && await pick("Choose where the game's repo is cloned.", _m.A.CloneDir) is { } p) _m.Edit(() => { _m.A.CloneDir = p; _m.Notify(); });
            }, G.KeyKind.Compact);
            var label = G.Text("Clone into", 12.5, G.Ink2, semibold: true);
            label.VerticalAlignment = VerticalAlignment.Center;
            var row = Parts.Cols("32 76 * auto", G.Icon("", 14, G.Ink3), label, path, choose);
            row.Margin = new Thickness(14, 10, 14, 10);
            rows.Children.Add(row);
        }
        return G.Raised(rows, 14);
    }

    private static FrameworkElement Row(string label, string? value, bool ok, string missing, bool optional = false)
    {
        var l = G.Text(label, 12.5, G.Ink2, semibold: true);
        l.VerticalAlignment = VerticalAlignment.Center;
        var v = value is null ? G.Text(missing, 12, G.Ink3) : G.Text(value, 12, G.Sage, mono: true);
        v.TextTrimming = TextTrimming.CharacterEllipsis;
        v.VerticalAlignment = VerticalAlignment.Center;
        var g = Parts.Cols("20 76 *", Parts.StatusMark(ok ? "done" : optional ? "skipped" : "needed"), l, v);
        ((FrameworkElement)g.Children[0]).Margin = new Thickness(0, 0, 12, 0);
        g.ColumnDefinitions[0].Width = new GridLength(32);
        g.Margin = new Thickness(14, 10, 14, 10);
        return g;
    }

    // MARK: Setting up

    private FrameworkElement Run()
    {
        var complete = _m.Report?.Complete == true;
        var busy = _m.Installing || _m.Running is not null || _m.Approving || _m.WaitingForTools;
        var s = new StackPanel();
        s.Children.Add(Head("", complete ? "All set" : _m.Failure is not null ? "Setup stopped" : "Setting up",
            complete ? "Your studio is ready." : "GlassGames sets everything up by itself. Anything that needs you shows up here."));

        var phase = G.Text(_m.Phase, 14, G.Ink);
        phase.FontWeight = FontWeights.Medium;
        phase.VerticalAlignment = VerticalAlignment.Center;
        var top = Parts.Cols("auto *", Parts.StatusMark(complete ? "done" : _m.Failure is not null ? "needed" : "blocked", busy), phase);
        phase.Margin = new Thickness(10, 0, 0, 0);
        var bar = new ProgressBar { Minimum = 0, Maximum = 1, Value = _m.Progress, Foreground = G.Sage, Margin = new Thickness(0, 12, 0, 0) };
        var card = G.Raised(new StackPanel { Children = { top, bar } }, 14, pad: new Thickness(18));
        card.Margin = new Thickness(44, 0, 44, 0);
        s.Children.Add(card);

        var cards = new StackPanel { Spacing = 12, Margin = new Thickness(44, 14, 44, 0) };
        if (_m.ApprovalPending) cards.Children.Add(ApproveCard());
        if (_m.WaitingForTools) cards.Children.Add(ToolsCard());
        if (_m.NeedsWsl) cards.Children.Add(WslCard());
        if (_m.A.Side == Setup.Side.Join && _m.Report?.Steps is { } steps)
            foreach (var st in steps.Where(x => (x.Id is "tailscale" or "host-reachable") && x.Status is "needed" or "blocked")) cards.Children.Add(JoinCard(st));
        // What stopped setup, in the words of the step holding it (never the log's last line). A joiner's own part
        // (Tailscale, the invite) has its card above, with the key; no second card for it.
        var stop = SetupStop.Of(_m.Report);
        var ownCard = _m.A.Side == Setup.Side.Join && stop?.StepId is "tailscale" or "host-reachable";
        if (_m.Failure is not null || (_m.Stuck && stop is not null && !ownCard && !_m.ApprovalPending && !_m.WaitingForTools && !_m.NeedsWsl))
            cards.Children.Add(FailureCard(SetupStop.CardText(_m.Report, _m.Failure) ?? "Setup stopped", stop));
        s.Children.Add(cards);

        var detailsLabel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, Children = { G.Icon(_m.ShowLog ? "" : "", 10, G.Ink2), G.Text("Details", 12.5, G.Ink2) } };
        var details = G.Key(detailsLabel, () => { _m.ShowLog = !_m.ShowLog; _m.Notify(); }, G.KeyKind.Quiet);
        var foot = new Grid { Margin = new Thickness(48, 12, 48, 0) };
        foot.Children.Add(details);
        details.HorizontalAlignment = HorizontalAlignment.Left;
        if (!complete)
        {
            var sw = new ToggleSwitch { IsOn = _m.OpenWhenInstalledShown, OnContent = "", OffContent = "", MinWidth = 0 };
            sw.Toggled += (_, _) => _m.OpenWhenInstalled = sw.IsOn;
            var lab = G.Text("Open when installed", 12, G.Ink2);
            lab.VerticalAlignment = VerticalAlignment.Center;
            var right = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, HorizontalAlignment = HorizontalAlignment.Right, Children = { lab, sw } };
            ToolTipService.SetToolTip(right, "When setup finishes, the workspace opens: in Windows Terminal or PowerShell.");
            foot.Children.Add(right);
        }
        s.Children.Add(foot);
        if (_m.ShowLog) s.Children.Add(RunDetails());
        return s;
    }

    private FrameworkElement ApproveCard()
    {
        var texts = Parts.VStack(3, G.Text("Approve the studio in your browser", 13, G.Ink, semibold: true),
            G.Text("Tailscale opened in your browser. Approve the studio there, and setup carries on by itself.", 12, G.Ink2, wrap: true));
        texts.VerticalAlignment = VerticalAlignment.Center;
        var k = G.Key("Open Again", _m.OpenSignInAgain, G.KeyKind.Compact);
        var row = Parts.Cols("auto * auto", G.MetalTile("", 36), texts, k);
        texts.Margin = new Thickness(14, 0, 14, 0);
        return G.Raised(row, 14, pad: new Thickness(16));
    }

    /// <summary>A host's PC has no WSL (the Linux part Windows hosts use): the one place GlassGames needs admin rights, asked for once.</summary>
    private FrameworkElement WslCard()
    {
        var texts = Parts.VStack(3, G.Text("Allow GlassGames to install WSL", 13, G.Ink, semibold: true),
            G.Text("Hosting runs the studio in a small Linux machine, and Windows needs WSL for that. It is Microsoft's own and free. Windows asks once for permission; nothing else here needs it, and people who join your studio never do.", 12, G.Ink2, wrap: true));
        texts.VerticalAlignment = VerticalAlignment.Center;
        texts.Margin = new Thickness(14, 0, 14, 0);
        var k = G.Key("Allow", () => _ = _m.AllowWslAsync(), G.KeyKind.Compact);
        return G.Raised(Parts.Cols("auto * auto", G.MetalTile("\uEA18", 36), texts, k), 14, pad: new Thickness(16));
    }

    private FrameworkElement ToolsCard()
    {
        var s = new StackPanel { Spacing = 6, Margin = new Thickness(0, 12, 0, 12) };
        var head = G.Text("Install what's missing", 13, G.Ink, semibold: true);
        head.Margin = new Thickness(14, 0, 14, 0);
        s.Children.Add(head);
        var sub = G.Text("Setup carries on by itself once it's installed.", 12, G.Ink2);
        sub.Margin = new Thickness(14, 0, 14, 0);
        s.Children.Add(sub);
        foreach (var t in _m.MissingTools) s.Children.Add(ToolRow(t));
        if (_m.ToolNote is { Length: > 0 } note)
        {
            var n = G.Text(note, 11.5, G.Ink3, wrap: true);
            n.Margin = new Thickness(14, 0, 14, 0);
            s.Children.Add(n);
        }
        return G.Raised(s, 14);
    }

    private FrameworkElement ToolRow(Tool t)
    {
        var name = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, Children = { G.Text(t.Name, 13, G.Ink, semibold: true), G.Capsule(t.NeedText, G.Ink3, null, G.Br(0xffffff, 0.1), 10.5) } };
        var texts = Parts.VStack(1, name, G.Text(t.Does, 11.5, G.Ink3));
        texts.VerticalAlignment = VerticalAlignment.Center;
        texts.Margin = new Thickness(12, 0, 0, 0);
        // Tailscale is installed by ggd, from the person's press: the vendor's signed installer and Windows' one prompt (UAC).
        FrameworkElement key = t.Id == "tailscale" && !t.Found ? G.Key(_m.InstallingTool ? "Installing…" : "Install", () => _ = _m.InstallToolAsync("tailscale"), G.KeyKind.Compact)
            : t.Get is { } url ? G.Key("Get", () => Opener.Url(url), G.KeyKind.Compact) : new Border();
        var g = Parts.Cols("auto * auto", Parts.StatusMark(t.Found ? "done" : t.Need == Tool.Needs.Optional ? "skipped" : "needed"), texts, key);
        g.Margin = new Thickness(14, 7, 14, 7);
        return g;
    }

    private FrameworkElement JoinCard(SetupStep step)
    {
        var ts = step.Id == "tailscale";
        var texts = Parts.VStack(3, G.Text(ts ? "Sign in to Tailscale" : "Accept the studio's invite", 13, G.Ink, semibold: true),
            G.Text(ts ? "Open Tailscale and sign in, then try again." : "Open the invite, accept it in your browser, then try again.", 12, G.Ink2, wrap: true));
        texts.Margin = new Thickness(14, 0, 14, 0);
        texts.VerticalAlignment = VerticalAlignment.Center;
        FrameworkElement key = new Border();
        if (ts) key = G.Key("Open Tailscale", () => Opener.Url("https://tailscale.com/download/windows"), G.KeyKind.Compact);
        else if (_m.InviteLink is { } invite) key = G.Key("Open Invite", () => Opener.Url(invite), G.KeyKind.Compact);
        return G.Raised(Parts.Cols("auto * auto", G.MetalTile(ts ? "" : "", 36), texts, key), 14, pad: new Thickness(16));
    }

    private static FrameworkElement FailureCard(string text, SetupStop? stop)
    {
        var t = G.Text(text, 12.5, G.Ink, wrap: true);
        t.FontWeight = FontWeights.Medium;
        t.IsTextSelectionEnabled = true;
        var s = Parts.VStack(4, t);
        if (stop is not null)
        {
            s.Children.Add(G.Text($"Step: {stop.Title}", 11.5, G.Ink2, wrap: true));
            if (stop.Command is { } cmd) { var c = G.Text(cmd, 11, G.Ink3, wrap: true, mono: true); c.IsTextSelectionEnabled = true; s.Children.Add(c); }
            if (stop.Button is { } b) s.Children.Add(G.Text($"This one needs you: use the \u201C{b}\u201D key.", 11.5, G.Sage, wrap: true));
        }
        s.Children.Add(G.Text("Try Again runs setup from where it stopped. Details has the whole log.", 11.5, G.Ink3, wrap: true));
        s.Margin = new Thickness(12, 0, 0, 0);
        var icon = G.Icon("", 15, G.Amber);
        icon.VerticalAlignment = VerticalAlignment.Top;
        return G.Raised(Parts.Cols("auto *", icon, s), 14, pad: new Thickness(16));
    }

    private FrameworkElement RunDetails()
    {
        var s = new StackPanel { Spacing = 8, Margin = new Thickness(44, 6, 44, 0) };
        if (_m.Report is { } r)
        {
            var list = new StackPanel { Margin = new Thickness(0, 4, 0, 4) };
            for (var i = 0; i < r.Steps.Count; i++)
            {
                if (i > 0) { var d = G.Divider(0.05); d.Margin = new Thickness(46, 0, 0, 0); list.Children.Add(d); }
                list.Children.Add(StepRow(r.Steps[i]));
            }
            s.Children.Add(G.Raised(new ScrollViewer { Content = list, Height = 150, VerticalScrollBarVisibility = ScrollBarVisibility.Auto }, 14, shadow: false));
        }
        var log = new StackPanel { Spacing = 1, Margin = new Thickness(10) };
        foreach (var l in _m.Log.TakeLast(120))
            log.Children.Add(G.Text(l.Length == 0 ? " " : l, 11, l.StartsWith("$ ") ? G.Sage : l.StartsWith("== ") ? G.Ink : G.Ink2, mono: true));
        var sv = new ScrollViewer { Content = log, Height = 90, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        sv.Loaded += (_, _) => sv.ChangeView(null, sv.ScrollableHeight, null, true);
        s.Children.Add(G.Well(sv, 10));
        return s;
    }

    private FrameworkElement StepRow(SetupStep step)
    {
        var title = G.Text(step.Title, 13, step.Status == "skipped" ? G.Ink3 : G.Ink);
        title.FontWeight = FontWeights.Medium;
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, Children = { title } };
        if (step.Outward && step.Status is not ("done" or "skipped")) head.Children.Add(G.Icon("", 11, G.Ink3));
        var detail = G.Text(step.Detail, 11.5, G.Ink3, wrap: true);
        detail.MaxLines = 2;
        var texts = Parts.VStack(2, head, detail);
        texts.Margin = new Thickness(12, 0, 8, 0);
        FrameworkElement key = new Border();
        if (step.Status is "needed" or "blocked") key = StepKey(step) ?? key;
        var g = Parts.Cols("auto * auto", Parts.StatusMark(step.Status, _m.Current == step.Id), texts, key);
        g.Margin = new Thickness(14, 9, 14, 9);
        return g;
    }

    /// <summary>The step's own keys: the ones that reach outside this PC, or record what the person did by hand.</summary>
    private FrameworkElement? StepKey(SetupStep step)
    {
        var idle = _m.Running is null;
        switch (_m.A.Side, step.Id)
        {
            case (_, "agent"):
                var b = G.Key("Add…", () => { }, G.KeyKind.Compact, idle);
                var menu = new MenuFlyout();
                var add = new MenuFlyoutItem { Text = "Add to Claude Code" };
                add.Click += (_, _) => _ = _m.PerformAsync("agent", ["--add-claude-mcp"]);
                var skip = new MenuFlyoutItem { Text = "Skip: the Plugin Is Installed" };
                skip.Click += (_, _) => _ = _m.PerformAsync("agent", ["--no-agent"]);
                menu.Items.Add(add);
                menu.Items.Add(skip);
                b.Flyout = menu;
                return b;
            case (Setup.Side.Join, "tailscale"):
                return G.Key("Open Tailscale", () => Opener.Url("https://tailscale.com/download/windows"), G.KeyKind.Compact, idle);
            case (Setup.Side.Join, "host-reachable") when _m.InviteLink is { } invite:
                return G.Key("Accept Invite", () => Opener.Url(invite), G.KeyKind.Compact, idle);
            default: return null;
        }
    }
}
