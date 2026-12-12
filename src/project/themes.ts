// Themes for the Feature Dump: a deterministic ranker that files each idea under one theme of the game (Weapon System,
// World Generation, Level System, Game Engine, Core Loop…), from the words of its title and pitch.
//
// No model and no randomness: the same text always lands in the same theme, and the studio shows which words decided
// it. Each theme has a vocabulary of weighted terms; a term in the title counts three times what it counts in the
// pitch; the theme with the highest score wins, ties going to the theme listed first. An owner's :theme overrides it.

export interface Theme {
  id: string;
  name: string;
  glyph: string;
  color: string;
  /** Terms with weights: a word ("weapon" also matches "weapons"), a prefix ("generat*"), or a phrase ("core loop"). */
  terms: Record<string, number>;
}

export const THEMES: Theme[] = [
  {
    id: "weapons",
    name: "Weapon System",
    glyph: "⚔",
    color: "#FF8A65",
    terms: { weapon: 4, gun: 3, rifle: 3, blaster: 3, pistol: 3, shotgun: 3, ammo: 3, reload: 2, "fire rate": 3, recoil: 3, scope: 2, barrel: 2, attachment: 2, mod: 2, grenade: 2, melee: 2, sword: 2, damage: 1, schematic: 2, arsenal: 3, loadout: 3 },
  },
  {
    id: "loot",
    name: "Loot & Crafting",
    glyph: "◈",
    color: "#EECB6A",
    terms: { loot: 4, artifact: 3, craft: 3, recipe: 2, workbench: 2, inventory: 3, item: 2, chest: 2, drop: 2, rarity: 3, rare: 1, legendary: 2, material: 2, resource: 2, collect: 2, part: 1, schematic: 2, salvage: 3, trade: 2 },
  },
  {
    id: "world",
    name: "World Generation",
    glyph: "⛰",
    color: "#7DCC96",
    terms: { "world generation": 5, world: 2, "procedural*": 3, "generat*": 2, terrain: 3, biome: 3, chunk: 2, seed: 2, infinite: 2, endless: 2, map: 2, island: 2, cave: 2, dungeon: 2, explor: 1, outside: 1, weather: 2, "day night": 2, base: 1 },
  },
  {
    id: "levels",
    name: "Level System",
    glyph: "▲",
    color: "#B48CF2",
    terms: { "level up": 4, level: 3, xp: 3, experience: 3, progression: 3, skill: 2, perk: 3, talent: 2, unlock: 2, rank: 2, prestige: 3, stat: 2, upgrade: 1, tier: 2, mastery: 3 },
  },
  {
    id: "combat",
    name: "Combat & Enemies",
    glyph: "✸",
    color: "#FF5D5D",
    terms: { enemy: 3, enemie: 3, boss: 3, fight: 2, combat: 3, ai: 2, grunt: 2, turret: 2, swarm: 2, infestation: 2, horde: 2, health: 2, shield: 2, dodge: 2, cover: 2, attack: 2, hit: 1, kill: 1 },
  },
  {
    id: "core",
    name: "Core Loop",
    glyph: "↻",
    color: "#6FE3F3",
    terms: { "core loop": 5, loop: 3, mission: 2, objective: 2, quest: 2, reward: 2, goal: 1, run: 1, extract: 2, raid: 2, match: 2, round: 2, session: 1, "game mode": 3 },
  },
  {
    id: "multiplayer",
    name: "Multiplayer & LAN",
    glyph: "⇄",
    color: "#7792C6",
    terms: { multiplayer: 4, lan: 3, "co op": 3, coop: 3, party: 2, host: 2, join: 2, server: 2, network: 3, netcode: 3, player: 1, pvp: 3, "split screen": 3, lobby: 3, sync: 2, matchmak: 3 },
  },
  {
    id: "engine",
    name: "Game Engine",
    glyph: "⚙",
    color: "#A3ABBA",
    terms: { engine: 4, render: 3, performance: 3, fps: 2, "frame rate": 2, physic: 3, collision: 3, shader: 3, lighting: 2, camera: 2, input: 2, controller: 2, "save game": 3, save: 1, memory: 2, "optimi*": 3, "determinis*": 3, tick: 2, platform: 2, port: 1, build: 1 },
  },
  {
    id: "art",
    name: "Art & Animation",
    glyph: "✎",
    color: "#E879F9",
    terms: { sprite: 3, animation: 3, animat: 2, art: 2, pixel: 2, palette: 3, isometric: 3, model: 2, texture: 2, effect: 2, vfx: 3, particle: 3, style: 1, outfit: 2, skin: 2, cosmetic: 3 },
  },
  {
    id: "audio",
    name: "Audio",
    glyph: "♪",
    color: "#F2A65A",
    terms: { sound: 3, music: 3, audio: 3, sfx: 3, voice: 2, soundtrack: 3, ambience: 3 },
  },
  {
    id: "ui",
    name: "UI & HUD",
    glyph: "▣",
    color: "#9AD0FF",
    terms: { ui: 3, hud: 3, menu: 3, minimap: 3, tooltip: 2, interface: 2, screen: 1, notification: 2, accessibility: 3, keybind: 3, setting: 2 },
  },
  {
    id: "story",
    name: "Story & Lore",
    glyph: "❦",
    color: "#C9A27E",
    terms: { story: 3, lore: 3, narrative: 3, dialog: 3, dialogue: 3, npc: 2, faction: 3, precursor: 2, ancient: 2, history: 2, character: 1, cutscene: 3, ending: 2 },
  },
];

