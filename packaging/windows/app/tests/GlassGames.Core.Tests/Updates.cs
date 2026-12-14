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
        public Task<StagedUpdate?> StageAsync(bool auto) { Stages++; LastAuto = auto; return Task.FromResult(staged); }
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
        var held = UpdateJson.Staged(Ok("""{"ok":true,"available":true,"latest":"0.3.0","staged":null,"reason":"people are connected"}"""));
        T.Check(held is { Ok: true, Path: null, Reason: "people are connected" }, "an automatic update that held back says why");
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
        string? launched = null;
        var eng = new Fake(info, new StagedUpdate(true, "win-msi", "0.3.0", @"C:\Users\a\AppData\Local\glassgames\update\staged\ggd-win-x64.msi", "0.3.0", null, null, null, null));
        var m = new UpdateModel(eng, p => { launched = p; return true; });
        await m.LookAsync(false);
        T.Check(m.State == UpdateState.Available && m.Version == "0.3.0" && m.Notes == "Faster.", "the banner offers 0.3.0 with its notes");
        m.NotNow();
        await m.LookAsync(false);
        T.Check(m.State == UpdateState.Idle, "Not now keeps the banner away for that version");
        var m2 = new UpdateModel(eng, p => { launched = p; return true; });
        await m2.LookAsync(false);
        await m2.UpdateAsync(null);
        T.Check(launched is not null && launched.EndsWith("ggd-win-x64.msi") && eng.LastAuto == false && m2.State == UpdateState.Working, "Update stages the verified MSI and hands it to the installer");
        launched = null;
        var m3 = new UpdateModel(eng, p => { launched = p; return true; });
        await m3.LookAsync(false);
        await m3.UpdateAsync("This copy of GlassGames wasn't installed by its installer");
        T.Check(m3.State == UpdateState.Failed && m3.Message.Contains("wasn't installed") && launched is null && eng.Stages == 1, "a copy that can't update itself says so, and fetches nothing");
        var bad = new Fake(info, new StagedUpdate(false, null, null, null, null, null, null, null, "REFUSED: the Authenticode signature of ggd-win-x64.msi is HashMismatch. Nothing was changed."));
        var m4 = new UpdateModel(bad, p => { launched = p; return true; });
        await m4.LookAsync(false);
        await m4.UpdateAsync(null);
        T.Check(m4.State == UpdateState.Failed && m4.Message.Contains("HashMismatch") && launched is null, "a refused update shows ggd's reason and installs nothing");
        var hold = new Fake(info, held);
        var m5 = new UpdateModel(hold, p => { launched = p; return true; });
        await m5.LookAsync(false);
        await m5.UpdateAsync(null, auto: true);
        T.Check(m5.State == UpdateState.Available && hold.LastAuto == true && launched is null, "an automatic try held back leaves the banner for the person to choose");
        await m5.SetAutoInstallAsync(true);
        await m5.SetAutoCheckAsync(false);
        T.Check(m5.Settings is { AutoCheck: false, AutoInstall: true }, "the two settings are written through ggd");

        // The installer line: msiexec quietly, the bridge again, the app again; only plain paths.
        var line = UpdateInstaller.UpgradeLine(@"C:\Windows\System32\cmd.exe", @"C:\Windows\System32\msiexec.exe", @"C:\Users\a\AppData\Local\glassgames\update\staged\ggd-win-x64.msi", @"C:\Users\a\AppData\Local\Programs\ggd\GlassGames.exe", @"C:\Users\a\AppData\Local\Programs\ggd\ggd.exe");
        T.Check(line is { } l && l.File.EndsWith("cmd.exe") && l.Arguments.Contains("/i \"C:\\Users\\a\\AppData\\Local\\glassgames\\update\\staged\\ggd-win-x64.msi\" /qn /norestart") && l.Arguments.Contains("bridge restart") && l.Arguments.Contains("start \"\" \"C:\\Users\\a\\AppData\\Local\\Programs\\ggd\\GlassGames.exe\""), "the installer line is msiexec /i … /qn, the bridge restart, then the app");
        T.Check(UpdateInstaller.UpgradeLine(@"C:\Windows\System32\cmd.exe", @"C:\Windows\System32\msiexec.exe", @"C:\x\a&calc.msi", @"C:\a\GlassGames.exe", @"C:\a\ggd.exe") is null
            && UpdateInstaller.UpgradeLine(@"C:\Windows\System32\cmd.exe", @"C:\Windows\System32\msiexec.exe", @"C:\x\a.msi", @"C:\a\%PATH%\GlassGames.exe", @"C:\a\ggd.exe") is null
            && UpdateInstaller.UpgradeLine(@"C:\Windows\System32\cmd.exe", @"C:\Windows\System32\msiexec.exe", @"C:\x\a.exe", @"C:\a\GlassGames.exe", @"C:\a\ggd.exe") is null
            && UpdateInstaller.UpgradeLine(@"cmd.exe", @"C:\Windows\System32\msiexec.exe", @"C:\x\a.msi", @"C:\a\GlassGames.exe", @"C:\a\ggd.exe") is null, "a path with cmd's own characters, a non-MSI, or a relative program is refused");
        T.Check(UpdateInstaller.CantSelfUpdate(@"C:\Users\a\AppData\Local\Programs\ggd\GlassGames.exe", @"C:\Users\a\AppData\Local") is null && UpdateInstaller.CantSelfUpdate(@"D:\build\GlassGames.exe", @"C:\Users\a\AppData\Local") is not null, "only an installed copy updates itself");
    }
}
