using System.Text.Json;
using GlassGames.Engine;
using GlassGames.Manage;

namespace GlassGames.Tests;

/// <summary>ggd's JSON, as the Mac's check-engine.swift reads it, and the plain words made of it.</summary>
internal static class JsonWords
{
    private static JsonElement Obj(string json) => JsonDocument.Parse(json).RootElement.Clone();

    public static void Run()
    {
        var made = ManageJson.DecodeInvite(Obj("""{"invite":{"id":"K7QM2D","code":"K7QM-2DXR-9PFA-3HWE","role":"dev","expires":1765843200,"line":"ggd join K7QM-2DXR-9PFA-3HWE"}}"""));
        T.Check(made.Code == "K7QM-2DXR-9PFA-3HWE" && made.Line == "ggd join K7QM-2DXR-9PFA-3HWE" && made.Expires == 1765843200, "a new invite: code, line and expiry");
        var list = ManageJson.DecodeInvites(Obj("""{"invites":[{"id":"K7QM2D","role":"dev","created":1765756800,"expires":1765843200,"used":false}]}"""));
        T.Check(list.Count == 1 && list[0].Code is null && list[0].Used == false, "the invite list has no codes");
        var reqs = ManageJson.DecodeRequests(Obj("""{"requests":[{"id":"r1","kind":"person","login":"sam@example.com","name":"Sam","machine":"sams-laptop","os":"macOS","role":"dev","check":"7F3A","at":1765760000},{"id":"r2","kind":"machine","machine":"build-box","tags":["tag:buildbox"],"os":"windows","role":"dev","at":1765760100}]}"""));
        T.Check(reqs.Count == 2 && reqs[0].Who == "sam@example.com" && !reqs[0].IsMachine && reqs[0].Check == "7F3A", "a person's request is named by login, with its check value");
        T.Check(reqs[1].Who == "build-box" && reqs[1].IsMachine && reqs[1].Tags!.SequenceEqual(["tag:buildbox"]), "a machine's request is named by machine, with its tags");
        var p = ManageJson.DecodePeople(Obj("""{"people":{"owner@example.com":"owner","sam@example.com":"dev"},"devices":{"tag:buildbox":"machine:build-box"}}"""));
        T.Check(p.Map["sam@example.com"] == "dev" && p.Devices["tag:buildbox"] == "machine:build-box", "people and devices");
        T.Check(ManageJson.DecodePeople(Obj("""{"people":{"a@example.com":"owner"}}""")).Devices.Count == 0, "people with no devices key");
        var st = ManageJson.DecodeSettings(Obj("""{"layout":"minimal","window":"full","agent":"claude","bypass":false,"default":true,"ownWindows":true}"""));
        T.Check(st is { Layout: "minimal", Window: "full", Agent: "claude", Bypass: false, OwnWindows: true }, "settings");
        var bare = ManageJson.DecodeSettings(Obj("""{"bypass":false}"""));
        T.Check(bare.Layout is null && bare.Agent is null, "settings with nothing chosen yet");
        try { ManageJson.DecodeInvites(Obj("""{"invites":[{"role":"dev"}]}""")); T.Check(false, "an invite with no id is refused"); }
        catch (GgdException e) { T.Check(e.Message.Contains("can't read"), "an invite with no id is refused"); }

        // A failure is {"error":"message"} with a nonzero exit; the line never carries a token.
        string Fail(int code, string o, string e) { try { ManageJson.Object(code, o, e); return "no throw"; } catch (GgdException x) { return x.Message; } }
        T.Check(Fail(1, """{"error":"no such request r9"}""", "") == "no such request r9", "a failed call says why");
        T.Check(Fail(2, "", "\nboom\nmore") == "boom", "a failed call with no JSON: the first line of stderr");
        var tok = Fail(1, """{"error":"denied with tskey-auth-k1234567890abcdef and Bearer abc.def.ghi and ghp_abcdefghijklmnop1234"}""", "");
        T.Check(!tok.Contains("tskey") && !tok.Contains("abc.def") && !tok.Contains("ghp_") && tok.Contains("[hidden]"), $"tokens in an error are hidden: {tok}");
        T.Check(Fail(0, "not json", "") == "ggd gave an answer this app can't read", "a success with no object is unreadable");
        T.Check(Text.Plain("the code is 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 ok") == "the code is [hidden] ok", "a long hex string is hidden");
        T.Check(Text.Plain("Sam can't join: sams-laptop.tail1234.ts.net is offline") == "Sam can't join: sams-laptop.tail1234.ts.net is offline", "names and hosts are kept");
        T.Check(Text.Plain(new string('x', 10) + " " + new string('y', 200)).Length <= 160 && Text.Plain("a\u0007b\nc") == "a b c", "control characters go and long lines are cut");
        var t0 = DateTimeOffset.FromUnixTimeSeconds(1_000_000);
        T.Check(Text.When(1_000_000 + 2 * 3600, t0) == "in 2 hours" && Text.When(1_000_000 - 150, t0) == "3 minutes ago" && Text.When(1_000_010, t0) == "in a moment" && Text.When(999_990, t0) == "just now" && Text.When(1_000_000 + 3 * 86_400, t0) == "in 3 days", "times read as a person says them");

        // ggd host status, as lines.
        var lines = ManageJson.Lines(Obj("""{"ok":true,"container":{"state":"running","version":"0.2.5"},"tailscale":{"online":true,"loginNeeded":false,"dnsName":"glassgames.tail1234.ts.net"},"people":{"ada@example.com":"owner","sam@example.com":"dev","kim@example.com":"viewer"},"supervisor":true}"""));
        T.Check(lines.Select(l => l.Text).SequenceEqual(["The studio is running.", "Container: running, version 0.2.5", "Tailscale: online as glassgames.tail1234.ts.net", "Who may join: ada@example.com (owner), kim@example.com (viewer), sam@example.com (dev)", "Supervisor: yes"]) && lines.All(l => !l.Warn), "the studio's status as plain lines");
        var warn = ManageJson.Lines(Obj("""{"ok":false,"todo":"start Docker","tailscale":{"online":false,"loginNeeded":true},"people":3}"""));
        T.Check(warn[0] is { Text: "The studio isn't ready.", Warn: true } && warn[1].Text == "To do: start Docker" && warn[2].Text == "Tailscale: needs sign-in" && warn[3].Text == "Who may join: 3 people", "a studio that isn't ready says so");

        // ggd setup --json.
        const string report = """
            Some banner
            {"mode":"host","complete":false,"steps":[{"id":"repo","title":"Find the game's repo","status":"done","detail":"~/GlassGames/my-game","outward":false},
              {"id":"github-invites","title":"Invite each person","status":"needed","detail":"nobody","command":"ggd host people add","outward":true}],
             "urls":["https://login.tailscale.com/a/abc"],"next":"ggd host up","joinLine":"curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo studio:my-game","standUp":true}
            """;
        var r = SetupReport.Parse(report);
        T.Check(r is { Mode: "host", Complete: false, StandUp: true } && r.Steps.Count == 2 && r.Steps[1] is { Outward: true, Command: "ggd host people add" } && r.Urls.Count == 1 && r.JoinLine!.Contains("--join glassgames"), "setup's report reads, from the first brace");
        T.Check(SetupReport.Parse("no json here") is null && SetupReport.Parse("""{"complete":true}""") is null && SetupReport.Parse("""{"complete":"yes","steps":[]}""") is null, "text with no report, or a broken one, reads as none");
        T.Check(SetupReport.Parse("""{"complete":true,"steps":[],"urls":[]}""") is { Complete: true, JoinLine: null, StandUp: null }, "an older ggd's report (no joinLine or standUp) reads");
        try { Ggd.Decode(new RunResult(1, "", "error: Docker isn't running\n")); T.Check(false, "a failed setup throws"); }
        catch (GgdException e) { T.Check(e.Message == "Docker isn't running", "a setup failure says why in a sentence"); }
        T.Check(Installer.Named(new RunResult(0, "0.2.7\n", "")) == "ggd 0.2.7" && Installer.Named(new RunResult(0, "ggd 0.2.7", "")) == "ggd 0.2.7" && Installer.Named(new RunResult(1, "0.2.7", "")) is null, "ggd --version is shown as ggd 0.2.7");
    }
}
