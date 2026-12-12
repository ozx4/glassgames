// The pre-receive hook of a push into the shared studio (bin/git-hooks/pre-receive runs it, inside the scratch repo
// src/studio/session.ts made for the push). git hands it the branch updates on stdin, with the pushed objects still in
// quarantine; it packs the new commits (thin: what the studio's copy has already is left out), sends the pack and the
// updates to the bridge, and exits 0 only when the host has applied them. Whatever it prints reaches the pusher.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { postStream } from "./bridge.ts";
import { loadConfig } from "./config.ts";
import { git, isZero, parseUpdates, type Update } from "./shared_repo.ts";

/** The updates as git hands them to a pre-receive hook: "OLD NEW REF" per line. */
export function readUpdates(text: string): Update[] {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return parseUpdates(lines.map((l) => {
    const [old, nw, ref] = l.split(" ");
    return { ref, old, new: nw };
  }));
}

/** The commits to send: each branch's new commit, less what the branch had and everything the studio's copy has. */
export async function packRevs(updates: Update[]): Promise<string> {
  const known = (await git(["for-each-ref", "--format=%(objectname)"]).catch(() => "")).split("\n").filter(Boolean);
  const tips = updates.map((u) => u.new);
  const not = [...updates.filter((u) => !isZero(u.old)).map((u) => u.old), ...known].map((s) => `^${s}`);
  return [...tips, ...new Set(not)].join("\n") + "\n";
}

export async function main(stdin: string, env: NodeJS.ProcessEnv): Promise<number> {
  let updates: Update[];
  try {
    updates = readUpdates(stdin);
  } catch (e) {
    process.stderr.write(`GlassGames: ${(e as Error).message}\n`);
    return 1;
  }
  const cfg = loadConfig(env.GLASSGAMES_CONFIG ?? "/run/hub/hub.json");
  const person = env.STUDIO_PERSON ?? "";
  if (!cfg.shared || !person) {
    process.stderr.write("GlassGames: this studio can't take pushes (no bridge, or nobody at the keys).\n");
    return 1;
  }
  const token = fs.readFileSync(cfg.shared.tokenFile, "utf8").trim();
  const revs = await packRevs(updates);
  const pack = spawn("git", ["-c", "core.hooksPath=/dev/null", "pack-objects", "--stdout", "--revs", "--thin", "--delta-base-offset", "-q"], {
    stdio: ["pipe", "pipe", "pipe"],
    // git's quarantine (GIT_OBJECT_DIRECTORY and friends) comes through; no config but the repo's own.
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: "/nonexistent" },
  });
  let packErr = "";
  pack.stderr.on("data", (b: Buffer) => void (packErr += b.toString("utf8")));
  pack.stdin.end(revs);
  const headers = {
    Authorization: `Bearer ${token}`,
    "X-Studio-Person": person,
    "X-Shared-Updates": Buffer.from(JSON.stringify(updates)).toString("base64"),
  };
  try {
    const r = await postStream(cfg.shared.bridge, "/shared/push", headers, pack.stdout, 30 * 60_000);
    let said = "";
    try {
      const j = JSON.parse(r.body) as { moved?: string[]; error?: string };
      said = j.error ?? (j.moved ? `Shared with the studio: ${j.moved.join(", ")}` : "");
    } catch {
      said = r.body.slice(0, 200);
    }
    process.stderr.write(`GlassGames: ${said || `the host answered ${r.status}`}\n`);
    return r.status === 200 ? 0 : 1;
  } catch (e) {
    process.stderr.write(`GlassGames: couldn't reach the host (${(e as Error).message})${packErr ? `; ${packErr.trim().split("\n")[0]}` : ""}\n`);
    return 1;
  }
}

if (import.meta.main) {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  process.exit(await main(Buffer.concat(chunks).toString("utf8"), process.env));
}
