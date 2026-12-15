using System.Globalization;
using GlassGames.Engine;
using GlassGames.Licensing;

namespace GlassGames.ViewModels;

/// <summary>The key, shown in a card at the top of the section after a purchase.</summary>
public sealed record LicenseNote(Plan Plan, string Key, string? MemberPlan = null, DateTimeOffset? Ends = null);

public enum Stage { Offer, Paying, Finishing, Billing }

/// <summary>
/// GlassGames Engine and Membership, bought inside the Manage window (the Mac's UpgradeModel): the panel's stages, the saved
/// licenses and their upkeep. It checks every license with the baked-in key and never trusts what the store or the page says.
/// </summary>
public sealed class UpgradeModel
{
    public event Action? Changed;

    public const string NotFound = "We couldn't find that payment. If you were charged, use the key from your email.";
    public const string RenewLater = "We couldn't renew your membership license yet. We'll try again.";
    public static readonly TimeSpan RenewNoteWithin = TimeSpan.FromDays(3);

    private readonly AppSettings _settings;
    private readonly HashSet<string> _inFlight = [];
    private bool _syncing;

    public UpgradeModel(AppSettings settings)
    {
        _settings = settings;
        if (Mode.Fake && GgEnv.NonEmpty("GG_ENGINE") is { } s) Seed(s);
        else if (!Mode.Fake || GgEnv.NonEmpty("GG_LICENSE_FILE") is not null || GgEnv.NonEmpty("GG_MEMBERSHIP_FILE") is not null) LoadStored();
    }

    public EngineLicense.Payload? Engine { get; private set; }
    public Membership.Payload? Member { get; private set; }
    /// <summary>A membership that ran out: shown plainly as ended.</summary>
    public Membership.Payload? Ended { get; private set; }
    /// <summary>The subscription stopped renewing but its license still runs to the date shown.</summary>
    public bool Stopping { get; private set; }
    /// <summary>A plain line about the membership's renewal, if there is one.</summary>
    public string? RenewalNote { get; private set; }

    public Plan Plan { get; set; } = Plan.Engine;
    public bool PanelOpen { get; private set; }
    public Stage Stage { get; private set; } = Stage.Offer;
    public bool PitchOpen { get; set; }
    /// <summary>Demo only: the pill shows whatever the saved choice says.</summary>
    public bool ForcePill { get; private set; }
    public string? Error { get; private set; }
    public string Paste { get; set; } = "";
    public bool ShowPaste { get; set; }
    public string? Hint { get; private set; }
    /// <summary>Counts up when something outside the window (the unlock link) wants the app in front.</summary>
    public int Surface { get; private set; }
    public Plan? Unlocking { get; private set; }
    public double? UnlockFrozen { get; private set; }
    public LicenseNote? Note { get; private set; }

    /// <summary>Billing and the engine's install (Licensing/Delivery.cs): the portal page while the panel is on it, whether the Manage billing button shows, and the install.</summary>
    public string? Portal { get; private set; }
    public bool BillingAvailable { get; private set; }
    public bool BillingBusy { get; private set; }
    public string? BillingError { get; private set; }
    public EngineStatus? EngineState { get; private set; }
    public bool Installing { get; private set; }
    public string InstallLine { get; private set; } = "";
    public int? InstallPercent { get; private set; }
    public string? InstallError { get; private set; }
    /// <summary>What the last install or register answered about the link to Claude Code, and the server to add by hand when it isn't on this PC.</summary>
    private string? _mcp, _mcpConfig, _mcpNote;
    /// <summary>The Engine tab's Coding agent row.</summary>
    public AgentRow Agent => EngineTab.Agent(EngineState, _mcp, _mcpConfig, _mcpNote);
    /// <summary>Counts up each time a license is newly saved here (a purchase finishing, a late answer, the unlock link, a pasted key): the window opens the Engine tab.</summary>
    public int Saved { get; private set; }
    /// <summary>The engine's state, read once more for the buy-installs-it step; tests replace it.</summary>
    public Func<Task<EngineStatus?>> ReadStatus { get; set; } = EngineInstall.StatusAsync;
    /// <summary>What buying does after the decision; tests replace it.</summary>
    public Func<AutoStep, Task>? OnAuto { get; set; }

