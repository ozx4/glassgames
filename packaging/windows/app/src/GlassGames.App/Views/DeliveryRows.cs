using GlassGames.ViewModels;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace GlassGames.App;

/// <summary>The Engine tab's rows (Mac: Delivery.swift): billing, the installed engine, and its link to the coding agent.</summary>
internal static class DeliveryRows
{
    /// <summary>"Manage billing" (Stripe's portal) when the store has a billing account for the license.</summary>
    public static void Billing(UpgradeModel um, StackPanel s)
    {
        um.EnsureBilling();
        if (!um.BillingAvailable) return;
        s.Children.Add(G.Key(um.BillingBusy ? "Manage billing…" : "Manage billing", () => { _ = um.OpenBillingAsync(); }, G.KeyKind.Graphite, !um.BillingBusy));
        if (um.BillingError is { } e) s.Children.Add(G.Text(e, 11.5, G.Amber, wrap: true));
    }

    /// <summary>A row's small heading.</summary>
    public static FrameworkElement Head(string text) => G.Text(text, 11, G.Ink3, semibold: true);

    private static FrameworkElement Line(string glyph, Microsoft.UI.Xaml.Media.Brush tone, FrameworkElement text)
    {
        var i = G.Icon(glyph, 14, tone);
        i.VerticalAlignment = VerticalAlignment.Top;
        i.Margin = new Thickness(0, 2, 10, 0);
        return Parts.Cols("auto *", i, text);
    }

    /// <summary>
    /// The engine: while it installs, only a progress bar and ggd's line (no button); installed, its version and path with Update to X;
    /// otherwise "Install the engine" and why the last try failed. Install and Update also connect Claude Code (the press is the yes).
    /// </summary>
    public static void Engine(UpgradeModel um, StackPanel s)
    {
        um.EnsureEngineState();
        if (um.Installing)
        {
            var bar = new ProgressBar { Minimum = 0, Maximum = 100, Height = 4, IsIndeterminate = um.InstallPercent is null, Value = um.InstallPercent ?? 0 };
            s.Children.Add(bar);
            s.Children.Add(G.Text(um.InstallLine, 12, G.Ink2));
            return;
        }
        if (um.EngineState is { Installed: true } st)
        {
            var t = Parts.VStack(2, G.Text($"Engine {st.Version} is installed", 13, G.Ink));
            if (st.Path is { Length: > 0 } path)
            {
                var pt = G.Text(path, 11.5, G.Ink3, mono: true);
                pt.TextTrimming = TextTrimming.CharacterEllipsis;
                t.Children.Add(pt);
            }
            s.Children.Add(Line("", G.Sage, t));
            if (st.UpdateAvailable && st.Latest is { } latest) s.Children.Add(G.Key($"Update to {latest}", () => { _ = um.InstallEngineAsync(true); }, G.KeyKind.Graphite));
        }
        else s.Children.Add(G.Key("Install the engine", () => { _ = um.InstallEngineAsync(false); }, G.KeyKind.Graphite));
        if (um.InstallError is { } err) s.Children.Add(G.Text(err, 12, G.Amber, wrap: true));
    }

    /// <summary>The Coding agent row: Connected, a Connect key, or Claude Code isn't here and the server to add by hand.</summary>
    public static void Agent(UpgradeModel um, StackPanel s)
    {
        var a = um.Agent;
        switch (a.Kind)
        {
            case AgentKind.Hidden:
                s.Children.Add(G.Text("Connects once the engine is installed.", 12.5, G.Ink3));
                break;
            case AgentKind.Connected:
                s.Children.Add(Line("", G.Sage, G.Text("Connected to Claude Code", 13, G.Ink)));
                break;
            case AgentKind.NotFound:
                s.Children.Add(G.Text("Claude Code wasn't found. Add this server to your agent's MCP settings:", 12.5, G.Ink2, wrap: true));
                if (a.Config is { } cfg) s.Children.Add(Parts.CommandWell(cfg));
                break;
            default:
                s.Children.Add(G.Key(um.Connecting ? "Connecting…" : "Connect it to Claude Code", () => { _ = um.ConnectAgentAsync(); }, G.KeyKind.Graphite, !um.Connecting && !um.Installing));
                if (a.Note is { } n) s.Children.Add(G.Text(n, 12, G.Amber, wrap: true));
                break;
        }
    }
}
