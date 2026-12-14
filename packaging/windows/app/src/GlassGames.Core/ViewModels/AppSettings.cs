using System.Text.Json;

namespace GlassGames.ViewModels;

/// <summary>
/// The app's own small settings (what the person answered, "Open when installed", the buy offer's reminder, the purchases
/// waiting on their key): a JSON file in %LOCALAPPDATA%\GlassGames. With no file (a snapshot, a test) they live in memory only.
/// </summary>
public sealed class AppSettings(string? path)
{
    private readonly Dictionary<string, string> _v = Load(path);

    public static AppSettings Memory() => new(null);

    public static string DefaultFile => Path.Combine(GgEnv.DataDir, "app.json");

    private static Dictionary<string, string> Load(string? path)
    {
        var d = new Dictionary<string, string>();
        if (path is null || !File.Exists(path)) return d;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            foreach (var p in doc.RootElement.EnumerateObject())
                if (p.Value.ValueKind == JsonValueKind.String) d[p.Name] = p.Value.GetString() ?? "";
        }
        catch (Exception e) when (e is JsonException or IOException or InvalidOperationException) { }
        return d;
    }

    public string? Get(string key) => _v.TryGetValue(key, out var s) ? s : null;

    public bool? GetBool(string key) => Get(key) is { } s ? s == "true" : null;

    public double GetDouble(string key) => double.TryParse(Get(key), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var d) ? d : 0;

    public void Set(string key, string? value)
    {
        if (value is null) _v.Remove(key); else _v[key] = value;
        Save();
    }

    public void SetBool(string key, bool value) => Set(key, value ? "true" : "false");

    public void SetDouble(string key, double value) => Set(key, value.ToString("R", System.Globalization.CultureInfo.InvariantCulture));

    private void Save()
    {
        if (path is null) return;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            var tmp = path + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(_v));
            File.Move(tmp, path, overwrite: true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
}

/// <summary>The demo and snapshot switches (the Mac's GG_FAKE and GG_SNAPSHOT).</summary>
public static class Mode
{
    public static bool Snapshot => GgEnv.NonEmpty("GG_SNAPSHOT") is not null;

    /// <summary>No program runs and no network is used: sample data stands in. A snapshot is always fake.</summary>
    public static bool Fake => Snapshot || GgEnv.Get("GG_FAKE") == "1";

    public static Func<DateTimeOffset> Now { get; set; } = () => DateTimeOffset.UtcNow;
}
