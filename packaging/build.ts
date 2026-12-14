// Build the single executables.
//
//   npm run build                                the host platform's
//   node packaging/build.ts --target linux-x64   one or more named targets (repeat --target), or --all
//
// 1. esbuild bundles src/cli.ts into dist/ggd.mjs (esbuild is the one build-time dependency: Node can strip types but
//    can't bundle, and a single executable embeds one script). The bundle gets the version, and `import.meta.main` and
//    `import.meta.dirname` are resolved at bundle time (see the plugin).
// 2. Node's own `--build-sea` writes dist/ggd-TARGET[.exe] on the official Node binary for the target
//    (packaging/node_base.ts: downloaded, checksum- and signature-verified, cached outside the repo). The base Node comes
//    from nodejs.org, not from this computer's Node, whose build may leave out single-executable support.
//    It also embeds the studio image's build context (the Dockerfile and the files its COPY lines name, from git's
//    tracked files, with their modes) as one asset, so a packaged ggd can `docker build` the studio (src/host_context.ts).
// 3. macOS builds get an ad hoc signature, which Apple silicon needs to run a changed binary at all. It is for local use
//    only: packaging/sign-macos.sh signs for release.
// 4. dist/SHA256SUMS lists the binaries, the disk images, the Windows installer and setup, and release.json in dist/
//    (SUMMED). release.json (the version and its notes, from packaging/release-notes/VERSION.md) is what `ggd update`
//    and the apps read, and being in the signed list it is signed too.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";
import { contextFiles, CONTEXT_ASSET, encodeContext } from "../src/host_context.ts";
import { ASSET_FILES } from "../src/self.ts";
import { hostTarget, nodeBase, NODE_VERSION, TARGETS, type Target } from "./node_base.ts";
import { signatureOf, stripSignatureFile } from "./pe.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");
const DIST = path.join(ROOT, "dist");

/** `import.meta.main` becomes "this module is the program the user named", `import.meta.dirname` a placeholder (files come from assets). */
const resolveMeta: esbuild.Plugin = {
  name: "resolve-import-meta",
  setup(b) {
    b.onLoad({ filter: /\.ts$/ }, (a) => {
      if (!a.path.startsWith(SRC + path.sep)) return undefined;
      const rel = path.relative(SRC, a.path);
      const text = fs.readFileSync(a.path, "utf8").replaceAll("import.meta.main", `(globalThis.__ggdEntry === ${JSON.stringify(rel)})`).replaceAll("import.meta.dirname", '"/$sea-has-no-source-folder"');
      return { contents: text, loader: "ts" };
    });
  },
};

