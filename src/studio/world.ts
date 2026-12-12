// The World tab: a small isometric arena to walk the game's character through, drawn with the sprites the game's art
// code makes. WASD moves (in screen directions), Space jumps, C crouches, F shoots, E uses what's beside you: crates
// open, artifacts are picked up, terminals talk, targets take hits. Crates are low enough to jump onto.
//
// It's a place to try the art and the feel from the studio, not the game: the game's own simulation lives in its repo.
// Everything here is deterministic for a seed, so it can be tested.
import type { Pic } from "../view/draw.ts";
import type { Assets, VAnim } from "../view/model.ts";

/** The art's plate order for the 8 directions: 0 faces the viewer, then clockwise on screen. */
export const DIRS = ["S", "SW", "W", "NW", "N", "NE", "E", "SE"] as const;

export interface Input {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  crouch: boolean;
  shoot: boolean;
  /** Pressed since the last step. */
  jump: boolean;
  use: boolean;
}

export const NO_INPUT: Input = { up: false, down: false, left: false, right: false, crouch: false, shoot: false, jump: false, use: false };

export type Kind = "wall" | "crate" | "terminal" | "target" | "artifact";
export interface Thing {
  id: number;
  kind: Kind;
  /** The tile it stands on. */
  x: number;
  y: number;
  hp: number;
  text?: string;
}

export interface Sprites {
  assets: Assets;
  idle: VAnim;
  walk: VAnim;
  shoot?: VAnim;
}

/** Find a character drawn in 8 directions (plates named "facing S", …) with idle and walk animations. */
export function findCharacter(assets: Assets): Sprites | undefined {
  const anims = assets.items.flatMap((i) => (i.kind === "anim" ? [i.anim] : []));
  for (const a of anims) {
    if (a.variants.length !== 8 || !/^facing S$/i.test(a.variants[0])) continue;
    const group = a.key.split("/")[0];
    const get = (id: string) => anims.find((x) => x.key === `${group}/${id}` && x.variants.length === 8);
    const idle = get("idle");
    const walk = get("walk") ?? get("run");
    if (idle && walk) return { assets, idle, walk, shoot: get("shoot") };
  }
  return undefined;
}

const HEIGHT: Record<Kind, number> = { wall: 1.25, crate: 0.55, terminal: 0.9, target: 0.95, artifact: 0 };
const SOLID = new Set<Kind>(["wall", "crate", "terminal", "target"]);
const SCHEMATICS = ["rail lance", "scatter cannon", "arc pistol", "gravity hammer", "beam carbine", "plasma lobber", "needle rifle", "pulse shotgun"];
const RADIUS = 0.28;
const GRAVITY = 14;
const JUMP = 5.2;

/** Screen direction (on the floor's plane) for one of the 8 facings. */
const faceVector = (face: number) => {
  const a = (face * Math.PI) / 4;
  return { sx: -Math.sin(a), sy: Math.cos(a) };
};
/** A screen direction as a step on the grid (one tile along x is down-right on screen, along y down-left). */
const toWorld = (sx: number, sy: number) => {
  const x = sy + sx / 2;
  const y = sy - sx / 2;
  const n = Math.hypot(x, y) || 1;
  return { x: x / n, y: y / n };
};

export class World {
  readonly size: number;
  readonly player = { x: 0, y: 0, z: 0, vz: 0, face: 0, crouch: false, moving: false, animT: 0, shootT: 0, cooldown: 0 };
  things: Thing[] = [];
  bolts: { x: number; y: number; z: number; dx: number; dy: number; life: number }[] = [];
  sparks: { x: number; y: number; z: number; vx: number; vy: number; vz: number; life: number; color: number }[] = [];
  loot: string[] = [];
  message = "";
  messageT = 0;
  time = 0;
  #seed: number;
  #nextId = 1;
  #grid: (Thing | undefined)[] = [];

