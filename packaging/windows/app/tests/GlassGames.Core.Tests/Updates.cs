using GlassGames.Engine;
using GlassGames.Updates;

namespace GlassGames.Tests;

/// <summary>The update decisions, as the Mac's check-engine.swift and test/update.test.ts have them.</summary>
internal static class UpdateChecks
{
    private static RunResult Ok(string json) => new(0, json + "\n", "");

    private sealed class Fake(UpdateInfo? info, StagedUpdate? staged) : IUpdateEngine
    {
        public int Checks, Stages;
        public bool? LastAuto;
        public UpdateSettings Settings = new(true, false, false);
        public Task<UpdateInfo?> CheckAsync(bool force) { Checks++; return Task.FromResult(info); }
        public Task<StagedUpdate?> InstallAsync(bool auto) { Stages++; LastAuto = auto; return Task.FromResult(staged); }
        public Task<UpdateSettings?> SettingsAsync(bool? c, bool? i)
        {
            Settings = new UpdateSettings(c ?? Settings.AutoCheck, i ?? Settings.AutoInstall, false);
            return Task.FromResult<UpdateSettings?>(Settings);
        }
    }

    public static async Task RunAsync()
    {
        T.Check(SemVer.Parse("0.10.0")! > SemVer.Parse("0.9.9") && SemVer.Parse("ggd 0.2.8") is { } a && a.CompareTo(SemVer.Parse("0.2.8")!.Value) == 0, "versions compare as semver, with or without ggd's name");
        T.Check(SemVer.Parse("1.0.0-rc.2")! < SemVer.Parse("1.0.0-rc.10") && SemVer.Parse("1.0.0-rc.9")! < SemVer.Parse("1.0.0") && SemVer.Parse("banana") is null && SemVer.Parse("1.2") is null, "a pre-release is below its release; nonsense isn't a version");
        T.Check(UpdateInstaller.BundledIsNewer("ggd 0.3.0", "ggd 0.2.8") && !UpdateInstaller.BundledIsNewer("ggd 0.2.8", "ggd 0.3.1") && !UpdateInstaller.BundledIsNewer("ggd 0.2.8", "ggd 0.2.8") && UpdateInstaller.BundledIsNewer("ggd 0.2.8", null), "the app puts its ggd in place only when it is newer: it never downgrades");

        var info = UpdateJson.Info(Ok("""{"ok":true,"current":"0.2.8","latest":"0.3.0","available":true,"notes":"Faster.","notesUrl":"https://github.com/ozx4/glassgames/releases/tag/v0.3.0","source":"cache"}"""));
        T.Check(info is { Ok: true, Available: true, Latest: "0.3.0", Notes: "Faster." }, "ggd update --check --json is read");
        var held = UpdateJson.Staged(Ok("""{"ok":true,"available":true,"latest":"0.3.0","staged":null,"installing":false,"reason":"people are connected"}"""));
        T.Check(held is { Ok: true, Path: null, Installing: false, Reason: "people are connected" }, "an automatic update that held back says why");
        var refused = UpdateJson.Staged(Ok("""{"ok":false,"error":"REFUSED: ggd-win-x64.msi is signed by CN=Evil, not Drycraf Inc. Nothing was changed."}"""));
        T.Check(refused is { Ok: false } && refused.Error!.StartsWith("REFUSED"), "a refusal's words reach the window");
        T.Check(UpdateJson.Info(new RunResult(1, "no json here", "")) is null, "no JSON from ggd is no answer");
        T.Check(UpdateJson.Settings(Ok("""{"ok":true,"autoCheck":true,"autoInstall":false,"envOptOut":false}""")) is { AutoCheck: true, AutoInstall: false }, "the two settings are read");

        // Who is offered what.
        T.Check(UpdateModel.Offers(info, null), "a newer version is offered");
        T.Check(!UpdateModel.Offers(info, "0.3.0"), "one the person put off isn't offered again");
        T.Check(!UpdateModel.Offers(info! with { Latest = "0.2.7" }, null) && !UpdateModel.Offers(info with { Latest = "0.2.8" }, null), "an older or equal version is never offered");
        T.Check(!UpdateModel.Offers(info with { Available = false }, null) && !UpdateModel.Offers(null, null) && !UpdateModel.Offers(info with { Ok = false }, null), "nothing when ggd says no, or says nothing");

        // The model: look, offer, put off, update.
        var quit = 0;
        var eng = new Fake(info, new StagedUpdate(true, "win-msi", "0.3.0", null, "0.3.0", null, null, null, null, Installing: true));
        var m = new UpdateModel(eng, () => quit++);
        await m.LookAsync(false);
        T.Check(m.State == UpdateState.Available && m.Version == "0.3.0" && m.Notes == "Faster.", "the banner offers 0.3.0 with its notes");
        m.NotNow();
        await m.LookAsync(false);
        T.Check(m.State == UpdateState.Idle, "Not now keeps the banner away for that version");
        var m2 = new UpdateModel(eng, () => quit++);
        await m2.LookAsync(false);
        await m2.UpdateAsync(null);
        T.Check(quit == 1 && eng.LastAuto == false && m2.State == UpdateState.Working, "Update has ggd verify and run the installer (ggd update app --install), and the app only quits");
        quit = 0;
        var m3 = new UpdateModel(eng, () => quit++);
        await m3.LookAsync(false);
        await m3.UpdateAsync("This copy of GlassGames wasn't installed by its installer");
        T.Check(m3.State == UpdateState.Failed && m3.Message.Contains("wasn't installed") && quit == 0 && eng.Stages == 1, "a copy that can't update itself says so, and fetches nothing");
        var bad = new Fake(info, new StagedUpdate(false, null, null, null, null, null, null, null, "REFUSED: the Authenticode signature of ggd-win-x64.msi is HashMismatch. Nothing was changed."));
        var m4 = new UpdateModel(bad, () => quit++);
        await m4.LookAsync(false);
        await m4.UpdateAsync(null);
        T.Check(m4.State == UpdateState.Failed && m4.Message.Contains("HashMismatch") && quit == 0, "a refused update shows ggd's reason and installs nothing");
        var hold = new Fake(info, held);
        var m5 = new UpdateModel(hold, () => quit++);
        await m5.LookAsync(false);
        await m5.UpdateAsync(null, auto: true);
        T.Check(m5.State == UpdateState.Available && hold.LastAuto == true && quit == 0, "an automatic try held back leaves the banner for the person to choose");
        await m5.SetAutoInstallAsync(true);
        await m5.SetAutoCheckAsync(false);
        T.Check(m5.Settings is { AutoCheck: false, AutoInstall: true }, "the two settings are written through ggd");

        // What's new opens the notes card (it used to be a dialog, which a snapshot can't draw, and the "notes" demo state was the same picture as "available").
        var mn = new UpdateModel(new Fake(info, held), () => quit++);
        mn.Seed("available");
        T.Check(mn.State == UpdateState.Available && !mn.NotesOpen && mn.Notes.Length > 0, "the available demo state has notes and shows the banner only");
        var mn2 = new UpdateModel(new Fake(info, held), () => quit++);
        mn2.Seed("notes");
        T.Check(mn2.State == UpdateState.Available && mn2.NotesOpen && mn2.Notes.Length > 0 && mn2.Version == "0.3.0", "the notes demo state opens the notes card with the release's words");
        mn2.ToggleNotes();
        T.Check(!mn2.NotesOpen, "What's new again puts the notes away");
        mn2.ToggleNotes();
        mn2.NotNow();
        T.Check(!mn2.NotesOpen && mn2.State == UpdateState.Idle, "Not now closes the notes with the offer");
        var mn3 = new UpdateModel(new Fake(info, held), () => quit++);
        mn3.ToggleNotes();
        T.Check(!mn3.NotesOpen, "there is nothing to open the notes of before an update is offered");

        // The installer is ggd's: the app has no installer line of its own to get wrong, and the rollback marker keeps it from re-installing over a rollback.
        var root = Path.Combine(Path.GetTempPath(), "gg-rb-" + Guid.NewGuid().ToString("N"));
        T.Check(!UpdateInstaller.RolledBack(root), "no rollback marker: the app may refresh ggd");
        Directory.CreateDirectory(Path.Combine(root, "glassgames", "update"));
        File.WriteAllText(Path.Combine(root, "glassgames", "update", "rollback.json"), "{\"from\":\"0.3.0\",\"to\":\"0.2.8\"}");
        T.Check(UpdateInstaller.RolledBack(root), "a rollback marker is seen, so the app leaves ggd alone");
        Directory.Delete(root, true);
        T.Check(UpdateInstaller.CantSelfUpdate(@"C:\Users\a\AppData\Local\Programs\ggd\GlassGames.exe", @"C:\Users\a\AppData\Local") is null && UpdateInstaller.CantSelfUpdate(@"D:\build\GlassGames.exe", @"C:\Users\a\AppData\Local") is not null, "only an installed copy updates itself");
    }
}
