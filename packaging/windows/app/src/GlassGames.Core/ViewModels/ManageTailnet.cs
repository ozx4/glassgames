using GlassGames.Engine;
using GlassGames.Manage;

namespace GlassGames.ViewModels;

public enum MoveStage { None, Waiting, Done }

/// <summary>
/// The Studio tab's Tailscale card and tailnet list (<c>ggd host tailnet</c>, <c>ggd host tailscale move</c>; src/host_tailnet.ts).
/// Nothing here allows anyone by itself: an Allow runs only from <see cref="AllowAsync"/>, which the window calls after the person's own confirmations.
/// </summary>
public sealed partial class ManageModel
{
    public TailnetView? Tailnet { get; private set; }
    /// <summary>Why the tailnet couldn't be read (shown in its card), or null.</summary>
    public string? TailnetError { get; private set; }
    /// <summary>The role chosen for a row before Allow (Dev unless picked).</summary>
    public Dictionary<string, string> TailnetRoles { get; } = [];

    public MoveStage Move { get; private set; }
    public string? MoveFrom { get; private set; }
    public string? MoveUrl { get; private set; }
    public string? MoveTailnet { get; private set; }
    public IReadOnlyList<string> MoveNotes { get; private set; } = [];

    /// <summary>The window's file picker (for an auth key file), set by the window; null where there is none.</summary>
    public Func<string, Task<string?>>? ChooseFile { get; set; }
    /// <summary>The window's way to open a link in the browser; only Tailscale's own sign-in address is ever passed.</summary>
    public Action<string>? OpenLink { get; set; }

    private CancellationTokenSource? _moving;
    /// <summary>How long the sign-in is polled (ggd host status, every 3 seconds) before the card gives up.</summary>
    public static TimeSpan MovePoll { get; set; } = TimeSpan.FromSeconds(3);
    public static TimeSpan MoveLimit { get; set; } = TimeSpan.FromMinutes(15);

    public string RoleFor(TailnetEntry e) => TailnetRoles.GetValueOrDefault(e.Key, e.Role is "viewer" or "dev" ? e.Role : "dev");

    private async Task ReadTailnetAsync()
    {
        try
        {
            Tailnet = Manage.Tailnet.Decode(await Ggd.CallAsync("host", "tailnet"));
            TailnetError = null;
        }
        catch (GgdException e) { TailnetError = e.Message; }
    }

    // MARK: Allow and Deny

    /// <summary>Runs the allow once the person has said yes to every step in <see cref="Manage.Tailnet.AllowSteps"/> (a row set to Deny needs --after-deny).</summary>
    public Task AllowAsync(TailnetEntry e, string role) => Act(Section.Studio, $"allow {e.Name}", $"tailnet-{e.Key}", async () =>
    {
        if (!Fake) await Ggd.CallAsync(Manage.Tailnet.AllowArgs(e, role));
        SetAccess(e, "allowed", role);
        TailnetError = null;
    });

    /// <summary>Deny is the safe direction: it runs at once, with no confirmation.</summary>
    public Task DenyEntryAsync(TailnetEntry e) => Act(Section.Studio, $"deny {e.Name}", $"tailnet-{e.Key}", async () =>
    {
        if (!Fake) await Ggd.CallAsync(Manage.Tailnet.DenyArgs(e));
        SetAccess(e, "denied", null);
    });

    private void SetAccess(TailnetEntry e, string access, string? role)
    {
        if (Tailnet is not { } t) return;
        Tailnet = t with { Entries = [.. t.Entries.Select(x => x.Key == e.Key ? x with { Access = access, Role = role } : x)] };
    }

    // MARK: Moving the studio

    public Task StartMoveAsync(string? authKeyFile) => Act(Section.Studio, "move the studio", "tailnet-move", async () =>
    {
        _moving?.Cancel();
        MoveFrom = Tailnet?.Name;
        MoveNotes = [];
        MoveUrl = null;
        if (Fake) { Move = MoveStage.Waiting; MoveUrl = "https://login.tailscale.com/a/0123456789ab"; return; }
        var m = Manage.Tailnet.DecodeMove(await Ggd.CallAsync(TimeSpan.FromMinutes(3), Manage.Tailnet.MoveArgs(authKeyFile)));
        MoveFrom = m.From ?? MoveFrom;
        MoveNotes = m.Notes;
        if (m.State == "done") { await FinishMoveAsync(m.Tailnet); return; }
        Move = MoveStage.Waiting;
        MoveUrl = m.State == "sign-in" ? Manage.Tailnet.SafeSignIn(m.Url) : null;
        if (m.State == "sign-in" && MoveUrl is null) { Move = MoveStage.None; throw new GgdException("ggd gave a sign-in link that isn't Tailscale's, so it was not opened."); }
        if (MoveUrl is { } u) OpenLink?.Invoke(u);
        _moving = new CancellationTokenSource();
        _ = PollMoveAsync(_moving.Token);
    });