  /** `notes` are what the terminals say (the team's newest ideas, say). */
  constructor(seed = 7, size = 18, notes: string[] = []) {
    this.size = size;
    this.#seed = seed >>> 0 || 1;
    this.#build(notes);
  }

  #rand(): number {
    // A small LCG: the same seed always builds the same arena.
    this.#seed = (Math.imul(this.#seed, 1664525) + 1013904223) >>> 0;
    return this.#seed / 2 ** 32;
  }

  #add(kind: Kind, x: number, y: number, text?: string): Thing | undefined {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size || this.#grid[y * this.size + x]) return undefined;
    const t: Thing = { id: this.#nextId++, kind, x, y, hp: kind === "target" ? 3 : 1, ...(text ? { text } : {}) };
    this.things.push(t);
    this.#grid[y * this.size + x] = t;
    return t;
  }

  #remove(t: Thing) {
    this.things = this.things.filter((x) => x !== t);
    if (this.#grid[t.y * this.size + t.x] === t) this.#grid[t.y * this.size + t.x] = undefined;
  }

  #build(notes: string[]) {
    const n = this.size;
    this.#grid = new Array(n * n);
    for (let i = 0; i < n; i++) {
      this.#add("wall", i, 0);
      this.#add("wall", i, n - 1);
      this.#add("wall", 0, i);
      this.#add("wall", n - 1, i);
    }
    const mid = Math.floor(n / 2);
    this.player.x = mid + 0.5;
    this.player.y = mid + 0.5;
    const free = (x: number, y: number) => !this.#grid[y * n + x] && (Math.abs(x - mid) > 1 || Math.abs(y - mid) > 1);
    const place = (kind: Kind, count: number, text?: (i: number) => string | undefined) => {
      for (let i = 0, tries = 0; i < count && tries < 500; tries++) {
        const x = 2 + Math.floor(this.#rand() * (n - 4));
        const y = 2 + Math.floor(this.#rand() * (n - 4));
        if (free(x, y) && this.#add(kind, x, y, text?.(i))) i++;
      }
    };
    // Two short inner walls, to walk around.
    for (let i = 0; i < 4; i++) this.#add("wall", 4 + i, 5);
    for (let i = 0; i < 3; i++) this.#add("wall", n - 6, n - 5 - i);
    place("crate", 7);
    place("target", 4);
    const lines = notes.length ? notes : ["Welcome to the World tab: WASD, Space, C, F and E.", "Crates are low: jump onto them.", "Artifacts give schematics: collect them all."];
    place("terminal", Math.min(3, lines.length), (i) => lines[i]);
  }

  /** What stands on a tile, if anything. */
  at(x: number, y: number): Thing | undefined {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return undefined;
    return this.#grid[Math.floor(y) * this.size + Math.floor(x)];
  }

  /** The ground's height under a point: a crate's top, or the floor. */
  ground(x: number, y: number): number {
    const t = this.at(Math.floor(x), Math.floor(y));
    return t?.kind === "crate" ? HEIGHT.crate : 0;
  }

  /** Whether the player, at height z, would overlap something too tall to stand in at (x, y). */
  blocked(x: number, y: number, z: number): boolean {
    for (const [dx, dy] of [[-RADIUS, -RADIUS], [RADIUS, -RADIUS], [-RADIUS, RADIUS], [RADIUS, RADIUS]]) {
      const t = this.at(Math.floor(x + dx), Math.floor(y + dy));
      if (t && SOLID.has(t.kind) && HEIGHT[t.kind] > z + 0.05) return true;
    }
    return x < 0 || y < 0 || x >= this.size || y >= this.size;
  }

  /** The thing the player would use: the nearest within reach, artifacts first. */
  nearest(): Thing | undefined {
    const p = this.player;
    let best: Thing | undefined;
    let bestD = 1.35;
    for (const t of this.things) {
      if (t.kind === "wall") continue;
      const d = Math.hypot(t.x + 0.5 - p.x, t.y + 0.5 - p.y) - (t.kind === "artifact" ? 0.4 : 0);
      if (d < bestD) (bestD = d), (best = t);
    }
    return best;
  }

  /** What E would do now, for the HUD. */
  hint(): string {
    const t = this.nearest();
    if (!t) return "";
    return t.kind === "artifact" ? "E: pick up the artifact" : t.kind === "crate" ? "E: open the crate" : t.kind === "terminal" ? "E: read the terminal" : t.kind === "target" ? "F: shoot the target" : "";
  }

  #say(text: string) {
    this.message = text;
    this.messageT = 4;
  }

  #burst(x: number, y: number, z: number, color: number, count: number) {
    for (let i = 0; i < count; i++) {
      const a = this.#rand() * Math.PI * 2;
      const s = 1 + this.#rand() * 2.5;
      this.sparks.push({ x, y, z, vx: Math.cos(a) * s, vy: Math.sin(a) * s, vz: 1 + this.#rand() * 3, life: 0.4 + this.#rand() * 0.5, color });
    }
  }

  #dropArtifact(x: number, y: number) {
    const name = SCHEMATICS[Math.floor(this.#rand() * SCHEMATICS.length)];
    this.#add("artifact", x, y, `${name} schematic`);
  }

  #use() {
    const t = this.nearest();
    if (!t) return this.#say("Nothing to use here.");
    if (t.kind === "artifact") {
      this.loot.push(t.text ?? "schematic");
      this.#remove(t);
      this.#burst(t.x + 0.5, t.y + 0.5, 0.4, 3, 14);
      return this.#say(`Picked up an artifact: a ${t.text ?? "schematic"}.`);
    }
    if (t.kind === "crate") {
      this.#remove(t);
      this.#burst(t.x + 0.5, t.y + 0.5, 0.3, 1, 10);
      this.#dropArtifact(t.x, t.y);
      return this.#say("The crate held an artifact.");
    }
    if (t.kind === "terminal") return this.#say(`Terminal: ${t.text ?? "…"}`);
    if (t.kind === "target") return this.#say("A practice target: shoot it with F.");
  }

  step(dt: number, input: Input) {
    const p = this.player;
    this.time += dt;
    this.messageT = Math.max(0, this.messageT - dt);
    p.cooldown = Math.max(0, p.cooldown - dt);
    p.shootT = Math.max(0, p.shootT - dt);
    p.crouch = input.crouch && p.z <= this.ground(p.x, p.y) + 0.01;

    // Movement in screen directions, turned into steps on the grid; each axis on its own, so walls slide.
    const sx = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const sy = (input.down ? 1 : 0) - (input.up ? 1 : 0);
    p.moving = sx !== 0 || sy !== 0;
    if (p.moving) {
      p.face = (Math.round(Math.atan2(-sx, sy) / (Math.PI / 4)) + 8) % 8;
      const d = toWorld(sx, sy);
      const speed = (p.crouch ? 1.8 : 3.6) * dt;
      if (!this.blocked(p.x + d.x * speed, p.y, p.z)) p.x += d.x * speed;
      if (!this.blocked(p.x, p.y + d.y * speed, p.z)) p.y += d.y * speed;
    }
    p.animT += dt;

    // Jumping and falling; the ground is the floor or a crate's top.
    const floor = this.ground(p.x, p.y);
    if (input.jump && p.z <= floor + 0.01 && !p.crouch) p.vz = JUMP;
    p.vz -= GRAVITY * dt;
    p.z += p.vz * dt;
    if (p.z <= floor) (p.z = floor), (p.vz = 0);

    if (input.use) this.#use();
    if (input.shoot && p.cooldown === 0) {
      const f = faceVector(p.face);
      const d = toWorld(f.sx, f.sy);
      this.bolts.push({ x: p.x + d.x * 0.45, y: p.y + d.y * 0.45, z: p.z + (p.crouch ? 0.45 : 0.75), dx: d.x, dy: d.y, life: 1.2 });
      p.cooldown = 0.22;
      p.shootT = 0.24;
    }

    // Bolts fly in short steps, so nothing thin is skipped.
    for (const b of this.bolts) {
      for (let i = 0; i < 4 && b.life > 0; i++) {
        b.x += (b.dx * 11 * dt) / 4;
        b.y += (b.dy * 11 * dt) / 4;
        b.life -= dt / 4;
        const t = this.at(Math.floor(b.x), Math.floor(b.y));
        if (!t || !SOLID.has(t.kind) || HEIGHT[t.kind] < b.z) continue;
        b.life = 0;
        if (t.kind === "target") {
          t.hp--;
          this.#burst(b.x, b.y, b.z, 2, 8);
          if (t.hp <= 0) {
            this.#remove(t);
            this.#burst(t.x + 0.5, t.y + 0.5, 0.5, 2, 24);
            this.#dropArtifact(t.x, t.y);
            this.#say("Target down. It dropped an artifact.");
          }
        } else if (t.kind === "crate") {
          this.#remove(t);
          this.#burst(t.x + 0.5, t.y + 0.5, 0.3, 1, 12);
          this.#dropArtifact(t.x, t.y);
        } else this.#burst(b.x, b.y, b.z, 0, 5);
      }
    }
    this.bolts = this.bolts.filter((b) => b.life > 0);
    for (const s of this.sparks) {
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.vz -= GRAVITY * 0.6 * dt;
      s.z = Math.max(0, s.z + s.vz * dt);
      s.life -= dt;
    }
    this.sparks = this.sparks.filter((s) => s.life > 0);
  }

  // ---------- drawing ----------

  /** The arena around the player as a picture of w × h pixels. */
  render(w: number, h: number, sprites?: Sprites): Pic {
    const rgb = new Uint8Array(w * h * 3);
    const set = (x: number, y: number, c: readonly number[]) => {
      x |= 0;
      y |= 0;
      if (x < 0 || y < 0 || x >= w || y >= h) return;
      const o = (y * w + x) * 3;
      rgb[o] = c[0];
      rgb[o + 1] = c[1];
      rgb[o + 2] = c[2];
    };
    for (let i = 0; i < w * h; i++) rgb.set(BG, i * 3);
    const p = this.player;
    // The camera follows the player's feet on the floor, a little below the middle.
    const camX = (p.x - p.y) * 16;
    const camY = (p.x + p.y) * 8;
    const ox = Math.round(w / 2 - camX);
    const oy = Math.round(h * 0.58 - camY);
    const scr = (x: number, y: number, z = 0) => ({ x: ox + (x - y) * 16, y: oy + (x + y) * 8 - z * 16 });

    // A diamond on the floor's plane at height z, one tile wide times `s`, its halves in two colors.
    const diamond = (cx: number, cy: number, s: number, left: readonly number[], right: readonly number[], edge?: readonly number[]) => {
      const hw = 16 * s;
      const hh = 8 * s;
      for (let dy = -hh; dy < hh; dy++) {
        const half = hw * (1 - Math.abs(dy + 0.5) / hh);
        for (let dx = -half; dx < half; dx++) {
          const onEdge = edge && (dx < -half + 1 || dx >= half - 1);
          set(cx + dx, cy + dy, onEdge ? edge! : dx < 0 ? left : right);
        }
      }
    };

    // The floor, near tiles only.
    const reach = Math.ceil(Math.max(w / 32, h / 16)) + 2;
    for (let ty = Math.floor(p.y) - reach; ty <= Math.floor(p.y) + reach; ty++) {
      for (let tx = Math.floor(p.x) - reach; tx <= Math.floor(p.x) + reach; tx++) {
        if (tx < 0 || ty < 0 || tx >= this.size || ty >= this.size) continue;
        const c = scr(tx + 0.5, ty + 0.5);
        if (c.x < -20 || c.y < -12 || c.x > w + 20 || c.y > h + 12) continue;
        const tone = (tx + ty) % 2 ? FLOOR_A : FLOOR_B;
        diamond(c.x, c.y, 1, tone, tone, GRID);
      }
    }

    // Everything standing, back to front.
    type Drawable = { depth: number; draw: () => void };
    const list: Drawable[] = [];
    for (const t of this.things) {
      const c = scr(t.x + 0.5, t.y + 0.5);
      if (c.x < -40 || c.y < -60 || c.x > w + 40 || c.y > h + 40) continue;
      list.push({ depth: t.x + t.y + 1, draw: () => this.#drawThing(t, scr, diamond, set) });
    }
    list.push({ depth: p.x + p.y + 0.01, draw: () => this.#drawPlayer(scr, set, sprites) });
    for (const b of this.bolts) list.push({ depth: b.x + b.y, draw: () => drawBolt(scr(b.x, b.y, b.z), set) });
    for (const s of this.sparks) list.push({ depth: s.x + s.y, draw: () => set(scr(s.x, s.y, s.z).x, scr(s.x, s.y, s.z).y, SPARK[s.color % SPARK.length]) });
    list.sort((a, b) => a.depth - b.depth);
    for (const d of list) d.draw();
    return { w, h, rgb };
  }

  #drawThing(t: Thing, scr: (x: number, y: number, z?: number) => { x: number; y: number }, diamond: (cx: number, cy: number, s: number, l: readonly number[], r: readonly number[], e?: readonly number[]) => void, set: (x: number, y: number, c: readonly number[]) => void) {
    const cx = t.x + 0.5;
    const cy = t.y + 0.5;
    // A block: its sides stacked a pixel at a time, then its top.
    const block = (s: number, height: number, top: readonly number[], left: readonly number[], right: readonly number[], stripe?: (z: number) => readonly number[] | undefined) => {
      const base = scr(cx, cy);
      const px = Math.round(height * 16);
      for (let i = 0; i < px; i++) {
        const st = stripe?.(i / 16);
        diamond(base.x, base.y - i, s, st ?? left, st ? shade(st, 0.75) : right);
      }
      diamond(base.x, base.y - px, s, top, top, shade(top, 0.8));
    };
    if (t.kind === "wall") block(1, HEIGHT.wall, WALL_TOP, WALL_L, WALL_R);
    else if (t.kind === "crate") block(0.8, HEIGHT.crate, CRATE_TOP, CRATE_L, CRATE_R, (z) => (Math.abs(z - 0.27) < 0.04 ? CRATE_BAND : undefined));
    else if (t.kind === "terminal") {
      block(0.6, HEIGHT.terminal, TERM_TOP, TERM_L, TERM_R);
      // Its screen glows, pulsing.
      const s = scr(cx, cy, 0.55);
      const glow = 0.75 + 0.25 * Math.sin(this.time * 3 + t.id);
      for (let dy = -4; dy <= 2; dy++) for (let dx = -8; dx <= -3; dx++) set(s.x + dx, s.y + dy + Math.round(-dx / 2), shade(SCREEN, glow));
    } else if (t.kind === "target") {
      block(0.45, HEIGHT.target, TARGET_W, TARGET_R, shade(TARGET_R, 0.8), (z) => (Math.floor(z * 8) % 2 ? TARGET_W : TARGET_R));
    } else if (t.kind === "artifact") {
      // A floating gem, bobbing over its shadow.
      const bob = 0.35 + 0.08 * Math.sin(this.time * 4 + t.id);
      const shadow = scr(cx, cy);
      for (let dx = -4; dx <= 4; dx++) set(shadow.x + dx, shadow.y, SHADOW);
      const g = scr(cx, cy, bob);
      for (let dy = -6; dy <= 6; dy++) {
        const half = 4 - Math.abs(dy) * (4 / 6);
        for (let dx = -half; dx <= half; dx++) set(g.x + dx, g.y + dy, dy < -1 ? GEM_HI : dx < 0 ? GEM : shade(GEM, 0.7));
      }
    }
  }

  #drawPlayer(scr: (x: number, y: number, z?: number) => { x: number; y: number }, set: (x: number, y: number, c: readonly number[]) => void, sprites?: Sprites) {
    const p = this.player;
    // The shadow stays on the ground (the floor or a crate) and shrinks as the player rises.
    const g = this.ground(p.x, p.y);
    const sh = scr(p.x, p.y, g);
    const r = Math.max(3, 9 - (p.z - g) * 5);
    for (let dy = -Math.ceil(r / 2); dy <= Math.ceil(r / 2); dy++) for (let dx = -r; dx <= r; dx++) if ((dx / r) ** 2 + (dy / (r / 2)) ** 2 <= 1) set(sh.x + dx, sh.y + dy, SHADOW);
    const feet = scr(p.x, p.y, p.z);
    if (!sprites) {
      // No character art in this source: a stand-in figure.
      const tall = p.crouch ? 16 : 24;
      for (let dy = 0; dy < tall; dy++) for (let dx = -4; dx <= 4; dx++) set(feet.x + dx, feet.y - dy, dy > tall - 7 ? FIGURE_HEAD : FIGURE);
      return;
    }
    const anim = p.shootT > 0 && sprites.shoot ? sprites.shoot : p.moving ? sprites.walk : sprites.idle;
    const n = anim.frames[0].length;
    const f = anim === sprites.shoot ? Math.min(n - 1, Math.floor((0.24 - p.shootT) / anim.secs)) : Math.floor(p.animT / anim.secs) % n;
    const frame = anim.frames[Math.min(p.face, anim.frames.length - 1)][f];
    const rgb = sprites.assets.rgb;
    const clear = sprites.assets.clear;
    // Crouching squashes the figure toward its feet.
    const squash = p.crouch ? 0.72 : 1;
    const outH = Math.round(frame.h * squash);
    for (let oy = 0; oy < outH; oy++) {
      const sy = frame.h - 1 - Math.floor((outH - 1 - oy) / squash);
      for (let x = 0; x < frame.w; x++) {
        const c = frame.px[sy * frame.w + x];
        if (c === clear) continue;
        const dy = Math.round((sy - frame.ay) * squash);
        set(feet.x + x - frame.ax, feet.y + dy, [rgb[c * 3], rgb[c * 3 + 1], rgb[c * 3 + 2]]);
      }
    }
  }
}

function drawBolt(at: { x: number; y: number }, set: (x: number, y: number, c: readonly number[]) => void) {
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) set(at.x + dx, at.y + dy, dx === 0 && dy === 0 ? BOLT_CORE : BOLT);
}

const shade = (c: readonly number[], k: number): readonly number[] => c.map((v) => Math.max(0, Math.min(255, Math.round(v * k))));
const BG = [13, 15, 21];
const FLOOR_A = [44, 49, 60];
const FLOOR_B = [38, 42, 52];
const GRID = [28, 31, 40];
const WALL_TOP = [96, 104, 122];
const WALL_L = [70, 76, 92];
const WALL_R = [52, 57, 70];
const CRATE_TOP = [176, 128, 74];
const CRATE_L = [146, 101, 54];
const CRATE_R = [112, 76, 40];
const CRATE_BAND = [80, 56, 32];
const TERM_TOP = [40, 46, 58];
const TERM_L = [30, 35, 46];
const TERM_R = [22, 26, 34];
const SCREEN = [111, 227, 243];
const TARGET_R = [214, 70, 84];
const TARGET_W = [232, 232, 238];
const GEM = [238, 203, 106];
const GEM_HI = [255, 244, 200];
const SHADOW = [8, 9, 13];
const BOLT = [111, 227, 243];
const BOLT_CORE = [240, 255, 255];
const FIGURE = [119, 146, 198];
const FIGURE_HEAD = [255, 147, 164];
const SPARK = [[255, 210, 120], [210, 160, 90], [255, 120, 130], [255, 240, 160]] as const;
