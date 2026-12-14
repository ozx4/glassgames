using GlassGames.Licensing;

namespace GlassGames.ViewModels;

/// <summary>What buying does next (docs/studio-manager.md, "Buying installs it").</summary>
public enum AutoStep { None, Install, Register }

public enum AgentKind { Hidden, Connected, Connect, NotFound }

/// <summary>The Engine tab's Coding agent row: connected; a Connect key (with why the last try failed, if it did); or Claude Code isn't here, with the server to add by hand.</summary>
public sealed record AgentRow(AgentKind Kind, string? Config = null, string? Note = null);

/// <summary>The decisions behind the Engine tab, as pure functions.</summary>
public static class EngineTab
{
    /// <summary>
    /// A license was just saved. Not installed (or ggd couldn't say): install it and connect it to Claude Code. Installed but not
    /// connected: connect it. Installed and connected: nothing.
    /// </summary>
    public static AutoStep Decide(EngineStatus? status) =>
        status is not { Installed: true } ? AutoStep.Install : status.Mcp ? AutoStep.None : AutoStep.Register;

    /// <summary>
    /// The Coding agent row from what <c>ggd engine status</c> says and what the last install or register answered (<paramref name="mcp"/>:
    /// registered, no-agent, failed, declined, not-asked). A status that says connected wins. Nothing to connect while the engine isn't installed.
    /// </summary>
    public static AgentRow Agent(EngineStatus? status, string? mcp, string? config, string? note)
    {
        if (status is not { Installed: true }) return new AgentRow(AgentKind.Hidden);
        if (status.Mcp || mcp == "registered") return new AgentRow(AgentKind.Connected);
        if (mcp == "no-agent") return new AgentRow(AgentKind.NotFound, config);
        return new AgentRow(AgentKind.Connect, null, mcp == "failed" ? note : null);
    }
}
