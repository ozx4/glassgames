// 3D models for the scanner: reads glTF (.gltf with embedded or side-by-side buffers, and .glb) and Wavefront .obj,
// and draws one 3/4-view thumbnail with a small software rasterizer (flat shading, z-buffer, 2x supersampled).
import fs from "node:fs";
import path from "node:path";
import { blank, fit, type Img, type RGB } from "./pix.ts";

export interface Mesh {
  /** Nine numbers a triangle: three corners. */
  tris: number[];
  /** One color a triangle. */
  colors: RGB[];
}

const MAX_TRIS = 150_000;
/** The most pixels the rasterizer fills in all: big triangles cost the most, so the cost is counted in pixels. */
const FILL_BUDGET = 60_000_000;
const SAGE: RGB = [143, 179, 166];

// ---------- OBJ ----------

export function parseObj(text: string): Mesh {
  const v: number[][] = [];
  const mesh: Mesh = { tris: [], colors: [] };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("v ")) {
      const p = line.split(/\s+/).slice(1, 4).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) v.push(p);
    } else if (line.startsWith("f ")) {
      const idx = line
        .split(/\s+/)
        .slice(1)
        .map((t) => {
          const i = parseInt(t.split("/")[0], 10);
          return i < 0 ? v.length + i : i - 1;
        })
        .filter((i) => i >= 0 && i < v.length);
      for (let k = 1; k + 1 < idx.length && mesh.colors.length < MAX_TRIS; k++) {
        mesh.tris.push(...v[idx[0]], ...v[idx[k]], ...v[idx[k + 1]]);
        mesh.colors.push(SAGE);
      }
    }
  }
  return mesh;
}

// ---------- glTF ----------

