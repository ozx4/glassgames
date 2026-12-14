using System.Text.Json;

namespace GlassGames.Licensing;

public sealed record PendingPurchase(string Id, string Plan, double Since);

/// <summary>
/// A purchase that finished while the license couldn't be fetched (a dropped network, say) is remembered by its session id
/// and fetched again, quietly, on launch and whenever the app comes forward, until it works.
/// </summary>
public static class PendingPurchases
{
    public static readonly TimeSpan MaxAge = TimeSpan.FromDays(30);
    public const int Cap = 5;

    public static IReadOnlyList<PendingPurchase> Remember(IReadOnlyList<PendingPurchase> list, string id, string plan, DateTimeOffset now)
    {
        if (!StoreLink.IsSession(id) || !StoreLink.Plans.Contains(plan)) return list;
        var l = list.Where(p => p.Id != id).ToList();
        l.Add(new PendingPurchase(id, plan, now.ToUnixTimeSeconds()));
        return l.Skip(Math.Max(0, l.Count - Cap)).ToList();
    }

    public static IReadOnlyList<PendingPurchase> Forget(IReadOnlyList<PendingPurchase> list, string id) => list.Where(p => p.Id != id).ToList();

    /// <summary>Those still worth asking about.</summary>
    public static IReadOnlyList<PendingPurchase> Live(IReadOnlyList<PendingPurchase> list, DateTimeOffset now) =>
        list.Where(p => now.ToUnixTimeSeconds() - p.Since < MaxAge.TotalSeconds && StoreLink.IsSession(p.Id) && StoreLink.Plans.Contains(p.Plan)).ToList();

    /// <summary>
    /// After the store's answer to a fetch: asking again later is right for "not yet" (402), a server error or no answer (0);
    /// a 400 or 404 means the store doesn't know the session, which asking again won't change.
    /// </summary>
    public static bool KeepAsking(int status) => status is not (400 or 404);

    public static string Encode(IReadOnlyList<PendingPurchase> l) =>
        JsonSerializer.Serialize(l.Select(p => new Dictionary<string, object> { ["id"] = p.Id, ["plan"] = p.Plan, ["since"] = p.Since }));

    public static IReadOnlyList<PendingPurchase> Decode(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return [];
        try
        {
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return [];
            var l = new List<PendingPurchase>();
            foreach (var e in doc.RootElement.EnumerateArray())
            {
                if (e.ValueKind == JsonValueKind.Object && Json.Str(e, "id", out var id) && Json.Str(e, "plan", out var plan) &&
                    e.TryGetProperty("since", out var s) && s.ValueKind == JsonValueKind.Number && s.TryGetDouble(out var since))
                    l.Add(new PendingPurchase(id, plan, since));
            }
            return l;
        }
        catch (JsonException) { return []; }
    }
}

/// <summary>
/// "Buy GlassGames Engine" in the sidebar can be put away for a week, or for good. A snapshot (a picture for review)
/// never stores a choice.
/// </summary>
public static class EnginePrompt
{
    public const int SnoozeDays = 7;

    public readonly record struct Choice(bool Never = false, double Until = 0);

    public static bool ShowsPill(Choice c, DateTimeOffset now) => !c.Never && now.ToUnixTimeSeconds() >= c.Until;

    /// <summary>The choice after "No Thanks": away for 7 days, or for good with "Never ask again". Unchanged in a snapshot.</summary>
    public static Choice PutAway(Choice c, bool never, DateTimeOffset now, bool snapshot)
    {
        if (snapshot) return c;
        if (never) return c with { Never = true };
        return c with { Until = now.AddDays(SnoozeDays).ToUnixTimeSeconds() };
    }
}
