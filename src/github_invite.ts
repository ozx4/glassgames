// The GitHub half of an invite: one collaborator invite to the game's repo, with the permission the role earns. Used by
// `ggd setup` (its github-invites step) and `ggd host invite --github`. Every call goes through the caller's run function.
import type { Role } from "./config.ts";

export const GH_USER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** What the repo gives a role: push for a dev, pull for a viewer, nothing for an owner (who has the repo already). */
export const githubPermission = (role: Role): "push" | "pull" | undefined => (role === "owner" ? undefined : role === "viewer" ? "pull" : "push");

export type GhRun = (cmd: string, args: string[], o?: { timeoutMs?: number }) => Promise<{ ok: boolean; err: string }>;

/** `gh api -X PUT repos/O/R/collaborators/USER -f permission=P`: GitHub emails the person, who accepts it there. */
export function inviteCollaborator(run: GhRun, gh: string, repo: string, user: string, permission: "push" | "pull"): Promise<{ ok: boolean; err: string }> {
  return run(gh, ["api", "-X", "PUT", `repos/${repo}/collaborators/${user}`, "-f", `permission=${permission}`], { timeoutMs: 30_000 });
}
