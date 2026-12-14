using System.Globalization;
using System.Text.Json;
using GlassGames.Engine;

namespace GlassGames.Updates;

/// <summary>
/// A version as ggd prints it: "0.2.8", "ggd 0.2.8", "v1.0.0-rc.1". Ordered by semver, a pre-release below its release
/// (the Mac's <c>SemVer</c>, and src/update.ts <c>compareVersions</c>).
/// </summary>
public readonly record struct SemVer(int Major, int Minor, int Patch, string[] Pre) : IComparable<SemVer>
{
    public static SemVer? Parse(string? text)
    {
        if (text is null) return null;
        var word = text.Split([' ', '\n', '\t'], StringSplitOptions.RemoveEmptyEntries).LastOrDefault() ?? "";
        if (word.StartsWith('v')) word = word[1..];
        var plus = word.IndexOf('+');
        if (plus >= 0) word = word[..plus];
        var dash = word.IndexOf('-');
        var pre = dash >= 0 ? word[(dash + 1)..].Split('.', StringSplitOptions.RemoveEmptyEntries) : [];
        var nums = (dash >= 0 ? word[..dash] : word).Split('.');
        if (nums.Length != 3 || !int.TryParse(nums[0], NumberStyles.None, CultureInfo.InvariantCulture, out var a) || !int.TryParse(nums[1], NumberStyles.None, CultureInfo.InvariantCulture, out var b) || !int.TryParse(nums[2], NumberStyles.None, CultureInfo.InvariantCulture, out var c)) return null;
        return new SemVer(a, b, c, pre);
    }

    public int CompareTo(SemVer o)
    {
        foreach (var d in new[] { Major.CompareTo(o.Major), Minor.CompareTo(o.Minor), Patch.CompareTo(o.Patch) }) if (d != 0) return d;
        if (Pre.Length == 0 || o.Pre.Length == 0) return Pre.Length == o.Pre.Length ? 0 : Pre.Length > 0 ? -1 : 1;
        for (var i = 0; i < Math.Max(Pre.Length, o.Pre.Length); i++)
        {
            if (i >= Pre.Length) return -1;
            if (i >= o.Pre.Length) return 1;
            if (Pre[i] == o.Pre[i]) continue;
            var pn = int.TryParse(Pre[i], out var x);
            var qn = int.TryParse(o.Pre[i], out var y);
            if (pn && qn) return x.CompareTo(y);
            if (pn != qn) return pn ? -1 : 1;
            return string.CompareOrdinal(Pre[i], o.Pre[i]) < 0 ? -1 : 1;
        }
        return 0;
    }

    public static bool operator <(SemVer a, SemVer b) => a.CompareTo(b) < 0;
    public static bool operator >(SemVer a, SemVer b) => a.CompareTo(b) > 0;
    public static bool operator <=(SemVer a, SemVer b) => a.CompareTo(b) <= 0;
    public static bool operator >=(SemVer a, SemVer b) => a.CompareTo(b) >= 0;
}

/// <summary><c>ggd update --check --json</c>.</summary>
public sealed record UpdateInfo(bool Ok, string? Current, string? Latest, bool Available, string? Notes, string? NotesUrl, string? Error);

/// <summary><c>ggd update app --json</c>: the verified MSI, or why nothing was staged.</summary>
public sealed record StagedUpdate(bool Ok, string? Kind, string? Version, string? Path, string? Latest, string? Reason, string? Notes, string? NotesUrl, string? Error);

public sealed record UpdateSettings(bool AutoCheck, bool AutoInstall, bool EnvOptOut);

/// <summary>What ggd says about updates, and the decisions the app makes from it.</summary>
public static class UpdateJson
{
    private static JsonElement? Object(RunResult r)
    {
        var line = r.Out.Split('\n').Select(l => l.Trim()).LastOrDefault(l => l.StartsWith('{'));
        if (line is null) return null;
        try { return JsonDocument.Parse(line).RootElement.Clone(); }
        catch (JsonException) { return null; }
    }

