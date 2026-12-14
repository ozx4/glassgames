using GlassGames.ViewModels;
using System.Text;
using System.Text.Json;

namespace GlassGames.Licensing;

/// <summary>The store said no, or didn't answer. <see cref="Status"/> is its HTTP status, or 0 when it didn't answer.</summary>
public sealed class StoreException(string text, int status = 0) : Exception(text)
{
    public int Status { get; } = status;
}

/// <summary>
/// The store: <c>GET {store}/api/engine/license?session_id=…</c> gives <c>{"license":"gge1.…"}</c>; <c>GET
/// {store}/api/membership/license?session_id=…</c> gives <c>{"license":"ggm1.…","plan","expires"}</c>; <c>POST
/// {store}/api/membership/refresh {"license":…}</c> a fresh one, or 402 when it ended. Both licenses answer 402 until
/// the payment has cleared.
/// </summary>
public static class StoreClient
{
    /// <summary>Tests and the app replace it (the handler, the timeout).</summary>
    public static HttpClient Http { get; set; } = CreateDefault();

    /// <summary>No redirects (the store answers where it is asked), and no answer larger than 64 KB.</summary>
    public static HttpClient CreateDefault() =>
        new(new SocketsHttpHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(20), MaxResponseContentBufferSize = 64 * 1024 };

    /// <summary>Waits between asks; tests make it instant.</summary>
    public static Func<TimeSpan, Task> Delay { get; set; } = t => Task.Delay(t);

    private static Uri Route(Uri store, string route, string? query = null)
    {
        var b = new UriBuilder(store) { Path = store.AbsolutePath.TrimEnd('/') + "/" + route, Query = query ?? "" };
        return b.Uri;
    }

    /// <summary>
    /// The license for a paid session. It is ready on the first call almost always; on 402 this asks again every 250 ms for
    /// up to <paramref name="wait"/> (5 seconds when not given).
    /// </summary>
    public static async Task<string> FetchLicenseAsync(string session, Plan plan, TimeSpan? wait = null, Uri? store = null)
    {
        if (!StoreLink.IsSession(session)) throw new StoreException("the purchase id looks wrong", 400);
        var url = Route(store ?? EngineLicense.StoreUrl, plan.LicensePath(), "session_id=" + Uri.EscapeDataString(session));
        var deadline = Mode.Now() + (wait ?? TimeSpan.FromSeconds(5));
        var started = DateTimeOffset.UtcNow;
        var asked = TimeSpan.Zero;
        while (true)
        {
            int code;
            string body;
            try
            {
                using var resp = await Http.GetAsync(url);
                code = (int)resp.StatusCode;
                body = await resp.Content.ReadAsStringAsync();
            }
            catch (Exception e) when (e is HttpRequestException or TaskCanceledException or OperationCanceledException)
            {
                throw new StoreException("the store didn't answer");
            }
            if (code == 200)
            {
                if (License(body) is { } l) return l;
                throw new StoreException("the store's answer had no license", 200);
            }
            if (code != 402) throw new StoreException($"the store answered {code}", code);
            // The wait is counted in asks as well as in time, so a test clock that doesn't move still stops.
            asked += TimeSpan.FromMilliseconds(250);
            if (Mode.Now() >= deadline || asked >= (wait ?? TimeSpan.FromSeconds(5)) || DateTimeOffset.UtcNow - started >= (wait ?? TimeSpan.FromSeconds(5)))
                throw new StoreException("the payment hasn't cleared yet", 402);
            await Delay(TimeSpan.FromMilliseconds(250));
        }
    }

    private static string? Status(string body)
    {
        try
        {
            using var doc = JsonDocument.Parse(body);
            return doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("status", out var l) && l.ValueKind == JsonValueKind.String ? l.GetString() : null;
        }
        catch (JsonException) { return null; }
    }

    private static string? License(string body)
    {
        try
        {
            using var doc = JsonDocument.Parse(body);
            return doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("license", out var l) &&
                   l.ValueKind == JsonValueKind.String && l.GetString() is { Length: > 0 } s ? s : null;
        }
        catch (JsonException) { return null; }
    }

    /// <summary>The store's answer to a refresh: 200 with a license, 402 ended, 409 with status past_due (Stripe is retrying the card), 404, 5xx.</summary>
    public sealed record Refreshed(int Status, string? License, bool PastDue = false);

    /// <summary>Asks the store for a fresh membership license. Null when it didn't answer.</summary>
    public static async Task<Refreshed?> RefreshAsync(string license, Uri? store = null)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, Route(store ?? EngineLicense.StoreUrl, "api/membership/refresh"))
            {
                Content = new StringContent(JsonSerializer.Serialize(new Dictionary<string, string> { ["license"] = license }), Encoding.UTF8, "application/json"),
            };
            using var resp = await Http.SendAsync(req);
            var body = await resp.Content.ReadAsStringAsync();
            var code = (int)resp.StatusCode;
            return new Refreshed(code, code == 200 ? License(body) : null, code == 409 && Status(body) == "past_due");
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or OperationCanceledException) { return null; }
    }

    /// <summary>Development only: the key the store signs with, so a mismatch with the app's can be said.</summary>
    public static async Task<string?> PublicKeyAsync(Uri? store = null)
    {
        try
        {
            using var resp = await Http.GetAsync(Route(store ?? EngineLicense.StoreUrl, "api/engine/public-key"));
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
            return doc.RootElement.TryGetProperty("key", out var k) && k.ValueKind == JsonValueKind.String && k.GetString() is { Length: > 0 } s ? s : null;
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or OperationCanceledException or JsonException) { return null; }
    }
}
