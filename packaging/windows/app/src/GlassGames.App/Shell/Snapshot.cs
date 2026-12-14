using System.Runtime.InteropServices.WindowsRuntime;
using GlassGames.Shell;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace GlassGames.App;

/// <summary>
/// Snapshot mode (the Mac's GG_SNAPSHOT, and GlassWitness's Windows port): the environment's demo variables draw one state with
/// sample data and no ggd, the window's content is captured to the PNG, and the app quits. RenderTargetBitmap draws the XAML tree
/// and leaves a Mica backdrop transparent, so this app draws its own opaque graphite ground and the capture is laid over that
/// colour besides.
/// </summary>
internal static class Snapshot
{
    public static async Task CaptureAsync(UIElement content, SnapshotSpec spec)
    {
        try
        {
            var rtb = new RenderTargetBitmap();
            await rtb.RenderAsync(content);
            var pixels = (await rtb.GetPixelsAsync()).ToArray();
            Flatten(pixels, 0x0e, 0x0f, 0x11);
            var scale = content.XamlRoot?.RasterizationScale ?? 1.0;
            using var mem = new InMemoryRandomAccessStream();
            var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, mem);
            encoder.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore, (uint)rtb.PixelWidth, (uint)rtb.PixelHeight, 96 * scale, 96 * scale, pixels);
            await encoder.FlushAsync();
            var full = Path.GetFullPath(spec.Output);
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            await using var file = File.Create(full);
            mem.Seek(0);
            await mem.AsStreamForRead().CopyToAsync(file);
            Console.WriteLine($"snapshot: {spec.Output}");
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"snapshot failed: {e.Message}");
            Environment.ExitCode = 1;
        }
        Application.Current.Exit();
    }

    /// <summary>Lays premultiplied BGRA pixels over an opaque colour, in place, leaving them opaque.</summary>
    internal static void Flatten(byte[] bgra, byte r, byte g, byte b)
    {
        for (var i = 0; i + 3 < bgra.Length; i += 4)
        {
            var a = 255 - bgra[i + 3];
            bgra[i] = (byte)Math.Min(255, bgra[i] + b * a / 255);
            bgra[i + 1] = (byte)Math.Min(255, bgra[i + 1] + g * a / 255);
            bgra[i + 2] = (byte)Math.Min(255, bgra[i + 2] + r * a / 255);
            bgra[i + 3] = 255;
        }
    }
}
