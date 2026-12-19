using System.Text.Json;
using GlassGames.Engine;

namespace GlassGames.Manage;

public sealed record TailnetDevice(string Name, string? Os, bool Online);

/// <summary>One row of "Who's on the studio's tailnet" (<c>ggd host tailnet --json</c>, src/host_tailnet.ts TailnetEntry).</summary>
public sealed record TailnetEntry(string Key, string Kind, string Name, string? Login, IReadOnlyList<string> Tags, string? Os,
    IReadOnlyList<TailnetDevice> Devices, bool Online, string Access, string? Role, string? ClaimedBy, bool StudioOwner)
{
    public bool IsMachine => Kind == "machine";
    public bool Allowed => Access == "allowed";

    /// <summary>A row the host set to Deny says so next to its Deny, so it reads apart from a default Deny.</summary>
    public string? DenyCaption => Access == "denied" ? "Deny (you set it)" : null;

    /// <summary>A row ggd's list says can't be changed here: an owner (changed under People), or a machine that comes in as a person.</summary>
    public string? FixedLabel => Role == "owner" ? "Owner: change in People" : ClaimedBy is { Length: > 0 } c ? $"Comes in as {c}" : null;

    /// <summary>The second line: a person's device names, or a machine's tags and OS.</summary>
    public string Detail => IsMachine
        ? string.Join(" · ", new[] { Tags.Count > 0 ? string.Join(", ", Tags) : null, Text.OsName(Os) }.Where(x => x is not null))
        : string.Join(", ", Devices.Select(d => d.Name));
}

public sealed record TailnetView(string? Name, string? Studio, string? HostTailnet, bool? SameTailnet, IReadOnlyList<TailnetEntry> Entries)
{
    /// <summary>This computer is signed in to a different tailnet than the studio, so its devices can't reach it.</summary>
    public bool Mismatch => SameTailnet == false;
}

/// <summary>What <c>ggd host tailscale move --no-wait --json</c> says.</summary>
public sealed record TailnetMove(string? From, string State, string? Url, string? Tailnet, string? DnsName, IReadOnlyList<string> Notes);

/// <summary>One yes the person gives before an Allow: a title, the words, and the key that says it.</summary>
public sealed record Confirm(string Title, string Body, string Yes);

/// <summary>The Tailscale card and the tailnet list: what ggd says, the words, and the confirmations. The window only draws these.</summary>
public static class Tailnet
{
    private const string Unreadable = "ggd gave an answer this app can't read";

    public const string ListLine = "Nobody gets in by being on the tailnet: everyone starts at Deny.";
    public const string Empty = "Nobody else is on the studio's tailnet.";
    public const string MoveTitle = "Move the studio to another tailnet?";
    public const string Waiting = "Waiting for the studio's sign-in";

    public static string OnLine(string? tailnet, string? dns) =>
        $"The studio is on {tailnet ?? "its tailnet"}" + (dns is { Length: > 0 } ? $" as {dns}." : ".");

    public static string MismatchLine(string? host) => $"This computer is on {host}, so its devices can't reach the studio.";

    public static string MoveBody(string? tailnet) =>
        $"The studio signs out of {tailnet ?? "its tailnet"} and signs in again with the account you choose. Everyone in the studio is disconnected; machines allowed on {tailnet ?? "its tailnet"} and open invite codes are removed.";

    public static string DoneLine(string? tailnet) => $"The studio is on {tailnet ?? "the new tailnet"} now.";

    private static string? S(JsonElement o, string k) => o.TryGetProperty(k, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
    private static bool? B(JsonElement o, string k) => o.TryGetProperty(k, out var p) && p.ValueKind is JsonValueKind.True or JsonValueKind.False ? p.GetBoolean() : null;

    private static IReadOnlyList<string> Strings(JsonElement o, string k) =>
        o.TryGetProperty(k, out var a) && a.ValueKind == JsonValueKind.Array
            ? a.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => Text.Plain(x.GetString()!)).ToList() : [];

