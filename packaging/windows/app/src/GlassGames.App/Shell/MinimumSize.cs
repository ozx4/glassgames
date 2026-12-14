using System.Runtime.InteropServices;
using GlassGames.Shell;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;

namespace GlassGames.App;

/// <summary>
/// Keeps the window no smaller than WindowSize's minimum: answers WM_GETMINMAXINFO through a window subclass with the content's
/// minimum at the window's DPI plus its frame (the way GlassWitness's port does it). The frame is the window's outer size less the
/// size the XAML content is drawn at.
/// </summary>
internal static class MinimumSize
{
    private const uint WM_GETMINMAXINFO = 0x0024;
    private static readonly UIntPtr Id = (UIntPtr)0x4747;
    private static readonly SubclassProc Proc = WndProc;
    private static FrameworkElement? _content;

    public static void Apply(IntPtr hwnd, FrameworkElement content)
    {
        _content = content;
        SetWindowSubclass(hwnd, Proc, Id, UIntPtr.Zero);
    }

    private static IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam, UIntPtr id, UIntPtr data)
    {
        if (msg == WM_GETMINMAXINFO && lParam != IntPtr.Zero && GetWindowRect(hwnd, out var outer) && GetClientRect(hwnd, out var inner))
        {
            var info = Marshal.PtrToStructure<MINMAXINFO>(lParam);
            var dpi = GetDpiForWindow(hwnd);
            var (cw, ch) = (inner.Right - inner.Left, inner.Bottom - inner.Top);
            if (_content is { ActualWidth: > 0, ActualHeight: > 0 } c)
                (cw, ch) = ((int)Math.Round(c.ActualWidth * dpi / 96.0), (int)Math.Round(c.ActualHeight * dpi / 96.0));
            var (w, h) = WindowSize.Track(dpi, (outer.Right - outer.Left) - cw, (outer.Bottom - outer.Top) - ch);
            info.ptMinTrackSize.X = Math.Max(info.ptMinTrackSize.X, w);
            info.ptMinTrackSize.Y = Math.Max(info.ptMinTrackSize.Y, h);
            Marshal.StructureToPtr(info, lParam, false);
            return IntPtr.Zero;
        }
        return DefSubclassProc(hwnd, msg, wParam, lParam);
    }

    private delegate IntPtr SubclassProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam, UIntPtr id, UIntPtr data);

    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct MINMAXINFO { public POINT ptReserved, ptMaxSize, ptMaxPosition, ptMinTrackSize, ptMaxTrackSize; }

    [DllImport("comctl32.dll")][return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetWindowSubclass(IntPtr hwnd, SubclassProc proc, UIntPtr id, UIntPtr data);
    [DllImport("comctl32.dll")] private static extern IntPtr DefSubclassProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")][return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")][return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr hwnd);
}
