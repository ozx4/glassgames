// The one way GlassGames gets a program it depends on (colima, Lima, the Docker CLI, and next the GitHub CLI, Podman...):
// a table of pinned releases, and one function that fetches, verifies, unpacks and returns the program's path, into a
// folder GlassGames owns. No Homebrew, no installer, no admin rights. The Mac app and the command line both run this
// same code (the app runs ggd), so they never disagree about what is installed.
//
//   const tool = await ensureTool("gh", { out });      // { path, dir, version }: path is the program to run
//   toolPath("gh")                                       // the same path if it is already installed, else undefined
//
// To add a program, add one entry to TOOLS: name, version, license, and for each platform its URL, the SHA-256 of that
// file, its format and where the program is inside it. Nothing else changes. A download whose hash differs from the
// pin is refused before anything is unpacked, and nothing is left half-installed.
//
// Where things land: <toolsRoot>/<name>/<version>/ holds the unpacked release as upstream made it (so a program that
// finds its own share/ folder beside bin/ still does), LICENSES/ with its license text, and `.verified`, which is
// written last and names the SHA-256 that was checked. toolsRoot is ~/.glassgames/tools (GLASSGAMES_TOOLS_HOME moves it).
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pidAlive, withLock } from "./lock.ts";
import { readAsset } from "./self.ts";
import { winTool } from "./winsys.ts";

export type OsName = "darwin" | "win32" | "linux";
export type ArchName = "arm64" | "x64";
export type PlatformKey = `${OsName}-${ArchName}`;

export interface ToolAsset {
  url: string;
  /** SHA-256 of the file at `url`, lowercase hex. */
  sha256: string;
  /** `binary`: the file is the program. `tar.gz` and `zip`: unpacked whole into the tool's folder. */
  format: "binary" | "tar.gz" | "zip";
  /** The program, relative to the tool's folder: for `binary` the file's name, else its path inside the archive (bin/limactl, docker/docker, bin/gh). */
  exe: string;
}

export interface ToolSpec {
  name: string;
  version: string;
  /** SPDX id, for the person and the license file. */
  license: string;
  /** Files in assets/licenses/ (embedded in a packaged ggd) that are copied beside the program as LICENSES/. */
  licenseFiles: string[];
  /** Where the project is, for the license note. */
  homepage: string;
  assets: Partial<Record<PlatformKey, ToolAsset>>;
}

const GH = "https://github.com";

/**
 * The pinned programs. Hashes: colima and Lima match the SHA256SUMS their projects publish on the release; the docker
 * CLI's download site publishes none, so its hash is that of the file fetched over HTTPS when the pin was made. gh's match
 * gh_VERSION_checksums.txt, Node's SHASUMS256.txt, and Codex's GitHub release digests.
 * To update a program change its version, URLs and hashes together (test/engine.test.ts checks the table's shape).
 */
