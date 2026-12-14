// What a game repo says about itself: its name and description, the engine and language, how to build, run and test
// it, and whether its art comes from code (a renderer and hardly any art files). It only reads: nothing here runs the
// game's own code.
import fs from "node:fs";
import path from "node:path";
import { heading } from "./data.ts";
import { readDirCapped, SKIP_DIRS, tagText } from "./scan.ts";

export interface GameInfo {
  name?: string;
  description?: string;
  engine?: string;
  language?: string;
  build?: string;
  run?: string;
  test?: string;
  /** A way to watch the game play itself (an autopilot or demo flag the README or AGENTS.md names). */
  demo?: string;
  /** Files that have a renderer in them, and art files (images, models) outside app icons. */
  rendererFiles: number;
  artFiles: number;
  /** The renderer draws the art in code: there is a renderer and (almost) no art files. */
  codeDrawn: boolean;
  /** The files these answers came from. */
  evidence: string[];
}

export interface RepoFile {
  rel: string;
  abs: string;
  ext: string;
  size: number;
}

const MAX_FILES = 20_000;

/** Every file in the repo the same way the asset scan walks it (no dot folders, no build output). */
export function listRepo(root: string): RepoFile[] {
  const out: RepoFile[] = [];
  const go = (dir: string, depth: number) => {
    if (depth > 10 || out.length >= MAX_FILES) return;
    let list: fs.Dirent[];
    try {
      list = readDirCapped(dir);
    } catch {
      return;
    }
    for (const e of list) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) go(abs, depth + 1);
      } else if (e.isFile() && out.length < MAX_FILES) {
        try {
          out.push({ rel: path.relative(root, abs).split(path.sep).join("/"), abs, ext: path.extname(e.name).slice(1).toLowerCase(), size: fs.statSync(abs).size });
        } catch {
          // gone
        }
      }
    }
  };
  go(root, 0);
  return out;
}

