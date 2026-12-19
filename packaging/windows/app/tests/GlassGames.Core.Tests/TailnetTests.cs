using System.Text.Json;
using GlassGames.Engine;
using GlassGames.Manage;
using GlassGames.ViewModels;

namespace GlassGames.Tests;

/// <summary>The Studio tab's Tailscale card and tailnet list: ggd's JSON, the words, the confirmations, the ggd arguments.</summary>
internal static class TailnetTests
{
    private static JsonElement Obj(string json) => JsonDocument.Parse(json).RootElement.Clone();

    private const string List = """
        {"tailnet":{"name":"tail1234.ts.net","studio":"glassgames.tail1234.ts.net","hostTailnet":"tailhost.ts.net","sameTailnet":false,"entries":[
          {"key":"sam@example.com","kind":"person","name":"sam@example.com","login":"sam@example.com","devices":[{"name":"sams-laptop","os":"macOS","online":true},{"name":"sams-phone","online":false}],"online":true,"access":"allowed","role":"dev"},
          {"key":"ada@example.com","kind":"person","name":"ada@example.com","login":"ada@example.com","devices":[],"online":false,"access":"allowed","role":"owner","studioOwner":true},
          {"key":"lee@example.com","kind":"person","name":"lee@example.com","login":"lee@example.com","devices":[{"name":"lees-desktop","os":"windows","online":true}],"online":true,"access":"denied"},
          {"key":"machine:build-box-1a2b3c","kind":"machine","name":"build-box","nodeId":"n1","tags":["tag:buildbox"],"os":"linux","devices":[{"name":"build-box","os":"linux","online":true}],"online":true,"access":"default"},
          {"key":"machine:sams-mini-9f8e7d","kind":"machine","name":"sams-mini","tags":["tag:sams-mini"],"devices":[],"online":false,"access":"allowed","role":"dev","claimedBy":"sam@example.com"}]}}
        """;

