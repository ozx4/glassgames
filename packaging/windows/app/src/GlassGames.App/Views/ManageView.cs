using GlassGames;
using GlassGames.Licensing;
using GlassGames.Manage;
using GlassGames.Setup;
using GlassGames.ViewModels;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace GlassGames.App;

/// <summary>
/// The app's home: the Manage studio window (the Mac's Manage.swift). A host has every section; someone who joined a studio has
/// the two that apply to them, Studio and Settings, under "Your studio".
/// </summary>
internal sealed class ManageView(ManageModel mm, SetupModel setup, UpgradeModel um, EngineFoot foot, GlassGames.Updates.UpdateModel updates)
{
    private CancellationTokenSource? _poll;
    private readonly GamesView _games = new(mm, setup);

    private bool Joined => setup.A.Side == Setup.Side.Join;
    private IReadOnlyList<Section> Sections => Joined ? ViewModels.Sections.Joined : ViewModels.Sections.Host;
    private Section Current => Sections.Contains(mm.Section) ? mm.Section : Section.Studio;

    /// <summary>The first look at each section the person is shown, and the requests polled while they are on screen.</summary>
    public void Enter()
    {
        if (!Joined) _ = mm.RefreshAsync(Section.Requests);
        Reading();
    }

    public void Select(Section s)
    {
        mm.Section = s;
        Reading();
        mm.Notify();
    }

    private void Reading()
    {
        _poll?.Cancel();
        _poll = null;
        var s = Current;
        if (s == Section.Requests)
        {
            _poll = new CancellationTokenSource();
            _ = mm.PollRequestsAsync(_poll.Token);
        }
        else if (s == Section.Engine) _ = um.RefreshEngineAsync();
        else if (!(Joined && s == Section.Studio)) _ = mm.RefreshAsync(s);
    }