export const TOOLS: Record<string, ToolSpec> = {
  colima: {
    name: "colima", version: "0.10.3", license: "MIT", licenseFiles: ["colima-LICENSE.txt"], homepage: `${GH}/abiosoft/colima`,
    assets: {
      "darwin-arm64": { url: `${GH}/abiosoft/colima/releases/download/v0.10.3/colima-Darwin-arm64`, sha256: "980ad8bf61a4ca370243f4cb41401a61276dcd2c2502bee7b9b86f9250169f34", format: "binary", exe: "colima" },
      "darwin-x64": { url: `${GH}/abiosoft/colima/releases/download/v0.10.3/colima-Darwin-x86_64`, sha256: "3082737fe8a98afda11cba7d9a20b6e56fe80c6153464beda04bec630758770b", format: "binary", exe: "colima" },
    },
  },
  lima: {
    name: "lima", version: "2.2.1", license: "Apache-2.0", licenseFiles: ["lima-LICENSE.txt"], homepage: `${GH}/lima-vm/lima`,
    assets: {
      "darwin-arm64": { url: `${GH}/lima-vm/lima/releases/download/v2.2.1/lima-2.2.1-Darwin-arm64.tar.gz`, sha256: "9e9eacce88f37e185c346bad73aa6136f738d8cdf8c3bb23cd42b071824bc66e", format: "tar.gz", exe: "bin/limactl" },
      "darwin-x64": { url: `${GH}/lima-vm/lima/releases/download/v2.2.1/lima-2.2.1-Darwin-x86_64.tar.gz`, sha256: "6b776e4bc41f358e6ee01fefcc78e2eb26f11635a0fcff632234af77a566c6c4", format: "tar.gz", exe: "bin/limactl" },
    },
  },
  docker: {
    name: "docker", version: "29.10.2", license: "Apache-2.0", licenseFiles: ["docker-cli-LICENSE.txt", "docker-cli-NOTICE.txt"], homepage: `${GH}/docker/cli`,
    assets: {
      "darwin-arm64": { url: "https://download.docker.com/mac/static/stable/aarch64/docker-29.10.2.tgz", sha256: "d014808f55a299eb8f61c8c13c47fc673bf8092a92ff87c48b33dc975fe895f6", format: "tar.gz", exe: "docker/docker" },
      "darwin-x64": { url: "https://download.docker.com/mac/static/stable/x86_64/docker-29.10.2.tgz", sha256: "9c6e016313cca6e838e902a8506e3da2aed0ebcbe0f1d40ca483e65e5523a14d", format: "tar.gz", exe: "docker/docker" },
    },
  },
  gh: {
    name: "gh", version: "2.107.0", license: "MIT", licenseFiles: ["gh-LICENSE.txt"], homepage: `${GH}/cli/cli`,
    assets: {
      "darwin-arm64": { url: `${GH}/cli/cli/releases/download/v2.107.0/gh_2.107.0_macOS_arm64.zip`, sha256: "91e143fc21df77ec3130b7e68711f71075dd6aae330296f25fc8819a2f574fbe", format: "zip", exe: "gh_2.107.0_macOS_arm64/bin/gh" },
      "darwin-x64": { url: `${GH}/cli/cli/releases/download/v2.107.0/gh_2.107.0_macOS_amd64.zip`, sha256: "fdaeb8bc75e2af94ef5beb57723c9d7521e546070479dffa370f98de95f006be", format: "zip", exe: "gh_2.107.0_macOS_amd64/bin/gh" },
      "linux-arm64": { url: `${GH}/cli/cli/releases/download/v2.107.0/gh_2.107.0_linux_arm64.tar.gz`, sha256: "2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f", format: "tar.gz", exe: "gh_2.107.0_linux_arm64/bin/gh" },
      "linux-x64": { url: `${GH}/cli/cli/releases/download/v2.107.0/gh_2.107.0_linux_amd64.tar.gz`, sha256: "3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270", format: "tar.gz", exe: "gh_2.107.0_linux_amd64/bin/gh" },
      "win32-x64": { url: `${GH}/cli/cli/releases/download/v2.107.0/gh_2.107.0_windows_amd64.zip`, sha256: "c3614688f33174151507c695fecdcf6cb66455106a6c6bcd765d6b1ef71c2135", format: "zip", exe: "bin/gh.exe" },
    },
  },
  node: {
    name: "node", version: "24.24.0", license: "MIT", licenseFiles: ["node-LICENSE.txt"], homepage: "https://nodejs.org",
    assets: {
      "darwin-arm64": { url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz", sha256: "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14", format: "tar.gz", exe: "node-v24.24.0-darwin-arm64/bin/node" },
      "darwin-x64": { url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-x64.tar.gz", sha256: "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272", format: "tar.gz", exe: "node-v24.24.0-darwin-x64/bin/node" },
      "linux-arm64": { url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.gz", sha256: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8", format: "tar.gz", exe: "node-v24.24.0-linux-arm64/bin/node" },
      "linux-x64": { url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz", sha256: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937", format: "tar.gz", exe: "node-v24.24.0-linux-x64/bin/node" },
    },
  },
  codex: {
    name: "codex", version: "0.177.4", license: "Apache-2.0", licenseFiles: ["codex-LICENSE.txt"], homepage: `${GH}/openai/codex`,
    assets: {
      "darwin-arm64": { url: `${GH}/openai/codex/releases/download/rust-v0.177.4/codex-aarch64-apple-darwin.tar.gz`, sha256: "3e43ec65bf306ff632639c68dda3be8569abae488898e5ac32fd33ddaf0338f1", format: "tar.gz", exe: "codex-aarch64-apple-darwin" },
      "darwin-x64": { url: `${GH}/openai/codex/releases/download/rust-v0.177.4/codex-x86_64-apple-darwin.tar.gz`, sha256: "9e1e400b020b294c79b3b4ea9a29a7c55a87c7ad6a8d242cbda2ecb9a51a139d", format: "tar.gz", exe: "codex-x86_64-apple-darwin" },
      "linux-arm64": { url: `${GH}/openai/codex/releases/download/rust-v0.177.4/codex-aarch64-unknown-linux-musl.tar.gz`, sha256: "191243322a421a9d6004051abae7258438566b726ac748d91a10c6aaf01bfeff", format: "tar.gz", exe: "codex-aarch64-unknown-linux-musl" },
      "linux-x64": { url: `${GH}/openai/codex/releases/download/rust-v0.177.4/codex-x86_64-unknown-linux-musl.tar.gz`, sha256: "ce7f935d57c42f85e579062da33705e99bd1f88dd174d2abd866db077e63d22c", format: "tar.gz", exe: "codex-x86_64-unknown-linux-musl" },
    },
  },
  // Windows: the Podman client (podman.exe) with gvproxy.exe and win-sshproxy.exe beside it. podman looks for its helpers
  // in its own folder on Windows (containers/common config_windows.go: helper_binaries_dir = $BINDIR), so the release zip
  // runs `podman machine init` as it is, with no installer, no registry entry and no admin rights. The hashes are the
  // `shasums` file of the v6.2.1 release.
  podman: {
    name: "podman", version: "6.2.1", license: "Apache-2.0", licenseFiles: ["podman-LICENSE.txt"], homepage: `${GH}/containers/podman`,
    assets: {
      "win32-x64": { url: `${GH}/containers/podman/releases/download/v6.2.1/podman-remote-release-windows_amd64.zip`, sha256: "a42468966997bade4e161b8a5aac96f757f4f88e5d5aa8a4ccaa4e3c089bd55d", format: "zip", exe: "podman-6.2.1/usr/bin/podman.exe" },
      "win32-arm64": { url: `${GH}/containers/podman/releases/download/v6.2.1/podman-remote-release-windows_arm64.zip`, sha256: "56fc19da947fbc62deaaf55ff09acb8607c017ee068f2cee879122a5d02bd15d", format: "zip", exe: "podman-6.2.1/usr/bin/podman.exe" },
    },
  },
  // Windows: Tailscale's own signed installer, for a PC (a host's or a joiner's) that lacks Tailscale. It is not unpacked or
  // kept: it is run once as administrator through the same elevation path as WSL (src/engine_win.ts runElevatedMsi). Tailscale
  // publishes each file's SHA-256 beside it (<file>.sha256); these are those. The client is BSD-3-Clause; the Windows
  // installer is Tailscale's, fetched from its own domain and never redistributed by GlassGames.
  tailscale: {
    name: "tailscale", version: "1.106.5", license: "BSD-3-Clause", licenseFiles: ["tailscale-LICENSE.txt"], homepage: "https://tailscale.com",
    assets: {
      "win32-x64": { url: "https://pkgs.tailscale.com/stable/tailscale-setup-1.106.5-amd64.msi", sha256: "d1ac89d55bbc069f17edc3b8f6cb5f22c279b91b39bec9b6c3bda0de9e9aeb9d", format: "binary", exe: "tailscale.msi" },
      "win32-arm64": { url: "https://pkgs.tailscale.com/stable/tailscale-setup-1.106.5-arm64.msi", sha256: "159420fbec0c1df5c3b60680e8b29c70053ec41053cb3e2538290f93a8f5159a", format: "binary", exe: "tailscale.msi" },
    },
  },
  // Windows: Microsoft's own WSL installer (Microsoft-signed), for a host whose PC lacks WSL. The inbox `wsl --install
  // --no-distribution` refuses on a PC without WSL, and this MSI is the one step that needs admin (src/engine_win.ts).
  // Large (about 350 MB), so it is streamed to disk. The hashes are the digests GitHub shows for the 3.0.5 release assets.
  wsl: {
    name: "wsl", version: "3.0.5", license: "MIT", licenseFiles: ["wsl-LICENSE.txt"], homepage: `${GH}/microsoft/WSL`,
    assets: {
      "win32-x64": { url: `${GH}/microsoft/WSL/releases/download/3.0.5/wsl.3.0.5.0.x64.msi`, sha256: "2313efc5873e3f8552f42e77f950fabd913c0289078fa89d2100f3421a525eaa", format: "binary", exe: "wsl.msi" },
      "win32-arm64": { url: `${GH}/microsoft/WSL/releases/download/3.0.5/wsl.3.0.5.0.arm64.msi`, sha256: "0596d4e3f4df1d7c78eed39ac83576863a9fd663c90fac35f76ba7d2c8d79157", format: "binary", exe: "wsl.msi" },
    },
  },
};

/** Every license file the table names (the build embeds them: src/self.ts, ASSET_FILES). */
export const LICENSE_ASSETS: string[] = [...new Set(Object.values(TOOLS).flatMap((t) => t.licenseFiles))];

export const archOf = (a: string): ArchName | undefined => (a === "arm64" ? "arm64" : a === "x64" ? "x64" : undefined);

/** GlassGames' own tools folder. `GLASSGAMES_TOOLS_HOME` moves it (an absolute folder: tests, side-by-side runs). */
export function toolsRoot(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const v = env.GLASSGAMES_TOOLS_HOME;
  // The four typographic single quotes (and ') are PowerShell's own quote marks: a tools folder that holds one would be the
  // folder an elevated script is given, so it is not accepted from the environment.
  if (v && /['\u2018\u2019\u201A\u201B]/.test(v)) throw new Error("GLASSGAMES_TOOLS_HOME can't hold a single quote or apostrophe (' ‘ ’ ‚ ‛): choose a plainer folder");
  return v && path.isAbsolute(v) && !/[\r\n\0]/.test(v) ? v : path.join(home, ".glassgames", "tools");
}

export interface Target {
  platform: NodeJS.Platform;
  arch: string;
}

const here = (): Target => ({ platform: process.platform, arch: process.arch });

/** The pinned asset for this computer, or an error naming what the table doesn't have. */
export function assetFor(spec: ToolSpec, t: Target = here()): ToolAsset {
  const arch = archOf(t.arch);
  const os_ = t.platform === "darwin" || t.platform === "win32" || t.platform === "linux" ? t.platform : undefined;
  const a = os_ && arch ? spec.assets[`${os_}-${arch}`] : undefined;
  if (!a) throw new Error(`${spec.name} has no pinned build for ${t.platform} ${t.arch}`);
  return a;
}

export interface InstalledTool {
  /** The program to run. */
  path: string;
  /** Its folder: <toolsRoot>/<name>/<version>. */
  dir: string;
  version: string;
}

const dirOf = (spec: ToolSpec, root: string): string => path.join(root, spec.name, spec.version);
const marker = (dir: string): string => path.join(dir, ".verified");

/** Where the program is and whether it is installed (the marker is there and names the pinned hash, and the program exists). */
export function installed(name: string, o: { root?: string; target?: Target; table?: Record<string, ToolSpec>; exists?: (f: string) => boolean; read?: (f: string) => string } = {}): InstalledTool | undefined {
  const spec = specOf(name, o.table);
  const root = o.root ?? toolsRoot();
  const a = assetFor(spec, o.target);
  const dir = dirOf(spec, root);
  const exe = path.join(dir, a.exe);
  try {
    const have = (o.read ?? ((f: string) => fs.readFileSync(f, "utf8")))(marker(dir)).trim();
    return have === a.sha256 && (o.exists ?? fs.existsSync)(exe) ? { path: exe, dir, version: spec.version } : undefined;
  } catch {
    return undefined;
  }
}

/** The installed program's path, or undefined: no download. */
export const toolPath = (name: string, o: Parameters<typeof installed>[1] = {}): string | undefined => installed(name, o)?.path;

/** The path a tool has (or will have) once installed: pure, for places that must name it before it exists (the engine's PATH). */
export function plannedPath(name: string, o: { root?: string; target?: Target } = {}): string {
  const spec = specOf(name);
  return path.join(dirOf(spec, o.root ?? toolsRoot()), assetFor(spec, o.target).exe);
}

function specOf(name: string, table: Record<string, ToolSpec> = TOOLS): ToolSpec {
  const s = table[name];
  if (!s) throw new Error(`no pinned tool named ${name}`);
  return s;
}

export interface FetchDeps {
  /** The file's bytes; progress as bytes done of the total (0 when unknown). */
  download: (url: string, onProgress: (done: number, total: number) => void) => Promise<Buffer>;
  /** The same, streamed to a file (nothing held in memory): the SHA-256 of what was written. Used when `download` isn't given. */
  downloadFile: (url: string, dest: string, onProgress: (done: number, total: number) => void) => Promise<string>;
  /** Unpack an archive into an existing folder. */
  unpack: (file: string, format: "tar.gz" | "zip", into: string) => Promise<void>;
}

export interface EnsureOptions extends Partial<FetchDeps> {
  root?: string;
  target?: Target;
  /** Progress lines for the person (the setup window and the terminal both show them). */
  out?: (line: string) => void;
  /** A table other than TOOLS (tests). */
  table?: Record<string, ToolSpec>;
}

export const sha256 = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");

/**
 * The real downloader: Node's fetch (TLS, redirects), the whole file in memory (the largest pinned file is 40 MB).
 * A stalled connection (no byte for `stallMs`) or one that takes more than 15 minutes ends with an error that names
 * the URL and the cause, never a silent hang.
 */
export const makeDownload = (stallMs = 60_000): FetchDeps["download"] => async (url, onProgress) => {
  const ctl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => ctl.abort(new Error(`no data for ${Math.round(stallMs / 1000)} seconds`)), stallMs);
  };
  const overall = setTimeout(() => ctl.abort(new Error("took more than 15 minutes")), 15 * 60_000);
  try {
    arm();
    const r = await fetch(url, { redirect: "follow", signal: ctl.signal });
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    const total = Number(r.headers.get("content-length")) || 0;
    const parts: Buffer[] = [];
    let done = 0;
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      arm();
      parts.push(Buffer.from(chunk));
      done += chunk.byteLength;
      onProgress(done, total);
    }
    return Buffer.concat(parts);
  } catch (e) {
    const cause = ctl.signal.aborted ? String((ctl.signal.reason as Error)?.message ?? ctl.signal.reason) : ((e as Error).cause as Error | undefined)?.message ?? (e as Error).message;
    throw new Error(`downloading ${url} failed: ${cause}`);
  } finally {
    clearTimeout(timer);
    clearTimeout(overall);
  }
};
export const realDownload = makeDownload();

/** The real downloader for a large file: streamed to `dest`, hashed as it goes. */
export const realDownloadFile: FetchDeps["downloadFile"] = async (url, dest, onProgress) => {
  const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(60 * 60_000) });
  if (!r.ok || !r.body) throw new Error(`${url}: HTTP ${r.status}`);
  const total = Number(r.headers.get("content-length")) || 0;
  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  let done = 0;
  // The file is closed (the 'close' event, not just destroy()) before this returns or throws: ensureTool deletes the
  // staging folder next, and on Windows a file still open would fail that with EBUSY and hide the real error.
  const closed = new Promise<void>((res) => out.once("close", () => res()));
  out.on("error", () => undefined);
  try {
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise<void>((res) => out.once("drain", res));
      done += chunk.byteLength;
      onProgress(done, total);
    }
    await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
    await closed;
  } catch (e) {
    out.destroy();
    await closed;
    throw e;
  }
  return hash.digest("hex");
};

