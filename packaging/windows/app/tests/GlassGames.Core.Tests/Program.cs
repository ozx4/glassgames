using System.Net;
using System.Text;
using System.Text.Json;
using GlassGames;
using GlassGames.Engine;
using GlassGames.Licensing;
using GlassGames.Manage;
using GlassGames.Setup;
using GlassGames.ViewModels;
using GlassGames.Tests;

namespace GlassGames.Tests;

internal static class T
{
    public static int Failures;
    public static int Count;

    public static void Check(bool ok, string what)
    {
        Count++;
        Console.WriteLine($"{(ok ? "ok  " : "FAIL")} {what}");
        if (!ok) Failures++;
    }
}

internal static class Program
{
    private static async Task<int> Main()
    {
        GgEnv.Get = _ => null;
        StoreClient.Delay = _ => Task.CompletedTask;
        Licenses.Run();
        Messages.Run();
        JsonWords.Run();
        Setup.Run();
        TailnetTests.Run();
        await Store.RunAsync();
        await EngineTabTests.RunAsync();
        await GitHub.RunAsync();
        Review.Run();
        GamesTests.Run();
        await UpdateChecks.RunAsync();
        await Review.RunAsync();
        Console.WriteLine(T.Failures == 0 ? $"all {T.Count} passed" : $"{T.Failures} of {T.Count} failed");
        return T.Failures == 0 ? 0 : 1;
    }
}