    /// <summary>Each time a payment page is started, a new token: a late message from an earlier page is ignored.</summary>
    public int Token { get; private set; }

    public bool EngineUnlocked => Engine is not null || Member is not null;

    public void Notify() => Ui.Post(() => Changed?.Invoke());

    // MARK: Demo states (GG_ENGINE=pill|pitch|panel|plans|paying|finishing|done|unlocking|unlocked|member|ended)

    public const string SampleKey = "gge1.eyJ2IjoxLCJwcm9kdWN0IjoiZ2xhc3NnYW1lcy1lbmdpbmUiLCJza3UiOiJlbmdpbmUiLCJwdXJjaGFzZSI6IjlmM2ExYzdlNTJiMDRkNjgiLCJpYXQiOjE3OTY5MDAwMDB9.c2FtcGxlLXNpZ25hdHVyZS1mb3Itc2NyZWVuc2hvdHMtb25seQ";
    private static readonly EngineLicense.Payload SampleEngine = new(1, "glassgames-engine", "engine", "9f3a1c7e52b04d68", 1_796_900_000);

    private static Membership.Payload SampleMember(string plan, long exp) => new(1, "glassgames-membership", plan, "4be07a19c3d85f26", exp - 365 * 86_400, exp);

    /// <summary>Where Windows ggd puts the engine (<c>ggd engine status --json</c> "path").</summary>
    private const string SampleExe = "C:\\Users\\you\\.glassgames\\engine\\versions\\0.1.0\\ggengine.exe";

    private static EngineStatus Sample(bool update, bool mcp) => new(true, "0.1.0", update ? "0.2.0" : "0.1.0", update, mcp, SampleExe);

    private void Seed(string state)
    {
        switch (state)
        {
            case "pill": ForcePill = true; break;
            case "pitch": ForcePill = true; PitchOpen = true; break;
            case "panel": PanelOpen = true; break;
            case "plans": PanelOpen = true; Plan = Plan.Annual; break;
            case "paying": PanelOpen = true; Stage = Stage.Paying; ForcePill = true; break;
            case "finishing": PanelOpen = true; Stage = Stage.Finishing; ForcePill = true; break;
            case "done":
                if (GgEnv.Get("GG_PLAN") == "annual")
                {
                    var m = SampleMember("annual", 1_828_436_000);
                    Member = m;
                    Note = new LicenseNote(Plan.Annual, SampleKey.Replace("gge1.", "ggm1."), "Annual", m.Ends);
                }
                else
                {
                    Engine = SampleEngine;
                    Note = new LicenseNote(Plan.Engine, SampleKey);
                }
                // Just bought: a license was newly saved, so the window is on the Engine tab (it watches Saved), with the key card at
                // the top and the install already running by itself (Buying installs it).
                Saved = 1;
                Installing = true; InstallPercent = 40; InstallLine = "Downloading 40%";
                break;
            case "unlocking": Engine = SampleEngine; Unlocking = Plan.Engine; UnlockFrozen = 0.7; break;
            case "unlocked": Engine = SampleEngine; break;
            // The Engine tab (GG_MANAGE=engine): the Mac's names.
            case "notbought": ForcePill = true; break;
            case "justbought":
                Engine = SampleEngine;
                Note = new LicenseNote(Plan.Engine, SampleKey);
                Installing = true; InstallPercent = 40; InstallLine = "Downloading 40%";
                break;
            case "installed": Engine = SampleEngine; EngineState = Sample(false, true); break;
            case "update": Engine = SampleEngine; EngineState = Sample(true, true); break;
            case "noagent":
                Engine = SampleEngine; EngineState = Sample(false, false);
                _mcp = "no-agent";
                _mcpConfig = "{\n  \"mcpServers\": {\n    \"ggengine\": {\n      \"command\": \"" + SampleExe.Replace("\\", "\\\\") + "\",\n      \"args\": [\n        \"mcp\"\n      ]\n    }\n  }\n}";
                break;
            case "failed": Engine = SampleEngine; InstallError = "The engine's download didn't match its signature, so it wasn't installed."; break;
            case "member": Member = SampleMember("annual", 1_828_436_000); EngineState = GgEnv.Get("GG_INSTALLED") == "0" ? null : Sample(false, true); break;
            case "ended": Ended = SampleMember("monthly", 1_796_000_000); break;
        }
        if (GgEnv.Get("GG_PASTE") == "1")
        {
            PanelOpen = true;
            ShowPaste = true;
            Paste = "gge1.eyJ2IjoxLCJwcm9kdWN0IjoiZ2xhc3NnYW1lcy1lbmdpbmUifQ.c2FtcGxl";
            Error = EngineLicense.LicenseException.Words(EngineLicense.Failure.Invalid);
        }
        // GG_POPOVER=1 once drew the badge's status popover; neither app has one now. The note under the badge is what says how a
        // membership is renewing (EngineFoot.RenewNote), so the demo gives the ended membership the one it would carry.
        if (GgEnv.Get("GG_POPOVER") == "1" && (Member is not null || Ended is not null)) RenewalNote = RenewLater;
        if (GgEnv.Get("GG_ERROR") == "1")
        {
            PanelOpen = true;
            Error = "The payment page didn't load: the connection was refused";
        }
    }

