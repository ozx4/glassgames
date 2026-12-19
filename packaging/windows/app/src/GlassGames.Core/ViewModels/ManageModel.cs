using System.Text.Json;
using GlassGames.Engine;
using GlassGames.Manage;

namespace GlassGames.ViewModels;

public enum Section { Games, Engine, Invites, Requests, People, Studio, Settings }

public static class Sections
{
    // The tabs, in order (docs/studio-manager.md; test/studio_manager_parity.test.ts reads these two lines and the titles below).
    public static readonly Section[] Host = [Section.Games, Section.Engine, Section.Invites, Section.Requests, Section.People, Section.Studio, Section.Settings];
    public static readonly Section[] Joined = [Section.Engine, Section.Studio, Section.Settings];

    public static string Title(this Section s) => s switch
    {
        Section.Games => "Games",
        Section.Engine => "Engine",
        Section.Invites => "Invites",
        Section.Requests => "Join requests",
        Section.People => "People",
        Section.Studio => "Studio",
        Section.Settings => "Settings",
        _ => "",
    };

    public static Section? Parse(string? s) => s?.ToLowerInvariant() switch
    {
        "games" => Section.Games,
        "engine" => Section.Engine,
        "invites" => Section.Invites,
        "requests" => Section.Requests,
        "people" => Section.People,
        "studio" => Section.Studio,
        "settings" => Section.Settings,
        _ => null,
    };
}

/// <summary>
/// The "Manage studio" window's model: a thin screen over <c>ggd host invite|requests|approve|deny|people|status</c> and
/// <c>ggd settings</c>, each run with --json. With no program run (a snapshot or demo) the sample data below stands in and actions change it.
/// </summary>
public sealed partial class ManageModel
{
    public event Action? Changed;

    public bool Fake { get; } = Mode.Fake;
    public Section Section { get; set; } = Section.Games;
    /// <summary>One plain line per section, shown under it: "Couldn't approve: …".</summary>
    public Dictionary<Section, string> Errors { get; } = [];
    public HashSet<string> Working { get; } = [];

    public string InviteRole { get; set; } = "dev";
    public Invite? Fresh { get; private set; }
    public List<Invite> Invites { get; private set; } = [];
    public List<JoinRequest> Requests { get; private set; } = [];
    public Dictionary<string, string> RequestRoles { get; } = [];
    public People? People { get; private set; }
    public IReadOnlyList<StatusLine>? Status { get; private set; }
    public bool? StatusOK { get; private set; }
    public StudioSettings? Settings { get; private set; }

    public ManageModel()
    {
        if (!Fake) return;
        Seed();
        SeedGames();
        SeedTailnet();
        if (GgEnv.Get("GG_MANAGE_FRESH") == "1")
        {
            var now = Mode.Now().ToUnixTimeSeconds();
            Fresh = new Invite("R8TW4N", "R8TW-4NHC-2KPD-7VQE", "ggd join R8TW-4NHC-2KPD-7VQE",
                "Join my GlassGames studio: follow https://glassgames.dev/ggd-agents-join with invite code R8TW-4NHC-2KPD-7VQE", "dev", now, now + 86_400, false);
            Invites.Insert(0, Fresh);
        }
        if (Sections.Parse(GgEnv.Get("GG_MANAGE")) is { } s) Section = s;
    }

    public void Notify() => Ui.Post(() => Changed?.Invoke());

    // MARK: Reading

    public async Task RefreshAsync(Section s)
    {
        if (Fake) return;
        try
        {
            switch (s)
            {
                case Section.Invites:
                    Invites = [.. ManageJson.DecodeInvites(await Ggd.CallAsync("host", "invite", "list"))];
                    break;
                case Section.Requests:
                    Requests = [.. ManageJson.DecodeRequests(await Ggd.CallAsync("host", "requests"))];
                    foreach (var r in Requests.Where(r => !RequestRoles.ContainsKey(r.Id))) RequestRoles[r.Id] = r.Role == "viewer" ? "viewer" : "dev";
                    break;
                case Section.People:
                    People = ManageJson.DecodePeople(await Ggd.CallAsync("host", "people", "list"));
                    break;
                case Section.Studio:
                    var o = await Ggd.CallAsync("host", "status");
                    StatusOK = o.TryGetProperty("ok", out var ok) && ok.ValueKind is JsonValueKind.True or JsonValueKind.False ? ok.GetBoolean() : null;
                    Status = ManageJson.Lines(o);
                    await ReadTailnetAsync();
                    break;
                case Section.Games:
                    await RefreshGamesAsync();
                    return;
                case Section.Engine:
                    return; // the Engine tab reads the engine's state itself (UpgradeModel)
                default:
                    Settings = ManageJson.DecodeSettings(await Ggd.CallAsync("settings"));
                    break;
            }
            Errors.Remove(s);
        }
        catch (GgdException e) { Errors[s] = $"Couldn't read {s.Title().ToLowerInvariant()}: {e.Message}"; }
        Notify();
    }