/** The system's tar by absolute path: System32\tar.exe on Windows (from the checked Windows folder), /usr/bin/tar elsewhere. */
export const tarProgram = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): string => (platform === "win32" ? winTool("tar.exe", env) : "/usr/bin/tar");

/** The system's own bsdtar (macOS, and Windows 10+ as System32\tar.exe) reads both formats; the archive's hash was checked first, and bsdtar refuses `..` and absolute names. */
export const realUnpack: FetchDeps["unpack"] = (file, format, into) =>
  new Promise((resolve, reject) => {
    const tar = tarProgram(process.platform);
    execFile(tar, [format === "zip" ? "-xf" : "-xzf", file, "-C", into], { timeout: 5 * 60_000, windowsHide: true }, (e, _o, err) => (e ? reject(new Error(`unpacking ${path.basename(file)}: ${String(err).trim().split("\n")[0] || e.message}`)) : resolve()));
  });

/**
 * Make sure a pinned program is installed, and say where. Already installed and verified: nothing is fetched. Else the
 * release is downloaded, its SHA-256 compared with the pin (a mismatch stops here, nothing unpacked or kept), unpacked
 * into a staging folder, and moved into <toolsRoot>/<name>/<version>/ in one step with the `.verified` marker written
 * last, so an interrupted install is never taken for a good one. Two ggd processes installing at once is safe: the
 * second finds the folder taken, and uses it when it carries the marker.
 */
