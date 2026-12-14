// Windows' own tools (icacls, schtasks, whoami, clip, conhost, rundll32, PowerShell) by absolute path under
// %SystemRoot%\System32, never by bare name: Windows looks in the current folder first for a bare name, so a
// `schtasks.exe` or `icacls.exe` dropped in the folder ggd runs from would otherwise run in its place.
import fs from "node:fs";
import path from "node:path";

/** A drive-letter path with no UNC, device-path or odd characters: the only kind of SystemRoot trusted. */
const LOCAL_DRIVE_PATH = /^[A-Za-z]:\\[^"<>|?*\r\n\0:]*$/;

/** The only shape the Windows folder has: a drive's own `Windows` folder. A user-writable folder an environment variable names is never it. */
const WINDOWS_FOLDER = /^[A-Za-z]:\\Windows$/i;

/**
 * %SystemRoot% (else %windir%, else C:\Windows). A value that isn't an absolute path on a local drive is refused, and so
 * is one that isn't a drive's own `Windows` folder (an unprivileged process's environment is the person's to set, and these
 * programs run elevated in one place), and on Windows one that doesn't hold System32's kernel32.dll.
 */
export function systemRoot(env: NodeJS.ProcessEnv = process.env, exists: (f: string) => boolean = fs.existsSync): string {
  const v = env.SystemRoot || env.SYSTEMROOT || env.windir || env.WINDIR;
  if (!v) return "C:\\Windows";
  if (!LOCAL_DRIVE_PATH.test(v) || v.split("\\").includes("..")) throw new Error(`SystemRoot isn't an absolute path on a local drive: ${v.slice(0, 80)}`);
  const root = v.replace(/\\+$/, "");
  if (!WINDOWS_FOLDER.test(root)) throw new Error(`SystemRoot isn't the Windows folder of a drive (X:\\Windows): ${v.slice(0, 80)}`);
  if (process.platform === "win32" && !exists(path.win32.join(root, "System32", "kernel32.dll"))) throw new Error(`SystemRoot ${root} isn't the real Windows folder (no System32\\kernel32.dll)`);
  return root;
}

/** A program in System32: `winTool("schtasks.exe")` is C:\Windows\System32\schtasks.exe. */
export const winTool = (name: string, env: NodeJS.ProcessEnv = process.env): string => path.win32.join(systemRoot(env), "System32", name);

/** Windows PowerShell 5.1 (the one every Windows 10 and 11 has, and the one the toast script is written for). */
export const powershellExe = (env: NodeJS.ProcessEnv = process.env): string => winTool("WindowsPowerShell\\v1.0\\powershell.exe", env);
