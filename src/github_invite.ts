// The GitHub half of an invite: one collaborator invite to the game's repo, with the permission the role earns. Used by
// `ggd setup` (its github-invites step) and `ggd host invite --github`. Every call goes through the caller's run function.
import type { Role } from "./config.ts";

/** GitHub's own rule: 1 to 39 letters, digits and single hyphens, none leading, trailing or doubled. */
export const GH_USER = /^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

/** What the repo gives a role: push for a dev, pull for a viewer, nothing for an owner (who has the repo already). */
export const githubPermission = (role: Role): "push" | "pull" | undefined => (role === "owner" ? undefined : role === "viewer" ? "pull" : "push");

export type GhRun = (cmd: string, args: string[], o?: { timeoutMs?: number }) => Promise<{ ok: boolean; err: string; out?: string }>;

const RANK: Record<string, number> = { none: 0, read: 1, triage: 1, write: 2, maintain: 2, admin: 3 };
const WANT = { pull: 1, push: 2 } as const;

/**
 * `gh api -X PUT repos/O/R/collaborators/USER -f permission=P`: GitHub emails the person, who accepts it there. A PUT can
 * lower an existing collaborator, so their current permission is read first and never lowered: when they have as much
 * already (or more), nothing is sent and `kept` says what they have.
 */
export async function inviteCollaborator(run: GhRun, gh: string, repo: string, user: string, permission: "push" | "pull"): Promise<{ ok: boolean; err: string; kept?: string }> {
  const cur = await run(gh, ["api", `repos/${repo}/collaborators/${user}/permission`], { timeoutMs: 30_000 });
  if (cur.ok) {
    let have = "";
    try {
      have = String((JSON.parse(cur.out ?? "{}") as { permission?: unknown }).permission ?? "");
    } catch {
      // unreadable: treated as no access known, below
    }
    if ((RANK[have] ?? 0) >= WANT[permission]) return { ok: true, err: "", kept: have };
  }
  return run(gh, ["api", "-X", "PUT", `repos/${repo}/collaborators/${user}`, "-f", `permission=${permission}`], { timeoutMs: 30_000 });
}
