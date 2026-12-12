// The official Node binary a single executable is built on: downloaded from nodejs.org, checked against the release's
// SHASUMS256.txt, and that file checked against its OpenPGP signature (the Node release team's keys). Cached outside the repo.
//
//   node packaging/node_base.ts TARGET        prints the path of the verified node binary for TARGET
//
// TARGET is darwin-arm64, darwin-x64, linux-x64, linux-arm64 or win-x64. GGD_NODE_VERSION picks another Node (default below);
// GGD_CACHE moves the cache (default ~/.cache/glassgames-build).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NODE_VERSION = process.env.GGD_NODE_VERSION ?? "26.13.0";
export const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win-x64"] as const;
export type Target = (typeof TARGETS)[number];

const DIST = "https://nodejs.org/dist";
const KEYS = "https://raw.githubusercontent.com/nodejs/release-keys/main";

export const cacheDir = (): string => path.resolve(process.env.GGD_CACHE ?? path.join(os.homedir(), ".cache", "glassgames-build"));

export function hostTarget(): Target {
  const os_ = process.platform === "win32" ? "win" : process.platform;
  const t = `${os_}-${process.arch}`;
  if (!(TARGETS as readonly string[]).includes(t)) throw new Error(`no build target for this computer (${t})`);
  return t as Target;
}

/** The release's file for a target, and the path of node inside it. */
export function archiveOf(target: Target, version = NODE_VERSION): { file: string; inside: string; exe: string } {
  const stem = `node-v${version}-${target}`;
  const ext = target.startsWith("win") ? "zip" : target.startsWith("darwin") ? "tar.gz" : "tar.xz";
  const exe = target.startsWith("win") ? "node.exe" : "node";
  return { file: `${stem}.${ext}`, inside: target.startsWith("win") ? `${stem}/node.exe` : `${stem}/bin/node`, exe };
}

async function get(url: string): Promise<Buffer> {
  const r = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

const sha256 = (b: Buffer | string): string => crypto.createHash("sha256").update(b).digest("hex");

/**
 * Check the signed SHASUMS256.txt.asc against the Node release keys (their fingerprints come from nodejs/release-keys).
 * Returns only the text the signature covers, as gpg extracts it: lines added outside the signed block (a clearsigned
 * file still verifies with them) never count.
 */
export async function verifiedSums(dir: string, version = NODE_VERSION): Promise<string> {
  const asc = path.join(dir, "SHASUMS256.txt.asc");
  if (!fs.existsSync(asc)) fs.writeFileSync(asc, await get(`${DIST}/v${version}/SHASUMS256.txt.asc`));
  const stamp = path.join(dir, "SHASUMS256.txt.asc.verified");
  const signed = path.join(dir, "SHASUMS256.txt.signed");
  const hash = sha256(fs.readFileSync(asc));
  if (!(fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === `${hash} ${fs.existsSync(signed) ? sha256(fs.readFileSync(signed)) : ""}`)) {
    const fingerprints = (await get(`${KEYS}/keys.list`)).toString().split("\n").map((l) => l.trim().toUpperCase()).filter((l) => /^[0-9A-F]{40}$/.test(l));
    if (fingerprints.length === 0) throw new Error("the Node release key list came back empty");
    // A short home: gpg puts its sockets there.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-gpg-"));
    try {
      const gpg = (args: string[], input?: Buffer) => execFileSync("gpg", ["--homedir", home, "--batch", "--no-tty", ...args], { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
      for (const f of fingerprints) {
        const key = await get(`${KEYS}/keys/${f}.asc`).catch(() => undefined);
        if (key) gpg(["--import"], key);
      }
      let out = "";
      const text = path.join(home, "signed.txt");
      try {
        out = gpg(["--status-fd", "1", "--output", text, "--decrypt", asc]);
      } catch (e) {
        throw new Error(`SHASUMS256.txt.asc has no valid signature from the Node release team: ${((e as { stderr?: string }).stderr ?? (e as Error).message).split("\n").filter(Boolean).slice(-2).join(" ")}`);
      }
      // Any signature that is bad, expired, revoked or unreadable fails the whole file.
      if (/^\[GNUPG:\] (BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG) /m.test(out)) throw new Error("SHASUMS256.txt.asc carries a bad, expired or revoked signature");
      const valid = [...out.matchAll(/^\[GNUPG:\] VALIDSIG (\w+) .* (\w{40})$/gm)];
      // The signing key (or its primary key) must be one of the release team's.
      if (!valid.some((m) => fingerprints.includes(m[1].toUpperCase()) || fingerprints.includes(m[2].toUpperCase()))) throw new Error("SHASUMS256.txt.asc is signed by a key that is not on the Node release key list");
      fs.copyFileSync(text, signed);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
    fs.writeFileSync(stamp, `${hash} ${sha256(fs.readFileSync(signed))}\n`);
  }
  return fs.readFileSync(signed, "utf8");
}

/** The verified node binary for a target: downloaded, hash-checked, extracted once. Returns its path. */
export async function nodeBase(target: Target, version = NODE_VERSION): Promise<string> {
  const dir = path.join(cacheDir(), "node", `v${version}`);
  fs.mkdirSync(dir, { recursive: true });
  const { file, inside, exe } = archiveOf(target, version);
  const out = path.join(dir, target, exe);
  if (fs.existsSync(out)) return out;
  const want = (await verifiedSums(dir, version)).split("\n").map((l) => l.trim().split(/\s+/)).find((p) => p[1] === file)?.[0];
  if (!want || !/^[0-9a-f]{64}$/.test(want)) throw new Error(`${file} is not in the signed SHASUMS256.txt`);
  const archive = path.join(dir, file);
  if (!(fs.existsSync(archive) && sha256(fs.readFileSync(archive)) === want)) {
    const body = await get(`${DIST}/v${version}/${file}`);
    if (sha256(body) !== want) throw new Error(`${file}: the download does not match SHASUMS256.txt`);
    fs.writeFileSync(archive, body);
  }
  const work = fs.mkdtempSync(path.join(dir, `x-${target}-`));
  try {
    if (file.endsWith(".zip")) execFileSync("unzip", ["-q", archive, inside, "-d", work]);
    else execFileSync("tar", ["-xf", archive, "-C", work, inside]);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    // Copied under another name and renamed into place: an interrupted copy never looks like a finished one.
    fs.copyFileSync(path.join(work, inside), `${out}.part`);
    fs.renameSync(`${out}.part`, out);
    fs.chmodSync(out, 0o755);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return out;
}

if (import.meta.main) {
  const target = process.argv[2] as Target;
  if (!(TARGETS as readonly string[]).includes(target)) {
    console.error(`usage: node packaging/node_base.ts ${TARGETS.join("|")}`);
    process.exit(2);
  }
  console.log(await nodeBase(target));
}
