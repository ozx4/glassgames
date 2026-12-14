import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { loadConfig } from "../src/config.ts";
import { validateManifest } from "../src/manifest.ts";
import { workProvider } from "../src/project/work.ts";
import { flatten } from "../src/project/work.ts";
import { withGame, setAssetCommand, renameGame } from "../src/games.ts";
import { markdownCandidates, isReadOnlyGh, splitItems } from "../src/import/data.ts";
import { detectGame, listRepo, readmeSummary } from "../src/import/detect.ts";
import { importGame, autoImport } from "../src/import/index.ts";
import { loadRecord } from "../src/import/record.ts";
import { decodePng, decodeJpeg } from "../src/import/pix.ts";
import { scanRepo, sheetOf, parseSpriteFont, parseMgcb } from "../src/import/scan.ts";
import { pngOf } from "../src/view/draw.ts";
import { MCP_GAME_IMPORT } from "./import_helpers.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gg-import-"));
const put = (root: string, rel: string, data: string | Uint8Array) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), data);
};
const png = (w: number, h: number, rgba: [number, number, number, number]) => {
  const d = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) d.set(rgba, i * 4);
  return pngOf(w, h, 4, d);
};
const wav = () => {
  const n = 800;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 8) * 20000), 44 + i * 2);
  return b;
};
const gltf = JSON.stringify({
  scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: "VEC3" }, { bufferView: 1, componentType: 5123, count: 6, type: "SCALAR" }],
  bufferViews: [{ buffer: 0, byteOffset: 0 }, { buffer: 0, byteOffset: 48 }],
  buffers: [{ uri: `data:application/octet-stream;base64,${Buffer.concat([Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 1]).buffer), Buffer.from(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer)]).toString("base64")}` }],
});

/** A game repo with art of each kind. */
function artRepo(): string {
  const r = path.join(tmp(), "slime-farm");
  put(r, "README.md", "# Slime Farm\n\nA farming game about slimes. Plant them and sell them.\n\n## Roadmap\n- [x] Planting\n- [ ] Selling\n  - [ ] Prices\n");
  put(r, "art/hero.png", png(16, 16, [200, 40, 40, 255]));
  put(r, "art/walk_8x8.png", png(32, 16, [40, 200, 40, 255]));
  put(r, "audio/boom.wav", wav());
  put(r, "audio/theme.ogg", "OggS....");
  put(r, "models/tri.gltf", gltf);
  put(r, "models/box.obj", "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n");
  put(r, "node_modules/x/skip.png", png(4, 4, [1, 2, 3, 255]));
  put(r, "bin/skip.png", png(4, 4, [1, 2, 3, 255]));
  fs.mkdirSync(path.join(r, ".git"));
  return r;
}

function hub(repo: string, extra: Record<string, unknown> = {}): string {
  const home = tmp();
  const file = path.join(home, "hub.json");
  fs.writeFileSync(file, JSON.stringify({ name: "t", localOwner: true, people: {}, sources: [], dataDir: "data", project: { name: path.basename(repo), refs: ["repo:g"], phases: [], repo }, ...extra }));
  return file;
}
const noGh = async () => ({ ok: false, out: "", err: "gh: command not found" });
const deps = { gh: noGh, run: async () => ({ ok: false, out: "", err: "" }), scanCommand: () => ["true"] };

test("the scanner prints a valid manifest for every kind of file and skips build output", () => {
  const r = scanRepo(artRepo(), { noCache: true });
  const m = validateManifest(JSON.parse(JSON.stringify(r.manifest)));
  const names = m.groups.flatMap((g) => g.anims.map((a) => a.name));
  assert.ok(names.some((n) => n.startsWith("hero.png")));
  assert.ok(!names.some((n) => n.includes("skip")));
  const walk = m.groups.flatMap((g) => g.anims).find((a) => a.name.startsWith("walk_8x8"))!;
  assert.equal(walk.frames[0].length, 8, "named cells are cut into frames");
  assert.ok(names.some((n) => /boom\.wav · 0\.10 s/.test(n)));
  assert.ok(names.some((n) => /tri\.gltf · 2 triangles/.test(n)));
  assert.ok(names.some((n) => /box\.obj · 2 triangles/.test(n)));
  assert.ok(names.some((n) => n.startsWith("theme.ogg")), "audio that can't be drawn is listed");
  assert.equal(r.stats.sheets, 1);
});

