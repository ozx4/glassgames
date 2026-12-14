// Windows' own tools (icacls, schtasks, whoami, clip, conhost, rundll32, PowerShell) by absolute path under
// %SystemRoot%\System32, never by bare name: Windows looks in the current folder first for a bare name, so a
// `schtasks.exe` or `icacls.exe` dropped in the folder ggd runs from would otherwise run in its place.
import path from "node:path";

/** A drive-letter path with no UNC, device-path or odd characters: the only kind of SystemRoot trusted. */
const LOCAL_DRIVE_PATH = /^[A-Za-z]:\\[^"<>|?*\r\n\0:]*$/;

/** %SystemRoot% (else %windir%, else C:\Windows); a value that isn't an absolute path on a local drive is refused. */
export function systemRoot(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.SystemRoot || env.SYSTEMROOT || env.windir || env.WINDIR;
  if (!v) return "C:\\Windows";
  if (!LOCAL_DRIVE_PATH.test(v) || v.split("\\").includes("..")) throw new Error(`SystemRoot isn't an absolute path on a local drive: ${v.slice(0, 80)}`);
  return v.replace(/\\+$/, "");
}

/** A program in System32: `winTool("schtasks.exe")` is C:\Windows\System32\schtasks.exe. */
export const winTool = (name: string, env: NodeJS.ProcessEnv = process.env): string => path.win32.join(systemRoot(env), "System32", name);

/** Windows PowerShell 5.1 (the one every Windows 10 and 11 has, and the one the toast script is written for). */
export const powershellExe = (env: NodeJS.ProcessEnv = process.env): string => winTool("WindowsPowerShell\\v1.0\\powershell.exe", env);