export async function bundle(version: string): Promise<string> {
  fs.mkdirSync(DIST, { recursive: true });
  const outfile = path.join(DIST, "ggd.mjs");
  await esbuild.build({
    entryPoints: [path.join(SRC, "cli.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    define: { __GGD_VERSION__: JSON.stringify(version) },
    banner: { js: 'globalThis.__ggdEntry = "cli.ts";' },
    plugins: [resolveMeta],
    logLevel: "warning",
  });
  return outfile;
}

export function seaFile(target: Target): string {
  return path.join(DIST, `ggd-${target}${target.startsWith("win") ? ".exe" : ""}`);
}

export async function buildTarget(target: Target, script: string): Promise<string> {
  let base = await nodeBase(target);
  const host = await nodeBase(hostTarget());
  // Windows: the Node.js project's signature comes off the base first, or the built file carries a broken one and
  // can't be signed again (packaging/pe.ts).
  let unsigned: string | undefined;
  if (target.startsWith("win")) {
    unsigned = path.join(DIST, `node-${target}-unsigned.exe`);
    stripSignatureFile(base, unsigned);
    base = unsigned;
  }
  const out = seaFile(target);
  fs.rmSync(out, { force: true });
  const context = path.join(DIST, `context-${target}.json`);
  fs.writeFileSync(context, encodeContext(contextFiles(ROOT, { requireGit: true })));
  const config = path.join(DIST, `sea-config-${target}.json`);
  fs.writeFileSync(config, JSON.stringify({ main: script, mainFormat: "module", executable: base, output: out, disableExperimentalSEAWarning: true, assets: { ...Object.fromEntries(ASSET_FILES.map((k) => [k, path.join(ROOT, k)])), [CONTEXT_ASSET]: context } }, null, 2));
  try {
    execFileSync(host, ["--build-sea", config], { stdio: ["ignore", "ignore", "inherit"] });
  } finally {
    fs.rmSync(config, { force: true });
    fs.rmSync(context, { force: true });
    if (unsigned) fs.rmSync(unsigned, { force: true });
  }
  if (target.startsWith("win") && signatureOf(fs.readFileSync(out))) throw new Error(`${out} still points at a signature: it can't be signed cleanly`);
  fs.chmodSync(out, 0o755);
  if (target.startsWith("darwin") && process.platform === "darwin") execFileSync("codesign", ["--force", "--sign", "-", out], { stdio: "ignore" });
  return out;
}

/** The files SHA256SUMS covers: the binaries, the Mac disk images, the Windows installer and setup, and release.json. */
export const SUMMED = /^(ggd-(darwin|linux|win)-(x64|arm64)(\.exe|-setup\.exe|\.dmg|\.msi)?|release\.json)$/;

/** What the updaters read about a release: its version, tag and notes. The tag is what the release is published under. */
export function releaseJson(version: string, notes: string, published?: string): string {
  return `${JSON.stringify({ schema: 1, version, tag: `v${version}`, notes: notes.trim(), notesUrl: `https://github.com/ozx4/glassgames/releases/tag/v${version}`, ...(published ? { published } : {}) }, null, 2)}\n`;
}

/** dist/release.json for the version in package.json, with packaging/release-notes/VERSION.md as its notes (none: empty, and a warning). */
export function writeReleaseJson(): string {
  const version = (JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  const notesFile = path.join(ROOT, "packaging", "release-notes", `${version}.md`);
  if (!fs.existsSync(notesFile)) console.warn(`warning: no ${path.relative(ROOT, notesFile)}: the release notes will be empty ("What's new" links to the GitHub release page)`);
  const file = path.join(DIST, "release.json");
  fs.mkdirSync(DIST, { recursive: true });
  // The time stays what the first build of this version wrote (the signing steps run this again), unless GGD_RELEASE_TIME says one.
  let published = process.env.GGD_RELEASE_TIME;
  try {
    const old = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: string; published?: string };
    if (!published && old.version === version && old.published) published = old.published;
  } catch {
    // No earlier one.
  }
  fs.writeFileSync(file, releaseJson(version, fs.existsSync(notesFile) ? fs.readFileSync(notesFile, "utf8") : "", published ?? new Date().toISOString()));
  return file;
}

export function writeSums(): string {
  writeReleaseJson();
  const lines = fs
    .readdirSync(DIST)
    .filter((f) => SUMMED.test(f))
    .sort()
    .map((f) => `${crypto.createHash("sha256").update(fs.readFileSync(path.join(DIST, f))).digest("hex")}  ${f}`);
  const file = path.join(DIST, "SHA256SUMS");
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const wanted = args.includes("--all") ? [...TARGETS] : args.flatMap((a, i) => (args[i - 1] === "--target" ? [a] : []));
  if (args.includes("--sums")) {
    // After signing: the checksums over what is in dist/ now.
    console.log(`checksums: ${path.relative(ROOT, writeSums())}`);
    process.exit(0);
  }
  const targets = (wanted.length ? wanted : [hostTarget()]).map((t) => {
    if (!(TARGETS as readonly string[]).includes(t)) throw new Error(`unknown target ${t} (one of ${TARGETS.join(", ")})`);
    return t as Target;
  });
  const version = (JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  const script = await bundle(version);
  console.log(`bundle: ${path.relative(ROOT, script)} (version ${version}, Node ${NODE_VERSION})`);
  for (const t of targets) console.log(`built ${path.relative(ROOT, await buildTarget(t, script))}`);
  console.log(`checksums: ${path.relative(ROOT, writeSums())}`);
}