export const UNSORTED: Theme = { id: "unsorted", name: "Unsorted", glyph: "·", color: "#6A7384", terms: {} };

/** A word's plain form: "weapons" → "weapon", "crafting" → "craft", "enemies" → "enemy", "co-op" → "co op". */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return w;
}

const words = (text: string) => (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(stem);

interface Term {
  parts: string[];
  prefix: boolean;
  weight: number;
  label: string;
}

const compiled = new Map<string, Term[]>(
  THEMES.map((t) => [
    t.id,
    Object.entries(t.terms).map(([label, weight]) => {
      const prefix = label.endsWith("*");
      return { label: label.replace(/\*$/, ""), weight, prefix, parts: label.replace(/\*$/, "").split(" ").map((p, i, all) => (prefix && i === all.length - 1 ? p : stem(p))) };
    }),
  ]),
);

/** How many times a term appears in a list of words. */
function count(term: Term, ws: string[]): number {
  let n = 0;
  for (let i = 0; i + term.parts.length <= ws.length; i++) {
    const ok = term.parts.every((p, j) => (term.prefix && j === term.parts.length - 1 ? ws[i + j].startsWith(p) : ws[i + j] === p));
    if (ok) n++;
  }
  return n;
}

export interface Placement {
  theme: Theme;
  /** Its score, and the terms that earned it. */
  score: number;
  because: string[];
  /** Every theme that scored, best first: the runners-up show how close it was. */
  scores: { theme: Theme; score: number }[];
  /** Set by a person, not the ranker. */
  chosen: boolean;
}

/** File an idea under a theme. Title terms count 3×, pitch terms 1×, each term at most twice in each. */
export function placeIdea(title: string, pitch: string, chosen?: string): Placement {
  const tw = words(title);
  const pw = words(pitch);
  const scores = THEMES.map((theme) => {
    let score = 0;
    const because: string[] = [];
    for (const term of compiled.get(theme.id)!) {
      const inTitle = Math.min(2, count(term, tw));
      const inPitch = Math.min(2, count(term, pw));
      if (inTitle + inPitch === 0) continue;
      score += term.weight * (3 * inTitle + inPitch);
      because.push(term.label);
    }
    return { theme, score, because };
  });
  const ranked = scores.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || THEMES.indexOf(a.theme) - THEMES.indexOf(b.theme));
  const pick = chosen ? THEMES.find((t) => t.id === chosen) : undefined;
  if (pick) {
    const own = scores.find((s) => s.theme === pick)!;
    return { theme: pick, score: own.score, because: own.because, scores: ranked.map(({ theme, score }) => ({ theme, score })), chosen: true };
  }
  const top = ranked[0];
  return top ? { theme: top.theme, score: top.score, because: top.because, scores: ranked.map(({ theme, score }) => ({ theme, score })), chosen: false } : { theme: UNSORTED, score: 0, because: [], scores: [], chosen: false };
}

/** A theme named by its id or the start of its name ("weap", "world"). */
export function findTheme(name: string): Theme | undefined {
  const n = name.trim().toLowerCase();
  if (!n) return undefined;
  return THEMES.find((t) => t.id === n) ?? THEMES.find((t) => t.name.toLowerCase().startsWith(n)) ?? THEMES.find((t) => t.name.toLowerCase().includes(n));
}
