using GlassGames.Licensing;
using GlassGames.ViewModels;

namespace GlassGames.Tests;

/// <summary>The Engine tab: what buying does next, the Coding agent row, and that only a newly saved license starts it.</summary>
internal static class EngineTabTests
{
    private static string Tmp(string name) => Path.Combine(Path.GetTempPath(), "gg-tests-" + Guid.NewGuid().ToString("N"), name);

    private static async Task<bool> Until(Func<bool> done)
    {
        for (var i = 0; i < 100 && !done(); i++) await Task.Delay(20);
        return done();
    }

    public static async Task RunAsync()
    {
        // The decision (docs/studio-manager.md, "Buying installs it").
        T.Check(EngineTab.Decide(null) == AutoStep.Install, "buying with no word from ggd installs the engine (and connects it)");
        T.Check(EngineTab.Decide(new EngineStatus(false, null, null, false, false)) == AutoStep.Install, "not installed: install");
        T.Check(EngineTab.Decide(new EngineStatus(true, "0.1.0", null, false, false)) == AutoStep.Register, "installed but not connected: connect it");
        T.Check(EngineTab.Decide(new EngineStatus(true, "0.1.0", "0.2.0", true, true)) == AutoStep.None, "installed and connected: nothing, even with an update waiting");

        T.Check(EngineTab.Decide(null, false) == AutoStep.None && EngineTab.Decide(new EngineStatus(false, null, null, false, false), false) == AutoStep.None, "the same key saved again installs nothing: a removed engine stays removed");
        T.Check(!EngineTab.IsNew(" gge1.abc\n", "gge1.abc") && EngineTab.IsNew(null, "gge1.abc") && EngineTab.IsNew("gge1.abc", "gge1.abd"), "a key is new unless it equals the saved one, trimmed");

        // The Coding agent row.
        var installed = new EngineStatus(true, "0.1.0", null, false, false);
        T.Check(EngineTab.Agent(null, null, null, null).Kind == AgentKind.Hidden && EngineTab.Agent(new EngineStatus(false, null, null, false, false), "registered", null, null).Kind == AgentKind.Hidden, "no Coding agent row until the engine is installed");
        T.Check(EngineTab.Agent(installed with { Mcp = true }, null, null, null).Kind == AgentKind.Connected && EngineTab.Agent(installed, "registered", null, null).Kind == AgentKind.Connected, "connected: from the status or from the answer");
        var nf = EngineTab.Agent(installed, "no-agent", "{ }", "x");
        T.Check(nf is { Kind: AgentKind.NotFound, Config: "{ }" }, "Claude Code wasn't found: the server to add by hand is shown");
        T.Check(EngineTab.Agent(installed, "failed", "{ }", "claude mcp add failed: x") is { Kind: AgentKind.Connect, Note: "claude mcp add failed: x" } && EngineTab.Agent(installed, "not-asked", null, null) is { Kind: AgentKind.Connect, Note: null }, "otherwise Connect, with why the last try failed");

        // A license newly saved starts it, once; a reload, a sync and a failed unlock don't.
        var now = DateTimeOffset.FromUnixTimeSeconds(1_780_000_000);
        var engineFile = Tmp("engine-license"); var memberFile = Tmp("membership-license");
        GgEnv.Get = n => n switch { "GG_LICENSE_PUBKEY" => Vectors.PublicKey, "GG_LICENSE_FILE" => engineFile, "GG_MEMBERSHIP_FILE" => memberFile, "GG_STORE_URL" => "https://store.test", _ => null };
        Mode.Now = () => now;
        var seen = new List<AutoStep>();
        var status = new EngineStatus(false, null, null, false, false);
        var um = new UpgradeModel(AppSettings.Memory()) { ReadStatus = () => Task.FromResult<EngineStatus?>(status), OnAuto = s => { seen.Add(s); return Task.CompletedTask; } };
        um.Reload();
        await um.SyncAsync();
        T.Check(um.Saved == 0 && seen.Count == 0, "nothing starts at launch, on a reload or on a sync");
        T.Check(!um.Unlock("gge1.nonsense") && um.Saved == 0, "a key that doesn't check out starts nothing");
        T.Check(um.Unlock(Vectors.Engine) && um.Saved == 1, "a pasted key opens the Engine tab");
        T.Check(await Until(() => seen.Count == 1) && seen.SequenceEqual([AutoStep.Install]), "and installs the engine without another press");
        status = new EngineStatus(true, "0.1.0", null, false, false);
        um.Handle($"glassgames://engine/unlock?license={Vectors.Member}");
        T.Check(await Until(() => seen.Count == 2) && um.Saved == 2 && seen.SequenceEqual([AutoStep.Install, AutoStep.Register]), "the unlock link on an installed but unconnected engine connects it");
        status = new EngineStatus(true, "0.1.0", null, false, true);
        um.Unlock(Vectors.MemberRenewed);
        T.Check(await Until(() => seen.Count == 3) && um.Saved == 3 && seen[2] == AutoStep.None, "installed and connected: nothing runs");
        // The engine was removed meanwhile (not installed): the same key saved again must still not bring it back.
        status = new EngineStatus(false, null, null, false, false);
        um.Unlock(Vectors.MemberRenewed);
        T.Check(await Until(() => seen.Count == 4) && um.Saved == 4 && seen[3] == AutoStep.None, "saving the same key again (a late retry, a re-clicked link) installs nothing, even with the engine removed");
        await um.RefreshMembershipAsync();
        um.Reload();
        await Task.Delay(50);
        T.Check(um.Saved == 4 && seen.Count == 4, "a refresh or a reload afterwards starts nothing");

        // The "just bought" pictures (GG_ENGINE=done) are a license newly saved: the window opens the Engine tab (it watches Saved), the key
        // card is up and the install runs. They were the Games tab with no card in the 0.3.0 review, because the demo never counted the save.
        string? demo = null, plan = null, pop = null;
        GgEnv.Get = n => n switch { "GG_FAKE" => "1", "GG_ENGINE" => demo, "GG_PLAN" => plan, "GG_POPOVER" => pop, _ => null };
        demo = "done";
        var bought = new UpgradeModel(AppSettings.Memory());
        T.Check(bought is { Saved: 1, Installing: true } && bought.Note is { Plan: Plan.Engine } && bought.Engine is not null, "the just-bought demo (engine) opens the Engine tab with the key card and the install running");
        plan = "annual";
        var boughtMember = new UpgradeModel(AppSettings.Memory());
        T.Check(boughtMember is { Saved: 1, Installing: true } && boughtMember.Note is { Plan: Plan.Annual } && boughtMember.Member is not null, "the just-bought demo (membership) does too");
        plan = null; demo = "ended"; pop = "1";
        var endedNote = new UpgradeModel(AppSettings.Memory());
        T.Check(endedNote.Ended is not null && endedNote.RenewalNote == UpgradeModel.RenewLater, "the ended demo carries the renewal note the badge shows under it (there is no popover)");
        pop = null;
        var endedPlain = new UpgradeModel(AppSettings.Memory());
        T.Check(endedPlain.Ended is not null && endedPlain.RenewalNote is null, "without GG_POPOVER the ended badge has no note");
        GgEnv.Get = _ => null;
    }
}
