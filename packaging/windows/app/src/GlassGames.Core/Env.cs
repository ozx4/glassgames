namespace GlassGames;

/// <summary>The process environment, one place to read it, so a test can stand in for it.</summary>
public static class GgEnv
{
    /// <summary>Reads a variable; tests replace it.</summary>
    public static Func<string, string?> Get { get; set; } = n => Environment.GetEnvironmentVariable(n);

    public static string? NonEmpty(string name) => Get(name) is { Length: > 0 } v ? v : null;

    public static string Home => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    /// <summary>%LOCALAPPDATA%\GlassGames: where the licenses and the app's own settings live (GG_DATA_DIR moves it).</summary>
    public static string DataDir =>
        NonEmpty("GG_DATA_DIR") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GlassGames");
}
