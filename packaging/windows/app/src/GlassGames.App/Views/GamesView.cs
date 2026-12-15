using GlassGames.Manage;
using GlassGames.ViewModels;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;

namespace GlassGames.App;

/// <summary>
/// The Games tab (the Mac's Games.swift): a card for each game with its thumbnail, name, repo and last activity, a key to open it in the
/// studio and one for its Game Settings; cards for games being added; and the two inset panels, Game Settings and Add a game.
/// </summary>
internal sealed class GamesView(ManageModel mm, SetupModel setup)
{
    private static readonly Brush Dark = G.Br(0x0d0f15);

    /// <summary>The tab's content, under the Connect-your-agent card when it applies.</summary>
    public FrameworkElement Content()
    {
        var s = new StackPanel { Spacing = 12 };
        if (setup.AgentCardOpen) s.Children.Add(ConnectAgentCard(setup));
        if (!mm.GamesLoaded && !mm.Errors.ContainsKey(Section.Games))
            s.Children.Add(new ProgressRing { Width = 20, Height = 20, IsActive = true, Margin = new Thickness(0, 40, 0, 0), HorizontalAlignment = HorizontalAlignment.Center });
        else
        {
            var grid = new Grid { ColumnSpacing = 16, RowSpacing = 16, Margin = new Thickness(0, 6, 0, 8) };
            grid.ColumnDefinitions.Add(new ColumnDefinition());
            grid.ColumnDefinitions.Add(new ColumnDefinition());
            var cards = mm.Games.Select(Card).Concat(mm.Pending.Select(PendingCard)).Append(AddCard()).ToList();
            for (var i = 0; i < cards.Count; i++)
            {
                if (i % 2 == 0) grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                var c = cards[i];
                Grid.SetRow(c, i / 2);
                Grid.SetColumn(c, i % 2);
                c.VerticalAlignment = VerticalAlignment.Top;
                grid.Children.Add(c);
            }
            s.Children.Add(grid);
        }
        return s;
    }

    /// <summary>Setup finishes without it, so the coding agent is offered here: Add to Claude Code changes the person's own Claude config, so it waits for this click.</summary>
    public static FrameworkElement ConnectAgentCard(SetupModel setup)
    {
        var busy = setup.Running == "agent";
        var texts = Parts.VStack(3, G.Text("Connect your coding agent", 13, G.Ink, semibold: true),
            G.Text("Add GlassGames to Claude Code, so your agent can look at the art, run the checks, and invite people for you.", 12, G.Ink2, wrap: true));
        if (setup.AgentNote is { } note) texts.Children.Add(G.Text(note, 11.5, G.Amber, wrap: true));
        texts.Margin = new Thickness(14, 0, 14, 0);
        texts.VerticalAlignment = VerticalAlignment.Center;
        var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
        keys.Children.Add(G.Key("Not now", () => _ = setup.DismissAgentAsync(), G.KeyKind.Quiet, !busy));
        keys.Children.Add(G.Key(busy ? "Adding…" : "Add to Claude Code", () => _ = setup.ConnectAgentAsync(), G.KeyKind.Compact, !busy));
        return G.Raised(Parts.Cols("auto * auto", G.MetalTile("", 36), texts, keys), 14, pad: new Thickness(16));
    }

    // MARK: Cards

    private static FrameworkElement Picture(UIElement inner, bool wide = true)
    {
        var box = new Grid { Background = Dark, MinHeight = wide ? 140 : 64 };
        box.Children.Add((FrameworkElement)inner);
        // A game's picture is 16:9; a card that is only saying something (adding, or why it failed) keeps a short band instead, so its words have the room.
        if (wide) box.SizeChanged += (_, e) => { var h = e.NewSize.Width * 9 / 16; if (Math.Abs(box.Height - h) > 0.5) box.Height = h; };
        return box;
    }

