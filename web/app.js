// The hub's page: sprite sheets with a pixel inspector, an animation player and a scene player, all drawn from
// the source's asset manifest (palette indices; see README).
const $ = (id) => document.getElementById(id);
const st = { me: null, source: null, m: null, lut: null, group: 0, variant: 0, sel: null, tab: "sprites" };

// ---------- loading ----------

function bytes(b64) {
  const s = atob(b64);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
async function inflate(b64) {
  const stream = new Blob([bytes(b64)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
function makeLut(palette, clear) {
  const lut = new Uint32Array(256);
  palette.forEach((hex, i) => {
    const n = parseInt(hex.slice(1), 16);
    lut[i] = (255 << 24) | ((n & 255) << 16) | (((n >> 8) & 255) << 8) | ((n >> 16) & 255);
  });
  lut[clear] = 0;
  return lut;
}
/** A canvas of palette indices at 1 pixel each. */
function paint(px, w, h, into) {
  const c = into ?? document.createElement("canvas");
  if (c.width !== w || c.height !== h) [c.width, c.height] = [w, h];
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(w, h);
  const out = new Uint32Array(img.data.buffer);
  for (let i = 0; i < w * h; i++) out[i] = st.lut[px[i]];
  ctx.putImageData(img, 0, 0);
  return c;
}

function say(text, err = false) {
  $("status").textContent = text;
  $("status").classList.toggle("err", err);
}

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error((await r.text()).slice(0, 300) || r.statusText);
  return r;
}

async function loadSource(id, rebuild = false) {
  st.source = id;
  say(rebuild ? "Rebuilding from the source's current code…" : "Loading the source's sprites…");
  const r = await api(`/api/sources/${encodeURIComponent(id)}/${rebuild ? "rebuild" : "manifest"}`, rebuild ? { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" } : undefined);
  const commit = r.headers.get("X-Source-Commit") ?? "";
  const m = await r.json();
  st.lut = makeLut(m.palette, m.clear ?? 255);
  await Promise.all(
    m.groups.flatMap((g) =>
      g.anims.flatMap((a) =>
        a.frames.flatMap((vs) =>
          vs.map(async (f) => {
            f.pix = await inflate(f.px);
            if (f.pix.length !== f.w * f.h) throw new Error(`${g.name} / ${a.name}: a frame isn't the size it says`);
            f.canvas = paint(f.pix, f.w, f.h);
          }),
        ),
      ),
    ),
  );
  for (const s of m.scenes) s.decoded = null;
  st.m = m;
  st.group = Math.min(st.group, m.groups.length - 1);
  st.variant = 0;
  st.sel = null;
  $("commit").textContent = commit ? commit.replace(/^([0-9a-f]{7})[0-9a-f]*/, "$1") : "";
  $("commit").title = commit ? `Built from ${commit} at ${r.headers.get("X-Built-At")}` : "";
  const frames = m.groups.reduce((n, g) => n + g.anims.reduce((k, a) => k + a.frames.reduce((j, v) => j + v.length, 0), 0), 0);
  say(`${m.name}: ${m.groups.length} sets, ${frames} frames, ${m.scenes.length} scenes, ${m.palette.length} colors.`);
  renderSprites();
  setupAnims();
  setupScenes();
  // A tab opened before the source arrived (a #checks or #diff link) loads now.
  if (st.tab === "checks") loadChecks();
  if (st.tab === "diff") setupDiff();
}

// ---------- sprites ----------

/** The box every frame of some animations fits in, around the shared anchor. */
function extents(anims) {
  let l = 0, r = 0, u = 0, d = 0;
  for (const a of anims) for (const v of a.frames) for (const f of v) {
    l = Math.max(l, f.ax); r = Math.max(r, f.w - f.ax); u = Math.max(u, f.ay); d = Math.max(d, f.h - f.ay);
  }
  return { l, r, u, d, w: l + r + 4, h: u + d + 4 };
}

function pressed(container, items, current, pick) {
  container.replaceChildren(
    ...items.map((label, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.setAttribute("aria-pressed", String(i === current));
      b.addEventListener("click", () => pick(i));
      return b;
    }),
  );
}

function renderSprites() {
  const m = st.m;
  const g = m.groups[st.group];
  pressed($("groups"), m.groups.map((x) => x.name), st.group, (i) => ((st.group = i), (st.variant = 0), (st.sel = null), renderSprites()));
  pressed($("variants"), g.variants, st.variant, (i) => ((st.variant = i), renderSprites()));
  const z = Number($("sheetZoom").value);
  const box = extents(g.anims);
  $("sheet").replaceChildren(
    ...g.anims.map((a, ai) => {
      const row = document.createElement("div");
      row.className = "animrow";
      const lbl = document.createElement("div");
      lbl.className = "lbl";
      const name = document.createElement("b");
      name.textContent = a.name;
      const info = document.createElement("span");
      const v = a.frames[Math.min(st.variant, a.frames.length - 1)];
      info.textContent = `${v.length} frame${v.length === 1 ? "" : "s"} · ${a.secs} s${a.loop ? " · loops" : ""}`;
      lbl.append(name, info);
      const frames = document.createElement("div");
      frames.className = "frames";
      v.forEach((f, fi) => {
        const c = document.createElement("canvas");
        c.width = box.w * z;
        c.height = box.h * z;
        c.title = `${a.name}, frame ${fi + 1}`;
        const ctx = c.getContext("2d");
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(f.canvas, (2 + box.l - f.ax) * z, (2 + box.u - f.ay) * z, f.w * z, f.h * z);
        if (st.sel && st.sel.a === ai && st.sel.f === fi) c.classList.add("sel");
        c.addEventListener("click", () => ((st.sel = { a: ai, f: fi }), renderSprites()));
        frames.append(c);
      });
      row.append(lbl, frames);
      return row;
    }),
  );
  inspect();
}

function selectedFrame() {
  if (!st.sel) return null;
  const a = st.m.groups[st.group].anims[st.sel.a];
  const v = a.frames[Math.min(st.variant, a.frames.length - 1)];
  return { a, f: v[st.sel.f], fi: st.sel.f, n: v.length };
}

function inspect() {
  const c = $("inspectCanvas");
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  const s = selectedFrame();
  if (!s) {
    $("inspectTitle").textContent = "Pick a frame";
    $("frameInfo").textContent = "";
    return;
  }
  const { a, f, fi, n } = s;
  const z = Math.max(2, Math.min(16, Math.floor(Math.min(320 / f.w, 320 / f.h))));
  c.width = f.w * z;
  c.height = f.h * z;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(f.canvas, 0, 0, f.w * z, f.h * z);
  if ($("grid").checked && z >= 5) {
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= f.w; x++) ctx.moveTo(x * z + 0.5, 0), ctx.lineTo(x * z + 0.5, f.h * z);
    for (let y = 0; y <= f.h; y++) ctx.moveTo(0, y * z + 0.5), ctx.lineTo(f.w * z, y * z + 0.5);
    ctx.stroke();
  }
  if ($("anchor").checked) {
    ctx.strokeStyle = "#EE4560";
    ctx.lineWidth = 2;
    const [x, y] = [(f.ax + 0.5) * z, (f.ay + 0.5) * z];
    ctx.beginPath();
    ctx.moveTo(x - z * 2, y), ctx.lineTo(x + z * 2, y), ctx.moveTo(x, y - z * 2), ctx.lineTo(x, y + z * 2);
    ctx.stroke();
  }
  $("inspectTitle").textContent = `${a.name}, frame ${fi + 1} of ${n}`;
  $("frameInfo").textContent = `${f.w} × ${f.h} px, anchor at (${f.ax}, ${f.ay}). ${st.m.groups[st.group].variants[st.variant] ?? ""}`;
  c.onmousemove = (e) => {
    const r = c.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * f.w);
    const y = Math.floor(((e.clientY - r.top) / r.height) * f.h);
    if (x < 0 || y < 0 || x >= f.w || y >= f.h) return;
    const i = f.pix[y * f.w + x];
    $("pixel").textContent = i === (st.m.clear ?? 255) ? `(${x}, ${y}) clear` : `(${x}, ${y}) index ${i} · ${st.m.paletteNames?.[i] ?? ""} · ${st.m.palette[i]}`;
  };
}

// ---------- animations ----------

const ap = { playing: true, t: 0, frame: 0, last: 0 };

function fill(sel, items) {
  sel.replaceChildren(...items.map((label, i) => Object.assign(document.createElement("option"), { value: String(i), textContent: label })));
}

function setupAnims() {
  fill($("aGroup"), st.m.groups.map((g) => g.name));
  $("aGroup").value = String(st.group);
  animGroupChanged();
}
function animGroupChanged() {
  const g = st.m.groups[Number($("aGroup").value)];
  fill($("aAnim"), g.anims.map((a) => a.name));
  fill($("aVariant"), [...g.variants, ...(g.variants.length > 1 ? ["All side by side"] : [])]);
  animChanged();
}
function curAnim() {
  const g = st.m.groups[Number($("aGroup").value)];
  return { g, a: g.anims[Number($("aAnim").value)] ?? g.anims[0] };
}
function animChanged() {
  const { a } = curAnim();
  Object.assign(ap, { t: 0, frame: 0, playing: true });
  $("aScrub").max = String(a.frames[0].length - 1);
  $("aLoop").checked = a.loop;
  $("aPlay").textContent = "Pause";
  drawAnim();
}
function drawAnim() {
  const { g, a } = curAnim();
  const all = Number($("aVariant").value) >= g.variants.length;
  const variants = all ? a.frames.map((_, i) => i) : [Math.min(Number($("aVariant").value), a.frames.length - 1)];
  const box = extents([a]);
  const boxW = box.w * variants.length;
  const room = Math.max(200, $("aBox").clientWidth - 30);
  const z = Math.max(1, Math.min(12, Math.floor(Math.min(room / boxW, 420 / box.h))));
  const c = $("player");
  if (c.width !== boxW * z || c.height !== box.h * z) [c.width, c.height] = [boxW * z, box.h * z];
  const ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, c.width, c.height);
  const n = a.frames[0].length;
  variants.forEach((v, k) => {
    const ox = (k * box.w + 2 + box.l) * z;
    const oy = (2 + box.u) * z;
    const draw = (f, alpha) => {
      ctx.globalAlpha = alpha;
      ctx.save();
      ctx.translate(ox, 0);
      if ($("aMirror").checked) ctx.scale(-1, 1);
      ctx.drawImage(f.canvas, -f.ax * z, oy - f.ay * z, f.w * z, f.h * z);
      ctx.restore();
      ctx.globalAlpha = 1;
    };
    if ($("aOnion").checked && n > 1) draw(a.frames[v][(ap.frame - 1 + n) % n], 0.3);
    draw(a.frames[v][ap.frame], 1);
    if ($("aAnchor").checked) {
      ctx.fillStyle = "#EE4560";
      ctx.fillRect(ox - z, oy, z * 3, Math.max(1, z / 2));
    }
  });
  $("aScrub").value = String(ap.frame);
  $("aRead").textContent = `frame ${ap.frame + 1}/${n} · ${(a.secs * 1000).toFixed(0)} ms each · ${(a.secs * n).toFixed(2)} s in all`;
}
function stepAnim(dt) {
  const { a } = curAnim();
  const n = a.frames[0].length;
  ap.t += dt * Number($("aSpeed").value);
  let f = Math.floor(ap.t / a.secs);
  if (f >= n) {
    if ($("aLoop").checked) (f %= n), (ap.t %= a.secs * n);
    else (f = n - 1), (ap.playing = false), ($("aPlay").textContent = "Play");
  }
  if (f !== ap.frame) ((ap.frame = f), drawAnim());
}
function seekAnim(f) {
  const { a } = curAnim();
  const n = a.frames[0].length;
  ap.frame = (f + n) % n;
  ap.t = ap.frame * a.secs;
  drawAnim();
}

// ---------- scenes ----------

const sp = { playing: true, t: 0, frame: 0, buf: null };

function setupScenes() {
  fill($("sScene"), st.m.scenes.map((s) => s.name));
  if (st.m.scenes.length) sceneChanged();
}
async function sceneChanged() {
  const s = st.m.scenes[Number($("sScene").value)];
  if (!s.decoded) {
    if (st.tab === "scenes") say(`Unpacking ${s.name}…`);
    const all = await inflate(s.pixels);
    const size = s.w * s.h;
    if (all.length !== size * s.frames) throw new Error(`${s.name} isn't the size it says`);
    const frames = [];
    let prev = new Uint8Array(size);
    for (let f = 0; f < s.frames; f++) {
      const cur = new Uint8Array(size);
      const d = all.subarray(f * size, (f + 1) * size);
      for (let i = 0; i < size; i++) cur[i] = d[i] ^ prev[i];
      frames.push(cur);
      prev = cur;
    }
    s.decoded = frames;
    if (st.tab === "scenes") say(`${s.name}: ${s.frames} frames at ${s.fps} fps, ${s.w} × ${s.h}.`);
  }
  Object.assign(sp, { t: 0, frame: 0, playing: true });
  $("sScrub").max = String(s.frames - 1);
  $("sPlay").textContent = "Pause";
  drawScene();
}
function drawScene() {
  const s = st.m?.scenes[Number($("sScene").value)];
  if (!s?.decoded) return;
  sp.buf = paint(s.decoded[sp.frame], s.w, s.h, sp.buf);
  const c = $("scene");
  const room = Math.max(256, c.parentElement.clientWidth - 30);
  const tall = Math.floor((window.innerHeight - 260) / s.h);
  const z = Math.max(1, Math.min(6, Math.floor(room / s.w), tall));
  if (c.width !== s.w * z) [c.width, c.height] = [s.w * z, s.h * z];
  const ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(sp.buf, 0, 0, c.width, c.height);
  $("sScrub").value = String(sp.frame);
  $("sRead").textContent = `${(sp.frame / s.fps).toFixed(2)} s · frame ${sp.frame + 1}/${s.frames}${s.loopFrom ? ` · loops from ${(s.loopFrom / s.fps).toFixed(1)} s` : ""}`;
}
function stepScene(dt) {
  const s = st.m?.scenes[Number($("sScene").value)];
  if (!s?.decoded) return;
  sp.t += dt * Number($("sSpeed").value);
  let f = Math.floor(sp.t * s.fps);
  if (f >= s.frames) {
    if ($("sLoop").checked) {
      const from = s.loopFrom ?? 0;
      f = from + ((f - from) % (s.frames - from));
      sp.t = f / s.fps;
    } else (f = s.frames - 1), (sp.playing = false), ($("sPlay").textContent = "Play");
  }
  if (f !== sp.frame) ((sp.frame = f), drawScene());
}
function seekScene(f) {
  const s = st.m.scenes[Number($("sScene").value)];
  sp.frame = Math.max(0, Math.min(s.frames - 1, f));
  sp.t = sp.frame / s.fps;
  drawScene();
}

// ---------- checks ----------

const LEVEL = { error: "error", warn: "warning", info: "note" };
async function loadChecks() {
  if (!st.source) return;
  try {
    const c = await (await api(`/api/sources/${encodeURIComponent(st.source)}/checks`)).json();
    const count = (l) => c.findings.filter((f) => f.level === l).length;
    $("checksSummary").textContent = `${count("error")} errors, ${count("warn")} warnings, ${count("info")} notes, for ${c.commit.slice(0, 7)}${c.commit.includes("+") ? " with uncommitted changes" : ""}. Pick one to see the frames.`;
    $("findings").replaceChildren(
      ...c.findings.map((f) => {
        const li = el("li");
        li.tabIndex = 0;
        const body = el("div");
        body.append(el("div", "", f.message));
        body.append(el("small", "", `${f.asset}${f.frames ? ` · frame${f.frames.length > 1 ? "s" : ""} ${f.frames.join(", ")}` : ""} · ${f.rule}`));
        li.append(el("span", `lvl ${f.level}`, LEVEL[f.level]), body);
        const go = () => jumpTo(f.asset, f.frames?.[0]);
        li.addEventListener("click", go);
        li.addEventListener("keydown", (e) => e.key === "Enter" && go());
        return li;
      }),
    );
  } catch (e) {
    $("checksSummary").textContent = e.message;
  }
}

/** Open the Sprites tab on an asset (set/animation), with a frame picked. */
function jumpTo(key, frame) {
  const gi = st.m?.groups.findIndex((g) => key.startsWith(`${g.id}/`));
  if (gi === undefined || gi < 0) return;
  const ai = st.m.groups[gi].anims.findIndex((a) => `${st.m.groups[gi].id}/${a.id}` === key);
  st.group = gi;
  st.variant = 0;
  st.sel = ai >= 0 ? { a: ai, f: Math.max(0, (frame ?? 1) - 1) } : null;
  showTab("sprites");
  renderSprites();
  document.querySelector(".frames canvas.sel")?.scrollIntoView({ block: "center" });
}

// ---------- diff ----------

let diffReady = false;
async function setupDiff() {
  if (diffReady || !st.source) return;
  diffReady = true;
  try {
    const { commits } = await (await api(`/api/sources/${encodeURIComponent(st.source)}/commits`)).json();
    const opt = (value, label) => Object.assign(document.createElement("option"), { value, textContent: label });
    const label = (c) => `${c.sha.slice(0, 7)} ${c.date} ${c.subject}`.slice(0, 80);
    $("dFrom").replaceChildren(opt("HEAD", "HEAD (last commit)"), ...commits.map((c) => opt(c.sha, label(c))));
    $("dTo").replaceChildren(opt("", "Uncommitted changes"), opt("HEAD", "HEAD (last commit)"), ...commits.map((c) => opt(c.sha, label(c))));
    runDiff();
  } catch (e) {
    diffReady = false;
    $("dSummary").textContent = e.message;
  }
}

async function runDiff() {
  const from = $("dFrom").value;
  const to = $("dTo").value;
  $("dSummary").textContent = "Comparing… (a commit not seen before is built first)";
  $("dList").replaceChildren();
  $("dImg").hidden = true;
  try {
    const q = new URLSearchParams({ from, ...(to ? { to } : {}) });
    const d = await (await api(`/api/sources/${encodeURIComponent(st.source)}/diff?${q}`)).json();
    $("dSummary").textContent = `${d.changes.length} changed, ${d.unchanged} unchanged${d.paletteChanged ? `, ${d.paletteChanged} palette colors changed` : ""}`;
    $("dList").replaceChildren(
      ...d.changes.map((c) => {
        const b = el("button");
        b.type = "button";
        b.setAttribute("aria-pressed", "false");
        b.append(el("span", "", c.name || c.key), el("small", "", `${c.status} · ${c.changedFrames} of ${c.totalFrames} frames`));
        b.addEventListener("click", () => {
          for (const x of $("dList").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x === b));
          showDiff(c, from, to);
        });
        const li = el("li");
        li.append(b);
        return li;
      }),
    );
    if (!d.changes.length) $("dTitle").textContent = "No art changed between these two.";
  } catch (e) {
    $("dSummary").textContent = e.message;
  }
}

function showDiff(c, from, to) {
  $("dTitle").textContent = `${c.name || c.key}: ${c.status}`;
  if (c.status !== "changed") {
    $("dFrames").replaceChildren();
    $("dImg").hidden = true;
    return;
  }
  const pick = (fc) => {
    const q = new URLSearchParams({ from, ...(to ? { to } : {}), asset: c.key, frame: String(fc.frame), plate: String(fc.variant), zoom: c.kind === "scene" ? "2" : "4" });
    $("dImg").src = `/api/sources/${encodeURIComponent(st.source)}/diffshot?${q}`;
    $("dImg").hidden = false;
    for (const x of $("dFrames").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x.dataset.k === `${fc.frame}/${fc.variant}`));
  };
  $("dFrames").replaceChildren(
    ...c.top.map((fc) => {
      const b = el("button", "", `frame ${fc.frame}${fc.variant ? ` · plate ${fc.variant}` : ""} · ${fc.changedPixels} px`);
      b.type = "button";
      b.dataset.k = `${fc.frame}/${fc.variant}`;
      b.addEventListener("click", () => pick(fc));
      return b;
    }),
  );
  if (c.top[0]) pick(c.top[0]);
}

