using GlassGames.ViewModels;
using Microsoft.UI.Xaml.Controls;

namespace GlassGames.App;

/// <summary>The License card's two actions (Mac: Delivery.swift), shared by the badge's popover and the key card.</summary>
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

    /// <summary>"Install the engine", or its installed version with Update; ggd does the verified download.</summary>
    public static void Engine(UpgradeModel um, StackPanel s)
    {
        um.EnsureEngineState();
        if (um.EngineState is { Installed: true } st)
        {
            s.Children.Add(G.Text($"Engine {st.Version} is installed", 12.5, G.Ink));
            if (st.UpdateAvailable && st.Latest is { } latest) s.Children.Add(G.Key($"Update to {latest}", () => { _ = um.InstallEngineAsync(true); }, G.KeyKind.Graphite, !um.Installing));
            if (!st.Mcp) s.Children.Add(G.Key("Connect it to Claude Code", () => { _ = um.ConnectAgentAsync(); }, G.KeyKind.Quiet, !um.Installing));
        }
        else s.Children.Add(G.Key("Install the engine", () => { _ = um.InstallEngineAsync(false); }, G.KeyKind.Graphite, !um.Installing));
        if (um.Installing) s.Children.Add(G.Text(um.InstallLine, 11.5, G.Ink3));
        else if (um.InstallError is { } err) s.Children.Add(G.Text(err, 11.5, G.Amber, wrap: true));
    }
}
