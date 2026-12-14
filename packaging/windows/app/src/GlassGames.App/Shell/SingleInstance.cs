using System.IO.Pipes;
using System.Text;
using Microsoft.Win32;

namespace GlassGames.App;

/// <summary>
/// One window per person: a second launch (a glassgames:// link from the browser or the mail) hands its link to the first
/// through a pipe and exits, so the link reaches the open window. Whatever arrives is only ever handed to the license check.
/// </summary>
internal static class SingleInstance
{
    private static Mutex? _mutex;
    private static readonly string PipeName = "GlassGames.Link." + Environment.UserName;

    /// <summary>True for the first instance. Otherwise the link (or a request to come forward) was sent to it.</summary>
    public static bool TryBecomePrimary(string? link)
    {
        _mutex = new Mutex(true, @"Local\GlassGames.StudioManager", out var created);
        if (created) return true;
        try
        {
            using var c = new NamedPipeClientStream(".", PipeName, PipeDirection.Out);
            c.Connect(2000);
            using var w = new StreamWriter(c, new UTF8Encoding(false));
            w.WriteLine(link ?? "activate");
        }
        catch (Exception e) when (e is IOException or TimeoutException or UnauthorizedAccessException) { }
        return false;
    }

    /// <summary>Hands each message a later launch sent to <paramref name="onMessage"/> (on a pool thread).</summary>
    public static void Listen(Action<string> onMessage) => _ = Task.Run(async () =>
    {
        while (true)
        {
            try
            {
                await using var s = new NamedPipeServerStream(PipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                await s.WaitForConnectionAsync();
                using var r = new StreamReader(s, new UTF8Encoding(false));
                var line = await r.ReadLineAsync();
                if (line is { Length: > 0 and < 8192 }) onMessage(line);
            }
            catch (IOException) { await Task.Delay(500); }
        }
    });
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