// ---------- live: rebuild when the source's files change ----------

let events = null;
function watchSource(id) {
  events?.close();
  // ?nolive: no live connection, so a headless browser can tell when the page has settled (screenshots).
  if (new URLSearchParams(location.search).has("nolive")) return;
  events = new EventSource(`/api/sources/${encodeURIComponent(id)}/events`);
  events.onopen = () => $("live").classList.add("on");
  events.onerror = () => $("live").classList.remove("on");
  events.addEventListener("built", () => {
    loadSource(id).then(() => (st.tab === "checks" ? loadChecks() : null)).catch((e) => say(e.message, true));
  });
  events.addEventListener("failed", (e) => say(`Rebuild failed: ${JSON.parse(e.data).message}`, true));
}

// ---------- work (the project's GlassWitness Ions) ----------

const COLUMNS = [
  ["active", "In progress"],
  ["ready", "Ready to take"],
  ["blocked", "Waiting"],
  ["backlog", "Later"],
  ["done", "Done"],
];
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text !== undefined ? { textContent: text } : {});

async function loadWork() {
  try {
    const w = await (await api("/api/work")).json();
    $("workFrom").textContent = `From ${w.from}: Ions carrying ${w.refs.join(" or ")}. Refreshes every 10 seconds.`;
    $("board").replaceChildren(
      ...COLUMNS.map(([state, title]) => {
        const items = w.ions.filter((i) => i.state === state).slice(0, state === "done" ? 8 : 100);
        const col = el("div", `col ${state}`);
        const h = el("h2", "", title);
        h.append(el("span", "", ` ${items.length}`));
        col.append(h);
        for (const i of items) {
          const card = el("div", "ion");
          card.append(el("b", "", i.title));
          for (const c of i.holders) {
            const until = c.until ? new Date(c.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
            card.append(el("p", "held", `Held by ${c.holder}${until ? ` until ${until}` : ""}`));
          }
          if (i.nextAction) card.append(el("p", "", i.nextAction));
          const chips = el("div", "chips");
          for (const r of i.refs.filter((r) => !r.startsWith("card:"))) chips.append(el("span", "", r));
          if (chips.childElementCount) card.append(chips);
          col.append(card);
        }
        return col;
      }),
    );
  } catch (e) {
    $("workFrom").textContent = e.message;
  }
}
setInterval(() => st.tab === "work" && !document.hidden && loadWork(), 10_000);

// ---------- wiring ----------

const TABS = ["sprites", "anims", "scenes", "checks", "diff", "work"];
function showTab(tab) {
  if (!TABS.includes(tab)) tab = "sprites";
  st.tab = tab;
  if (location.hash.slice(1) !== tab) history.replaceState(null, "", `#${tab}`);
  for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  for (const id of TABS) $(`tab-${id}`).hidden = id !== tab;
  if (tab === "work") loadWork();
  if (tab === "checks") loadChecks();
  if (tab === "diff") setupDiff();
  if (st.m && tab === "anims") drawAnim();
  if (tab === "scenes") drawScene();
}

function loop(now) {
  const dt = ap.last ? Math.min(0.1, (now - ap.last) / 1000) : 0;
  ap.last = now;
  if (st.m) {
    if (st.tab === "anims" && ap.playing) stepAnim(dt);
    if (st.tab === "scenes" && sp.playing) stepScene(dt);
  }
  requestAnimationFrame(loop);
}

function wire() {
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => showTab(b.dataset.tab));
  $("sheetZoom").addEventListener("change", renderSprites);
  $("grid").addEventListener("change", inspect);
  $("anchor").addEventListener("change", inspect);
  $("aGroup").addEventListener("change", animGroupChanged);
  $("aAnim").addEventListener("change", animChanged);
  for (const id of ["aVariant", "aOnion", "aMirror", "aAnchor"]) $(id).addEventListener("change", drawAnim);
  $("aBg").addEventListener("change", () => ($("aBox").className = `stagebox ${$("aBg").value}`));
  $("aPlay").addEventListener("click", () => ((ap.playing = !ap.playing), ($("aPlay").textContent = ap.playing ? "Pause" : "Play")));
  $("aPrev").addEventListener("click", () => ((ap.playing = false), ($("aPlay").textContent = "Play"), seekAnim(ap.frame - 1)));
  $("aNext").addEventListener("click", () => ((ap.playing = false), ($("aPlay").textContent = "Play"), seekAnim(ap.frame + 1)));
  $("aScrub").addEventListener("input", () => ((ap.playing = false), ($("aPlay").textContent = "Play"), seekAnim(Number($("aScrub").value))));
  $("sScene").addEventListener("change", sceneChanged);
  $("sPlay").addEventListener("click", () => ((sp.playing = !sp.playing), ($("sPlay").textContent = sp.playing ? "Pause" : "Play")));
  $("sPrev").addEventListener("click", () => ((sp.playing = false), ($("sPlay").textContent = "Play"), seekScene(sp.frame - 1)));
  $("sNext").addEventListener("click", () => ((sp.playing = false), ($("sPlay").textContent = "Play"), seekScene(sp.frame + 1)));
  $("sScrub").addEventListener("input", () => ((sp.playing = false), ($("sPlay").textContent = "Play"), seekScene(Number($("sScrub").value))));
  $("source").addEventListener("change", () => {
    diffReady = false;
    watchSource($("source").value);
    loadSource($("source").value).catch((e) => say(e.message, true));
  });
  $("dRun").addEventListener("click", runDiff);
  $("rebuild").addEventListener("click", () => loadSource(st.source, true).catch((e) => say(e.message, true)));
  document.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement) return;
    const anims = st.tab === "anims";
    if (e.key === " " && (anims || st.tab === "scenes")) {
      e.preventDefault();
      (anims ? $("aPlay") : $("sPlay")).click();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      if (anims) $(e.key === "ArrowLeft" ? "aPrev" : "aNext").click();
      else if (st.tab === "scenes") $(e.key === "ArrowLeft" ? "sPrev" : "sNext").click();
    }
  });
  window.addEventListener("resize", () => (st.tab === "anims" ? drawAnim() : st.tab === "scenes" ? drawScene() : null));
}

async function start() {
  wire();
  window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));
  if (location.hash) showTab(location.hash.slice(1));
  requestAnimationFrame(loop);
  try {
    st.me = await (await api("/api/me")).json();
    $("hubName").textContent = st.me.hub;
    document.title = st.me.hub;
    $("me").textContent = `${st.me.name} · ${st.me.role}`;
    $("rebuild").hidden = !(st.me.role === "dev" || st.me.role === "owner");
    // The Work tab shows only when this hub has a work board.
    api("/api/work").then(() => ($("t-work").hidden = false)).catch(() => {});
    const sources = await (await api("/api/sources")).json();
    fill($("source"), sources.map((s) => s.name));
    [...$("source").options].forEach((o, i) => (o.value = sources[i].id));
    if (!sources.length) return say("No sources yet: add one to hub.json.");
    await loadSource(sources[0].id);
    watchSource(sources[0].id);
  } catch (e) {
    say(e.message, true);
  }
}
start();