    private static string? Str(JsonElement o, string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    private static bool Flag(JsonElement o, string k, bool fallback = false) => o.TryGetProperty(k, out var v) ? v.ValueKind == JsonValueKind.True : fallback;

    public static UpdateInfo? Info(RunResult r) =>
        Object(r) is { } o ? new UpdateInfo(Flag(o, "ok"), Str(o, "current"), Str(o, "latest"), Flag(o, "available"), Str(o, "notes"), Str(o, "notesUrl"), Str(o, "error")) : null;

    public static StagedUpdate? Staged(RunResult r) =>
        Object(r) is { } o ? new StagedUpdate(Flag(o, "ok"), Str(o, "kind"), Str(o, "version"), o.TryGetProperty("staged", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString() : null, Str(o, "latest"), Str(o, "reason"), Str(o, "notes"), Str(o, "notesUrl"), Str(o, "error")) : null;

    public static UpdateSettings? Settings(RunResult r) =>
        Object(r) is { } o && Flag(o, "ok") ? new UpdateSettings(Flag(o, "autoCheck", true), Flag(o, "autoInstall"), Flag(o, "envOptOut")) : null;
}

/// <summary>Running the installer: a per-user MSI major upgrade, quiet, with no UAC, then the app again.</summary>
public static class UpdateInstaller
{
    /// <summary>A path that can sit inside the one cmd.exe line below without meaning anything else to cmd.</summary>
    public static bool SafePath(string p) =>
        p.Length is > 3 and < 260 && System.Text.RegularExpressions.Regex.IsMatch(p, @"^[A-Za-z]:\\[^\\]") && !p.Contains("..") && !p.Any(c => c is '"' or '&' or '|' or '<' or '>' or '^' or '%' or '!' or '\r' or '\n' or '\0');

    /// <summary>
    /// The one command that upgrades and reopens: <c>msiexec /i MSI /qn /norestart</c> (through <c>start /wait</c>, because
    /// cmd doesn't wait for a program with a window of its own, and the app mustn't reopen before the upgrade is done) then, however that went, the app (still
    /// the old one if the upgrade failed). Run detached by the app, which then exits so the installer can replace its files.
    /// Returns null for a path that isn't plainly safe.
    /// </summary>
    public static (string File, string Arguments)? UpgradeLine(string cmdExe, string msiexec, string msi, string appExe, string ggdExe)
    {
        if (!SafePath(msi) || !SafePath(appExe) || !SafePath(msiexec) || !SafePath(cmdExe) || !SafePath(ggdExe)) return null;
        if (!msi.EndsWith(".msi", StringComparison.OrdinalIgnoreCase)) return null;
        // The bridge service is started again too, so it runs the new ggd.exe (a no-op when there is no service).
        return (cmdExe, $"/d /c \"start \"\" /wait \"{msiexec}\" /i \"{msi}\" /qn /norestart & \"{ggdExe}\" bridge restart & start \"\" \"{appExe}\"\"");
    }

    /// <summary>The app puts its own ggd in place only when it is newer than the installed one: a ggd the person updated is never put back.</summary>
    public static bool BundledIsNewer(string? bundled, string? installed)
    {
        if (installed is null) return true;
        if (bundled is null) return false;
        return SemVer.Parse(bundled) is { } b && SemVer.Parse(installed) is { } i ? b > i : bundled != installed;
    }

    /// <summary>Why this copy can't upgrade itself in place, or null: only an install by the MSI (per user, under Programs) can.</summary>
    public static string? CantSelfUpdate(string appExe, string localAppData) =>
        appExe.StartsWith(localAppData.TrimEnd('\\') + @"\Programs\", StringComparison.OrdinalIgnoreCase) && !appExe.Contains("..")
            ? null
            : "This copy of GlassGames wasn't installed by its installer, so it can't update itself. Install the latest GlassGames Setup instead.";
}

/// <summary>What the update banner shows.</summary>
public enum UpdateState { Idle, Available, Working, Failed }

/// <summary>The ggd calls the model makes, so the decisions can be tested without ggd.</summary>
public interface IUpdateEngine
{
    Task<UpdateInfo?> CheckAsync(bool force);
    Task<StagedUpdate?> StageAsync(bool auto);
    Task<UpdateSettings?> SettingsAsync(bool? autoCheck, bool? autoInstall);
}

public sealed class UpdateEngine : IUpdateEngine
{
    public Task<UpdateInfo?> CheckAsync(bool force) => Installer.Bundled is { } g ? Run(g, ["update", "--check", "--json", .. (force ? Array.Empty<string>() : ["--if-due"])], UpdateJson.Info) : Task.FromResult<UpdateInfo?>(null);
    public Task<StagedUpdate?> StageAsync(bool auto) => Installer.Bundled is { } g ? Run(g, ["update", "app", "--json", .. (auto ? ["--auto"] : Array.Empty<string>())], UpdateJson.Staged) : Task.FromResult<StagedUpdate?>(null);
    public Task<UpdateSettings?> SettingsAsync(bool? autoCheck, bool? autoInstall)
    {
        var args = new List<string> { "update", "settings", "--json" };
        if (autoCheck is { } c) args.AddRange(["--auto-check", c ? "on" : "off"]);
        if (autoInstall is { } i) args.AddRange(["--auto-install", i ? "on" : "off"]);
        return Installer.Bundled is { } g ? Run(g, args, UpdateJson.Settings) : Task.FromResult<UpdateSettings?>(null);
    }

    private static async Task<T?> Run<T>(string exe, IEnumerable<string> args, Func<RunResult, T?> read) where T : class =>
        read(await Runner.RunAsync(exe, args, timeout: TimeSpan.FromMinutes(30)));
}

/// <summary>
/// The banner's state and what Update does (the Mac's <c>UpdateModel</c>): look once a day, offer "GlassGames X is available" with
/// the notes, and on Update have ggd fetch and verify the MSI (signature of SHA256SUMS, hash, Authenticode by Drycraf Inc.),
/// then hand the verified file to the launcher, which runs the installer and reopens the app.
/// </summary>
public sealed class UpdateModel(IUpdateEngine engine, Func<string, bool> launch)
{
    public event Action? Changed;
    public UpdateState State { get; private set; } = UpdateState.Idle;
    public string Version { get; private set; } = "";
    public string Notes { get; private set; } = "";
    public string NotesUrl { get; private set; } = "https://github.com/ozx4/glassgames/releases";
    public string Message { get; private set; } = "";
    public UpdateSettings? Settings { get; private set; }
    private string? _dismissed;

    private void Set(UpdateState s, string message = "") { State = s; Message = message; Changed?.Invoke(); }

    public async Task LoadSettingsAsync() { Settings = await engine.SettingsAsync(null, null); Changed?.Invoke(); }

    public async Task SetAutoCheckAsync(bool on) { Settings = await engine.SettingsAsync(on, null) ?? Settings; Changed?.Invoke(); }
    public async Task SetAutoInstallAsync(bool on) { Settings = await engine.SettingsAsync(null, on) ?? Settings; Changed?.Invoke(); }

    /// <summary>The banner is offered when ggd says a newer version exists and the person hasn't put that one off. Never for an older or equal one.</summary>
    public static bool Offers(UpdateInfo? i, string? dismissed) =>
        i is { Ok: true, Available: true, Latest: { } l } && l != dismissed && (SemVer.Parse(l) is { } n && (SemVer.Parse(i.Current) is not { } c || n > c));

    public async Task LookAsync(bool force)
    {
        if (State == UpdateState.Working) return;
        var info = await engine.CheckAsync(force);
        if (info is null || !info.Ok)
        {
            if (force) Set(UpdateState.Failed, info?.Error ?? "Couldn't look for a new version.");
            return;
        }
        if (Offers(info, _dismissed))
        {
            Version = info.Latest!;
            Notes = info.Notes ?? "";
            if (info.NotesUrl is { } u) NotesUrl = u;
            Set(UpdateState.Available);
        }
        else if (force && State == UpdateState.Idle) Set(UpdateState.Failed, "GlassGames is up to date.");
        else if (State == UpdateState.Available) Set(UpdateState.Idle);
    }

    public void NotNow() { _dismissed = Version; Set(UpdateState.Idle); }
    public void Dismiss() => Set(UpdateState.Idle);

    /// <summary>The Update button (or an automatic try, which ggd holds back while people are connected to a studio hosted here).</summary>
    public async Task UpdateAsync(string? cantSelfUpdate, bool auto = false)
    {
        if (State != UpdateState.Available) return;
        if (cantSelfUpdate is not null)
        {
            if (!auto) Set(UpdateState.Failed, cantSelfUpdate);
            return;
        }
        Set(UpdateState.Working, "Downloading and checking the update…");
        var r = await engine.StageAsync(auto);
        if (r is null) { Set(UpdateState.Failed, "ggd isn't available to fetch the update."); return; }
        if (!r.Ok) { Set(UpdateState.Failed, r.Error ?? "The update was refused."); return; }
        if (r.Path is null) { Set(UpdateState.Available); return; } // held back: the person chooses
        Set(UpdateState.Working, $"Installing GlassGames {r.Version}…");
        if (!launch(r.Path)) Set(UpdateState.Failed, "Couldn't start the installer for the verified update.");
    }

    /// <summary>Pictures of each state for review: GG_UPDATE=available|notes|working|failed.</summary>
    public void Seed(string? kind)
    {
        Settings = new UpdateSettings(GgEnv.Get("GG_UPDATE_CHECK") != "off", GgEnv.Get("GG_UPDATE_AUTO") == "on", false);
        switch (kind)
        {
            case "available" or "notes":
                Version = "0.3.0";
                Notes = "A faster studio start, sprite sheets that export with their frame timing, and a fix for co-devs who couldn't reopen the workspace after a restart.";
                Set(UpdateState.Available);
                break;
            case "working": Set(UpdateState.Working, "Downloading and checking the update…"); break;
            case "failed": Set(UpdateState.Failed, "Couldn't update: GlassGames Setup isn't signed by Drycraf Inc."); break;
        }
    }
}