    // MARK: The pill's reminder

    public const string NeverKey = "engine.pill.never", UntilKey = "engine.pill.until";

    public EnginePrompt.Choice Choice => Mode.Snapshot ? new() : new(_settings.GetBool(NeverKey) == true, _settings.GetDouble(UntilKey));

    public bool PillVisible => Member is null && Engine is null && Ended is null && (ForcePill || EnginePrompt.ShowsPill(Choice, Mode.Now()));

    /// <summary>"No Thanks": put away for 7 days, or for good with "Never ask again". A snapshot stores nothing.</summary>
    public void PutAway(bool never)
    {
        var c = EnginePrompt.PutAway(Choice, never, Mode.Now(), Mode.Snapshot);
        if (!Mode.Snapshot)
        {
            _settings.SetBool(NeverKey, c.Never);
            _settings.SetDouble(UntilKey, c.Until);
        }
        PitchOpen = false;
        Notify();
    }

    // MARK: The panel

    public void Open(Plan p)
    {
        Plan = p;
        Error = null;
        Stage = Stage.Offer;
        PanelOpen = true;
        Token++;
        Notify();
    }

    public void ClosePanel()
    {
        var wasBilling = Stage == Stage.Billing;
        Error = null;
        PanelOpen = false;
        Token++;
        Notify();
        _ = ResetStageLater(Token);
        // A cancel or a plan switch in the portal changes the subscription: ask the store for the license it now allows.
        if (wasBilling && !Mode.Fake) _ = Task.Run(async () => { await SyncAsync(); await RefreshBillingAsync(); });
    }

    private async Task ResetStageLater(int token)
    {
        await StoreClient.Delay(TimeSpan.FromSeconds(0.7));
        if (!PanelOpen && token == Token) { Stage = Stage.Offer; Portal = null; Notify(); }
    }

    private string? _billingFor;
    private bool _engineAsked;

    /// <summary>Asks once per saved license (the views call this on every draw).</summary>
    public void EnsureBilling()
    {
        var l = BillingLink.License();
        if (Mode.Fake || l == _billingFor) return;
        _billingFor = l;
        _ = RefreshBillingAsync();
    }

    public void EnsureEngineState()
    {
        if (Mode.Fake || _engineAsked) return;
        _engineAsked = true;
        _ = RefreshEngineAsync();
    }

    public void BillingFailed(string why)
    {
        PanelOpen = false;
        BillingError = $"The billing page didn't load: {why}";
        Token++;
        Notify();
    }

    /// <summary>The Manage billing button's visibility: a membership always; an engine license only when the store has a customer for it.</summary>
    public async Task RefreshBillingAsync()
    {
        if (Mode.Fake || BillingLink.License() is not { } l) { if (BillingAvailable) { BillingAvailable = false; Notify(); } return; }
        var now = Member is not null || Ended is not null || await BillingLink.AvailableAsync(l);
        if (now != BillingAvailable) { BillingAvailable = now; Notify(); }
    }

