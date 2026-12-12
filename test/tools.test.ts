// The round-one tools end to end, on a throwaway git repo holding a copy of the sample art (examples/sample-art): a
// committed state, then an uncommitted change to one color.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { buildAtlas } from "../src/core/atlas.ts";
import { diffAssets, diffPicture } from "../src/core/diff.ts";
import { lintAssets } from "../src/core/lint.ts";
import { load } from "../src/core/load.ts";
import { shot } from "../src/core/shot.ts";
import { parseConfig } from "../src/config.ts";
import { callTool } from "../src/mcp.ts";
import { RunError } from "../src/run.ts";
import { createHub } from "../src/server.ts";
import { Sources } from "../src/sources.ts";

const SAMPLE = path.join(import.meta.dirname, "../examples/sample-art");

let repo = "";
let sources: Sources;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "hub-art-"));
  fs.cpSync(SAMPLE, path.join(repo, "examples/sample-art"), { recursive: true });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "art");
  // An uncommitted change: the slime's green turns a harsher green.
  const pal = path.join(repo, "examples/sample-art/palette.json");
  fs.writeFileSync(pal, fs.readFileSync(pal, "utf8").replace('"#4fd16f"', '"#00ff00"'));
  const cfg = parseConfig(
    { localOwner: true, sources: [{ id: "lp", name: "Sample art", repo, command: ["node", "{repo}/examples/sample-art/art.mjs"], paths: ["examples/sample-art"] }], dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "hub-data-")) },
    process.cwd(),
  );
  sources = new Sources(cfg);
});
after(() => repo && fs.rmSync(repo, { recursive: true, force: true }));

test("the art at HEAD is built from a clean export, and a recolor shows up where that color is drawn", async () => {
  const head = await load(sources, "lp", "HEAD");
  const now = await load(sources, "lp");
  assert.match(head.built.commit, /^[0-9a-f]{40}$/);
  assert.match(now.built.commit, /\+changes$/);
  assert.equal(git("status", "--porcelain").trim(), "M examples/sample-art/palette.json", "the working copy is untouched");
  const d = diffAssets(head.assets, now.assets, head.manifest.palette, now.manifest.palette);
  assert.equal(d.paletteChanged, 1);
  // Compared by the color shown, not the palette slot: the new green changes the green slime's frames.
  assert.ok(d.changes.some((c) => c.key === "slime/idle" && c.changedFrames > 0));
  assert.ok(!d.changes.some((c) => c.key.startsWith("crate/")), "the crates don't use that green");
});

test("a picture past the pixel budget is refused, not allocated", async () => {
  const { assets } = await load(sources, "lp");
  const { PictureTooBig, animPicture } = await import("../src/view/draw.ts");
  const run = assets.items.find((i) => i.kind === "anim" && i.anim.key === "slime/idle");
  assert.ok(run && run.kind === "anim");
  assert.doesNotThrow(() => animPicture(assets, run.anim, { variant: 0, frame: 0, zoom: 8, mirror: false, onion: false, ground: "dark" }));
  assert.throws(() => animPicture(assets, run.anim, { variant: 0, frame: 0, zoom: 400, mirror: false, onion: false, ground: "dark" }), PictureTooBig);
});