test("the scanner uses its cache and caps what it shows", () => {
  const repo = artRepo();
  scanRepo(repo);
  assert.ok(scanRepo(repo).stats.fromCache >= 2);
  assert.equal(JSON.parse(JSON.stringify(scanRepo(repo, { noCache: true }).manifest)).format, "glassgames/assets@1");
});

test("sheets are cut only when the name says how", () => {
  assert.deepEqual(sheetOf("run_16x16.png", 64, 16), { fw: 16, fh: 16, count: 4 });
  assert.deepEqual(sheetOf("walk-strip6.png", 96, 16), { fw: 16, fh: 16, count: 6 });
  assert.equal(sheetOf("tree.png", 64, 16), undefined);
  assert.equal(sheetOf("x_16x16.png", 30, 16), undefined);
});

test("spritefonts and Content.mgcb are read", () => {
  assert.deepEqual(parseSpriteFont("<A><FontName>Cinzel</FontName><Size>22</Size><Style>Bold</Style></A>"), { fontName: "Cinzel", size: 22, style: "Bold" });
  assert.equal(parseMgcb("#begin Fonts/Hud.spritefont\n/importer:FontDescriptionImporter\n#begin a.png\n").length, 2);
});

test("PNG round trip and a JPEG decode", () => {
  const p = decodePng(png(3, 2, [9, 8, 7, 255]));
  assert.deepEqual([p.w, p.h, ...p.rgba.subarray(0, 4)], [3, 2, 9, 8, 7, 255]);
  assert.throws(() => decodeJpeg(Buffer.from("nope")), /not a JPEG/);
});

test("detection: a MonoGame game that draws its art in code", () => {
  const r = tmp();
  put(r, "README.md", "# boxgame\n\nA 3D box game made with a thing, in C# with MonoGame. Play it with `./run.sh`.\n\nMore text.");
  put(r, "run.sh", "#!/bin/sh\ndotnet run");
  put(r, "test.sh", "#!/bin/sh\ndotnet test");
  put(r, "Game/Game.csproj", '<Project><PropertyGroup><OutputType>WinExe</OutputType></PropertyGroup><ItemGroup><PackageReference Include="MonoGame.Framework.DesktopGL"/></ItemGroup></Project>');
  put(r, "Game/Draw.cs", "class D { void F(GraphicsDevice g, SpriteBatch s) {} }");
  put(r, "Game/Icon.bmp", "BM");
  put(r, "AGENTS.md", "Watch it: `./run.sh --autopilot`.");
  const info = detectGame(r);
  assert.equal(info.engine, "MonoGame");
  assert.equal(info.language, "C#");
  assert.equal(info.run, "./run.sh");
  assert.equal(info.test, "./test.sh");
  assert.equal(info.demo, "./run.sh --autopilot");
  assert.equal(info.codeDrawn, true);
  assert.equal(info.description, "A 3D box game made with a thing, in C# with MonoGame. Play it with ./run.sh.");
  assert.equal(readmeSummary("# T\n\nOne. Two.").description, "One. Two.");
});

test("a game with art files is not code-drawn", () => {
  const r = artRepo();
  put(r, "src/a.ts", "ctx.getContext('2d')");
  for (const n of ["a", "b", "c", "d"]) put(r, `art/${n}.png`, png(2, 2, [1, 1, 1, 255]));
  assert.equal(detectGame(r).codeDrawn, false);
});

test("markdown: checklists, sub-tasks, roadmap bullets and a Next list", () => {
  const r = tmp();
  put(r, "ROADMAP.md", "# Plan\n\n## Phase 1: Core\n- [x] Movement\n- [ ] Combat\n  - [ ] Swords\n\n## Ideas\n- A shop\n");
  put(r, "AGENTS.md", "The base logic is built: flight and fire (and more), conquest.\nNext, in order: animation (a rig, skinned), then hitboxes, then rivals.\n");
  const c = markdownCandidates(listRepo(r));
  const by = (t: string) => c.tasks.find((x) => x.title === t)!;
  assert.equal(by("Movement").state, "done");
  assert.equal(by("Swords").parent, by("Combat").key);
  assert.equal(by("A shop").state, "backlog");
  assert.ok(c.phases.some((p) => p.name === "Phase 1: Core"));
  assert.deepEqual(c.tasks.filter((t) => t.next.includes("Next")).map((t) => t.title), ["Animation (a rig, skinned)", "Hitboxes", "Rivals"]);
  assert.equal(by("Base logic").state, "done");
  assert.deepEqual(splitItems("a (b, c), then d"), ["a (b, c)", "d"]);
  assert.equal(new Set(c.tasks.map((t) => t.key)).size, c.tasks.length);
});