    /// <summary>Stripe's billing portal in the same inset panel the purchase uses.</summary>
    public async Task OpenBillingAsync()
    {
        if (BillingBusy || BillingLink.License() is not { } l) return;
        BillingBusy = true;
        BillingError = null;
        Notify();
        try
        {
            Portal = await BillingLink.PortalUrlAsync(l);
            Error = null;
            Stage = Stage.Billing;
            PanelOpen = true;
            Token++;
        }
        catch (StoreException e) { BillingError = e.Message; }
        finally { BillingBusy = false; Notify(); }
    }

    public async Task RefreshEngineAsync()
    {
        if (Mode.Fake) return;
        var st = await EngineInstall.StatusAsync();
        if (st != EngineState) { EngineState = st; Notify(); }
    }

    /// <summary>"Install the engine" (or "Update"): one press is the yes; ggd does the verified download. The press is also the yes to connecting it to Claude Code (<paramref name="mcp"/>).</summary>
    public async Task InstallEngineAsync(bool update, bool mcp = true)
    {
        if (Installing || Connecting) return;
        Installing = true;
        InstallError = null;
        InstallPercent = null;
        InstallLine = update ? "Updating…" : "Starting…";
        Notify();
        var a = await EngineInstall.RunAsync(update ? "update" : "install", line =>
        {
            if (EngineInstall.Percent(line) is { } p) { InstallPercent = p; InstallLine = $"Downloading {p}%"; Notify(); }
        }, mcp);
        TakeAgent(a);
        InstallError = a.Failure;
        Installing = false;
        await RefreshEngineAsync();
    }

    /// <summary>A register is running: the Connect key is off, and no second run starts (nor over an install).</summary>
    public bool Connecting { get; private set; }

    public async Task ConnectAgentAsync()
    {
        if (Connecting || Installing) return;
        Connecting = true;
        Notify();
        try
        {
            var a = await EngineInstall.RegisterAsync();
            TakeAgent(a);
            InstallError = a.Failure ?? (a.Answered ? null : a.Message);
        }
        finally { Connecting = false; }
        await RefreshEngineAsync();
    }

    private void TakeAgent(EngineAnswer a)
    {
        if (a.Mcp is null) return;
        _mcp = a.Mcp;
        _mcpConfig = a.McpConfig;
        _mcpNote = a.Mcp == "failed" ? a.Message : null;
    }

    /// <summary>
    /// A license was newly saved: the Engine tab opens (the window watches <see cref="Saved"/>) and, without another press, the engine
    /// is installed and connected to Claude Code as far as it isn't already (<see cref="EngineTab.Decide"/>). The purchase or the unlock
    /// is the person's yes to both. Never at launch, on a reload or on a membership renewal: only <see cref="Celebrate"/> comes here.
    /// </summary>
    private async Task AutoEngineAsync(bool isNew)
    {
        try
        {
            var st = await ReadStatus();
            if (st is not null) { EngineState = st; Notify(); }
            var step = EngineTab.Decide(st, isNew);
            if (OnAuto is { } hook) await hook(step);
            else if (step == AutoStep.Install) await InstallEngineAsync(false, mcp: true);
            else if (step == AutoStep.Register) await ConnectAgentAsync();
        }
        catch (Exception e) when (e is not OutOfMemoryException) { InstallError = "Couldn't install the engine yet. Press Install the engine."; Notify(); }
    }

    /// <summary>"Continue to payment": the panel grows into the checkout page. A new token starts this page's purchase.</summary>
    public void Proceed()
    {
        Error = null;
        Stage = Stage.Paying;
        Token++;
        Notify();
    }