    /// <summary>The join requests, again every 5 seconds, for as long as the token lives (the section is on screen).</summary>
    public async Task PollRequestsAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            await RefreshAsync(Section.Requests);
            try { await Task.Delay(TimeSpan.FromSeconds(5), ct); } catch (OperationCanceledException) { return; }
        }
    }

    // MARK: Acting

    /// <summary>Runs one action: shows "Couldn't &lt;what&gt;: message" under the section if it fails.</summary>
    private async Task Act(Section s, string what, string key, Func<Task> body)
    {
        if (!Working.Add(key)) return;
        Notify();
        try { await body(); Errors.Remove(s); }
        catch (GgdException e) { Errors[s] = $"Couldn't {what}: {e.Message}"; }
        finally { Working.Remove(key); }
        Notify();
    }

    public Task MakeInviteAsync() => Act(Section.Invites, "make an invite", "invite", async () =>
    {
        if (Fake)
        {
            var now = Mode.Now().ToUnixTimeSeconds();
            Fresh = new Invite($"N{Invites.Count}WXYZ", "R8TW-4NHC-2KPD-7VQE", "ggd join R8TW-4NHC-2KPD-7VQE",
                "Join my GlassGames studio: follow https://glassgames.dev/ggd-agents-join with invite code R8TW-4NHC-2KPD-7VQE", InviteRole, now, now + 86_400, false);
        }
        else Fresh = ManageJson.DecodeInvite(await Ggd.CallAsync("host", "invite", "--", InviteRole));
        if (Fresh is { } f) { Invites.RemoveAll(i => i.Id == f.Id); Invites.Insert(0, f); }
        if (!Fake) await RefreshAsync(Section.Invites);
    });

    public Task RevokeAsync(Invite i) => Act(Section.Invites, "revoke the invite", $"revoke-{i.Id}", async () =>
    {
        if (!Fake) await Ggd.CallAsync("host", "invite", "revoke", "--", i.Id);
        Invites.RemoveAll(x => x.Id == i.Id);
        if (Fresh?.Id == i.Id) Fresh = null;
    });

    public Task ApproveAsync(JoinRequest r)
    {
        var role = RequestRoles.GetValueOrDefault(r.Id, "dev");
        return Act(Section.Requests, "approve", $"request-{r.Id}", async () =>
        {
            if (!Fake) await Ggd.CallAsync("host", "approve", "--role", role, "--", r.Id);
            Requests.RemoveAll(x => x.Id == r.Id);
            if (Fake && !r.IsMachine && People is { } p)
                People = new People(new Dictionary<string, string>(p.Map) { [r.Who] = role }, p.Devices);
        });
    }

    public Task DenyAsync(JoinRequest r) => Act(Section.Requests, "deny", $"request-{r.Id}", async () =>
    {
        if (!Fake) await Ggd.CallAsync("host", "deny", "--", r.Id);
        Requests.RemoveAll(x => x.Id == r.Id);
    });

    public async Task SetRoleAsync(string login, string role)
    {
        await Act(Section.People, "change the role", $"person-{login}", async () =>
        {
            if (Fake) { People = new People(new Dictionary<string, string>(People?.Map ?? People.Empty.Map) { [login] = role }, People?.Devices ?? new Dictionary<string, string>()); return; }
            People = ManageJson.DecodePeople(await Ggd.CallAsync("host", "people", "add", "--", login, role));
        });
        if (Errors.ContainsKey(Section.People)) await RefreshAsync(Section.People);
    }

    public Task RemoveAsync(string login) => Act(Section.People, $"remove {login}", $"person-{login}", async () =>
    {
        if (Fake)
        {
            var m = new Dictionary<string, string>(People?.Map ?? People.Empty.Map);
            m.Remove(login);
            People = new People(m, (People?.Devices ?? new Dictionary<string, string>()).Where(d => d.Value != login).ToDictionary(d => d.Key, d => d.Value));
            return;
        }
        People = ManageJson.DecodePeople(await Ggd.CallAsync("host", "people", "remove", "--", login));
    });

    public async Task SetAsync(string key, string value)
    {
        await Act(Section.Settings, "save the setting", $"setting-{key}", async () =>
        {
            if (Fake)
            {
                var s = Settings ?? new StudioSettings();
                Settings = key switch
                {
                    "layout" => s with { Layout = value },
                    "window" => s with { Window = value },
                    "agent" => s with { Agent = value },
                    "bypass" => s with { Bypass = value == "true" },
                    "ownWindows" => s with { OwnWindows = value == "true" },
                    _ => s,
                };
                return;
            }
            Settings = ManageJson.DecodeSettings(await Ggd.CallAsync("settings", "set", "--", key, value));
        });
        if (Errors.ContainsKey(Section.Settings)) await RefreshAsync(Section.Settings);
    }

    // MARK: Sample data

    private void Seed()
    {
        var now = Mode.Now().ToUnixTimeSeconds();
        Invites = [new Invite("K7QM2D", null, null, null, "dev", now - 3600, now + 82_800, false)];
        Requests =
        [
            new JoinRequest("r1", "person", "sam@example.com", "Sam", "sams-laptop", null, "macOS", "dev", "7F3A", now - 150),
            new JoinRequest("r2", "machine", null, null, "build-box", ["tag:buildbox"], "windows", "dev", "Q2ZK", now - 60),
        ];
        foreach (var r in Requests) RequestRoles[r.Id] = r.Role ?? "dev";
        People = new People(
            new Dictionary<string, string> { ["ada@example.com"] = "owner", ["sam@example.com"] = "dev", ["kim@example.com"] = "viewer", ["machine:build-box"] = "dev" },
            new Dictionary<string, string> { ["tag:sams-mini"] = "sam@example.com" });
        using var doc = JsonDocument.Parse("""
            {"ok":true,"container":{"state":"running","version":"0.2.5"},
             "tailscale":{"online":true,"loginNeeded":false,"dnsName":"glassgames.tail1234.ts.net"},
             "people":{"ada@example.com":"owner","sam@example.com":"dev","kim@example.com":"viewer"},"supervisor":true}
            """);
        Status = ManageJson.Lines(doc.RootElement);
        StatusOK = true;
        Settings = new StudioSettings("minimal", "full", "claude", false, true);
    }
}
