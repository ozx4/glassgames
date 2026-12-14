using System.Text.Json;

namespace GlassGames.Engine;

/// <summary>One step of <c>ggd setup --json</c> (src/setup.ts, report()).</summary>
/// <remarks><c>Optional</c>: setup is complete without it (the coding agent's step); it stays "needed" but never stops setup.</remarks>
public sealed record SetupStep(string Id, string Title, string Status, string Detail, string? Command, bool Outward, bool Optional = false);

/// <summary>
/// What stopped setup, in the words of the step that holds it (its detail and command from <c>ggd setup status --json</c>),
/// never a line the log happened to end on.
/// </summary>
public sealed record SetupStop(string StepId, string Title, string Headline, string? Command, string? Button)
{
    /// <summary>The person's own part, by step: the key that does it (the join cards and the step row's menu).</summary>
    public static string? ButtonFor(string id) => id switch
    {
        "tailscale" => "Open Tailscale",
        "host-reachable" => "Accept Invite",
        "agent" => "Add to Claude Code",
        _ => null,
    };

    /// <summary>
    /// The step holding setup back: the first one that is needed, else the first that is blocked. An optional step (the
    /// coding agent's) never holds it, and the finish step only when nothing before it is open.
    /// </summary>
    public static SetupStop? Of(SetupReport? report)
    {
        if (report is null || report.Complete) return null;
        var open = report.Steps.Where(s => !s.Optional && s.Id != "finish").ToList();
        var hold = open.FirstOrDefault(s => s.Status == "needed") ?? open.FirstOrDefault(s => s.Status == "blocked")
            ?? report.Steps.FirstOrDefault(s => s.Id == "finish" && s.Status is "needed" or "blocked");
        if (hold is null) return null;
        var text = hold.Id == "finish" && hold.Status == "needed" ? "The studio didn't pass its last check: ggd host status says what is left." : hold.Detail;
        return new SetupStop(hold.Id, hold.Title, Sentence(text), hold.Command, ButtonFor(hold.Id));
    }

    /// <summary>What the card says: the stopped step's headline when there is one, else the error's own words.</summary>
    public static string? CardText(SetupReport? report, string? failure) => Of(report)?.Headline ?? failure;

    private static string Sentence(string t)
    {
        var x = t.Trim();
        return x.Length == 0 ? x : char.ToUpperInvariant(x[0]) + x[1..];
    }
}

/// <summary><c>ggd setup --json</c>'s result.</summary>
public sealed record SetupReport(string? Mode, bool Complete, IReadOnlyList<SetupStep> Steps, IReadOnlyList<string> Urls,
    string? Next = null, string? JoinLine = null, bool? StandUp = null)
{
    /// <summary>The report is the JSON object on stdout, from its first brace; null when there isn't one that reads.</summary>
    public static SetupReport? Parse(string stdout)
    {
        // The first object that reads as a report: noise before it, or text after it, doesn't hide it.
        for (var start = stdout.IndexOf('{'); start >= 0; start = stdout.IndexOf('{', start + 1))
            if (ParseAt(stdout, start) is { } r) return r;
        return null;
    }

    private static SetupReport? ParseAt(string stdout, int start)
    {
        try
        {
            var reader = new Utf8JsonReader(System.Text.Encoding.UTF8.GetBytes(stdout[start..]), new JsonReaderOptions { AllowTrailingCommas = true });
            using var doc = JsonDocument.ParseValue(ref reader);
            var o = doc.RootElement;
            if (o.ValueKind != JsonValueKind.Object || !o.TryGetProperty("complete", out var c) || c.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return null;
            if (!o.TryGetProperty("steps", out var st) || st.ValueKind != JsonValueKind.Array) return null;
            var steps = new List<SetupStep>();
            foreach (var s in st.EnumerateArray())
            {
                if (s.ValueKind != JsonValueKind.Object || !Str(s, "id", out var id) || !Str(s, "title", out var title) ||
                    !Str(s, "status", out var status) || !Str(s, "detail", out var detail) ||
                    !s.TryGetProperty("outward", out var ow) || ow.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return null;
                var optional = s.TryGetProperty("optional", out var op) && op.ValueKind == JsonValueKind.True;
                steps.Add(new SetupStep(id, title, status, detail, Opt(s, "command"), ow.GetBoolean(), optional));
            }
            var urls = new List<string>();
            if (o.TryGetProperty("urls", out var u) && u.ValueKind == JsonValueKind.Array)
                urls.AddRange(u.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetString()!));
            bool? standUp = o.TryGetProperty("standUp", out var su) && su.ValueKind is JsonValueKind.True or JsonValueKind.False ? su.GetBoolean() : null;
            return new SetupReport(Opt(o, "mode"), c.GetBoolean(), steps, urls, Opt(o, "next"), Opt(o, "joinLine"), standUp);
        }
        catch (JsonException) { return null; }
    }

    private static bool Str(JsonElement o, string key, out string v)
    {
        v = "";
        if (!o.TryGetProperty(key, out var p) || p.ValueKind != JsonValueKind.String) return false;
        v = p.GetString() ?? "";
        return true;
    }

    private static string? Opt(JsonElement o, string key) =>
        o.TryGetProperty(key, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;

    public SetupStep? Step(string id) => Steps.FirstOrDefault(s => s.Id == id);
}

/// <summary>A failure with a plain one-line reason.</summary>
public sealed class GgdException(string message) : Exception(message);