    /// <summary>The page said the payment is complete: finish up here, and close the panel with the key on screen.</summary>
    public async Task CompletedAsync(StoreLink.Complete c, int token)
    {
        if (token != Token || Stage != Stage.Paying || Plans.Parse(c.Plan) is not { } p || Mode.Fake) return;
        if (!_inFlight.Add(c.SessionId)) return;
        try
        {
            Remember(c.SessionId, p);
            Stage = Stage.Finishing;
            Notify();
            try
            {
                var license = await StoreClient.FetchLicenseAsync(c.SessionId, p);
                if (token != Token) return; // closed or started again meanwhile: the pending entry fetches it later
                if (Unlock(license)) Forget(c.SessionId);
                else { Stage = Stage.Offer; Notify(); }
            }
            catch (StoreException e) when (e.Status == 404)
            {
                Forget(c.SessionId);
                if (token == Token) { Error = NotFound; Notify(); }
            }
            catch (StoreException e)
            {
                if (token == Token) KeyPending(e.Message);
            }
        }
        finally { _inFlight.Remove(c.SessionId); }
    }

    private void KeyPending(string why)
    {
        Error = $"Your payment went through, but the key isn't here yet ({why}). We'll keep trying, and we've emailed it to you.";
        Notify();
    }

    public void CheckoutFailed(string why, int token)
    {
        if (token != Token || Stage != Stage.Paying) return;
        Stage = Stage.Offer;
        Error = $"The payment page didn't load: {why}";
        Notify();
    }

    // MARK: Stored licenses

    /// <summary>Reads the saved licenses and checks them again (the app's first look, and again whenever it comes forward).</summary>
    public void Reload()
    {
        Engine = null;
        var key = EngineLicense.Key();
        if (EngineLicense.Stored() is { } text && key is not null && EngineLicense.Verify(text, key) is { } p) Engine = p;
        Member = null;
        Ended = null;
        if (EngineLicense.Stored(Membership.File) is { } mt && key is not null)
        {
            if (Membership.Verify(mt, key, Mode.Now()) is { } m) Member = m;
            else if (Membership.Read(mt, key) is { } old) Ended = old;
        }
    }

    public void LoadStored()
    {
        Reload();
        if (EngineLicense.Stored() is not null && EngineLicense.Key() is null) Error = EngineLicense.LicenseException.Words(EngineLicense.Failure.NoKey);
        else if (EngineLicense.Stored() is not null && Engine is null) Error = "The saved license doesn't check out.";
    }

    private sealed class Over : Exception;

    /// <summary>
    /// Checks a license (an engine's or a membership's, whichever host the link named), saves it if it is good, and shows the
    /// result. The signature decides: a license that doesn't verify is never kept.
    /// </summary>
    public bool Unlock(string text)
    {
        var t = text.Trim();
        try
        {
            var key = EngineLicense.Key() ?? throw new EngineLicense.LicenseException(EngineLicense.Failure.NoKey);
            if (t.StartsWith(Membership.Prefix, StringComparison.Ordinal))
            {
                var p = Membership.Verify(t, key, Mode.Now());
                if (p is null)
                {
                    if (Membership.Read(t, key) is not null) throw new Over();
                    throw new EngineLicense.LicenseException(EngineLicense.Failure.Invalid);
                }
                // A different member's license never replaces the one saved (a stray link or a paste).
                if (Member is { } have && have.Member != p.Member && Mode.Now().ToUnixTimeSeconds() < have.Exp) throw new EngineLicense.LicenseException(EngineLicense.Failure.Invalid);
                var isNew = EngineTab.IsNew(Mode.Fake ? null : EngineLicense.Stored(Membership.File), t);
                if (!Mode.Fake) EngineLicense.Save(t, Membership.File);
                Member = p;
                Ended = null;
                Stopping = false;
                RenewalNote = null;
                Celebrate(new LicenseNote(Plans.Parse(p.Plan) ?? Plan.Annual, t, p.Plan == "annual" ? "Annual" : "Monthly", p.Ends), isNew);
            }
            else
            {
                var p = EngineLicense.Verify(t);
                var isNew = EngineTab.IsNew(Mode.Fake ? null : EngineLicense.Stored(), t);
                if (!Mode.Fake) EngineLicense.Save(t);
                Engine = p;
                Celebrate(new LicenseNote(Plan.Engine, t), isNew);
            }
            return true;
        }
        catch (EngineLicense.LicenseException f) { Error = f.Message; }
        catch (Over) { Error = "That membership has ended."; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Error = $"Couldn't save the license: {e.Message}"; }
        Notify();
        return false;
    }