    private FrameworkElement Thumb(Game g)
    {
        if (g.Thumbnail is { Length: > 0 } path && File.Exists(path))
        {
            try
            {
                var img = new Image { Stretch = Stretch.UniformToFill, Source = new BitmapImage { UriSource = new Uri(path), CreateOptions = BitmapCreateOptions.IgnoreImageCache } };
                return Picture(img);
            }
            catch (UriFormatException) { }
        }
        var t = G.Text(g.Initials, 54, G.Br(0xa9c8bc, 0.85), bold: true, mono: true);
        t.HorizontalAlignment = HorizontalAlignment.Center;
        t.VerticalAlignment = VerticalAlignment.Center;
        return Picture(t);
    }

    private FrameworkElement Card(Game g)
    {
        var pic = new Grid();
        pic.Children.Add(Thumb(g));
        if (g.Current)
        {
            var tag = G.Capsule("Opens by default", G.Edge, G.Sage, null, 10.5);
            tag.HorizontalAlignment = HorizontalAlignment.Left;
            tag.VerticalAlignment = VerticalAlignment.Top;
            tag.Margin = new Thickness(9);
            pic.Children.Add(tag);
        }
        pic.Children.Add(new Border { Height = 1, Background = G.Br(0x000000, 0.5), VerticalAlignment = VerticalAlignment.Bottom });
        var where = G.Text(g.Where, 12, G.Ink2);
        where.TextTrimming = TextTrimming.CharacterEllipsis;
        var wrow = Parts.Cols("auto *", G.Icon(g.Local ? "" : "", 10.5, G.Ink3), where);
        where.Margin = new Thickness(6, 0, 0, 0);
        var name = G.Text(g.Name, 14, G.Ink, semibold: true);
        name.TextTrimming = TextTrimming.CharacterEllipsis;
        var act = G.Text(GamesJson.Activity(g, Mode.Now()), 11.5, G.Ink3);
        var gear = G.Key(G.Icon("", 13, G.Ink), () => _ = mm.EditGameAsync(g), G.KeyKind.Compact);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(gear, $"Game settings for {g.Name}");
        ToolTipService.SetToolTip(gear, "Game settings");
        var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 8, 0, 0), Children = { G.Key("Open in studio", () => setup.OpenGame(g.Id), G.KeyKind.Silver), gear } };
        var body = Parts.VStack(4, name, wrow, act, keys);
        body.Margin = new Thickness(14, 12, 14, 14);
        return Clipped(Parts.VStack(0, pic, body));
    }

    private static FrameworkElement Clipped(UIElement content)
    {
        var inner = new Border { CornerRadius = new CornerRadius(14), Child = content };
        return G.Raised(inner, 14);
    }

    /// <summary>A game ggd is adding: working (cloning, making the repo), or why it didn't work, with a way to try again.</summary>
    private FrameworkElement PendingCard(PendingGame p)
    {
        FrameworkElement mark = p.Failure is null ? new ProgressRing { Width = 28, Height = 28, IsActive = true } : G.Icon("", 26, G.Amber);
        mark.HorizontalAlignment = HorizontalAlignment.Center;
        mark.VerticalAlignment = VerticalAlignment.Center;
        var body = Parts.VStack(4, G.Text(p.Title, 14, G.Ink, semibold: true));
        if (p.Failure is { } why)
        {
            body.Children.Add(G.Text(why, 12, G.Amber, wrap: true));
            body.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 6, 0, 0), Children = { G.Key("Try again", () => _ = mm.RetryAsync(p), G.KeyKind.Compact), G.Key("Dismiss", () => mm.Dismiss(p), G.KeyKind.Quiet) } });
        }
        else
        {
            body.Children.Add(G.Text(p.Source.Working, 12, G.Ink2, wrap: true));
            body.Children.Add(G.Text("It shows here when it is ready.", 11.5, G.Ink3));
        }
        body.Margin = new Thickness(14, 12, 14, 14);
        // The whole message shows: the card grows to fit its wrapped words (nothing here is trimmed or capped to a line count).
        return Clipped(Parts.VStack(0, new Grid { Children = { Picture(mark, wide: false) } }, body));
    }

    private FrameworkElement AddCard()
    {
        var s = new StackPanel { Spacing = 10, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(14) };
        var tile = G.MetalTile("", 44);
        tile.HorizontalAlignment = HorizontalAlignment.Center;
        s.Children.Add(tile);
        var t = G.Text("Add a game", 14, G.Ink, semibold: true);
        t.HorizontalAlignment = HorizontalAlignment.Center;
        var u = G.Text("From a folder, a new local workspace, or GitHub.", 12, G.Ink2, wrap: true);
        u.TextAlignment = TextAlignment.Center;
        s.Children.Add(t);
        s.Children.Add(u);
        var frame = new Border
        {
            MinHeight = 156, CornerRadius = new CornerRadius(14), BorderBrush = G.Br(0xffffff, 0.14), BorderThickness = new Thickness(1.5), Child = s,
        };
        frame.Background = G.Clear;
        return G.Bare(frame, () => { mm.Adding = true; if (mm.AddKind == "github") _ = setup.CheckGitHubAsync(); mm.Notify(); }, 14);
    }

    // MARK: The panels

    /// <summary>Game Settings, or Add a game: an inset panel over the tab, or null when neither is open.</summary>
    public FrameworkElement? Panel()
    {
        FrameworkElement? body = null;
        if (mm.Editing is { } id && mm.Game(id) is { } g && mm.GameOptions is { } o) body = Settings(g, o);
        else if (mm.Adding) body = Add();
        if (body is null) return null;
        var dim = new Grid { Background = G.Br(0x000000, 0.45) };
        body.HorizontalAlignment = HorizontalAlignment.Stretch;   // as wide as the pane allows, up to the sheet's own MaxWidth
        body.VerticalAlignment = VerticalAlignment.Center;
        body.Margin = new Thickness(18, 12, 18, 12);
        // A panel is never taller than the window: its own body scrolls and its keys stay in view (Sheet's rows are a header, a
        // star-sized scroll area and a foot).
        dim.SizeChanged += (_, e) => body.MaxHeight = PanelMaxHeight(e.NewSize.Height);
        dim.Children.Add(body);
        return dim;
    }

    /// <summary>The tallest a panel may be in a pane this high (less its margins), never below what its keys and a few rows need.</summary>
    internal static double PanelMaxHeight(double pane) => Math.Max(240, pane - 24 - 4);

    private static Border Sheet(UIElement content, double width) => new()
    {
        MaxWidth = width, HorizontalAlignment = HorizontalAlignment.Stretch, Background = G.Br(0x17171a), CornerRadius = new CornerRadius(18), BorderThickness = new Thickness(1), BorderBrush = G.Br(0xffffff, 0.1), Child = content,
        MaxHeight = 560,
    };

    private FrameworkElement Settings(Game g, GameOptions o)
    {
        var title = G.TwoTone("Game ", "Settings", 22);
        var head = Parts.Cols("* auto", Parts.VStack(3, title, G.Text($"How {g.Name} opens for you. Saved as you change it, and yours alone.", 12.5, G.Ink2, wrap: true)), G.Key("Done", mm.CloseSettings, G.KeyKind.Silver));
        head.Margin = new Thickness(26, 22, 26, 12);
        var st = g.Settings;

        FrameworkElement Row(string label, UIElement control)
        {
            var t = G.Text(label, 13, G.Ink, wrap: true);
            t.VerticalAlignment = VerticalAlignment.Center;
            ((FrameworkElement)control).VerticalAlignment = VerticalAlignment.Center;
            var r = Parts.Cols("* auto", t, control);
            r.MinHeight = 38;
            // In a narrow window the control goes under its label instead of squeezing the label to a few letters.
            r.SizeChanged += (_, e) =>
            {
                var narrow = e.NewSize.Width < 430;
                if (narrow == (Grid.GetRow((FrameworkElement)control) == 1)) return;
                if (r.RowDefinitions.Count == 0) { r.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); r.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); }
                Grid.SetRow((FrameworkElement)control, narrow ? 1 : 0);
                Grid.SetColumn((FrameworkElement)control, narrow ? 0 : 1);
                Grid.SetColumnSpan((FrameworkElement)control, narrow ? 2 : 1);
                ((FrameworkElement)control).HorizontalAlignment = narrow ? HorizontalAlignment.Left : HorizontalAlignment.Right;
                r.RowSpacing = narrow ? 6 : 0;
                r.Margin = narrow ? new Thickness(0, 6, 0, 6) : new Thickness(0);
            };
            return r;
        }
        ToggleSwitch Sw(string key, bool on)
        {
            var sw = new ToggleSwitch { IsOn = on, OnContent = "", OffContent = "", MinWidth = 0, HorizontalAlignment = HorizontalAlignment.Right };
            sw.Toggled += (_, _) => { if (sw.IsOn != on) _ = mm.SetGameAsync(g.Id, key, sw.IsOn ? "true" : "false"); };
            return sw;
        }
        string Cap(string x) => x.Length == 0 ? x : char.ToUpperInvariant(x[0]) + x[1..];

        var rows = new StackPanel { Margin = new Thickness(18, 0, 18, 0) };
        var hero = Parts.VStack(8, G.Text("Hero resource", 13, G.Ink), G.Text("The picture on this game's card: an asset or a scene from its art.", 11.5, G.Ink3), HeroPicker(g));
        hero.Margin = new Thickness(0, 12, 0, 12);
        rows.Children.Add(hero);
        rows.Children.Add(G.Divider());
        rows.Children.Add(Row("Terminal layout", Parts.Segmented(o.Layouts.Select(l => (l, Cap(l))).ToList(), st.Layout ?? "minimal", v => _ = mm.SetGameAsync(g.Id, "layout", v), 280)));
        rows.Children.Add(G.Divider());
        rows.Children.Add(Row("Window", Parts.Segmented([("half", "Beside you"), ("full", "Its own window")], st.Window ?? "half", v => _ = mm.SetGameAsync(g.Id, "window", v), 280)));
        rows.Children.Add(G.Divider());
        rows.Children.Add(Row("Opens on", Parts.Picker(o.Tabs.Select(t => (t.Id, t.Label)).ToList(), st.Tab ?? "overview", v => _ = mm.SetGameAsync(g.Id, "tab", v), 170)));
        rows.Children.Add(G.Divider());
        var chips = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        foreach (var t in o.Themes) chips.Children.Add(ThemeChip(g, t, (st.Theme ?? "slate") == t.Id));
        rows.Children.Add(Row("Theme", new ScrollViewer { Content = chips, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalScrollMode = ScrollMode.Auto }));
        rows.Children.Add(G.Divider());
        rows.Children.Add(Row("Default agent", Parts.Picker(o.Agents.Select(a => (a.Id, a.Installed ? a.Label : $"{a.Label} (not installed)")).ToList(), st.Agent ?? "none", v => _ = mm.SetGameAsync(g.Id, "agent", v), 200)));
        rows.Children.Add(G.Divider());
        rows.Children.Add(Row("Start the agent by default", Sw("default", st.Default ?? false)));
        rows.Children.Add(G.Divider());
        rows.Children.Add(Row("Bypass permissions", Sw("bypass", st.Bypass ?? false)));
        var card = G.Raised(rows, 14, shadow: false);
        card.Margin = new Thickness(26, 4, 26, 4);

        var foot = new StackPanel { Margin = new Thickness(26, 6, 26, 14), Spacing = 8 };
        if (mm.Errors.TryGetValue(Section.Games, out var e)) foot.Children.Add(Parts.Warn(e));
        var reset = G.Key("Use my workspace settings", () => _ = mm.UseWorkspaceSettingsAsync(g.Id), G.KeyKind.Compact);
        reset.HorizontalAlignment = HorizontalAlignment.Left;
        foot.Children.Add(reset);

        var root = new Grid();
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition());
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.Children.Add(head);
        var scroll = new ScrollViewer { Content = card, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Grid.SetRow(scroll, 1);
        root.Children.Add(scroll);
        Grid.SetRow(foot, 2);
        root.Children.Add(foot);
        return Sheet(root, 640);
    }

    private FrameworkElement ThemeChip(Game g, GameOptions.Theme t, bool on)
    {
        var dots = new StackPanel { Orientation = Orientation.Horizontal, Spacing = -4 };
        foreach (var hex in t.Swatch)
        {
            var c = uint.TryParse(hex.TrimStart('#'), System.Globalization.NumberStyles.HexNumber, null, out var v) ? v : 0x888888u;
            dots.Children.Add(new Border { Width = 13, Height = 13, CornerRadius = new CornerRadius(7), Background = G.Br(c), BorderBrush = G.Br(0xffffff, 0.25), BorderThickness = new Thickness(1) });
        }
        var label = G.Text(t.Label, 12, on ? G.Ink : G.Ink2, semibold: on);
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center, Children = { dots, label } };
        var chip = new Border
        {
            Height = 28, Padding = new Thickness(9, 0, 9, 0), CornerRadius = new CornerRadius(14), Child = row, BorderThickness = new Thickness(on ? 1.5 : 1),
            BorderBrush = on ? G.Sage : G.Br(0xffffff, 0.1), Background = on ? G.Br(0xffffff, 0.08) : G.Clear,
        };
        var b = G.Bare(chip, () => { if (!on) _ = mm.SetGameAsync(g.Id, "theme", t.Id); }, 14);
        b.HorizontalAlignment = HorizontalAlignment.Left;
        ToolTipService.SetToolTip(b, t.Blurb);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(b, $"{t.Label} theme{(on ? ", selected" : "")}");
        return b;
    }

    /// <summary>The game's assets as small pictures, in a row; the chosen one has a silver rim. The first tile goes back to the automatic one.</summary>
    private FrameworkElement HeroPicker(Game g)
    {
        var chosen = g.Settings.Hero ?? g.Hero;
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(6) };
        FrameworkElement Tile(bool selected, string label, FrameworkElement content, Action pick)
        {
            var box = new Border
            {
                Width = 66, Height = 66, CornerRadius = new CornerRadius(8), Background = Dark, Child = content, BorderThickness = new Thickness(selected ? 2 : 1),
                BorderBrush = selected ? G.Br(0xe2e5ee) : G.Br(0xffffff, 0.08),
            };
            var b = G.Bare(box, pick, 8);
            b.HorizontalAlignment = HorizontalAlignment.Left;
            ToolTipService.SetToolTip(b, label);
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(b, $"{label}{(selected ? ", selected" : "")}");
            return b;
        }
        var auto = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 4 };
        var wand = G.Icon("", 18, G.Sage);
        wand.HorizontalAlignment = HorizontalAlignment.Center;
        var autoLabel = G.Text("Auto", 10.5, G.Ink2, semibold: true);
        autoLabel.HorizontalAlignment = HorizontalAlignment.Center;
        auto.Children.Add(wand);
        auto.Children.Add(autoLabel);
        row.Children.Add(Tile(chosen is null, "Automatic: the first scene, else the first animation", auto, () => _ = mm.SetGameAsync(g.Id, "hero", null)));
        foreach (var a in mm.Assets)
        {
            FrameworkElement pic = new Border();
            if (File.Exists(a.Path))
            {
                try { pic = new Image { Stretch = Stretch.Uniform, Source = new BitmapImage { UriSource = new Uri(a.Path), CreateOptions = BitmapCreateOptions.IgnoreImageCache } }; }
                catch (UriFormatException) { }
            }
            var key = a.Key;
            row.Children.Add(Tile(chosen == a.Key, a.Name, pic, () => _ = mm.SetGameAsync(g.Id, "hero", key)));
        }
        if (mm.Assets.Count == 0)
        {
            var none = G.Text("No art to choose from yet.", 12, G.Ink3);
            none.VerticalAlignment = VerticalAlignment.Center;
            row.Children.Add(none);
        }
        return G.Well(new ScrollViewer { Content = row, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalScrollMode = ScrollMode.Auto }, 10);
    }

    private FrameworkElement Add()
    {
        Button? add = null;
        void Live() { if (add is not null) add.IsEnabled = Ready(); }
        bool Ready() => mm.AddKind switch
        {
            "folder" => mm.AddFolder.Length > 0,
            "github" => mm.AddRepo.Ready(setup.GhOwners, setup.GhRepos),
            _ => true,
        };
        var head = Parts.VStack(4, G.TwoTone("Add a ", "game", 22), G.Text("The studio keeps each game's tasks, ideas, art and settings apart.", 12.5, G.Ink2, wrap: true));
        var kind = Parts.Segmented([("folder", "A folder here"), ("new", "New local workspace"), ("github", "From GitHub")], mm.AddKind, id =>
        {
            mm.AddKind = id;
            if (id == "github") _ = setup.CheckGitHubAsync();
            mm.Notify();
        }, 520);

        var page = new StackPanel { Spacing = 10 };
        switch (mm.AddKind)
        {
            case "folder":
                var chosen = G.Text(mm.AddFolder.Length == 0 ? "No folder chosen" : mm.AddFolder, 12.5, mm.AddFolder.Length == 0 ? G.Ink3 : G.Ink);
                chosen.TextTrimming = TextTrimming.CharacterEllipsis;
                chosen.VerticalAlignment = VerticalAlignment.Center;
                var choose = G.Key("Choose…", async () =>
                {
                    if (setup.ChooseFolder is { } pick && await pick("Choose the game's folder (a git checkout).", mm.AddFolder) is { } p) { mm.AddFolder = p; mm.Notify(); }
                }, G.KeyKind.Compact);
                page.Children.Add(G.Well(Parts.Cols("* auto", chosen, choose), 9, new Thickness(12, 6, 8, 6)));
                break;
            case "new":
                page.Children.Add(G.Text("A new game folder with a first commit, in ~\\GlassGames. Your agent stands it up with you.", 12.5, G.Ink2, wrap: true));
                break;
            default:
                page.Children.Add(new GitHubPicker(setup, mm.AddRepo, Live).Build());
                break;
        }
        FrameworkElement? nameWell = null;
        if (mm.AddKind != "github" || setup.Gh == SetupModel.GitHubState.Ready)
            nameWell = (G.Well(Parts.Field(mm.AddName, mm.AddKind == "new" ? "Name (optional)" : "Name (optional: the folder's or repo's own)", v => mm.AddName = v, size: 13), 9, new Thickness(12, 10, 12, 10)));

        add = G.Key(mm.AddKind == "github" && mm.AddRepo.Creating ? "Create the repo and add the game" : "Add the game", () =>
        {
            GameSource src = mm.AddKind switch
            {
                "folder" => new GameSource.Folder(mm.AddFolder),
                "new" => new GameSource.NewLocal(),
                _ => mm.AddRepo.Source(setup.GhOwners),
            };
            _ = mm.AddGameAsync(src, mm.AddName);
        }, G.KeyKind.Silver, Ready());
        var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, Children = { add, G.Key("Cancel", () => { setup.StopGitHubSignIn(); mm.Adding = false; mm.Notify(); }, G.KeyKind.Graphite) } };

        // A header, the kind picker, a body that scrolls when the window is short, and the keys that never leave the sheet.
        var root = new Grid { RowSpacing = 10, Padding = new Thickness(24, 20, 24, 20) };
        for (var i = 0; i < 4; i++) root.RowDefinitions.Add(new RowDefinition { Height = i == 2 ? new GridLength(1, GridUnitType.Star) : GridLength.Auto });
        void Put(FrameworkElement e, int row) { Grid.SetRow(e, row); root.Children.Add(e); }
        Put(head, 0);
        Put(kind, 1);
        var body = new StackPanel { Spacing = 10 };
        body.Children.Add(page);
        if (nameWell is not null) body.Children.Add(nameWell);
        Put(new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Padding = new Thickness(0, 0, 10, 0) }, 2);
        Put(keys, 3);
        return Sheet(root, 580);
    }
}