const read = (f: string, max = 1 << 20): string => {
  try {
    const fd = fs.openSync(f, "r");
    try {
      const buf = Buffer.alloc(Math.min(max, fs.fstatSync(fd).size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
};

const text = (s: string, max: number): string => s.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** A README's title (the first heading) and the first paragraph after it, as plain text. */
export function readmeSummary(md: string): { title?: string; description?: string } {
  const lines = md.replace(/\r/g, "").split("\n", 400).map((l) => (l.length > 2000 ? l.slice(0, 2000) : l).trimEnd());
  let title: string | undefined;
  let i = 0;
  for (; i < lines.length; i++) {
    const m = heading(lines[i]);
    if (m && m.level === 1) {
      title = text(m.text.slice(0, 300).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]/g, ""), 80);
      i++;
      break;
    }
    if (lines[i].trim() && !/^(<|!\[|\[!\[|---|===)/.test(lines[i].trim())) break;
  }
  const para: string[] = [];
  for (; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) {
      if (para.length) break;
      continue;
    }
    if (/^(#|<|!\[|\[!\[|>|```|---|===|\||[-*+]\s|\d+\.\s)/.test(l)) {
      if (para.length) break;
      continue;
    }
    para.push(l);
  }
  const plain = text(para.join(" ").slice(0, 1500).replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, "$1").replace(/`([^`]*)`/g, "$1"), 600);
  // The first sentences, up to about 200 characters.
  let desc = "";
  for (const s of plain.split(/(?<=[.!?])\s+/)) {
    if (desc && (desc + " " + s).length > 200) break;
    desc = desc ? `${desc} ${s}` : s;
  }
  return { ...(title ? { title } : {}), ...(desc ? { description: desc.slice(0, 240) } : {}) };
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
/** Whether a name has the marks of a written title (a space, or capitals inside) rather than a folder's. */
const nice = (s: string): boolean => /\s/.test(s) || /[a-z][A-Z]/.test(s) || /^[A-Z]/.test(s);

const RENDERER = /GraphicsDevice|SpriteBatch|DrawUserPrimitives|DrawIndexedPrimitives|BasicEffect|VertexBuffer|getContext\(\s*["'](?:2d|webgl2?)|new\s+THREE\.|from\s+["']three["']|\bPhaser\.|\bPIXI\.|pygame\.draw|love\.graphics|DrawRectangle|DrawCube|\b_draw\s*\(|draw_rect|draw_circle|bevy::|Mesh::from|ShapeBundle|macroquad|draw_texture|CanvasRenderingContext2D|raylib|glDrawArrays|vkCmdDraw|ctx\.fillRect|<canvas/i;
const CODE_EXT = new Set(["cs", "ts", "tsx", "js", "jsx", "mjs", "rs", "gd", "py", "lua", "cpp", "cc", "c", "h", "hpp", "java", "kt", "swift", "hx", "go", "zig"]);
const ART_EXT = new Set(["png", "jpg", "jpeg", "gif", "bmp", "webp", "ase", "aseprite", "psd", "kra", "svg", "gltf", "glb", "obj", "fbx", "dae", "blend", "tga", "dds"]);
const APP_CHROME = /icon|logo|favicon|launcher|thumbnail|splash|badge|banner|screenshot|cover|preview/i;

const LANG: Record<string, string> = { cs: "C#", ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", rs: "Rust", gd: "GDScript", py: "Python", lua: "Lua", cpp: "C++", cc: "C++", c: "C", java: "Java", kt: "Kotlin", swift: "Swift", hx: "Haxe", go: "Go", zig: "Zig" };

const ENGINES: { engine: string; has: (c: Ctx) => string | undefined; language?: string }[] = [
  { engine: "Unity", has: (c) => (c.has("ProjectSettings/ProjectVersion.txt") ? "ProjectSettings/ProjectVersion.txt" : undefined), language: "C#" },
  { engine: "Godot", has: (c) => (c.has("project.godot") ? "project.godot" : undefined) },
  { engine: "Unreal Engine", has: (c) => c.files.find((f) => f.ext === "uproject")?.rel, language: "C++" },
  { engine: "GameMaker", has: (c) => c.files.find((f) => f.ext === "yyp")?.rel, language: "GML" },
  { engine: "Defold", has: (c) => (c.has("game.project") ? "game.project" : undefined), language: "Lua" },
  { engine: "RPG Maker", has: (c) => c.files.find((f) => f.ext === "rpgproject")?.rel },
  { engine: "LÖVE", has: (c) => (c.has("conf.lua") && c.has("main.lua") ? "main.lua" : undefined), language: "Lua" },
  { engine: "GlassGames Engine", has: (c) => (c.has("glassgames.engine.json") ? "glassgames.engine.json" : c.files.find((f) => f.ext === "json" && /(^|\/)scenes?\//.test(f.rel) && /"glassgames\/(scene|engine)@/.test(read(f.abs, 4096)))?.rel) },
  { engine: "MonoGame", has: (c) => c.projects.find((p) => /MonoGame\.Framework/i.test(p.text))?.rel ?? c.files.find((f) => f.rel.toLowerCase().endsWith("content.mgcb"))?.rel, language: "C#" },
  { engine: "XNA / FNA", has: (c) => c.projects.find((p) => /\bFNA\b|Microsoft\.Xna/i.test(p.text))?.rel, language: "C#" },
  { engine: "Bevy", has: (c) => (/\bbevy\b/.test(c.cargo) ? "Cargo.toml" : undefined), language: "Rust" },
  { engine: "macroquad", has: (c) => (/\bmacroquad\b/.test(c.cargo) ? "Cargo.toml" : undefined), language: "Rust" },
  { engine: "Phaser", has: (c) => (c.dep("phaser") ? "package.json" : undefined) },
  { engine: "three.js", has: (c) => (c.dep("three") ? "package.json" : undefined) },
  { engine: "Babylon.js", has: (c) => (c.dep("@babylonjs/core") || c.dep("babylonjs") ? "package.json" : undefined) },
  { engine: "PixiJS", has: (c) => (c.dep("pixi.js") ? "package.json" : undefined) },
  { engine: "Excalibur", has: (c) => (c.dep("excalibur") ? "package.json" : undefined) },
  { engine: "pygame", has: (c) => (/pygame/i.test(c.python) ? "requirements" : undefined), language: "Python" },
  { engine: "raylib", has: (c) => (c.projects.some((p) => /raylib/i.test(p.text)) || /raylib/i.test(c.cargo) ? "project file" : undefined) },
  { engine: "libGDX", has: (c) => (c.files.some((f) => /build\.gradle/.test(f.rel) && /libgdx/i.test(read(f.abs, 20000))) ? "build.gradle" : undefined) },
];

interface Ctx {
  root: string;
  files: RepoFile[];
  has: (rel: string) => boolean;
  dep: (name: string) => boolean;
  cargo: string;
  python: string;
  projects: { rel: string; abs: string; text: string }[];
}

export function detectGame(root: string, listed?: RepoFile[]): GameInfo {
  const files = listed ?? listRepo(root);
  const set = new Set(files.map((f) => f.rel));
  const evidence: string[] = [];
  const pkg = (() => {
    try {
      return JSON.parse(read(path.join(root, "package.json"))) as { name?: string; description?: string; private?: boolean; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    } catch {
      return undefined;
    }
  })();
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const projects = files.filter((f) => ["csproj", "fsproj", "vbproj"].includes(f.ext)).slice(0, 40).map((f) => ({ rel: f.rel, abs: f.abs, text: read(f.abs, 40_000) }));
  const ctx: Ctx = { root, files, has: (r) => set.has(r), dep: (n) => Object.hasOwn(deps, n), cargo: read(path.join(root, "Cargo.toml"), 40_000), python: ["requirements.txt", "pyproject.toml", "Pipfile"].map((n) => read(path.join(root, n), 20_000)).join("\n"), projects };

  // The engine, then the language.
  let engine: string | undefined;
  let language: string | undefined;
  for (const e of ENGINES) {
    const hit = e.has(ctx);
    if (hit) {
      engine = e.engine;
      language = e.language;
      evidence.push(hit);
      break;
    }
  }
  const counts = new Map<string, number>();
  for (const f of files) if (LANG[f.ext]) counts.set(LANG[f.ext], (counts.get(LANG[f.ext]) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  language ??= top;
  if (!engine && files.some((f) => f.ext === "csproj")) engine = ".NET";

  // Names and descriptions.
  const readme = files.find((f) => /^readme(\.md|\.markdown|\.txt)?$/i.test(f.rel));
  const rs = readme ? readmeSummary(read(readme.abs, 60_000)) : {};
  if (readme && (rs.title || rs.description)) evidence.push(readme.rel);
  const names: string[] = [];
  let description: string | undefined;
  const godotName = /config\/name="([^"]+)"/.exec(read(path.join(root, "project.godot"), 40_000))?.[1];
  if (godotName) names.push(godotName);
  const unityName = /productName:\s*(.+)/.exec(read(path.join(root, "ProjectSettings/ProjectSettings.asset"), 80_000))?.[1];
  if (unityName) names.push(unityName.trim());
  const sln = files.find((f) => f.ext === "sln" || f.ext === "slnx");
  const csName = (() => {
    // The game project: the one that builds an executable and isn't a test project.
    const exe = projects.find((p) => /<OutputType>\s*(Win)?Exe/i.test(p.text) && !/test/i.test(p.rel));
    const m = exe && tagText(exe.text, "AssemblyName");
    return m ?? (exe ? path.basename(exe.rel).replace(/\.\w+proj$/, "") : sln ? path.basename(sln.rel).replace(/\.slnx?$/, "") : undefined);
  })();
  if (csName) names.push(csName);
  if (pkg?.name && !/^(my-|vite-|react-app|app$)/.test(pkg.name)) names.push(pkg.name.replace(/^@[^/]+\//, ""));
  const cargoName = /^\s*name\s*=\s*"([^"]+)"/m.exec(ctx.cargo.slice(ctx.cargo.indexOf("[package]") >= 0 ? ctx.cargo.indexOf("[package]") : 0))?.[1];
  if (cargoName) names.push(cargoName);
  let name = names[0];
  const title = rs.title;
  if (title && (!name || norm(title) === norm(name) ? (!name || (nice(title) && !nice(name))) : true)) name = title;
  else if (title && name && norm(title) === norm(name) && !nice(name) && nice(title)) name = title;
  if (names[0]) evidence.push(godotName ? "project.godot" : csName ? (sln?.rel ?? "csproj") : pkg ? "package.json" : "Cargo.toml");
  description = rs.description ?? pkg?.description ?? tagText(projects.map((p) => p.text).join("\n"), "Description") ?? /^\s*description\s*=\s*"([^"]+)"/m.exec(ctx.cargo)?.[1];
  if (description) description = text(description, 240);

  // Commands.
  const top1 = (names: string[]): string | undefined => names.map((n) => files.find((f) => f.rel === n)).find(Boolean)?.rel;
  const script = (names: string[]): string | undefined => {
    const hit = top1(names);
    return hit ? `./${hit}` : undefined;
  };
  let run = script(["run.sh", "play.sh", "start.sh", "dev.sh"]);
  let test = script(["test.sh", "tests.sh", "check.sh"]);
  let build = script(["build.sh"]);
  if (pkg?.scripts) {
    const s = pkg.scripts;
    run ??= s.start ? "npm start" : s.dev ? "npm run dev" : undefined;
    test ??= s.test && !/no test specified/.test(s.test) ? "npm test" : undefined;
    build ??= s.build ? "npm run build" : undefined;
  }
  const makefile = read(path.join(root, "Makefile"), 20_000);
  const target = (t: string) => new RegExp(`^${t}\\s*:`, "m").test(makefile);
  if (makefile) {
    run ??= target("run") ? "make run" : target("play") ? "make play" : undefined;
    test ??= target("test") ? "make test" : undefined;
    build ??= target("build") ? "make build" : target("all") ? "make" : undefined;
  }
  if (ctx.cargo) {
    run ??= "cargo run";
    test ??= "cargo test";
    build ??= "cargo build";
  }
  if (projects.length || sln) {
    const buildTarget = sln ? ` ${sln.rel}` : "";
    const exe = projects.find((p) => /<OutputType>\s*(Win)?Exe/i.test(p.text) && !/test/i.test(p.rel));
    run ??= exe ? `dotnet run --project ${path.dirname(exe.rel) === "." ? exe.rel : path.dirname(exe.rel)}` : undefined;
    build ??= `dotnet build${buildTarget}`;
    if (projects.some((p) => /Microsoft\.NET\.Test\.Sdk|xunit|nunit|mstest/i.test(p.text))) test ??= `dotnet test${buildTarget}`;
  }
  if (engine === "Godot") {
    run ??= "godot --path .";
    test ??= files.some((f) => /(^|\/)(gut|gdunit4)\b/i.test(f.rel)) ? "godot --headless --path . -s addons/gut/gut_cmdln.gd" : undefined;
  }
  if (engine === "Unity") {
    test ??= "Unity -batchmode -runTests -testPlatform PlayMode -projectPath . -quit";
    build ??= "Unity -batchmode -projectPath . -quit -executeMethod BuildScript.Build";
  }
  if (engine === "LÖVE") run ??= "love .";
  if (set.has("main.py")) run ??= "python main.py";
  if (set.has("pytest.ini") || files.some((f) => /^tests?\/.*\.py$/.test(f.rel))) test ??= "pytest";
  if (run || test || build) evidence.push(...[script(["run.sh", "play.sh", "start.sh", "dev.sh", "test.sh", "build.sh"])?.slice(2)].filter((x): x is string => !!x));

  // A flag that makes the game play itself, named in the docs.
  let demo: string | undefined;
  for (const f of files.filter((x) => /^(readme|agents|claude|contributing)(\.md)?$/i.test(x.rel) || /^docs?\/.*\.md$/i.test(x.rel)).slice(0, 12)) {
    // Line by line, each cut short: a pattern with open-ended runs is slow on one very long line.
    for (const l of read(f.abs, 60_000).split("\n", 2000)) {
      const m = /`((?:\.\/|npm |cargo |dotnet |make |python )[^`\n]*--(?:autopilot|demo|attract|headless|smoke|selftest)[^`\n]*)`/i.exec(l.slice(0, 400));
      if (m) {
        demo = text(m[1], 120);
        break;
      }
    }
    if (demo) break;
  }

  // Code-drawn: a renderer, and next to no art files.
  let rendererFiles = 0;
  const codeFiles = files.filter((f) => CODE_EXT.has(f.ext) && f.size < 400_000).slice(0, 800);
  for (const f of codeFiles) if (RENDERER.test(read(f.abs, 80_000))) rendererFiles++;
  const artFiles = files.filter((f) => ART_EXT.has(f.ext) && !APP_CHROME.test(path.basename(f.rel))).length;
  const codeDrawn = rendererFiles > 0 && artFiles <= 3;

  return {
    ...(name ? { name: text(name, 80) } : {}),
    ...(description ? { description } : {}),
    ...(engine ? { engine } : {}),
    ...(language ? { language } : {}),
    ...(build ? { build } : {}),
    ...(run ? { run } : {}),
    ...(test ? { test } : {}),
    ...(demo ? { demo } : {}),
    rendererFiles,
    artFiles,
    codeDrawn,
    evidence: [...new Set(evidence)].slice(0, 12),
  };
}