    /// <summary>The panel closes (the badge plays its animation), then the key card opens at the top of the section.</summary>
    private void Celebrate(LicenseNote n, bool isNew)
    {
        Error = null;
        Paste = "";
        ShowPaste = false;
        Stage = Stage.Offer;
        Unlocking = n.Plan;
        PanelOpen = false;
        Token++;
        Saved++;
        Notify();
        if (!Mode.Fake) _ = AutoEngineAsync(isNew);
        _ = Task.Run(async () =>
        {
            await StoreClient.Delay(TimeSpan.FromSeconds(0.55));
            Ui.Post(() => { Note = n; Changed?.Invoke(); });
            await StoreClient.Delay(TimeSpan.FromSeconds(1.4));
            Ui.Post(() => { Unlocking = null; Changed?.Invoke(); });
        });
    }

    public void DismissNote() { Note = null; Notify(); }

    /// <summary>The unlock link (the email's, or the site's): only the exact scheme, host and path act.</summary>
    public void Handle(string link)
    {
        if (EngineLicense.LicenseFromUnlock(link) is not { } license) return;
        Unlock(license);
        Surface++;
        Notify();
    }

    public void Remove()
    {
        if (!Mode.Fake) EngineLicense.Remove();
        Engine = null;
        Error = null;
        Notify();
    }

    public void RemoveMembership()
    {
        if (!Mode.Fake) EngineLicense.Remove(Membership.File);
        Member = null;
        Ended = null;
        Stopping = false;
        RenewalNote = null;
        Notify();
    }

    // MARK: Purchases waiting on their key

    private const string PendingKey = "purchase.pending";

    public IReadOnlyList<PendingPurchase> Pending => PendingPurchases.Decode(_settings.Get(PendingKey));

    private void Remember(string id, Plan plan)
    {
        if (Mode.Fake) return;
        _settings.Set(PendingKey, PendingPurchases.Encode(PendingPurchases.Remember(Pending, id, plan.Id(), Mode.Now())));
    }

    private void Forget(string id)
    {
        if (Mode.Fake) return;
        _settings.Set(PendingKey, PendingPurchases.Encode(PendingPurchases.Forget(Pending, id)));
    }

    /// <summary>
    /// Asks again about each purchase that finished without its key, quietly; the card opens when one works. A session whose
    /// page is still finishing here (in flight) is skipped. A 404 drops the entry and says so.
    /// </summary>
    public async Task RetryPendingAsync()
    {
        if (Mode.Fake) return;
        var list = PendingPurchases.Live(Pending, Mode.Now());
        _settings.Set(PendingKey, PendingPurchases.Encode(list));
        foreach (var item in list)
        {
            if (Plans.Parse(item.Plan) is not { } p || !_inFlight.Add(item.Id)) continue;
            try
            {
                var license = await StoreClient.FetchLicenseAsync(item.Id, p, TimeSpan.FromSeconds(1));
                if (Unlock(license)) Forget(item.Id);
            }
            catch (StoreException e)
            {
                if (e.Status == 404) { Forget(item.Id); Error = NotFound; Notify(); }
                else if (!PendingPurchases.KeepAsking(e.Status)) Forget(item.Id);
            }
            finally { _inFlight.Remove(item.Id); }
        }
        // A quiet retry's other failures aren't shown.
        if (!PanelOpen && Error != NotFound) { Error = null; Notify(); }
    }

    // MARK: Staying in sync

    /// <summary>
    /// On launch, and whenever the app becomes active: the saved licenses are checked again, a membership near its end is
    /// renewed, and a purchase still waiting on its key is asked about. At most one runs at a time.
    /// </summary>
    public async Task SyncAsync()
    {
        if (Mode.Fake || _syncing) return;
        _syncing = true;
        try
        {
            // One step failing never stops the next, and never the hourly loop: only the kind of error is noted.
            await Guarded(() => { Reload(); return Task.CompletedTask; });
            await Guarded(RefreshMembershipAsync);
            await Guarded(RetryPendingAsync);
            Notify();
        }
        finally { _syncing = false; }
    }