    public void ReopenSignIn() { if (MoveUrl is { } u && Manage.Tailnet.SafeSignIn(u) is { } safe) OpenLink?.Invoke(safe); }

    public void CancelMove()
    {
        _moving?.Cancel();
        Move = MoveStage.None;
        MoveUrl = null;
        Notify();
    }

    /// <summary><c>ggd host status</c> every 3 seconds, for up to 15 minutes, until the studio is online on a tailnet other than the one it left.</summary>
    private async Task PollMoveAsync(CancellationToken ct)
    {
        var until = DateTime.UtcNow + MoveLimit;
        while (!ct.IsCancellationRequested)
        {
            try { await Task.Delay(MovePoll, ct); } catch (OperationCanceledException) { return; }
            if (DateTime.UtcNow > until)
            {
                Move = MoveStage.None;
                Errors[Section.Studio] = "Couldn't move the studio: the sign-in wasn't finished in 15 minutes.";
                Notify();
                return;
            }
            try
            {
                var s = await Ggd.CallAsync("host", "status");
                if (ct.IsCancellationRequested) return;
                if (Manage.Tailnet.Moved(s, MoveFrom)) { await FinishMoveAsync(Manage.Tailnet.NewTailnet(s)); Notify(); return; }
            }
            catch (GgdException) { /* the studio restarts while it signs in: ask again */ }
        }
    }

    private async Task FinishMoveAsync(string? tailnet)
    {
        Move = MoveStage.Done;
        MoveUrl = null;
        MoveTailnet = tailnet;
        _moving?.Cancel();
        if (!Fake) await ReadTailnetAsync();
    }

    // MARK: Sample data (GG_TAILNET=list|denied|other|moving|done)

    private void SeedTailnet()
    {
        var kind = GgEnv.NonEmpty("GG_TAILNET") ?? "list";
        static TailnetDevice D(string n, string os, bool on) => new(n, os, on);
        var entries = new List<TailnetEntry>
        {
            new("ada@example.com", "person", "ada@example.com", "ada@example.com", [], null, [D("ada-desktop", "windows", true)], true, "allowed", "owner", null, true),
            new("sam@example.com", "person", "sam@example.com", "sam@example.com", [], null, [D("sams-laptop", "macOS", true), D("sams-phone", "iOS", false)], true, "allowed", "dev", null, false),
            new("lee@example.com", "person", "lee@example.com", "lee@example.com", [], null, [D("lees-desktop", "windows", true)], true, "default", null, null, false),
            new("kim@example.com", "person", "kim@example.com", "kim@example.com", [], null, [D("kims-air", "macOS", false)], false, "allowed", "viewer", null, false),
            new("machine:build-box-1a2b3c", "machine", "build-box", null, ["tag:buildbox"], "linux", [D("build-box", "linux", true)], true, "default", null, null, false),
            new("machine:sams-mini-9f8e7d", "machine", "sams-mini", null, ["tag:sams-mini"], "macOS", [D("sams-mini", "macOS", false)], false, "allowed", "dev", "sam@example.com", false),
        };
        if (kind == "denied") entries.Insert(3, new("pat@example.com", "person", "pat@example.com", "pat@example.com", [], null, [D("pats-pc", "windows", true)], true, "denied", null, null, false));
        Tailnet = new TailnetView("tail1234.ts.net", "glassgames.tail1234.ts.net", kind == "other" ? "tailhost.ts.net" : "tail1234.ts.net", kind != "other", entries);
        switch (kind)
        {
            case "moving": Move = MoveStage.Waiting; MoveFrom = "tail1234.ts.net"; MoveUrl = "https://login.tailscale.com/a/0123456789ab"; break;
            case "done":
                Move = MoveStage.Done; MoveTailnet = "tail5678.ts.net";
                MoveNotes = ["Machines allowed on tail1234.ts.net were removed.", "Open invite codes were removed."];
                break;
        }
    }
}