    public static TailnetView Decode(JsonElement o)
    {
        if (!o.TryGetProperty("tailnet", out var t) || t.ValueKind != JsonValueKind.Object) throw new GgdException(Unreadable);
        var list = new List<TailnetEntry>();
        if (t.TryGetProperty("entries", out var es) && es.ValueKind == JsonValueKind.Array)
            foreach (var e in es.EnumerateArray())
            {
                if (e.ValueKind != JsonValueKind.Object || S(e, "key") is not { } key || S(e, "kind") is not { } kind || S(e, "name") is not { } name) throw new GgdException(Unreadable);
                var devs = new List<TailnetDevice>();
                if (e.TryGetProperty("devices", out var ds) && ds.ValueKind == JsonValueKind.Array)
                    foreach (var d in ds.EnumerateArray())
                        if (d.ValueKind == JsonValueKind.Object && S(d, "name") is { } dn) devs.Add(new TailnetDevice(Text.Plain(dn), S(d, "os"), B(d, "online") == true));
                var access = S(e, "access") is "allowed" or "denied" ? S(e, "access")! : "default";
                list.Add(new TailnetEntry(key, kind, Text.Plain(name), S(e, "login"), Strings(e, "tags"), S(e, "os"), devs, B(e, "online") == true,
                    access, S(e, "role"), S(e, "claimedBy"), B(e, "studioOwner") == true));
            }
        return new TailnetView(S(t, "name"), S(t, "studio"), S(t, "hostTailnet"), B(t, "sameTailnet"), list);
    }

    public static TailnetMove DecodeMove(JsonElement o)
    {
        if (!o.TryGetProperty("move", out var m) || m.ValueKind != JsonValueKind.Object || S(m, "state") is not { } state) throw new GgdException(Unreadable);
        return new TailnetMove(S(m, "from"), state, S(m, "url"), S(m, "tailnet"), S(m, "dnsName"), Strings(m, "notes"));
    }

    /// <summary>The sign-in link, only when it is Tailscale's own login address (the same check as SetupLines.SignInUrl); else null and nothing opens.</summary>
    public static string? SafeSignIn(string? url) =>
        url is not null && url.StartsWith("https://login.tailscale.com/", StringComparison.Ordinal) && !url.Any(c => c <= ' ' || c == 127)
            && Uri.TryCreate(url, UriKind.Absolute, out var u) && u.Host == "login.tailscale.com" && u.Scheme == "https" ? url : null;

    /// <summary>The studio has signed in to a different tailnet than it left, from <c>ggd host status --json</c>.</summary>
    public static bool Moved(JsonElement status, string? from) =>
        status.TryGetProperty("tailscale", out var t) && t.ValueKind == JsonValueKind.Object && B(t, "online") == true
            && S(t, "tailnet") is { Length: > 0 } now && now != from;

    public static string? NewTailnet(JsonElement status) =>
        status.TryGetProperty("tailscale", out var t) && t.ValueKind == JsonValueKind.Object ? S(t, "tailnet") : null;

    /// <summary>The confirmations before an Allow, in order. A default row asks once; a row the host set to Deny asks exactly twice (never a third), and only after both does the allow run (with --after-deny).</summary>
    public static IReadOnlyList<Confirm> AllowSteps(TailnetEntry e, string role)
    {
        var steps = new List<Confirm>();
        var roleName = Text.RoleName(role);
        if (e.Access == "denied")
        {
            steps.Add(new Confirm($"You set {e.Name} to Deny. Allow them anyway?", "", "Allow anyway"));
            steps.Add(new Confirm($"Are you sure? {e.Name} gets into the studio as {roleName}.", "", "Yes, allow"));
            return steps;
        }
        steps.Add(new Confirm($"Allow {e.Name} as {roleName}?",
            e.IsMachine ? "Only this machine comes in; others with its tags don't." : "They can join the studio from any device signed in as them.", "Allow"));
        return steps;
    }

    /// <summary>The ggd words for an allow (--after-deny only for a row the host set to Deny).</summary>
    public static string[] AllowArgs(TailnetEntry e, string role) =>
        e.Access == "denied" ? ["host", "tailnet", "allow", "--role", role, "--after-deny", "--", e.Key] : ["host", "tailnet", "allow", "--role", role, "--", e.Key];

    public static string[] DenyArgs(TailnetEntry e) => ["host", "tailnet", "deny", "--", e.Key];

    public static string[] MoveArgs(string? authKeyFile) =>
        authKeyFile is { Length: > 0 } ? ["host", "tailscale", "move", "--no-wait", "--auth-key-file", authKeyFile] : ["host", "tailscale", "move", "--no-wait"];
}
