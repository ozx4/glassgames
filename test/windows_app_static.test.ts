// Static rules for the Windows Studio Manager (packaging/windows/app): each is a bug the 0.3.0 Windows review found live, kept as a
// cheap check so the class can't come back unseen. The app itself builds only on Windows; these read its source.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), "utf8");
const app = "packaging/windows/app/src/GlassGames.App";

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(rel));
    else if (e.name.endsWith(".cs")) out.push(rel);
  }
  return out;
}

test("windows: the stock control styles load in OnLaunched, never from App.xaml", () => {
  // From App.xaml they threw E_UNEXPECTED (8000FFFF) during InitializeComponent on the Windows 10 build PC (19045, Windows App SDK
  // 1.8): text boxes, dropdowns and switches came out square and any progress ring or bar crashed the app.
  assert.ok(!/XamlControlsResources/.test(read(`${app}/App.xaml`).replace(/<!--[\s\S]*?-->/g, "")), "App.xaml must not merge XamlControlsResources");
  const code = read(`${app}/App.xaml.cs`);
  const launched = code.slice(code.indexOf("protected override void OnLaunched"));
  assert.ok(/LoadStockStyles\(\)/.test(launched), "OnLaunched loads the stock styles before the window exists");
  assert.ok(/new Microsoft\.UI\.Xaml\.Controls\.XamlControlsResources\(\)/.test(code));
});

// The code points the app draws: each is in Segoe MDL2 Assets (Windows 10) and draws what it should there (checked by drawing them on
// Windows 10 build 19045), and Windows 11's Segoe Fluent Icons has them or falls back to MDL2 per glyph (G.IconFont lists both fonts).
const MDL2 = new Set([
  "E192", "E70D", "E710", "E711", "E713", "E715", "E716", "E71B", "E72E", "E738", "E756", "E76C", "E774", "E77B", "E7B8", "E7BA", "E7C3",
  "E7C4", "E7FC", "E80F", "E81C", "E839", "E896", "E898", "E8AD", "E8C7", "E8F4", "E8FA", "E930", "E943", "E968", "E977", "E9CE", "E9D9",
  "EA18", "EA3A", "EC61", "E73E", "F12B",
]);

test("windows: every icon glyph exists in Segoe MDL2 Assets, the Windows 10 icon font", () => {
  const seen = new Map<string, string>();
  for (const file of sources(app)) {
    for (const ch of read(file)) {
      const cp = ch.codePointAt(0)!;
      if (cp >= 0xe000 && cp <= 0xf8ff) seen.set(cp.toString(16).toUpperCase(), file);
    }
    for (const m of read(file).matchAll(/\\u([EeFf][0-9A-Fa-f]{3})/g)) seen.set(m[1].toUpperCase(), file);
  }
  assert.ok(seen.size > 20, "found the app's glyphs");
  const bad = [...seen].filter(([cp]) => !MDL2.has(cp)).map(([cp, f]) => `${cp} in ${f}`);
  assert.deepEqual(bad, [], "glyphs outside the checked list (E8B7 is a folder in Fluent but a plain box in MDL2; use F12B)");
  assert.ok(/Segoe MDL2 Assets/.test(read(`${app}/Design/G.cs`)), "G.IconFont falls back to Segoe MDL2 Assets");
});

test("windows: tools/snapshots.ps1 clears every variable it sets, so a state never inherits another's", () => {
  const src = read("packaging/windows/app/tools/snapshots.ps1");
  const cleared = new Set((/\$names = (.*)/.exec(src)?.[1] ?? "").match(/GG_[A-Z_]+/g));
  assert.ok(cleared.size > 20);
  const used = new Set([...src.matchAll(/\b(GG_[A-Z_]+)\s*=\s*['$]/g)].map((m) => m[1]));
  const missing = [...used].filter((n) => !cleared.has(n));
  assert.deepEqual(missing, [], "variables set by a state but not cleared before the next");
  for (const n of ["GG_UPDATE", "GG_SIZE", "GG_PASTE"]) assert.ok(used.has(n), `${n} is set by some state`);
});

test("windows: the Engine plan card says the engine comes with the GlassGames Pack, the same on every face", () => {
  const line = "The engine and the GlassGames Pack, yours to keep.";
  assert.ok(read(`${app}/Views/PurchaseHost.cs`).includes(`"${line}"`), "Windows plan card");
  assert.ok(read("packaging/macos/Sources/Upgrade.swift").includes(`"${line}"`), "Mac plan card");
  assert.ok(read("docs/studio-manager.md").includes(line), "the spec quotes it");
});

test("windows: a panel is never taller than the window, and its body scrolls with its keys in view", () => {
  const games = read(`${app}/Views/GamesView.cs`);
  assert.ok(/PanelMaxHeight\(/.test(games) && /dim\.SizeChanged/.test(games), "panels take their maximum height from the pane");
  assert.ok(!/MaxHeight = mm\.AddKind/.test(games), "the Add a game body has no fixed height of its own");
});

test("windows: the join page's Clone into shows the real folder, not a ~ the person can't read", () => {
  const src = read(`${app}/Views/SetupView.cs`);
  assert.ok(/G\.Text\(_m\.A\.CloneDir,/.test(src), "the row shows CloneDir as it is");
  assert.ok(!/Tilde\(/.test(src), "no ~ shortening of a path");
});