type M4 = number[];
const ident = (): M4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a: M4, b: M4): M4 {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
function trs(t: number[] = [0, 0, 0], q: number[] = [0, 0, 0, 1], s: number[] = [1, 1, 1]): M4 {
  const [x, y, z, w] = q;
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

interface Gltf {
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: { mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }[];
  meshes?: { primitives?: { attributes?: Record<string, number>; indices?: number; mode?: number; material?: number }[] }[];
  materials?: { pbrMetallicRoughness?: { baseColorFactor?: number[] } }[];
  accessors?: { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteStride?: number }[];
  buffers?: { uri?: string }[];
}

/** `root` is the repo: a buffer file must be a regular file inside it, never a symlink, and no bigger than `maxBytes`. */
export function parseGltf(file: string, bytes: Buffer, o: { root: string; maxBytes: number }): Mesh {
  let json: Gltf;
  const buffers: (Buffer | undefined)[] = [];
  if (bytes.toString("latin1", 0, 4) === "glTF") {
    let at = 12;
    json = {};
    while (at + 8 <= bytes.length) {
      const len = bytes.readUInt32LE(at);
      const type = bytes.readUInt32LE(at + 4);
      const body = bytes.subarray(at + 8, at + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(body.toString("utf8")) as Gltf;
      else if (type === 0x004e4942) buffers[0] = body;
      at += 8 + len;
    }
  } else json = JSON.parse(bytes.toString("utf8")) as Gltf;
  (json.buffers ?? []).forEach((bf, i) => {
    if (buffers[i] || !bf.uri) return;
    if (bf.uri.startsWith("data:")) buffers[i] = Buffer.from(bf.uri.slice(bf.uri.indexOf(",") + 1), "base64");
    else {
      // Only a regular file inside the repo: not a symlink, not a path that climbs out of it, not a huge one.
      const p = path.resolve(path.dirname(file), decodeURIComponent(bf.uri));
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      if (st?.isFile() && !st.isSymbolicLink() && st.size <= o.maxBytes) {
        const real = fs.realpathSync(p);
        const root = fs.realpathSync(o.root);
        if (real.startsWith(root + path.sep)) buffers[i] = fs.readFileSync(real);
      }
    }
  });
  const read = (acc: number): number[][] => {
    const a = json.accessors?.[acc];
    if (!a || a.bufferView === undefined) return [];
    const bv = json.bufferViews?.[a.bufferView];
    const buf = bv && buffers[bv.buffer];
    if (!bv || !buf) return [];
    const n = ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 } as Record<string, number>)[a.type] ?? 1;
    const size = ({ 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 } as Record<number, number>)[a.componentType];
    if (!size) return [];
    const stride = bv.byteStride || n * size;
    const base = (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const out: number[][] = [];
    for (let i = 0; i < Math.min(a.count, 300_000); i++) {
      const row: number[] = [];
      for (let c = 0; c < n; c++) {
        const o = base + i * stride + c * size;
        if (o + size > buf.length) return out;
        row.push(a.componentType === 5126 ? buf.readFloatLE(o) : a.componentType === 5125 ? buf.readUInt32LE(o) : a.componentType === 5123 ? buf.readUInt16LE(o) : a.componentType === 5122 ? buf.readInt16LE(o) : a.componentType === 5120 ? buf.readInt8(o) : buf.readUInt8(o));
      }
      out.push(row);
    }
    return out;
  };
  const mesh: Mesh = { tris: [], colors: [] };
  // A node is visited once (a file that lists a node under two parents would otherwise double the work at every level), and only so many.
  const seen = new Set<number>();
  let visits = 0;
  const visit = (ni: number, parent: M4, depth: number) => {
    const n = json.nodes?.[ni];
    if (!n || depth > 32 || mesh.colors.length >= MAX_TRIS || seen.has(ni) || ++visits > 20_000) return;
    seen.add(ni);
    const m = mul(parent, n.matrix && n.matrix.length === 16 ? n.matrix : trs(n.translation, n.rotation, n.scale));
    if (n.mesh !== undefined) {
      for (const prim of json.meshes?.[n.mesh]?.primitives ?? []) {
        if ((prim.mode ?? 4) !== 4 || prim.attributes?.POSITION === undefined) continue;
        const pos = read(prim.attributes.POSITION);
        const idx = prim.indices !== undefined ? read(prim.indices).map((r) => r[0]) : pos.map((_, i) => i);
        const bc = prim.material !== undefined ? json.materials?.[prim.material]?.pbrMetallicRoughness?.baseColorFactor : undefined;
        const color: RGB = bc && bc.length >= 3 ? [Math.round(Math.min(1, bc[0]) * 255), Math.round(Math.min(1, bc[1]) * 255), Math.round(Math.min(1, bc[2]) * 255)] : SAGE;
        const at = (i: number): number[] => {
          const p = pos[i] ?? [0, 0, 0];
          return [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
        };
        for (let t = 0; t + 2 < idx.length && mesh.colors.length < MAX_TRIS; t += 3) {
          mesh.tris.push(...at(idx[t]), ...at(idx[t + 1]), ...at(idx[t + 2]));
          mesh.colors.push(color);
        }
      }
    }
    for (const c of n.children ?? []) visit(c, m, depth + 1);
  };
  const roots = json.scenes?.[json.scene ?? 0]?.nodes ?? (json.nodes ?? []).map((_, i) => i);
  for (const r of roots) visit(r, ident(), 0);
  return mesh;
}

// ---------- drawing ----------

/** A 3/4 view of the mesh: orthographic, flat-shaded, `size` pixels square, on transparent. Undefined when it has no triangles. */
export function renderMesh(mesh: Mesh, size = 128): Img | undefined {
  const n = mesh.colors.length;
  if (!n) return undefined;
  const S = size * 2;
  const yaw = 0.62;
  const pitch = 0.45;
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  // Rotate every vertex about the model's center: yaw about up (y), then pitch about x.
  let mn = [Infinity, Infinity, Infinity];
  let mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.tris.length; i += 3) for (let k = 0; k < 3; k++) (mn[k] = Math.min(mn[k], mesh.tris[i + k])), (mx[k] = Math.max(mx[k], mesh.tris[i + k]));
  if (!mn.every(Number.isFinite) || !mx.every(Number.isFinite)) return undefined;
  const c = [0, 1, 2].map((k) => (mn[k] + mx[k]) / 2);
  const P = new Float64Array(mesh.tris.length);
  for (let i = 0; i < mesh.tris.length; i += 3) {
    const x = mesh.tris[i] - c[0], y = mesh.tris[i + 1] - c[1], z = mesh.tris[i + 2] - c[2];
    const x1 = cy * x + sy * z, z1 = -sy * x + cy * z;
    P[i] = x1;
    P[i + 1] = cp * y - sp * z1;
    P[i + 2] = sp * y + cp * z1;
  }
  let ext = 1e-9;
  for (let i = 0; i < P.length; i += 3) ext = Math.max(ext, Math.abs(P[i]), Math.abs(P[i + 1]));
  const sc = (S * 0.46) / ext;
  const rgba = new Uint8Array(S * S * 4);
  const zbuf = new Float32Array(S * S).fill(-Infinity);
  const light = [-0.4, 0.7, 0.6];
  const ll = Math.hypot(...light);
  let work = 0;
  for (let t = 0; t < n && work < FILL_BUDGET; t++) {
    const o = t * 9;
    const a = [P[o], P[o + 1], P[o + 2]], b = [P[o + 3], P[o + 4], P[o + 5]], d = [P[o + 6], P[o + 7], P[o + 8]];
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-12) continue;
    nx /= nl; ny /= nl; nz /= nl;
    // Lit from the upper left; faces away from the camera are lit by their back so open meshes still read.
    const lam = Math.abs((nx * light[0] + ny * light[1] + nz * light[2]) / ll);
    const shade = 0.28 + 0.72 * lam;
    const col = mesh.colors[t];
    const px = (p: number[]) => [S / 2 + p[0] * sc, S / 2 - p[1] * sc, p[2]];
    const A = px(a), B = px(b), D = px(d);
    const x0 = Math.max(0, Math.floor(Math.min(A[0], B[0], D[0])));
    const x1 = Math.min(S - 1, Math.ceil(Math.max(A[0], B[0], D[0])));
    const y0 = Math.max(0, Math.floor(Math.min(A[1], B[1], D[1])));
    const y1 = Math.min(S - 1, Math.ceil(Math.max(A[1], B[1], D[1])));
    const den = (B[1] - D[1]) * (A[0] - D[0]) + (D[0] - B[0]) * (A[1] - D[1]);
    if (Math.abs(den) < 1e-9) continue;
    work += (x1 - x0 + 1) * (y1 - y0 + 1);
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const w0 = ((B[1] - D[1]) * (x + 0.5 - D[0]) + (D[0] - B[0]) * (y + 0.5 - D[1])) / den;
        const w1 = ((D[1] - A[1]) * (x + 0.5 - D[0]) + (A[0] - D[0]) * (y + 0.5 - D[1])) / den;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * A[2] + w1 * B[2] + w2 * D[2];
        const zi = y * S + x;
        if (z <= zbuf[zi]) continue;
        zbuf[zi] = z;
        rgba.set([Math.round(col[0] * shade), Math.round(col[1] * shade), Math.round(col[2] * shade), 255], zi * 4);
      }
  }
  // Down by two: the edges get their soft pixels.
  const big: Img = { w: S, h: S, rgba };
  return fit(big, size);
}

/** A cube outline for a model that couldn't be read or drawn. */
export function modelIcon(): Img {
  const img = blank(96, 96);
  const col: RGB = SAGE;
  const pts = [[24, 36], [56, 24], [76, 40], [44, 54], [24, 62], [56, 50], [76, 66], [44, 80]];
  const edge = (a: number, b: number) => {
    const n = 64;
    for (let i = 0; i <= n; i++) {
      const x = Math.round(pts[a][0] + ((pts[b][0] - pts[a][0]) * i) / n);
      const y = Math.round(pts[a][1] + ((pts[b][1] - pts[a][1]) * i) / n);
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1]]) if (x + dx >= 0 && y + dy >= 0 && x + dx < 96 && y + dy < 96) img.rgba.set([col[0], col[1], col[2], 255], ((y + dy) * 96 + x + dx) * 4);
    }
  };
  // top face 0-1-2-3, bottom 4-5-6-7, uprights
  [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]].forEach(([a, b]) => edge(a, b));
  return img;
}