    private static async Task Guarded(Func<Task> step)
    {
        try { await step(); }
        catch (Exception e) when (e is not OutOfMemoryException) { Console.Error.WriteLine($"sync: {e.GetType().Name}"); }
    }

    /// <summary>And once an hour while the app is open.</summary>
    public async Task MaintainAsync(CancellationToken ct)
    {
        if (Mode.Fake) return;
        await Guarded(SyncAsync);
        while (!ct.IsCancellationRequested)
        {
            try { await Task.Delay(TimeSpan.FromHours(1), ct); } catch (OperationCanceledException) { return; }
            await Guarded(SyncAsync);
        }
    }

    public const string AskedKey = "membership.lastAsked";

    private DateTimeOffset? LastAsked => _settings.GetDouble(AskedKey) is > 0 and var s ? DateTimeOffset.FromUnixTimeSeconds((long)s) : null;

    /// <summary>
    /// A membership near its end asks the store for a fresh license, at most once a day, whatever the answer. 200: the new
    /// license replaces the old only when it is the same member's. 409 past_due: Stripe is retrying the card, and the
    /// membership stays on to its date. 402: it ended. 404, a server error or no answer: asked again tomorrow, and within 3
    /// days of its end the person is told.
    /// </summary>
    public async Task RefreshMembershipAsync()
    {
        var now = Mode.Now();
        if (Member is { } m0 && now.ToUnixTimeSeconds() >= m0.Exp) { Member = null; Ended = m0; }
        if ((Member ?? Ended) is not { } p || EngineLicense.Stored(Membership.File) is not { } text) return;
        if (!Membership.RefreshDue(p.Exp, LastAsked, now)) return;
        var answer = await StoreClient.RefreshAsync(text);
        _settings.SetDouble(AskedKey, now.ToUnixTimeSeconds());
        var soon = p.Exp - now.ToUnixTimeSeconds() <= RenewNoteWithin.TotalSeconds;
        switch (answer)
        {
            case { Status: 200, License: { } l } when EngineLicense.Key() is { } key && Membership.Verify(l, key, now) is { } fresh && fresh.Member == p.Member:
                try
                {
                    EngineLicense.Save(l, Membership.File);
                    Member = fresh;
                    Ended = null;
                    Stopping = false;
                    RenewalNote = null;
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException)
                {
                    // The new license couldn't be written: the old one stays, and it's tried again tomorrow.
                    Console.Error.WriteLine($"renew: {e.GetType().Name}");
                    RenewalNote = soon ? RenewLater : RenewalNote;
                }
                break;
            case { Status: 409, PastDue: true }:
                Stopping = false;
                RenewalNote = $"Stripe is retrying your card. Your membership stays on until {Words.Date(p.Ends)}.";
                break;
            case { Status: 402 }:
                RenewalNote = "Membership ended";
                if (now.ToUnixTimeSeconds() >= p.Exp) { Member = null; Ended = p; } else Stopping = true;
                break;
            default:
                // No answer, a 404, a server error, or a license that isn't the same member's.
                RenewalNote = soon ? RenewLater : RenewalNote;
                break;
        }
        Notify();
    }

    /// <summary>Development only: when the store signs with a key other than the one this app carries, say so.</summary>
    public async Task LoadHintAsync()
    {
        var store = EngineLicense.StoreUrl;
        if (Mode.Fake || store.AbsoluteUri.TrimEnd('/') == EngineLicense.ProductionStore) return;
        if (await StoreClient.PublicKeyAsync() is not { } key) return;
        var host = store.Host;
        var have = EngineLicense.KeyText();
        if (have.Length == 0) Hint = $"Development: the store at {host} signs with key {key[..Math.Min(12, key.Length)]}…. Set GG_LICENSE_PUBKEY to it to check licenses.";
        else if (have != key) Hint = $"Development: the store at {host} signs with a different key than GG_LICENSE_PUBKEY.";
        Notify();
    }
}

/// <summary>Words for dates, as a person reads them.</summary>
public static class Words
{
    public static string Date(DateTimeOffset d) => d.ToLocalTime().ToString("MMMM d, yyyy", CultureInfo.GetCultureInfo("en-US"));
}