test("gh calls are read only", () => {
  assert.ok(isReadOnlyGh(["issue", "list", "-R", "a/b", "--state", "all"]));
  assert.ok(isReadOnlyGh(["api", "repos/a/b/milestones?state=all"]));
  assert.ok(!isReadOnlyGh(["issue", "create", "-R", "a/b"]));
  assert.ok(!isReadOnlyGh(["api", "repos/a/b/milestones?x=1", "-X", "POST"]));
});

test("import: fills an empty studio, then a re-import changes nothing and never duplicates", async () => {
  const repo = artRepo();
  const file = hub(repo);
  const a = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(a.name, "Slime Farm");
  assert.equal(a.config.source, "added");
  assert.ok(a.assets.total >= 6);
  assert.equal(a.tasks.added, 3);
  assert.match(a.notes.join(" "), /GitHub issues and milestones weren't imported/);
  const cfg = loadConfig(file);
  assert.equal(cfg.sources.length, 1);
  assert.equal(cfg.project!.description, "A farming game about slimes. Plant them and sell them.");
  const work = workProvider(withGame(cfg, "slime-farm") as never);
  const first = flatten(await work.list(cfg.project!.refs));
  assert.equal(first.length, 3);
  const b = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(b.tasks.added, 0);
  assert.equal(b.tasks.unchanged, 3);
  assert.equal(loadConfig(file).sources.length, 1);
  assert.equal(flatten(await work.list(cfg.project!.refs)).length, 3);
  assert.equal(loadRecord(cfg.dataDir, "slime-farm")!.stats.tasks, 3);
});

test("import never overwrites what a person set", async () => {
  const repo = artRepo();
  const file = hub(repo);
  await importGame({ config: file, thumbnail: false }, deps);
  const cfg = loadConfig(file);
  const work = workProvider(cfg);
  const items = flatten(await work.list(cfg.project!.refs));
  const selling = items.find((i) => i.title === "Selling")!;
  await work.move(selling.id, "active", "mine");
  // The repo changes: Selling is checked off. The person's own state wins.
  put(repo, "README.md", "# Slime Farm\n\nA farming game.\n\n## Roadmap\n- [x] Planting\n- [x] Selling\n  - [ ] Prices\n");
  // The person renames the project and sets their own art command.
  renameGame(file, "slime-farm", "My Farm");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.project.description = "Mine";
  raw.games[0].project.description = "Mine";
  fs.writeFileSync(file, JSON.stringify(raw));
  setAssetCommand(file, "slime-farm", ["node", "art.js", "{repo}"]);
  const r = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(r.config.name, undefined);
  assert.equal(r.tasks.keptYours, 1);
  const after = loadConfig(file);
  assert.equal(after.project!.name, "My Farm");
  assert.equal(after.project!.description, "Mine");
  assert.deepEqual(after.sources.map((s) => s.command[0]), ["node"]);
  assert.equal(flatten(await work.list(cfg.project!.refs)).find((i) => i.title === "Selling")!.state, "active");
});

test("import: a code-drawn game gets the art-command task once, and not when it has an art command", async () => {
  const r = path.join(tmp(), "boxes");
  put(r, "README.md", "# Boxes\n\nBoxes.");
  put(r, "Game.cs", "class G { void D(GraphicsDevice g) {} }");
  fs.mkdirSync(path.join(r, ".git"));
  const file = hub(r);
  const a = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(a.codeDrawn.detected, true);
  assert.equal(a.codeDrawn.task, "added");
  const again = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(again.codeDrawn.task, "exists");
  const cfg = loadConfig(file);
  const items = flatten(await workProvider(cfg).list(cfg.project!.refs));
  const t = items.filter((i) => i.title === "Add a GlassGames art command");
  assert.equal(t.length, 1);
  assert.match(t[0].nextAction, /glassgames\/assets@1/);
  assert.match(t[0].nextAction, /docs\/spec\/assets-1\.md/);
  assert.ok(t[0].nextAction.length <= 800);
  const file2 = hub(r);
  setAssetCommand(file2, "boxes", ["node", "art.js", "{repo}"]);
  assert.equal((await importGame({ config: file2, thumbnail: false }, deps)).codeDrawn.task, "none");
});

test("import: GitHub issues and milestones become tasks and phases when gh answers, read only", async () => {
  const repo = tmp();
  put(repo, "README.md", "# G\n");
  fs.mkdirSync(path.join(repo, ".git"));
  const file = hub(repo, { github: "o/g" });
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "auth") return { ok: true, out: "", err: "" };
    if (args[0] === "issue") return { ok: true, out: JSON.stringify([{ number: 4, title: "Fix jump", state: "OPEN", labels: [{ name: "wip" }], milestone: { number: 1, title: "Alpha" }, url: "https://x/4" }, { number: 5, title: "Old", state: "CLOSED", labels: [] }]), err: "" };
    return { ok: true, out: JSON.stringify([{ number: 1, title: "Alpha" }]), err: "" };
  };
  const r = await importGame({ config: file, thumbnail: false }, { ...deps, gh });
  assert.equal(r.github.issues, 2);
  assert.equal(r.tasks.added, 2);
  assert.deepEqual(r.config.phases, ["Alpha"]);
  assert.ok(calls.every((c) => isReadOnlyGh(c)));
  const cfg = loadConfig(file);
  const items = flatten(await workProvider(cfg).list(cfg.project!.refs));
  assert.equal(items.find((i) => i.title === "Fix jump")!.state, "active");
  assert.equal(items.find((i) => i.title === "Old")!.state, "done");
  assert.equal(items.find((i) => i.title === "Fix jump")!.phase, "1");
});