    public static void Run()
    {
        var v = Tailnet.Decode(Obj(List));
        T.Check(v is { Name: "tail1234.ts.net", Studio: "glassgames.tail1234.ts.net", HostTailnet: "tailhost.ts.net", SameTailnet: false, Mismatch: true } && v.Entries.Count == 5, "the tailnet list reads, with the other-tailnet flag");
        T.Check(v.Entries[0].Detail == "sams-laptop, sams-phone" && v.Entries[0].Allowed && v.Entries[0].FixedLabel is null, "a person's second line is their device names");
        T.Check(v.Entries[1].StudioOwner && v.Entries[1].FixedLabel == "Owner: change in People", "an owner row has no control, only a label");
        T.Check(v.Entries[2].Access == "denied" && v.Entries[2].Role is null, "a denied row reads as denied");
        T.Check(v.Entries[2].DenyCaption == "Deny (you set it)" && v.Entries[3].DenyCaption is null && v.Entries[0].DenyCaption is null, "a Deny the host set reads apart from a default Deny");
        T.Check(v.Entries[3].IsMachine && v.Entries[3].Detail == "tag:buildbox · Linux" && v.Entries[3].Access == "default", "a machine's second line is its tags and OS");
        T.Check(v.Entries[4].FixedLabel == "Comes in as sam@example.com", "a claimed machine says who it comes in as");
        var same = Tailnet.Decode(Obj("""{"tailnet":{"name":"tail1234.ts.net","studio":"glassgames.tail1234.ts.net","entries":[]}}"""));
        T.Check(!same.Mismatch && same.HostTailnet is null && same.Entries.Count == 0, "no Tailscale on this computer: no warning, an empty list");
        try { Tailnet.Decode(Obj("""{"nope":1}""")); T.Check(false, "a tailnet answer with no tailnet is refused"); }
        catch (GgdException e) { T.Check(e.Message.Contains("can't read"), "a tailnet answer with no tailnet is refused"); }

        T.Check(Tailnet.OnLine("tail1234.ts.net", "glassgames.tail1234.ts.net") == "The studio is on tail1234.ts.net as glassgames.tail1234.ts.net.", "the Tailscale line");
        T.Check(Tailnet.MismatchLine("tailhost.ts.net") == "This computer is on tailhost.ts.net, so its devices can't reach the studio.", "the warning line");
        T.Check(Tailnet.MoveBody("tail1234.ts.net") == "The studio signs out of tail1234.ts.net and signs in again with the account you choose. Everyone in the studio is disconnected; machines allowed on tail1234.ts.net and open invite codes are removed.", "the move confirmation's words");
        T.Check(Tailnet.DoneLine("tail5678.ts.net") == "The studio is on tail5678.ts.net now.", "the done line");

        var mv = Tailnet.DecodeMove(Obj("""{"move":{"from":"tail1234.ts.net","state":"sign-in","url":"https://login.tailscale.com/a/abc123","notes":["one","two"]}}"""));
        T.Check(mv is { From: "tail1234.ts.net", State: "sign-in" } && mv.Notes.SequenceEqual(["one", "two"]) && Tailnet.SafeSignIn(mv.Url) == mv.Url, "a move answer reads");
        T.Check(Tailnet.DecodeMove(Obj("""{"move":{"from":null,"state":"done","tailnet":"tail5678.ts.net","notes":[]}}""")) is { From: null, State: "done", Tailnet: "tail5678.ts.net" }, "a finished move reads, with no origin");
        T.Check(Tailnet.SafeSignIn("https://evil.example.com/a/abc") is null && Tailnet.SafeSignIn("http://login.tailscale.com/a/abc") is null
            && Tailnet.SafeSignIn("https://login.tailscale.com.evil.example/a") is null && Tailnet.SafeSignIn("https://login.tailscale.com/a/x y") is null
            && Tailnet.SafeSignIn("https://login.tailscale.com@evil.example/") is null && Tailnet.SafeSignIn(null) is null, "only Tailscale's own sign-in address is opened");
        var s1 = Obj("""{"tailscale":{"online":true,"tailnet":"tail1234.ts.net"}}""");
        var s2 = Obj("""{"tailscale":{"online":true,"tailnet":"tail5678.ts.net"}}""");
        var s3 = Obj("""{"tailscale":{"online":false,"tailnet":"tail5678.ts.net"}}""");
        T.Check(!Tailnet.Moved(s1, "tail1234.ts.net") && Tailnet.Moved(s2, "tail1234.ts.net") && !Tailnet.Moved(s3, "tail1234.ts.net") && !Tailnet.Moved(Obj("""{"ok":true}"""), "x"), "the move is done only when online on a different tailnet");

        var sam = v.Entries[0] with { Access = "default", Role = null };
        var one = Tailnet.AllowSteps(sam, "dev");
        T.Check(one.Count == 1 && one[0].Title == "Allow sam@example.com as Dev?" && one[0].Body == "They can join the studio from any device signed in as them.", "allowing a person asks once");
        var machine = Tailnet.AllowSteps(v.Entries[3], "viewer");
        T.Check(machine.Count == 1 && machine[0].Title == "Allow build-box as Viewer?" && machine[0].Body == "Only this machine comes in; others with its tags don't.", "allowing a machine says only this machine comes in");
        var three = Tailnet.AllowSteps(v.Entries[2], "dev");
        T.Check(three.Count == 3 && three[0].Title == "You set lee@example.com to Deny. Allow them anyway?" && three[1].Title == "Are you sure? lee@example.com gets into the studio as Dev." && three[2].Title == "Allow lee@example.com as Dev?", "allowing a denied row asks three times, in order");

        T.Check(Tailnet.AllowArgs(sam, "viewer").SequenceEqual(["host", "tailnet", "allow", "--role", "viewer", "--", "sam@example.com"]), "an allow has no --after-deny for a row never denied");
        T.Check(Tailnet.AllowArgs(v.Entries[2], "dev").SequenceEqual(["host", "tailnet", "allow", "--role", "dev", "--after-deny", "--", "lee@example.com"]), "an allow after a Deny carries --after-deny");
        T.Check(Ggd.CallArgs(Tailnet.AllowArgs(v.Entries[2], "dev")).SequenceEqual(["host", "tailnet", "allow", "--role", "dev", "--after-deny", "--json", "--", "lee@example.com"]), "--json goes before the key");
        T.Check(Tailnet.DenyArgs(sam).SequenceEqual(["host", "tailnet", "deny", "--", "sam@example.com"]), "a deny names only the key");
        T.Check(Tailnet.MoveArgs(null).SequenceEqual(["host", "tailscale", "move", "--no-wait"]) && Tailnet.MoveArgs(@"C:\keys\ts.key").SequenceEqual(["host", "tailscale", "move", "--no-wait", "--auth-key-file", @"C:\keys\ts.key"]), "a move, with or without an auth key file");

        // Fake seeds: the default list never allows anyone by itself, and the seed kinds draw.
        var m = new ManageModel();
        T.Check(m.Tailnet is null || m.Tailnet.Entries.All(e => e.Access != "allowed" || e.Role is not null), "seeded allowed rows carry a role");
    }
}
