namespace GlassGames.Shell;

/// <summary>
/// Snapshot mode's settings (the Mac's GG_SNAPSHOT): the file to write, the wait before the picture (GG_DELAY, seconds,
/// 1.2 as the Mac) and the window's size (GG_SIZE=WIDTHxHEIGHT, the Mac's 936x640 for Manage, 620x700 for setup).
/// </summary>
public sealed record SnapshotSpec(string Output, double Delay, int? Width, int? Height)
{
    public static SnapshotSpec? FromEnvironment(Func<string, string?> env)
    {
        if (env("GG_SNAPSHOT") is not { Length: > 0 } output) return null;
        var delay = double.TryParse(env("GG_DELAY"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var d) ? d : 1.2;
        int? w = null, h = null;
        if (env("GG_SIZE") is { } size && size.Split('x') is [var a, var b] && int.TryParse(a, out var wi) && int.TryParse(b, out var hi) && wi >= 200 && hi >= 200)
            (w, h) = (wi, hi);
        return new SnapshotSpec(output, delay, w, h);
    }
}

/// <summary>The window's size: the Mac's (936 by 640 for Manage, 620 by 700 for setup), and the least it may be shrunk to.</summary>
public static class WindowSize
{
    public const int ManageWidth = 936, ManageHeight = 640, SetupWidth = 620, SetupHeight = 700;
    public const int MinWidth = 620, MinHeight = 560;

    /// <summary>The smallest outer size for a window at this DPI, given the frame around its content (in pixels).</summary>
    public static (int Width, int Height) Track(uint dpi, int frameW, int frameH) =>
        ((int)Math.Ceiling(MinWidth * dpi / 96.0) + frameW, (int)Math.Ceiling(MinHeight * dpi / 96.0) + frameH);
}
