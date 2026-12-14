import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { LANGUAGE_TABLE, STAND_UP_MARK, starterFiles } from "../src/stage.ts";
import { ASSET_FILES, STARTER_GUIDES } from "../src/self.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

test("a new game starts with the guides its brief points to, each one built in", () => {
  const files = starterFiles("star-fall");
  for (const g of STARTER_GUIDES) {
    assert.ok((ASSET_FILES as readonly string[]).includes(`assets/starter/guides/${g}`), `${g} is embedded in a packaged ggd`);
    assert.ok(fs.existsSync(path.join(ROOT, "assets/starter/guides", g)), `${g} is in the repo`);
    const text = files[`guides/${g}`];
    assert.ok(text, `guides/${g} is a starter file`);
    assert.match(text, /^# \S/, `guides/${g} has a title`);
    if (g !== "README.md") assert.match(text, /Checked December 2026/, `guides/${g} says when its facts were checked`);
  }
  // every guide the brief, the index or a guide names is one a new game has
  const named = (t: string) => [...t.matchAll(/guides\/([a-z-]+\.md)/g)].map((m) => m[1]);
  for (const g of named(files["AGENTS.md"])) assert.ok(files[`guides/${g}`], `AGENTS.md points to guides/${g}`);
  for (const g of STARTER_GUIDES) {
    for (const [, link] of files[`guides/${g}`].matchAll(/\]\(([a-z-]+\.md)(?:#[^)]*)?\)/g)) assert.ok(files[`guides/${link}`], `guides/${g} links to ${link}`);
  }
  for (const g of STARTER_GUIDES.filter((x) => x !== "README.md")) assert.ok(files["guides/README.md"].includes(g), `the index lists ${g}`);
});

test("every coding agent reads the brief: Claude Code through CLAUDE.md, Gemini CLI through its settings, the rest natively", () => {
  const files = starterFiles("star-fall");
  assert.equal(files["CLAUDE.md"], "@AGENTS.md\n");
  assert.deepEqual(JSON.parse(files[".gemini/settings.json"]), { context: { fileName: ["AGENTS.md", "GEMINI.md"] } });
  assert.equal(files["GEMINI.md"], undefined, "no GEMINI.md: Antigravity would read the brief twice");
});

test("the brief's language section: pros, cons and FOSS for each language, to be replaced once the game has its stack", () => {
  const brief = starterFiles("star-fall")["AGENTS.md"];
  assert.ok(brief.includes(STAND_UP_MARK));
  assert.match(brief, /## Choosing a language and engine \(to be replaced\)/);
  assert.ok(brief.includes(LANGUAGE_TABLE));
  assert.match(brief, /Replace this section and "Choosing a language and engine"/, "the stand-up replaces both");
  const rows = LANGUAGE_TABLE.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Language") && !l.startsWith("| ---"));
  assert.ok(rows.length >= 8, String(rows.length));
  for (const r of rows) assert.equal(r.split("|").length - 2, 4, `four columns: ${r}`);
  assert.match(brief, /guides\/README\.md/, "the notes that stay point to the guides");
  // found live: the agent offered only the engines this computer had, and never asked where the game should run
  assert.match(brief, /where people should\s+play it/);
  assert.match(brief, /In your first message, ask two things/);
  assert.match(brief, /In that same message, show them the whole menu, not only what this computer has: every row/);
  assert.match(brief, /Never leave an option out because it isn't installed/);
});

test("every file ggd reads with readAsset is embedded in a packaged ggd", () => {
  // Found live: `ggd games help` failed in the packaged app (ENOENT games_cmd.ts) because its readAsset key was not embedded.
  const keys = new Set<string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts")) for (const m of fs.readFileSync(p, "utf8").matchAll(/readAsset\(\s*["'`]([^"'`$]+)["'`]\s*\)/g)) keys.add(m[1]);
    }
  };
  walk(path.join(ROOT, "src"));
  assert.ok(keys.size > 0, "found readAsset calls");
  for (const k of keys) {
    assert.ok((ASSET_FILES as readonly string[]).includes(k), `${k} is read with readAsset, so ASSET_FILES must embed it`);
    assert.ok(fs.existsSync(path.join(ROOT, k)), `${k} exists`);
  }
});