test("viewers read only commits already built; building a new one needs a dev", async () => {
  const cfg = parseConfig({ localOwner: true, hostnames: ["127.0.0.1"], sources: [] }, process.cwd());
  let role: "viewer" | "dev" = "viewer";
  const server = createHub({ cfg, identify: async () => ({ login: "p", name: "P", role, via: "tailscale" }), sources, log: () => {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const status = (p: string) => new Promise<number>((resolve, reject) => http.get(`${base}${p}`, (res) => (res.resume(), resolve(res.statusCode ?? 0))).on("error", reject));
  try {
    // A second commit, never built, and a third on top: the second is no longer HEAD (anyone may cause HEAD's build).
    git("commit", "-q", "-am", "second");
    const sha = git("rev-parse", "HEAD").trim();
    git("commit", "-q", "--allow-empty", "-m", "third");
    assert.equal(await status(`/api/sources/lp/checks?at=${sha}`), 403);
    role = "dev";
    assert.equal(await status(`/api/sources/lp/checks?at=${sha}`), 200);
    role = "viewer";
    assert.equal(await status(`/api/sources/lp/checks?at=${sha}`), 200, "built now, so a viewer reads it");
  } finally {
    server.close();
  }
});

test("a change that moves pixels shows up frame by frame, with a picture of it", async () => {
  // Draw the slime's highlight in its mid color: pixels change index.
  const hero = path.join(repo, "examples/sample-art/art.mjs");
  const before = fs.readFileSync(hero, "utf8");
  assert.ok(before.includes("const [lo, mid, hi] = ramp.map(c);"));
  fs.writeFileSync(hero, before.replace("const [lo, mid, hi] = ramp.map(c);", "const [lo, mid] = ramp.map(c);\n  const hi = mid;"));
  try {
    const head = await load(sources, "lp", "HEAD");
    const now = await load(sources, "lp", undefined, { force: true });
    const d = diffAssets(head.assets, now.assets, head.manifest.palette, now.manifest.palette);
    const run = d.changes.find((c) => c.key === "slime/idle");
    assert.ok(run, "the slime's idle changed");
    assert.equal(run.status, "changed");
    assert.equal(run.changedFrames, run.totalFrames, "the highlight is in every frame of every plate");
    assert.ok(!d.changes.some((c) => c.key.startsWith("crate/")), "the crates didn't change");
    const pic = diffPicture(head.assets, now.assets, "slime/idle", run.top[0].frame, run.top[0].variant, 2);
    assert.ok(pic && pic.w > pic.h * 2, "three panels side by side");
  } finally {
    fs.writeFileSync(hero, before);
  }
});

test("refs that look like options, or name nothing, are refused before git sees them", async () => {
  for (const bad of ["--upload-pack=touch /tmp/x", "-x", "a b", "HEAD;rm"]) await assert.rejects(sources.manifestAt("lp", bad), RunError, bad);
  await assert.rejects(sources.manifestAt("lp", "no-such-branch"), /no commit/);
});

test("checks, shots and the sprite sheet work on real art", async () => {
  const { assets, manifest } = await load(sources, "lp");
  const findings = lintAssets(assets, manifest.palette);
  assert.ok(findings.every((f) => ["error", "warn", "info"].includes(f.level) && f.asset && f.message));
  assert.ok(!findings.some((f) => f.rule === "plates-out-of-step"), "the slime's plates are in step");
  const strip = shot(assets, "slime/idle", { strip: true, zoom: 2, plate: "blue" });
  assert.match(strip.label, /all 4 frames, plate .*blue/);
  assert.throws(() => shot(assets, "slime/nope"), /No asset/);
  const atlas = buildAtlas(assets);
  assert.equal(Object.keys(atlas.json.frames).length, assets.items.reduce((n, i) => n + (i.kind === "anim" ? i.anim.frames.reduce((k, v) => k + v.length, 0) : 0), 0));
  for (const f of Object.values(atlas.json.frames)) assert.ok(f.frame.x + f.frame.w <= atlas.json.meta.size.w && f.frame.y + f.frame.h <= atlas.json.meta.size.h);
});

test("the MCP tools answer with text and images", async () => {
  const img = await callTool(sources, "asset_image", { asset: "crate/shake", strip: true });
  assert.equal(img[0].type, "image");
  assert.equal(img[0].mimeType, "image/png");
  assert.ok(Buffer.from(img[0].data!, "base64").subarray(1, 4).toString() === "PNG");
  const diff = await callTool(sources, "assets_diff", {});
  assert.match(diff[0].text!, /HEAD .* → uncommitted changes/);
  await assert.rejects(callTool(sources, "nope", {}), /No tool/);
});

test("the web API serves checks, diffs and pictures to a signed-in person", async () => {
  const cfg = parseConfig({ localOwner: true, hostnames: ["127.0.0.1"], sources: [] }, process.cwd());
  const server = createHub({ cfg, identify: async () => ({ login: "d", name: "D", role: "dev", via: "tailscale" }), sources, log: () => {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (p: string) =>
    new Promise<{ status: number; type: string; body: Buffer }>((resolve, reject) =>
      http.get(`${base}${p}`, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), body: Buffer.concat(chunks) }));
      }).on("error", reject),
    );
  try {
    const checks = await get("/api/sources/lp/checks");
    assert.equal(checks.status, 200);
    assert.ok(Array.isArray(JSON.parse(checks.body.toString()).findings));
    const shotPng = await get("/api/sources/lp/shot?asset=slime/idle&frame=2&zoom=2");
    assert.equal(shotPng.type, "image/png");
    const diff = JSON.parse((await get("/api/sources/lp/diff?from=HEAD")).body.toString());
    assert.equal(typeof diff.paletteChanged, "number");
    const commits = JSON.parse((await get("/api/sources/lp/commits")).body.toString());
    assert.ok(commits.commits.length >= 1);
    assert.equal((await get("/api/sources/lp/shot?asset=%3Cscript%3E")).status, 400);
    assert.equal((await get("/api/sources/lp/manifest?at=--upload-pack%3Dx")).status, 500);
  } finally {
    server.close();
  }
});