export async function ensureTool(name: string, o: EnsureOptions = {}): Promise<InstalledTool> {
  const spec = specOf(name, o.table);
  const root = o.root ?? toolsRoot();
  const same = { root, ...(o.target ? { target: o.target } : {}), ...(o.table ? { table: o.table } : {}) };
  const have = installed(name, same);
  if (have) return have;
  const asset = assetFor(spec, o.target);
  const dir = dirOf(spec, root);
  const out = o.out ?? (() => undefined);
  out(`Fetching ${spec.name} ${spec.version} (${spec.license}, ${spec.homepage})...`);
  let shown = -1;
  const progress = (done: number, total: number): void => {
    const pct = total ? Math.floor((done / total) * 100) : -1;
    if (pct >= 0 && pct >= shown + 25) {
      shown = pct - (pct % 25);
      out(`  ${spec.name}: ${shown}%`);
    }
  };

  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  // The download lands in a file of its own beside the install (never held in memory: the WSL installer is 350 MB), and
  // its hash is checked before anything is unpacked or kept. A test's `download` hands over bytes; the real one streams.
  const dl = `${dir}.download-${process.pid}`;
  try {
    fs.rmSync(dl, { force: true });
    let got: string;
    if (o.download) {
      const bytes = await o.download(asset.url, progress);
      got = sha256(bytes);
      fs.writeFileSync(dl, bytes, { mode: 0o600 });
    } else got = await (o.downloadFile ?? realDownloadFile)(asset.url, dl, progress);
    if (got !== asset.sha256) throw new Error(`${spec.name} ${spec.version} from ${asset.url} has the SHA-256 ${got}, not the pinned ${asset.sha256}: nothing was installed`);

    // Placing the files is one at a time per tool, and checked again inside the lock: another ggd (the app and a terminal
    // at once, the service and a setup run) may have finished this very install while this one downloaded, and its
    // files are in use: they are never deleted for a second copy.
    const result = await withLock(path.join(root, spec.name, ".lock"), async (): Promise<InstalledTool> => {
      const again = installed(name, same);
      if (again) return again;
      sweepStaging(path.dirname(dir));
      const stage = `${dir}.staging-${process.pid}`;
      fs.rmSync(stage, { recursive: true, force: true });
      fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
      try {
        if (asset.format === "binary") {
          const f = path.join(stage, asset.exe);
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.renameSync(dl, f);
        } else await (o.unpack ?? realUnpack)(dl, asset.format, stage);
        const exe = path.join(stage, asset.exe);
        if (!fs.existsSync(exe)) throw new Error(`${spec.name} ${spec.version}: ${asset.exe} isn't in the download (the pin is wrong)`);
        fs.chmodSync(exe, 0o755);
        const lic = path.join(stage, "LICENSES");
        fs.mkdirSync(lic, { recursive: true });
        for (const f of spec.licenseFiles) {
          const text = readAsset(`assets/licenses/${f}`);
          if (text) fs.writeFileSync(path.join(lic, f), text);
        }
        fs.writeFileSync(marker(stage), `${asset.sha256}\n`);
        // Only what isn't a good install is replaced: a half-made folder from a failed earlier attempt. A different version stays beside it.
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(stage, dir);
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
      return { path: path.join(dir, asset.exe), dir, version: spec.version };
    });
    out(`${spec.name} ${spec.version} is in place.`);
    return result;
  } finally {
    fs.rmSync(dl, { force: true });
  }
}

/** Staging folders and half-downloaded files (<version>.staging-<pid>, <version>.download-<pid>) whose process is gone: an install that was killed part-way. */
function sweepStaging(parent: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const n of names) {
    const m = /\.(?:staging|download)-(\d+)$/.exec(n);
    if (m && !pidAlive(Number(m[1]))) fs.rmSync(path.join(parent, n), { recursive: true, force: true });
  }
}

/** Delete an installed tool's folder (a large installer that has done its job). Nothing if it isn't there. */
export function forgetTool(name: string, o: { root?: string; table?: Record<string, ToolSpec> } = {}): void {
  fs.rmSync(dirOf(specOf(name, o.table), o.root ?? toolsRoot()), { recursive: true, force: true });
}
