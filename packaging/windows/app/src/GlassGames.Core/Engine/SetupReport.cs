using System.Text.Json;

namespace GlassGames.Engine;

/// <summary>One step of <c>ggd setup --json</c> (src/setup.ts, report()).</summary>
public sealed record SetupStep(string Id, string Title, string Status, string Detail, string? Command, bool Outward);

/// <summary><c>ggd setup --json</c>'s result.</summary>
public sealed record SetupReport(string? Mode, bool Complete, IReadOnlyList<SetupStep> Steps, IReadOnlyList<string> Urls,
    string? Next = null, string? JoinLine = null, bool? StandUp = null)
{
    /// <summary>The report is the JSON object on stdout, from its first brace; null when there isn't one that reads.</summary>
    public static SetupReport? Parse(string stdout)
    {
        var start = stdout.IndexOf('{');
        if (start < 0) return null;
        try
        {
            using var doc = JsonDocument.Parse(stdout[start..], new JsonDocumentOptions { AllowTrailingCommas = true });
            var o = doc.RootElement;
            if (o.ValueKind != JsonValueKind.Object || !o.TryGetProperty("complete", out var c) || c.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return null;
            if (!o.TryGetProperty("steps", out var st) || st.ValueKind != JsonValueKind.Array) return null;
            var steps = new List<SetupStep>();
            foreach (var s in st.EnumerateArray())
            {
                if (s.ValueKind != JsonValueKind.Object || !Str(s, "id", out var id) || !Str(s, "title", out var title) ||
                    !Str(s, "status", out var status) || !Str(s, "detail", out var detail) ||
                    !s.TryGetProperty("outward", out var ow) || ow.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return null;
                steps.Add(new SetupStep(id, title, status, detail, Opt(s, "command"), ow.GetBoolean()));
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
