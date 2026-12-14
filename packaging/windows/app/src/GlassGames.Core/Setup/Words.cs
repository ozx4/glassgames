using System.Text.RegularExpressions;

namespace GlassGames.Setup;

public enum Side { Host, Join }

/// <summary>
/// The line a host sends (src/host_core.ts, joinLines): <c>curl … | sh -s -- --join HOST [--repo O/N] [--invite URL]</c>,
/// or the PowerShell one with the same flags. Read for its flags; nothing in it is run.
/// </summary>
public sealed record JoinLine(string Host = "", string Repo = "", string Invite = "", bool NewWorkspace = false)
{
    public const string InvitePrefix = "https://login.tailscale.com/admin/invite/";

    public static JoinLine? Parse(string text)
    {
        var words = text.Split([' ', '\n', '\t', '\r'], StringSplitOptions.RemoveEmptyEntries).Select(w => w.Trim('\'', '"')).ToArray();
        var j = new JoinLine();
        for (var i = 0; i < words.Length; i++)
        {
            var w = words[i];
            var v = i + 1 < words.Length ? words[i + 1] : "";
            switch (w)
            {
                case "--join": j = j with { Host = v.ToLowerInvariant() }; i++; break;
                case "--repo": j = j with { Repo = v }; i++; break;
                case "--invite": j = j with { Invite = v }; i++; break;
                case "--new-workspace": j = j with { NewWorkspace = true }; break;
            }
        }
        if (j.Host.Length == 0 && words.Length == 1 && Regex.IsMatch(words[0], "^[a-z0-9][a-z0-9-]{0,62}$")) j = j with { Host = words[0] };
        if (j.Repo.Length == 0) j = j with { NewWorkspace = true };
        return j.Host.Length == 0 || !Regex.IsMatch(j.Host, "^[a-z0-9][a-z0-9.-]{0,62}$") ? null : j;
    }

    /// <summary>The game is shared through the studio (a host without GitHub): <c>--repo studio:NAME</c>, cloned into ~/GlassGames/NAME.</summary>
    public string? FromStudio
    {
        get
        {
            if (!Repo.StartsWith("studio:", StringComparison.Ordinal)) return null;
            var name = Repo["studio:".Length..];
            return Regex.IsMatch(name, "^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$") && !name.EndsWith(".git", StringComparison.Ordinal) ? name : null;
        }
    }

    public bool InviteOK => Invite.Length == 0 || Invite.StartsWith(InvitePrefix, StringComparison.Ordinal);
    public bool RepoOK => GameName.IsRepo(Repo);
}

/// <summary>A game's folder name from what a person typed (src/setup.ts, gameFolderName): letters, digits, dots, dashes and underscores; "" when nothing is left.</summary>
public static class GameName
{
    public static string Folder(string typed)
    {
        var t = Regex.Replace(typed.Trim(), "[^A-Za-z0-9_.-]+", "-");
        t = Regex.Replace(t, "^[.-]+|[.-]+$", "");
        return t.Length > 60 ? t[..60] : t;
    }

    /// <summary>owner/name, each part of letters, digits, dots, dashes and underscores, never "." or "..", never starting with a dash (it would be an option).</summary>
    public static bool IsRepo(string s) =>
        Regex.IsMatch(s, "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$") && s.Split('/').All(p => p is not ("." or "..") && !p.StartsWith('-'));
}

/// <summary>What setup prints on stderr that the window acts on.</summary>
public static class SetupLines
{
    public const string TailnetPrefix = "Sign the studio's machine in to your tailnet: ";

    /// <summary>The studio's Tailscale sign-in link, from the line setup prints for it (only Tailscale's own login address).</summary>
    public static string? SignInUrl(string line)
    {
        var at = line.IndexOf(TailnetPrefix, StringComparison.Ordinal);
        if (at < 0) return null;
        var u = line[(at + TailnetPrefix.Length)..].Trim();
        return u.StartsWith("https://login.tailscale.com/", StringComparison.Ordinal) && !u.Contains(' ') && Uri.TryCreate(u, UriKind.Absolute, out _) ? u : null;
    }

    /// <summary>The line to send a co-dev, from the one setup prints after "Send each co-dev this line".</summary>
    public static string? JoinLine(string line)
    {
        var t = line.Trim();
        return t.StartsWith("curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join ", StringComparison.Ordinal) ? t : null;
    }

    public const string DefaultHost = "glassgames";

    public static string BuildJoinLine(string repo) =>
        $"curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join {DefaultHost} --repo {repo}";
}