test("autoImport runs once and never throws", async () => {
  const file = hub(artRepo());
  assert.ok(await autoImport(file, undefined, deps, { thumbnail: false }));
  assert.equal(await autoImport(file, undefined, deps), undefined);
  assert.equal(await autoImport("/nonexistent/hub.json"), undefined);
  assert.ok(MCP_GAME_IMPORT);
});

// ---------- the Assets view of a scanner manifest ----------

import { animBox, loadAssets } from "../src/view/model.ts";
import { animPicture } from "../src/view/draw.ts";
import { fitZoom, picture, shrinkToFit } from "../src/studio/term.ts";

const bmp24 = (w: number, h: number): Buffer => {
  const stride = Math.ceil((w * 3) / 4) * 4;
  const b = Buffer.alloc(54 + stride * h);
  b.write("BM", 0); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.set([200, 80, 40], 54 + y * stride + x * 3);
  return b;
};

test("the Assets list has a row for every font sample and the BMP, and no picture is wider than its pane", () => {
  const r = tmp();
  put(r, "Content/Fonts/Hud.spritefont", "<XnaContent><Asset><FontName>Nonexistent Face</FontName><Size>22</Size></Asset></XnaContent>");
  put(r, "Content/Fonts/Title.spritefont", "<XnaContent><Asset><FontName>Other Face Bold Display</FontName><Size>52</Size><Style>Bold</Style></Asset></XnaContent>");
  put(r, "Icon.bmp", bmp24(256, 256));
  const m = validateManifest(JSON.parse(JSON.stringify(scanRepo(r, { noCache: true }).manifest)));
  const assets = loadAssets(m);
  const rows = assets.items.flatMap((i) => (i.kind === "header" ? [`# ${i.label}`] : i.kind === "anim" ? [i.anim.name] : []));
  assert.equal(rows.filter((x) => !x.startsWith("#")).length, 3, rows.join(" | "));
  assert.ok(rows.some((x) => x.startsWith("Icon.bmp")));
  const caps = { kitty: false, cellW: 8, cellH: 16 };
  const region = { row: 2, col: 37, cols: 113, rows: 38 };
  for (const it of assets.items) {
    if (it.kind !== "anim") continue;
    const box = animBox(it.anim);
    const pic = animPicture(assets, it.anim, { variant: 0, frame: 0, zoom: fitZoom(caps, region, box.w, box.h, 8), mirror: false, onion: false, ground: "dark" }, box);
    const drawn = picture(caps, region, pic, 1);
    // Every drawn line stays inside the region: a wider one would wrap over the list in a terminal.
    for (const line of drawn.split("\x1b[").filter((x) => x.includes("▀"))) assert.ok([...line.replace(/\x1b\[[0-9;]*m/g, "").replace(/^[0-9;]*H/, "")].filter((c) => c === "▀").length <= region.cols, it.anim.name);
  }
  const big = shrinkToFit({ w: 400, h: 50, rgb: new Uint8Array(400 * 50 * 3) }, 100, 80);
  assert.ok(big.w <= 100 && big.h <= 80);
});

// ---------- the scanner as a source, on the host and in the container ----------

import { spawnSync } from "node:child_process";
import { containerCommand } from "../src/host_core.ts";
import { resolveCommand, Sources } from "../src/sources.ts";
import { selfArgv } from "../src/self.ts";
import { scanArgs } from "../src/import/scan.ts";

test("the scanner source is stored as `ggd scan`, with no path that can go stale", async () => {
  const repo = artRepo();
  const file = hub(repo);
  await importGame({ config: file, thumbnail: false }, { gh: noGh, run: async () => ({ ok: false, out: "", err: "" }) });
  const cmd = loadConfig(file).sources[0].command;
  assert.deepEqual(cmd.slice(0, 3), ["ggd", "scan", "{repo}"]);
  assert.ok(cmd.every((c) => !path.isAbsolute(c)), "no absolute path in the stored command");
});

test("`ggd scan` resolves to this running ggd on the host and in the container, and nothing else is rewritten", () => {
  const stored = ["ggd", ...scanArgs()];
  assert.deepEqual(resolveCommand(stored), selfArgv(["scan", "{repo}", "--rev", stored[4]]));
  assert.deepEqual(resolveCommand(["node", "art.js", "{repo}"]), ["node", "art.js", "{repo}"]);
  assert.deepEqual(resolveCommand(["ggd", "other"]), ["ggd", "other"]);
  // The container's config keeps the same form; the container's own hub resolves it to /app/src/cli.ts at run time.
  assert.deepEqual(containerCommand(stored), stored);
  assert.deepEqual(containerCommand(["/Users/x/.dotnet/dotnet", "run"]), ["dotnet", "run"]);
});

test("a source with the stored scan command builds a valid manifest through Sources", async () => {
  const repo = artRepo();
  for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.email=a@b.c", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "x"]]) spawnSync("git", ["-C", repo, ...a]);
  const dataDir = tmp();
  const sources = new Sources({ dataDir, sources: [{ id: "g", name: "g", repo, command: ["ggd", ...scanArgs()] }] });
  const built = await sources.manifest("g");
  const m = validateManifest(JSON.parse(zlib.gunzipSync(built.gz).toString("utf8")));
  assert.ok(m.groups.length >= 3);
});

// ---------- a studio that already has its own art command ----------

test("import never replaces or shadows a person's art command", async () => {
  const repo = artRepo();
  const file = hub(repo, { sources: [{ id: "mine", name: "Mine", repo, command: ["node", "tools/art.mjs", "{repo}"] }] });
  const r = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(r.config.source, "kept");
  const cfg = loadConfig(file);
  assert.deepEqual(cfg.sources.map((s) => s.id), ["mine"]);
  assert.deepEqual(cfg.sources[0].command, ["node", "tools/art.mjs", "{repo}"]);
  const again = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(again.config.source, "kept");
  assert.equal(r.codeDrawn.task, "none");
});

test("first open of a game with its own art command fills only its empty name and description", async () => {
  const repo = path.join(tmp(), "slime-farm");
  put(repo, "README.md", "# Slime Farm\n\nA farming game.\n\n- [ ] Not imported\n");
  put(repo, "art/a.png", png(8, 8, [1, 2, 3, 255]));
  fs.mkdirSync(path.join(repo, ".git"));
  const file = hub(repo, { sources: [{ id: "mine", name: "Mine", repo, command: ["node", "art.mjs", "{repo}"] }] });
  const rep = await autoImport(file, undefined, deps, { infoOnly: true, thumbnail: false });
  assert.ok(rep);
  assert.equal(rep.config.description, "A farming game.");
  assert.equal(rep.tasks.added, 0);
  const cfg = loadConfig(file);
  assert.deepEqual(cfg.sources.map((s) => s.id), ["mine"]);
  assert.equal(cfg.project!.phases.length, 0);
  assert.equal(flatten(await workProvider(cfg).list(cfg.project!.refs)).length, 0);
  assert.equal(loadRecord(cfg.dataDir, "slime-farm")!.mode, "info");
});
