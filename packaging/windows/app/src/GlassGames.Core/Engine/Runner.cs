using System.Diagnostics;
using System.Text;

namespace GlassGames.Engine;

public sealed record RunResult(int Code, string Out, string Err);

/// <summary>Runs programs with their arguments as an array (never a shell string), handing each stderr line to a callback.</summary>
public static class Runner
{
    /// <summary>
    /// Runs a program to its end, handing each line it prints on stderr to <paramref name="line"/> as it comes (the callback
    /// runs on a pool thread: a caller that touches the UI posts it, see <see cref="Ui"/>).
    /// </summary>
    public static async Task<RunResult> RunAsync(string exe, IEnumerable<string> args, string? cwd = null, Action<string>? line = null,
        IReadOnlyDictionary<string, string>? env = null, TimeSpan? timeout = null)
    {
        var psi = new ProcessStartInfo(exe)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = cwd ?? GgEnv.Home,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);
        foreach (var (k, v) in env ?? ChildEnv.Build()) psi.Environment[k] = v;
        try
        {
            using var p = Process.Start(psi) ?? throw new InvalidOperationException("the program didn't start");
            p.StandardInput.Close();
            var outTask = p.StandardOutput.ReadToEndAsync();
            var errText = new StringBuilder();
            var errTask = Task.Run(async () =>
            {
                string? l;
                while ((l = await p.StandardError.ReadLineAsync()) is not null)
                {
                    lock (errText) errText.AppendLine(l);
                    line?.Invoke(l);
                }
            });
            using var cts = new CancellationTokenSource(timeout ?? Timeout.InfiniteTimeSpan);
            try { await p.WaitForExitAsync(cts.Token); }
            catch (OperationCanceledException)
            {
                try { p.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
                return new RunResult(124, "", "timed out");
            }
            await Task.WhenAll(outTask, errTask);
            string err;
            lock (errText) err = errText.ToString();
            return new RunResult(p.ExitCode, await outTask, err);
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException or IOException)
        {
            return new RunResult(127, "", e.Message);
        }
    }

    /// <summary>A quick check that must not hang the window: the exit code, or -1 after two seconds.</summary>
    public static async Task<int> QuickAsync(string exe, params string[] args)
    {
        var r = await RunAsync(exe, args, timeout: TimeSpan.FromSeconds(2));
        return r.Code == 124 ? -1 : r.Code;
    }
}

/// <summary>Posts work to the window's thread. The app sets it to its dispatcher; elsewhere it runs at once.</summary>
public static class Ui
{
    public static Action<Action> Post { get; set; } = a => a();
}

/// <summary>The environment every program here runs with: the person's own, with ggd's folder and its git on the PATH.</summary>
public static class ChildEnv
{
    public static IReadOnlyDictionary<string, string> Build()
    {
        var d = new Dictionary<string, string>();
        d["PATH"] = PathEdit.ForChild(WinPath.Current(), Installer.BinDir);
        d["NO_COLOR"] = "1";
        return d;
    }
}