    public FrameworkElement Build(XamlRoot root)
    {
        var g = new Grid();
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(216) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1) });
        g.ColumnDefinitions.Add(new ColumnDefinition());
        var side = Sidebar();
        // The pitch and the badge's status draw past the sidebar's edge, over the content (the Mac's zIndex(1)).
        Canvas.SetZIndex(side, 2);
        g.Children.Add(side);
        var line = new Border { Background = G.Br(0xffffff, 0.06) };
        Grid.SetColumn(line, 1);
        g.Children.Add(line);

        var col = new Grid { Margin = new Thickness(0, 32, 0, 0) };
        col.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        col.RowDefinitions.Add(new RowDefinition());
        var top = new StackPanel();
        if (UpdateBanner(root) is { } banner) top.Children.Add(banner);
        col.Children.Add(top);
        var section = Current switch
        {
            Section.Games => Pane(Section.Games, "What you're working on. Open a game in the studio, or set how it opens.", Scroll(_games.Content(), bar: true), fill: true),
            Section.Engine => EnginePane(root),
            Section.Invites => Invites(),
            Section.Requests => Requests(),
            Section.People => People(root),
            Section.Studio => Studio(root),
            _ => SettingsPane(),
        };
        Grid.SetRow(section, 1);
        col.Children.Add(section);
        if (updates.State == GlassGames.Updates.UpdateState.Available && updates.NotesOpen)
        {
            var notes = NotesCard();
            Grid.SetRowSpan(notes, 2);
            col.Children.Add(notes);
        }
        // Game Settings and Add a game: inset panels over the Games tab.
        if (Current == Section.Games && _games.Panel() is { } panel)
        {
            Grid.SetRowSpan(panel, 2);
            col.Children.Add(panel);
        }
        Grid.SetColumn(col, 2);
        g.Children.Add(col);
        return g;
    }

    // MARK: The update banner

    /// <summary>A quiet bar above the section: "GlassGames X is available", What's new, Not now, Update; or what it is doing; or why it didn't.</summary>
    private FrameworkElement? UpdateBanner(XamlRoot root)
    {
        if (updates.State == GlassGames.Updates.UpdateState.Idle) return null;
        FrameworkElement body;
        if (updates.State == GlassGames.Updates.UpdateState.Available)
        {
            var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, VerticalAlignment = VerticalAlignment.Center };
            keys.Children.Add(G.Key("What's new", updates.ToggleNotes, G.KeyKind.Compact));
            keys.Children.Add(G.Key("Not now", updates.NotNow, G.KeyKind.Quiet));
            keys.Children.Add(G.Key("Update", () => _ = updates.UpdateAsync(GlassGames.Updates.UpdateInstaller.CantSelfUpdate(Environment.ProcessPath ?? "", Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData))), G.KeyKind.Silver));
            var row = Parts.Cols("auto * auto", G.Icon("\uE896", 14, G.Ink2), G.Text($"GlassGames {updates.Version} is available", 13, G.Ink, semibold: true), keys);
            ((FrameworkElement)row.Children[0]).Margin = new Thickness(0, 0, 10, 0);
            ((FrameworkElement)row.Children[0]).VerticalAlignment = VerticalAlignment.Center;
            ((FrameworkElement)row.Children[1]).VerticalAlignment = VerticalAlignment.Center;
            body = row;
        }
        else
        {
            var failed = updates.State == GlassGames.Updates.UpdateState.Failed;
            var text = G.Text(updates.Message, 13, failed ? G.Amber : G.Ink2, wrap: true);
            text.VerticalAlignment = VerticalAlignment.Center;
            body = failed ? Parts.Cols("* auto", text, G.Key("Dismiss", updates.Dismiss, G.KeyKind.Quiet)) : Parts.Cols("*", text);
        }
        var bar = G.Raised(body, 12, pad: new Thickness(14, 8, 14, 8));
        bar.Margin = new Thickness(28, 14, 28, 0);
        return bar;
    }

    /// <summary>
    /// The release notes, in a card under the banner (the Mac's NotesCard): the text the release carries and where the rest is. It is
    /// drawn in the window, not in a dialog, so it is part of the picture a snapshot takes as well.
    /// </summary>
    private FrameworkElement NotesCard()
    {
        var s = new StackPanel { Spacing = 10, Width = 340 };
        s.Children.Add(G.Text($"What's new in {updates.Version}", 14, G.Ink, semibold: true));
        var notes = G.Text(updates.Notes.Length == 0 ? "This release has no notes yet." : updates.Notes, 12.5, G.Ink2, wrap: true);
        notes.IsTextSelectionEnabled = true;
        notes.MaxLines = 14;
        notes.TextTrimming = TextTrimming.CharacterEllipsis;
        s.Children.Add(notes);
        var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        if (Uri.TryCreate(updates.NotesUrl, UriKind.Absolute, out var u) && u.Scheme == Uri.UriSchemeHttps && u.Host == "github.com")
            keys.Children.Add(G.Key("Open the release page", () => _ = Windows.System.Launcher.LaunchUriAsync(u), G.KeyKind.Compact));
        keys.Children.Add(G.Key("Close", updates.ToggleNotes, G.KeyKind.Quiet));
        s.Children.Add(keys);
        var card = G.Raised(new Border { Background = G.Page, CornerRadius = new CornerRadius(12), Padding = new Thickness(16), Child = s }, 12);
        card.HorizontalAlignment = HorizontalAlignment.Right;
        card.VerticalAlignment = VerticalAlignment.Top;
        card.Margin = new Thickness(0, 14 + 46 + 8, 28, 0);
        return card;
    }

    // MARK: Sidebar

    private static string Glyph(Section s) => s switch
    {
        Section.Games => "\uE7FC",
        Section.Engine => "\uE7B8",
        Section.Invites => "\uE715",
        Section.Requests => "\uE8FA",
        Section.People => "\uE716",
        Section.Studio => "\uE80F",
        _ => "\uE713",
    };

    private FrameworkElement Sidebar()
    {
        var s = new Grid { Padding = new Thickness(12, 34, 12, 16) };
        s.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        s.RowDefinitions.Add(new RowDefinition());
        s.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var rows = new StackPanel { Spacing = 4 };
        var title = G.Text(Joined ? "YOUR STUDIO" : "MANAGE STUDIO", 10.5, G.Ink3, semibold: true);
        title.CharacterSpacing = 120;
        title.Margin = new Thickness(12, 0, 0, 8);
        rows.Children.Add(title);
        foreach (var sec in Sections)
        {
            var on = Current == sec;
            var icon = G.Icon(Glyph(sec), 13, on ? G.Sage : G.Ink3);
            icon.HorizontalAlignment = HorizontalAlignment.Center;
            var label = G.Text(sec.Title(), 13, on ? G.Ink : G.Ink2, semibold: on);
            label.VerticalAlignment = VerticalAlignment.Center;
            var cells = Parts.Cols("27 * auto", icon, label, new Border());
            if (sec == Section.Requests && mm.Requests.Count > 0)
            {
                var badge = G.Capsule(mm.Requests.Count.ToString(), G.Engraved, G.Amber, null, 10.5);
                Grid.SetColumn(badge, 2);
                cells.Children.RemoveAt(2);
                cells.Children.Add(badge);
            }
            var row = new Border { Height = 32, Padding = new Thickness(12, 0, 12, 0), CornerRadius = new CornerRadius(8), Background = on ? G.Br(0xffffff, 0.07) : G.Clear, Child = cells };
            var s2 = sec;
            rows.Children.Add(G.Bare(row, () => Select(s2), 8));
        }
        s.Children.Add(rows);
        var f = foot.Build();
        Grid.SetRow(f, 2);
        s.Children.Add(f);
        return s;
    }

    // MARK: A section's frame

    private FrameworkElement Pane(Section sec, string line, UIElement content, bool fill = false)
    {
        var g = new Grid { Padding = new Thickness(28, 28, 28, 22) };
        g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        g.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var head = Parts.VStack(3, G.Text(sec.Title(), 20, G.Ink, semibold: true), G.Text(line, 12.5, G.Ink2));
        head.Margin = new Thickness(0, 0, 0, 16);
        g.Children.Add(head);
        Grid.SetRow((FrameworkElement)content, 1);
        ((FrameworkElement)content).VerticalAlignment = VerticalAlignment.Top;
        g.Children.Add(content);
        if (mm.Errors.TryGetValue(sec, out var e))
        {
            var w = Parts.Warn(e);
            w.Margin = new Thickness(0, 10, 0, 0);
            Grid.SetRow(w, 2);
            g.Children.Add(w);
        }
        return g;
    }

    private static ScrollViewer Scroll(UIElement content, bool bar = false)
    {
        // bar: the tab is a wall of cards, so its scroll bar stays drawn (not only on hover) and a card at the foot never looks cut off for good.
        var sv = new ScrollViewer { Content = content, VerticalScrollBarVisibility = bar ? ScrollBarVisibility.Visible : ScrollBarVisibility.Auto, Padding = new Thickness(1, 2, 8, 2) };
        // GG_SCROLL=end (snapshots only): shows the foot of a long tab, to prove everything on it can be reached.
        if (Mode.Snapshot && GgEnv.NonEmpty("GG_SCROLL") == "end")
            sv.Loaded += (_, _) =>
            {
                var t = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(250) };
                t.Tick += (_, _) => { t.Stop(); sv.ChangeView(null, sv.ScrollableHeight, null, true); };
                t.Start();
            };
        return sv;
    }

    private static IReadOnlyList<(string, string)> Roles => [("dev", "Dev"), ("viewer", "Viewer")];

    private static FrameworkElement Spinner() => new ProgressRing { Width = 20, Height = 20, IsActive = true, Margin = new Thickness(0, 40, 0, 0), HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Top };

    // MARK: Invites

    private FrameworkElement Invites()
    {
        var s = new StackPanel { Spacing = 16 };
        var making = mm.Working.Contains("invite");
        var bar = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        bar.Children.Add(Parts.Picker(Roles, mm.InviteRole, r => mm.InviteRole = r));
        bar.Children.Add(G.Key(making ? "Making…" : "New invite", () => _ = mm.MakeInviteAsync(), G.KeyKind.Silver, !making));
        s.Children.Add(bar);
        if (mm.Fresh is { Code: { } code } f) s.Children.Add(FreshInvite(f, code));
        s.Children.Add(G.Text("Open invites", 13, G.Ink, semibold: true));
        if (mm.Invites.Count == 0) s.Children.Add(Parts.Empty("", "No open invites."));
        else
        {
            var list = new StackPanel { Spacing = 8 };
            foreach (var i in mm.Invites) list.Children.Add(InviteRow(i));
            s.Children.Add(list);
        }
        return Pane(Section.Invites, "A code lets one person ask to join. You approve them under Join requests.", Scroll(s), fill: true);
    }

    private FrameworkElement FreshInvite(Invite invite, string code)
    {
        var big = G.Text(code, 26, G.Sage, semibold: true, mono: true);
        big.CharacterSpacing = 40;
        big.IsTextSelectionEnabled = true;
        big.VerticalAlignment = VerticalAlignment.Center;
        var copy = G.CopyKey("Copy code", () => code);
        var s = new StackPanel { Spacing = 12 };
        s.Children.Add(G.Well(Parts.Cols("* auto", big, copy), 10, new Thickness(14)));
        s.Children.Add(G.Text($"{Text.RoleName(invite.Role)} invite, expires {Text.When(invite.Expires, Mode.Now())}. Send them this line:", 12, G.Ink2, wrap: true));
        s.Children.Add(Parts.CommandWell(invite.Line ?? $"ggd join {code}"));
        if (invite.Prompt is { } prompt)
        {
            s.Children.Add(G.Text("Or they paste this into their coding agent:", 12, G.Ink2));
            s.Children.Add(Parts.CommandWell(prompt));
        }
        return G.Raised(s, 14, pad: new Thickness(16), shadow: false);
    }

    private FrameworkElement InviteRow(Invite i)
    {
        var expired = i.Expires < Mode.Now().ToUnixTimeSeconds();
        var role = G.Capsule(Text.RoleName(i.Role), G.Sage, G.Br(0xa9c8bc, 0.12), null, 11.5);
        var status = G.Text(i.Used == true ? "Used" : expired ? "Expired" : $"Expires {Text.When(i.Expires, Mode.Now())}", 12.5, G.Ink2);
        var id = G.Text(i.Id, 12, G.Ink3, mono: true);
        var s = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, VerticalAlignment = VerticalAlignment.Center, Children = { role, status, id } };
        var revoke = G.Key("Revoke", () => _ = mm.RevokeAsync(i), G.KeyKind.Compact, !mm.Working.Contains($"revoke-{i.Id}"));
        var row = Parts.Cols("* auto", s, revoke);
        return G.Raised(new Border { Height = 46, Padding = new Thickness(14, 0, 14, 0), Child = row }, 11, shadow: false);
    }

    // MARK: Join requests

    private FrameworkElement Requests()
    {
        FrameworkElement content;
        if (mm.Requests.Count == 0) content = Parts.Empty("", "Nobody is waiting. Share an invite code to bring someone in.");
        else
        {
            var list = new StackPanel { Spacing = 8 };
            foreach (var r in mm.Requests) list.Children.Add(RequestRow(r));
            content = Scroll(list);
        }
        return Pane(Section.Requests, "People and machines that typed an invite code. Nothing happens until you approve.", content, fill: mm.Requests.Count > 0);
    }

    private FrameworkElement RequestRow(JoinRequest r)
    {
        var busy = mm.Working.Contains($"request-{r.Id}");
        var parts = new List<string> { r.IsMachine ? "Machine" : "Person" };
        if (r.IsMachine) { if (r.Tags is { Count: > 0 } t) parts.Add(string.Join(", ", t)); }
        else if (r.Machine is { } m) parts.Add(m);
        if (Text.OsName(r.Os) is { } os) parts.Add(os);
        if (r.Check is { } check) parts.Add($"check {check}");
        parts.Add(Text.When(r.At, Mode.Now()));
        var who = Parts.VStack(3, G.Text(r.Who, 13, G.Ink, semibold: true), G.Text(string.Join(" · ", parts), 12, G.Ink2, wrap: true));
        who.VerticalAlignment = VerticalAlignment.Center;
        who.Margin = new Thickness(12, 0, 8, 0);
        var role = Parts.Picker(Roles, mm.RequestRoles.GetValueOrDefault(r.Id, "dev"), v => mm.RequestRoles[r.Id] = v);
        var approve = G.Key("Approve", () => _ = mm.ApproveAsync(r), G.KeyKind.Silver, !busy);
        var deny = G.Key("Deny", () => _ = mm.DenyAsync(r), G.KeyKind.Compact, !busy);
        var icon = G.Icon(r.IsMachine ? "" : "", 15, G.Ink2);
        icon.HorizontalAlignment = HorizontalAlignment.Center;
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center, Children = { role, approve, deny } };
        return G.Raised(new Border { MinHeight = 58, Padding = new Thickness(14, 6, 14, 6), Child = Parts.Cols("22 * auto", icon, who, actions) }, 11, shadow: false);
    }

    // MARK: People

    private FrameworkElement People(XamlRoot root)
    {
        FrameworkElement content;
        if (mm.People is { } p)
        {
            if (p.Map.Count == 0) content = Parts.Empty("", "Nobody has access yet. Make an invite to bring someone in.");
            else
            {
                var list = new StackPanel { Spacing = 8 };
                foreach (var login in p.Map.Keys.Where(k => !k.StartsWith("machine:")).OrderBy(k => k, StringComparer.Ordinal))
                    list.Children.Add(PersonRow(root, login, p.Map[login], p.Devices.Where(d => d.Value == login).Select(d => d.Key).OrderBy(k => k, StringComparer.Ordinal).ToList()));
                var own = p.Map.Keys.Where(k => k.StartsWith("machine:")).OrderBy(k => k, StringComparer.Ordinal).ToList();
                if (own.Count > 0)
                {
                    var h = G.Text("Machines", 13, G.Ink, semibold: true);
                    h.Margin = new Thickness(0, 8, 0, 0);
                    list.Children.Add(h);
                    foreach (var key in own)
                    {
                        var name = G.Text(key["machine:".Length..], 13, G.Ink);
                        var icon = G.Icon("", 15, G.Ink2);
                        icon.HorizontalAlignment = HorizontalAlignment.Center;
                        var mid = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, VerticalAlignment = VerticalAlignment.Center, Children = { name, G.Text(p.Map[key], 12, G.Ink3, mono: true) } };
                        var k = key;
                        list.Children.Add(G.Raised(new Border { Height = 44, Padding = new Thickness(14, 0, 14, 0), Child = Parts.Cols("32 * auto", icon, mid, G.Key("Remove", () => ConfirmRemove(root, k), G.KeyKind.Compact)) }, 11, shadow: false));
                    }
                }
                content = Scroll(list);
            }
        }
        else content = mm.Errors.ContainsKey(Section.People) ? new Border() : Spinner();
        return Pane(Section.People, "Everyone who may open the studio. A role change applies at once.", content, fill: true);
    }

    private FrameworkElement PersonRow(XamlRoot root, string login, string role, IReadOnlyList<string> machines)
    {
        var texts = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(12, 0, 8, 0) };
        texts.Children.Add(G.Text(login, 13, G.Ink, semibold: true));
        if (machines.Count > 0)
        {
            var m = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, Children = { G.Icon("", 12, G.Ink2), G.Text(string.Join(", ", machines), 12, G.Ink2) } };
            texts.Children.Add(m);
        }
        var picker = Parts.Picker([("viewer", "Viewer"), ("dev", "Dev"), ("owner", "Owner")], role, v => _ = mm.SetRoleAsync(login, v));
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center, Children = { picker, G.Key("Remove", () => ConfirmRemove(root, login), G.KeyKind.Compact) } };
        actions.IsHitTestVisible = !mm.Working.Contains($"person-{login}");
        var icon = G.Icon("", 15, G.Ink2);
        icon.HorizontalAlignment = HorizontalAlignment.Center;
        return G.Raised(new Border { MinHeight = 52, Padding = new Thickness(14, 6, 14, 6), Child = Parts.Cols("22 * auto", icon, texts, actions) }, 11, shadow: false);
    }

    private async void ConfirmRemove(XamlRoot root, string login)
    {
        var name = login.StartsWith("machine:") ? login["machine:".Length..] : login;
        var d = new ContentDialog
        {
            XamlRoot = root, Title = $"Remove {name}?", Content = "They lose access to the studio, and so do the machines claimed for them.",
            PrimaryButtonText = "Remove", CloseButtonText = "Cancel", DefaultButton = ContentDialogButton.Close, RequestedTheme = ElementTheme.Dark,
        };
        if (await d.ShowAsync() == ContentDialogResult.Primary) _ = mm.RemoveAsync(login);
    }

    // MARK: Studio

    private FrameworkElement Studio(XamlRoot root)
    {
        var s = new StackPanel { Spacing = 16 };
        if (!Joined && setup.AgentCardOpen) s.Children.Add(GamesView.ConnectAgentCard(setup));
        if (!Joined && setup.Report?.StandUp == true) s.Children.Add(BuildWithAgent());
        if (Joined)
        {
            var t = G.Text($"You're in. Your workspace opens the studio on {setup.JoinStudio ?? "the shared studio"} beside your copy of the game.", 13, G.Ink, wrap: true);
            s.Children.Add(G.Raised(DotLine(t, false), 14, pad: new Thickness(16)));
        }
        else if (mm.Status is { } lines)
        {
            var col = new StackPanel { Spacing = 8 };
            foreach (var l in lines) col.Children.Add(DotLine(G.Text(l.Text, 13, l.Warn ? G.Amber : G.Ink, wrap: true), l.Warn));
            s.Children.Add(G.Raised(col, 14, pad: new Thickness(16)));
        }
        else if (!mm.Errors.ContainsKey(Section.Studio)) s.Children.Add(Spinner());
        var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        keys.Children.Add(G.Key(Joined ? "Open the workspace" : "Open the studio", setup.OpenStudio, G.KeyKind.Silver));
        if (!Joined) keys.Children.Add(G.Key("Check again", () => _ = mm.RefreshAsync(Section.Studio), G.KeyKind.Graphite));
        s.Children.Add(keys);
        if (!Joined)
        {
            s.Children.Add(TailscaleCard(root));
            s.Children.Add(TailnetListCard(root));
        }
        return Pane(Section.Studio, Joined ? "Your workspace on the shared studio." : "How the shared studio is doing, from ggd host status.", Scroll(s), fill: true);
    }

    // MARK: Tailscale and the studio's tailnet

    private FrameworkElement TailscaleCard(XamlRoot root)
    {
        var col = new StackPanel { Spacing = 10 };
        col.Children.Add(G.Text("Tailscale", 14, G.Ink, semibold: true));
        var t = mm.Tailnet;
        if (t is not null) col.Children.Add(DotLine(G.Text(Tailnet.OnLine(t.Name, t.Studio), 13, G.Ink, wrap: true), false));
        else if (mm.TailnetError is { } err) col.Children.Add(Parts.Warn(err));
        if (t is { Mismatch: true }) col.Children.Add(DotLine(G.Text(Tailnet.MismatchLine(t.HostTailnet), 13, G.Amber, wrap: true), true));
        switch (mm.Move)
        {
            case MoveStage.Waiting:
                col.Children.Add(Parts.Cols("auto *", new ProgressRing { Width = 16, Height = 16, IsActive = true, Margin = new Thickness(0, 0, 10, 0) }, G.Text(Tailnet.Waiting, 13, G.Ink, wrap: true)));
                var wk = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
                if (mm.MoveUrl is not null) wk.Children.Add(G.Key("Open the sign-in page again", mm.ReopenSignIn, G.KeyKind.Graphite));
                wk.Children.Add(G.Key("Cancel", mm.CancelMove, G.KeyKind.Graphite));
                col.Children.Add(wk);
                break;
            case MoveStage.Done:
                col.Children.Add(DotLine(G.Text(Tailnet.DoneLine(mm.MoveTailnet), 13, G.Ink, wrap: true), false));
                foreach (var n in mm.MoveNotes) col.Children.Add(G.Text(n, 12, G.Ink2, wrap: true));
                break;
        }
        if (mm.Move != MoveStage.Waiting)
            col.Children.Add(G.Key("Move to another tailnet…", () => ConfirmMove(root), G.KeyKind.Graphite, !mm.Working.Contains("tailnet-move")));
        return G.Raised(col, 14, pad: new Thickness(16));
    }

    private async void ConfirmMove(XamlRoot root)
    {
        var d = new ContentDialog
        {
            XamlRoot = root, Title = Tailnet.MoveTitle, Content = new TextBlock { Text = Tailnet.MoveBody(mm.Tailnet?.Name), TextWrapping = TextWrapping.Wrap },
            PrimaryButtonText = "Sign in with the browser", SecondaryButtonText = "Use an auth key file…", CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary, RequestedTheme = ElementTheme.Dark,
        };
        var r = await d.ShowAsync();
        if (r == ContentDialogResult.Primary) _ = mm.StartMoveAsync(null);
        else if (r == ContentDialogResult.Secondary && mm.ChooseFile is { } pick && await pick("Choose the auth key file.") is { Length: > 0 } path) _ = mm.StartMoveAsync(path);
    }

    private FrameworkElement TailnetListCard(XamlRoot root)
    {
        var col = new StackPanel { Spacing = 8 };
        col.Children.Add(G.Text("Who's on the studio's tailnet", 14, G.Ink, semibold: true));
        col.Children.Add(G.Text(Tailnet.ListLine, 12.5, G.Ink2, wrap: true));
        if (mm.Tailnet is { } t)
        {
            if (t.Entries.Count == 0) col.Children.Add(G.Text(Tailnet.Empty, 13, G.Ink2, wrap: true));
            foreach (var e in t.Entries) col.Children.Add(TailnetRow(root, e));
        }
        else if (mm.TailnetError is { } err) col.Children.Add(Parts.Warn(err));
        else col.Children.Add(Spinner());
        return G.Raised(col, 14, pad: new Thickness(16));
    }

    private FrameworkElement TailnetRow(XamlRoot root, TailnetEntry e)
    {
        var busy = mm.Working.Contains($"tailnet-{e.Key}");
        var dot = new Border { Width = 8, Height = 8, CornerRadius = new CornerRadius(4), Background = e.Online ? G.Sage : G.Br(0x74737d), VerticalAlignment = VerticalAlignment.Center };
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { G.Text(e.Name, 13, G.Ink, semibold: true) } };
        if (e.StudioOwner) head.Children.Add(G.Text("signed the studio in", 11.5, G.Ink3));
        var texts = Parts.VStack(3, head);
        if (e.Detail.Length > 0) texts.Children.Add(G.Text(e.Detail, 12, G.Ink2, wrap: true));
        texts.VerticalAlignment = VerticalAlignment.Center;
        texts.Margin = new Thickness(10, 0, 8, 0);
        FrameworkElement control;
        if (e.FixedLabel is { } label) control = G.Text(label, 12, G.Ink2);
        else
        {
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
            if (e.Allowed) actions.Children.Add(new Border { VerticalAlignment = VerticalAlignment.Center, Child = G.Text(Text.RoleName(e.Role ?? "dev"), 12, G.Ink2) });
            else if (e.DenyCaption is { } cap) actions.Children.Add(new Border { VerticalAlignment = VerticalAlignment.Center, Child = G.Text(cap, 11.5, G.Amber) });
            if (!e.Allowed) actions.Children.Add(Parts.Picker(Roles, mm.RoleFor(e), v => mm.TailnetRoles[e.Key] = v));
            actions.Children.Add(Parts.Segmented([("allow", "Allow"), ("deny", "Deny")], e.Allowed ? "allow" : "deny",
                v => { if (v == "allow") ConfirmAllow(root, e); else _ = mm.DenyEntryAsync(e); }, 150));
            actions.IsHitTestVisible = !busy;
            actions.Opacity = busy ? 0.5 : 1;
            control = actions;
        }
        control.VerticalAlignment = VerticalAlignment.Center;
        return G.Raised(new Border { MinHeight = 52, Padding = new Thickness(14, 6, 14, 6), Child = Parts.Cols("12 * auto", dot, texts, control) }, 11, shadow: false);
    }

    /// <summary>Every yes in turn; the allow runs only after the last one, and Cancel on any of them does nothing.</summary>
    private async void ConfirmAllow(XamlRoot root, TailnetEntry e)
    {
        var role = mm.RoleFor(e);
        foreach (var step in Tailnet.AllowSteps(e, role))
        {
            var d = new ContentDialog
            {
                XamlRoot = root, Title = step.Title, PrimaryButtonText = step.Yes, CloseButtonText = "Cancel",
                DefaultButton = ContentDialogButton.Close, RequestedTheme = ElementTheme.Dark,
            };
            if (step.Body.Length > 0) d.Content = new TextBlock { Text = step.Body, TextWrapping = TextWrapping.Wrap };
            if (await d.ShowAsync() != ContentDialogResult.Primary) return;
        }
        _ = mm.AllowAsync(e, role);
    }

    private static FrameworkElement DotLine(UIElement text, bool warn)
    {
        var dot = new Border { Width = 6, Height = 6, CornerRadius = new CornerRadius(3), Background = warn ? G.Amber : G.Sage, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 7, 9, 0) };
        return Parts.Cols("auto *", dot, text);
    }

    private FrameworkElement BuildWithAgent()
    {
        var texts = Parts.VStack(3, G.Text("Build it with your agent", 13, G.Ink, semibold: true),
            G.Text("Your game is empty. Your agent asks what you want to make, then sets it up with you.", 12, G.Ink2, wrap: true));
        texts.Margin = new Thickness(14, 0, 14, 0);
        texts.VerticalAlignment = VerticalAlignment.Center;
        return G.Raised(Parts.Cols("auto * auto", G.MetalTile(G.Sparkle(18, G.Br(0x3a3d45)), 36), texts, G.Key("Open your agent", setup.OpenAgent, G.KeyKind.Compact)), 14, pad: new Thickness(16));
    }

    // MARK: Settings

    private FrameworkElement SettingsPane()
    {
        FrameworkElement content;
        if (mm.Settings is { } s)
        {
            var rows = new StackPanel { Margin = new Thickness(16, 0, 16, 0) };
            FrameworkElement Row(string title, UIElement control, string? note = null)
            {
                var t = Parts.VStack(2, G.Text(title, 13, G.Ink, wrap: true));
                if (note is not null) t.Children.Add(G.Text(note, 11.5, G.Ink3, wrap: true));
                t.VerticalAlignment = VerticalAlignment.Center;
                var g = Parts.Cols("* auto", t, control);
                ((FrameworkElement)control).VerticalAlignment = VerticalAlignment.Center;
                g.MinHeight = 50;
                g.Margin = new Thickness(0, 4, 0, 4);
                return g;
            }
            ToggleSwitch Sw(string key, bool on)
            {
                var sw = new ToggleSwitch { IsOn = on, OnContent = "", OffContent = "", MinWidth = 0, HorizontalAlignment = HorizontalAlignment.Right };
                sw.Toggled += (_, _) => { if (sw.IsOn != on) _ = mm.SetAsync(key, sw.IsOn ? "true" : "false"); };
                return sw;
            }
            rows.Children.Add(Row("Workspace layout", Parts.Segmented([("minimal", "Minimal"), ("standard", "Standard"), ("verbose", "Verbose")], s.Layout ?? "standard", v => _ = mm.SetAsync("layout", v))));
            rows.Children.Add(G.Divider());
            rows.Children.Add(Row("Window mode", Parts.Segmented([("half", "Beside you"), ("full", "Its own window")], s.Window ?? "half", v => _ = mm.SetAsync("window", v))));
            rows.Children.Add(G.Divider());
            rows.Children.Add(Row("Default agent", Parts.Picker([("none", "None"), ("claude", "Claude Code"), ("codex", "Codex"), ("gemini", "Gemini CLI"), ("opencode", "OpenCode"), ("antigravity", "Antigravity"), ("hermes", "Hermes")], s.Agent ?? "none", v => _ = mm.SetAsync("agent", v), 160)));
            rows.Children.Add(G.Divider());
            rows.Children.Add(Row("Bypass permissions", Sw("bypass", s.Bypass ?? false), "Starts the agent without its permission prompts."));
            rows.Children.Add(G.Divider());
            rows.Children.Add(Row("Keep other tools' panes out of the workspace window", Sw("ownWindows", s.OwnWindows ?? true)));
            if (updates.Settings is { } us)
            {
                ToggleSwitch UpSw(bool on, Action<bool> set, bool enabled = true)
                {
                    var sw = new ToggleSwitch { IsOn = on, OnContent = "", OffContent = "", MinWidth = 0, HorizontalAlignment = HorizontalAlignment.Right, IsEnabled = enabled };
                    sw.Toggled += (_, _) => { if (sw.IsOn != on) set(sw.IsOn); };
                    return sw;
                }
                rows.Children.Add(G.Divider());
                rows.Children.Add(Row("Check for updates automatically", UpSw(us.AutoCheck, v => _ = updates.SetAutoCheckAsync(v)), us.EnvOptOut ? "GGD_NO_UPDATE_CHECK is set, so ggd doesn't look." : "Looks once a day."));
                rows.Children.Add(G.Divider());
                rows.Children.Add(Row("Install updates automatically when nobody is connected", UpSw(us.AutoInstall, v => _ = updates.SetAutoInstallAsync(v), us.AutoCheck), "Needs the check above. A studio you host is never restarted while someone is in it."));
            }
            var card = G.Raised(rows, 14);
            card.VerticalAlignment = VerticalAlignment.Top;
            content = Scroll(card);
        }
        else content = mm.Errors.ContainsKey(Section.Settings) ? new Border() : Spinner();
        return Pane(Section.Settings, "How your workspace opens. Each change is saved as you make it.", content, fill: true);
    }

    // MARK: Engine

    private FrameworkElement EnginePane(XamlRoot root)
    {
        var s = new StackPanel { Spacing = 16 };
        var bought = um.EngineUnlocked;
        // The key card shows only here, and only just after a license was saved.
        if (um.Note is { } n && bought)
        {
            var card = LicenseCard(n);
            s.Children.Add(card);
            G.FadeIn(card, 400);
        }
        if (um.Error is { } err && !um.PanelOpen && !bought) s.Children.Add(Parts.Warn(err));
        if (bought) s.Children.Add(Bought());
        else if (um.Ended is { } ended) s.Children.Add(EndedCard(ended));
        else s.Children.Add(NotBought());
        return Pane(Section.Engine, "A game engine your coding agent drives, start to finish.", Scroll(s), fill: true);
    }

    private FrameworkElement NotBought()
    {
        var s = new StackPanel { Spacing = 10 };
        var points = new StackPanel { Spacing = 8 };
        foreach (var text in new[] { "2D, isometric, hex and 3D games, in any language", "The GlassGames Pack: over 100 ready-made pieces", "An MCP server your coding agent drives, with screenshots", "Deterministic, with replays you can verify" })
        {
            var i = G.Icon("\uE73E", 12, G.Sage);
            i.HorizontalAlignment = HorizontalAlignment.Center;
            var t = G.Text(text, 13, G.Ink);
            t.Margin = new Thickness(10, 0, 0, 0);
            points.Children.Add(Parts.Cols("18 *", i, t));
        }
        s.Children.Add(G.TwoTone("GlassGames ", "Engine", 16));
        s.Children.Add(points);
        s.Children.Add(G.Text("$5, once: the engine and the GlassGames Pack.", 14, G.Gold, semibold: true));
        var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, Margin = new Thickness(0, 4, 0, 0) };
        keys.Children.Add(G.Key("Buy GlassGames Engine", () => um.Open(Plan.Engine), G.KeyKind.Silver));
        keys.Children.Add(G.Key("Become a member", () => um.Open(Plan.Annual), G.KeyKind.Graphite));
        s.Children.Add(keys);
        var chev = G.Icon(um.ShowPaste ? "\uE70D" : "\uE76C", 10, G.Ink2);
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, Children = { chev, G.Text("I have a license", 12.5, G.Ink2) } };
        var have = new StackPanel { Spacing = 10 };
        have.Children.Add(G.Key(head, () => { um.ShowPaste = !um.ShowPaste; um.Notify(); }, G.KeyKind.Quiet));
        if (um.ShowPaste)
        {
            var box = Parts.Field(um.Paste, "gge1.… or ggm1.…", v => um.Paste = v, mono: true, size: 12, fg: G.Sage, multiline: true);
            box.MinHeight = 44;
            box.MaxHeight = 90;
            have.Children.Add(G.Well(box, 10, new Thickness(10)));
            var unlock = G.Key("Unlock", () => um.Unlock(um.Paste), G.KeyKind.Graphite);
            unlock.HorizontalAlignment = HorizontalAlignment.Left;
            have.Children.Add(unlock);
            if (um.Error is { } e) have.Children.Add(Parts.Warn(e));
        }
        s.Children.Add(have);
        return G.Raised(s, 14, pad: new Thickness(18));
    }

    /// <summary>One row of the grouped card: its label in a left column, its content to the right.</summary>
    private static FrameworkElement Row(string label, UIElement body)
    {
        var l = G.Text(label, 12.5, G.Ink3, semibold: true);
        l.VerticalAlignment = VerticalAlignment.Top;
        l.Margin = new Thickness(0, 2, 0, 0);
        ((FrameworkElement)body).VerticalAlignment = VerticalAlignment.Center;
        var g = Parts.Cols("150 *", l, body);
        g.Margin = new Thickness(16, 11, 16, 11);
        return g;
    }

    private static FrameworkElement Grouped(params FrameworkElement[] rows)
    {
        var s = new StackPanel();
        for (var i = 0; i < rows.Length; i++)
        {
            if (i > 0) s.Children.Add(G.Divider());
            s.Children.Add(rows[i]);
        }
        return G.Raised(s, 14);
    }

    private FrameworkElement Bought()
    {
        var col = new StackPanel { Spacing = 14 };

        var license = new StackPanel { Spacing = 3 };
        if (um.Member is { } m)
        {
            license.Children.Add(G.TwoTone("GlassGames ", "Member", 13.5));
            license.Children.Add(G.Text($"{(m.Plan == "annual" ? "Annual" : "Monthly")} plan. {(um.Stopping ? "Ends" : "Renews")} {Words.Date(m.Ends)}", 12.5, G.Ink2));
            if (um.RenewalNote is { } rn) license.Children.Add(G.Text(rn, 12, G.Amber, wrap: true));
        }
        else if (um.Engine is { } e)
        {
            license.Children.Add(G.TwoTone("GlassGames ", "Engine", 13.5));
            license.Children.Add(G.Text($"Purchase {e.Purchase}, {Words.Date(e.Date)}", 12.5, G.Ink2));
        }
        var engine = new StackPanel { Spacing = 8 };
        DeliveryRows.Engine(um, engine);
        var agent = new StackPanel { Spacing = 8 };
        DeliveryRows.Agent(um, agent);
        col.Children.Add(Grouped(Row("License", license), Row("Engine", engine), Row("Coding agent", agent)));

        var keys = new StackPanel { Spacing = 8 };
        DeliveryRows.Billing(um, keys);
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        if (um.Member is null && um.Engine is not null) row.Children.Add(G.Key("Become a member", () => um.Open(Plan.Annual), G.KeyKind.Graphite));
        row.Children.Add(G.Key(um.Member is not null ? "Remove membership" : "Remove license", () => { if (um.Member is not null) um.RemoveMembership(); else um.Remove(); }, G.KeyKind.Quiet));
        keys.Children.Add(row);
        col.Children.Add(keys);
        return col;
    }

    /// <summary>A membership that ended: only its License row, Renew membership and Remove membership.</summary>
    private FrameworkElement EndedCard(Membership.Payload ended)
    {
        var s = new StackPanel { Spacing = 10 };
        s.Children.Add(G.TwoTone("GlassGames ", "Member", 13.5));
        s.Children.Add(G.Text($"Your membership ended on {Words.Date(ended.Ends)}.", 12.5, G.Ink2, wrap: true));
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        row.Children.Add(G.Key("Renew membership", () => um.Open(Plan.Annual), G.KeyKind.Silver));
        row.Children.Add(G.Key("Remove membership", um.RemoveMembership, G.KeyKind.Quiet));
        s.Children.Add(row);
        return Grouped(Row("License", s));
    }

    // MARK: The key, in the window

    private FrameworkElement LicenseCard(LicenseNote note)
    {
        var member = note.Plan.IsMembership();
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, VerticalAlignment = VerticalAlignment.Center };
        head.Children.Add(G.Seal(18));
        head.Children.Add(G.Text(member ? "Welcome, member" : "You're all set", 16, G.Ink, semibold: true));
        if (member && note.MemberPlan is { } p && note.Ends is { } d)
            head.Children.Add(G.Text($"{p} plan, renews {Words.Date(d)}", 12.5, G.Ink2));
        var x = G.Bare(new Grid { Width = 24, Height = 24, Children = { G.Icon("\uE711", 9.5, G.Ink2) } }, um.DismissNote, 12);
        ((FrameworkElement)((Grid)((Button)x).Content).Children[0]).HorizontalAlignment = HorizontalAlignment.Center;
        var top = Parts.Cols("* auto", head, x);
        var key = G.Text(note.Key, 11, G.Sage, mono: true, wrap: true);
        key.IsTextSelectionEnabled = true;
        key.MaxLines = 3;
        key.TextTrimming = TextTrimming.CharacterEllipsis;
        var copy = G.CopyKey("Copy", () => note.Key);
        copy.VerticalAlignment = VerticalAlignment.Top;
        copy.Margin = new Thickness(10, 0, 0, 0);
        var well = G.Well(Parts.Cols("* auto", key, copy), 10, new Thickness(12));
        var s = Parts.VStack(12, top, well, G.Text("We also emailed this to you.", 12, G.Ink3));
        var card = G.Raised(s, 14, pad: new Thickness(16));
        // The card's gold rim.
        return new Border { CornerRadius = new CornerRadius(15), BorderBrush = G.Br(0xf0c15c, 0.5), BorderThickness = new Thickness(1), Child = card };
    }
}
