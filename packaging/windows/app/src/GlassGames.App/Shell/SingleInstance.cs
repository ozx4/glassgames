using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using GlassGames.Licensing;
using Microsoft.Win32;

namespace GlassGames.App;

/// <summary>
/// One window per person and session: a second launch (a glassgames:// link from the browser or the mail) hands its link to the
/// first through a pipe and exits. The pipe is the person's own. The first instance creates it as the only instance (a program
/// that got there first is a failure, not a channel), for the current user alone (an explicit PipeSecurity naming only this user's
/// SID: .NET refuses to combine one with PipeOptions.CurrentUserOnly, which does the same thing; remote clients are rejected by .NET's own pipe flags), and keeps that one instance for its whole life so
/// the name is never free for a squatter. The second launch connects as the current user only (so .NET checks the server's owner),
/// and then checks that the server is this same program, run by this same user, before it sends anything. Whatever arrives is
/// bounded (8 KB, 2 seconds) and is only "activate" or a glassgames:// link the license check accepts.
/// </summary>
internal static class SingleInstance
{
    private static Mutex? _mutex;
    private static string Who => $"{WindowsIdentity.GetCurrent().User!.Value}.{System.Diagnostics.Process.GetCurrentProcess().SessionId}";
    public static string PipeName => $"GlassGames.Link.{Who}";
    public static string MutexName => $@"Local\GlassGames.StudioManager.{Who}";

    public enum Role { Primary, HandedOff, Refused }

    /// <summary>Primary for the first instance. Otherwise the link (or a request to come forward) was sent to it, or the pipe wasn't the app's own and nothing was sent.</summary>
    public static Role Become(string? link, Action<string> log)
    {
        _mutex = new Mutex(true, MutexName, out var created);
        if (created) return Role.Primary;
        try
        {
            using var c = new NamedPipeClientStream(".", PipeName, PipeDirection.Out, PipeOptions.CurrentUserOnly);
            c.Connect(2000);
            if (!ServerIsUs(c.SafePipeHandle, out var why)) { log($"refused: {why}"); return Role.Refused; }
            using var w = new StreamWriter(c, new UTF8Encoding(false));
            w.WriteLine(link ?? "activate");
            return Role.HandedOff;
        }
        catch (Exception e) when (e is IOException or TimeoutException or UnauthorizedAccessException)
        {
            log($"refused: {e.GetType().Name}");
            return Role.Refused;
        }
    }

    /// <summary>The program at the other end of the pipe runs as this user, from this very file.</summary>
    private static bool ServerIsUs(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out string why)
    {
        why = "";
        if (!GetNamedPipeServerProcessId(pipe.DangerousGetHandle(), out var pid)) { why = "no server process"; return false; }
        var process = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
        if (process == IntPtr.Zero) { why = "the server's process can't be opened"; return false; }
        try
        {
            var sb = new StringBuilder(1024);
            var size = sb.Capacity;
            if (!QueryFullProcessImageName(process, 0, sb, ref size)) { why = "no image path"; return false; }
            if (!string.Equals(sb.ToString(), Environment.ProcessPath, StringComparison.OrdinalIgnoreCase)) { why = "the server is another program"; return false; }
            if (!OpenProcessToken(process, 0x0008 /* TOKEN_QUERY */, out var token)) { why = "no process token"; return false; }
            try
            {
                using var id = new WindowsIdentity(token);
                if (id.User != WindowsIdentity.GetCurrent().User) { why = "the server runs as another user"; return false; }
            }
            finally { CloseHandle(token); }
            return true;
        }
        finally { CloseHandle(process); }
    }

    /// <summary>
    /// Starts listening. The pipe is made as the first and only instance, for the current user alone; if that can't be done
    /// (another program has the name) <paramref name="failed"/> says so and nothing loops. Each message that passes the checks goes to
    /// <paramref name="onMessage"/> (on a pool thread).
    /// </summary>
    public static void Listen(Action<string> onMessage, Action<string> failed)
    {
        NamedPipeServerStream server;
        try
        {
            var me = WindowsIdentity.GetCurrent().User!;
            var security = new PipeSecurity();
            security.AddAccessRule(new PipeAccessRule(me, PipeAccessRights.ReadWrite | PipeAccessRights.CreateNewInstance, AccessControlType.Allow));
            server = NamedPipeServerStreamAcl.Create(PipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance, 0, 0, security);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or InvalidOperationException)
        {
            failed(e.GetType().Name);
            return;
        }
        _ = Task.Run(async () =>
        {
            // The one instance stays: after each client it is disconnected and waits again, so the name is never free.
            using (server)
                while (true)
                {
                    try
                    {
                        await server.WaitForConnectionAsync();
                        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                        var line = await ReadBounded(server, cts.Token);
                        server.Disconnect();
                        if (Accept(line) is { } ok) onMessage(ok);
                    }
                    catch (OperationCanceledException) { TryDisconnect(server); }
                    catch (IOException) { TryDisconnect(server); }
                    catch (ObjectDisposedException) { return; }
                }
        });
    }

    private static void TryDisconnect(NamedPipeServerStream s)
    {
        try { s.Disconnect(); } catch (Exception e) when (e is IOException or InvalidOperationException) { }
    }

    /// <summary>At most 8 KB, up to the first newline or the end of the stream, or until the token cancels.</summary>
    private static async Task<string> ReadBounded(Stream s, CancellationToken ct)
    {
        var buf = new byte[8192];
        var n = 0;
        while (n < buf.Length)
        {
            var read = await s.ReadAsync(buf.AsMemory(n), ct);
            if (read == 0) break;
            n += read;
            if (Array.IndexOf(buf, (byte)'\n', 0, n) >= 0) break;
        }
        return Encoding.UTF8.GetString(buf, 0, n).Split('\n')[0].Trim();
    }

    /// <summary>"activate", or a glassgames:// link whose license part passes the link rules; nothing else gets any further.</summary>
    public static string? Accept(string line) => EngineLicense.Handoff(line);

    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out int pid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("kernel32.dll")] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr h);
}

/// <summary>
/// A development aid: with GG_FAKE=1 and GG_LINK_LOG=file, what the single-instance code did is appended to the file (kinds of
/// events only, never a license).
/// </summary>
internal static class LinkLog
{
    public static void Write(string what)
    {
        if (GlassGames.ViewModels.Mode.Fake && GlassGames.GgEnv.NonEmpty("GG_LINK_LOG") is { } f)
            try { File.AppendAllText(f, $"{DateTime.UtcNow:O} pid {Environment.ProcessId}: {what}\n"); } catch (IOException) { }
    }
}

/// <summary>Registers glassgames:// for this user (HKCU\Software\Classes, no administrator rights), pointing at this app.</summary>
internal static class Protocol
{
    public static void Register(string exe)
    {
        try
        {
            using var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\glassgames");
            k.SetValue("", "URL:GlassGames");
            k.SetValue("URL Protocol", "");
            using (var icon = k.CreateSubKey("DefaultIcon")) icon.SetValue("", $"\"{exe}\",0");
            using var cmd = k.CreateSubKey(@"shell\open\command");
            var want = $"\"{exe}\" \"%1\"";
            if (cmd.GetValue("") as string != want) cmd.SetValue("", want);
        }
        catch (Exception e) when (e is UnauthorizedAccessException or System.Security.SecurityException or IOException) { }
    }
}
