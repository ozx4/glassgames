// The Studio Manager's three faces (the Mac app, the Windows app, `ggd manage`) show the same tabs in the same order with the
// same names, for a host and for someone who joined a studio. The table in docs/studio-manager.md is the contract; this reads
// each face's own declaration of its tab lists and titles and compares them with it.
//
// The declarations it reads, one line each:
//   Mac      packaging/macos/Sources/Manage.swift              static let host: [Section] = [.games, …]
//                                                               static let joined: [Section] = [.engine, …]
//                                                               titles:  case .games: "Games"
//   Windows  packaging/windows/app/src/GlassGames.Core/ViewModels/ManageModel.cs
//                                                               public static readonly Section[] Host = [Section.Games, …];
//                                                               public static readonly Section[] Joined = [Section.Engine, …];
//                                                               titles:  Section.Games => "Games",
//   Terminal src/manage.ts                                      export const HOST_SECTIONS = ["games", …] as const;
//                                                               export const JOINED_SECTIONS = ["engine", …] as const;
//                                                               titles:  const TITLES: Record<Section, string> = { games: "Games", … };
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), "utf8");

interface Spec {
  host: string[];
  joined: string[];
}

/** The tab table: | # | Tab | Host | Joined a studio | … |, in order. */
function spec(): Spec {
  const rows = read("docs/studio-manager.md")
    .split("\n")
    .map((l) => l.split("|").map((c) => c.trim()))
    .filter((c) => c.length >= 6 && /^\d+$/.test(c[1]));
  assert.ok(rows.length > 0, "docs/studio-manager.md has no tab table");
  return { host: rows.filter((r) => r[3] === "yes").map((r) => r[2]), joined: rows.filter((r) => r[4] === "yes").map((r) => r[2]) };
}

const one = (text: string, re: RegExp, what: string): string => {
  const m = re.exec(text);
  assert.ok(m, `${what}: not declared on one line as the header of test/studio_manager_parity.test.ts shows`);
  return m[1];
};

test("parity: the Mac app's Manage window has the spec's tabs, in order, with its names", () => {
  const src = read("packaging/macos/Sources/Manage.swift");
  const list = (name: string) => one(src, new RegExp(`static let ${name}: \\[Section\\] = \\[([^\\]]*)\\]`), `Mac Section.${name}`).split(",").map((s) => s.trim().replace(/^\./, "")).filter(Boolean);
  const title = (c: string) => one(src, new RegExp(`case \\.${c}: "([^"]+)"`), `Mac title of .${c}`);
  const s = spec();
  assert.deepEqual(list("host").map(title), s.host);
  assert.deepEqual(list("joined").map(title), s.joined);
});

test("parity: the Windows app's Manage window has the spec's tabs, in order, with its names", () => {
  const src = read("packaging/windows/app/src/GlassGames.Core/ViewModels/ManageModel.cs");
  const list = (name: string) => one(src, new RegExp(`public static readonly Section\\[\\] ${name} = \\[([^\\]]*)\\];`), `Windows ${name}`).split(",").map((s) => s.trim().replace(/^Section\./, "")).filter(Boolean);
  const title = (c: string) => one(src, new RegExp(`Section\\.${c} => "([^"]+)"`), `Windows title of ${c}`);
  const s = spec();
  assert.deepEqual(list("Host").map(title), s.host);
  assert.deepEqual(list("Joined").map(title), s.joined);
});

test("parity: ggd manage (the terminal, and Linux's Studio Manager) has the spec's tabs, in order, with its names", () => {
  const src = read("src/manage.ts");
  const list = (name: string) => one(src, new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const;`), `terminal ${name}`).split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
  const titles = one(src, /const TITLES: Record<Section, string> = \{([^}]*)\};/, "terminal TITLES");
  const title = (c: string) => one(titles, new RegExp(`(?:^|[\\s,])${c}: "([^"]+)"`), `terminal title of ${c}`);
  const s = spec();
  assert.deepEqual(list("HOST_SECTIONS").map(title), s.host);
  assert.deepEqual(list("JOINED_SECTIONS").map(title), s.joined);
});
