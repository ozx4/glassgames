// Secret files and folders on Windows, where chmod means nothing: the same promise (only the owner can read it) kept
// with an ACL. `icacls PATH /inheritance:r /grant:r *SID:(F)` drops every inherited entry and leaves one: the current
// user, full control (for a folder, inherited by what is made in it). On a Mac or Linux this does nothing: callers
// keep their chmod. It fails closed: a secret that can't be locked down is an error, never a quiet skip.
import { execFileSync } from "node:child_process";
import { winTool } from "./winsys.ts";

export type AclExec = (cmd: string, args: string[]) => string;

const realExec: AclExec = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000, windowsHide: true });

let known: string | undefined;

/**
 * Who the grant names: the current user's SID (`*S-1-5-...`, which needs no name lookup and survives a renamed
 * account), from `whoami /user`; else DOMAIN\NAME from the environment. Remembered per process for the real exec.
 */
export function principal(exec?: AclExec, env: NodeJS.ProcessEnv = process.env): string {
  if (!exec && known) return known;
  let who: string | undefined;
  try {
    const out = (exec ?? realExec)(winTool("whoami.exe", env), ["/user", "/fo", "csv", "/nh"]);
    const sid = /"(S-1-[0-9-]+)"\s*$/m.exec(out.trim())?.[1];
    if (sid) who = `*${sid}`;
  } catch {
    // fall back to the name below
  }
  if (!who) {
    const name = env.USERNAME;
    if (!name || /[\r\n\0:(),/*]/.test(name)) throw new Error("can't tell which Windows user to lock the file to");
    const domain = env.USERDOMAIN && !/[\r\n\0:(),/*\\]/.test(env.USERDOMAIN) ? env.USERDOMAIN : undefined;
    who = domain ? `${domain}\\${name}` : name;
  }
  if (!exec) known = who;
  return who;
}

/** The icacls arguments that leave `who` as the only one with access. */
export function aclArgs(file: string, who: string, dir: boolean): string[] {
  return [file, "/inheritance:r", "/grant:r", `${who}:${dir ? "(OI)(CI)(F)" : "(F)"}`];
}

export interface AclOptions {
  /** A folder: what is made in it inherits the grant. */
  dir?: boolean;
  platform?: NodeJS.Platform;
  exec?: AclExec;
  env?: NodeJS.ProcessEnv;
}

/** Windows only: leave the file (or folder) to the current user. Anywhere else, nothing (the caller chmods). */
export function restrictToUser(file: string, o: AclOptions = {}): void {
  if ((o.platform ?? process.platform) !== "win32") return;
  const exec = o.exec ?? realExec;
  const who = principal(o.exec, o.env);
  try {
    exec(winTool("icacls.exe", o.env), aclArgs(file, who, o.dir === true));
  } catch (e) {
    throw new Error(`couldn't restrict ${file} to your Windows account (icacls): ${String((e as { stderr?: unknown }).stderr || (e as Error).message).trim().split("\n")[0]?.slice(0, 200)}`);
  }
}
