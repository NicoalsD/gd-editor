/* SimpleCut — editor UI. Vanilla JS, no build step. */
"use strict";

// ------------------------------------------------------------------ utils --
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const uid = () => Math.random().toString(36).slice(2, 10);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clone = (o) => JSON.parse(JSON.stringify(o));
function fmt(t, ms = true) {
  t = Math.max(0, t || 0);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
  const cs = Math.floor((t * 100) % 100);
  const base = (h ? h + ":" + String(m).padStart(2, "0") : String(m).padStart(2, "0")) + ":" + String(s).padStart(2, "0");
  return ms ? base + "." + String(cs).padStart(2, "0") : base;
}
// GSAP drives every transition. If it fails to load, or the user asked the
// OS for reduced motion, the UI still works: tweens just jump to the end.
const G = window.gsap || null;
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;
if (G && REDUCED) G.globalTimeline.timeScale(1000);
const EASE = "power3.out";

function toast(msg, ms = 2600) {
  const el = $("#toast");
  el.textContent = msg;
  clearTimeout(toast._t);
  if (G) {
    G.killTweensOf(el);
    G.fromTo(el, { autoAlpha: 0, y: 14, scale: 0.96 }, { autoAlpha: 1, y: 0, scale: 1, duration: 0.35, ease: "back.out(1.8)" });
    toast._t = setTimeout(() => G.to(el, { autoAlpha: 0, y: 8, duration: 0.25, ease: "power2.in" }), ms);
  } else {
    el.style.visibility = "visible"; el.style.opacity = 1;
    toast._t = setTimeout(() => { el.style.opacity = 0; el.style.visibility = "hidden"; }, ms);
  }
}
const baseName = (p) => String(p || "").split(/[\\/]/).pop();
// Lucide icons (vendor/icons.svg sprite). Icons are drawn, never emoji/glyphs.
const ic = (n, cls = "") => `<svg class="i ${cls}" aria-hidden="true"><use href="/static/vendor/icons.svg#${n}"></use></svg>`;
const fmtBytes = (b) => b >= 1e12 ? (b / 1e12).toFixed(1) + " TB" : b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : b >= 1e6 ? Math.round(b / 1e6) + " MB" : Math.max(0, Math.round(b / 1e3)) + " KB";
const api = {
  async get(url) { const r = await fetch(url); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText); return j; },
  async post(url, body) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-SimpleCut": "1" }, body: JSON.stringify(body || {}) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText); return j;
  },
};

// ------------------------------------------------------------------ state --
const RATIOS = { "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080], "4:5": [1080, 1350] };
const LANE_H = { text: 30, main: 58, emb: 40, aud: 40 };
const newProject = () => ({ version: 1, name: "Proyecto sin título", ratio: "16:9", ratioAuto: true, canvas: { w: 1920, h: 1080 }, fps: 30, media: {}, main: [], audio: [], texts: [] });

const S = {
  p: newProject(), server: null, mstat: {}, peaks: {},
  sel: null, // {kind:'main'|'aud'|'text', id, stream?}
  t: 0, playing: false, clock: null,
  pps: 30, undo: [], redo: [], lastKey: null, lastKeyT: 0,
  projectPath: null, exportJob: null, preset: "whatsapp",
  pid: null, // id of the open project in the library (null = hub)
  folder: null, // that project's folder on disk (exports go to folder/exports)
  seenMedia: new Set(), flashId: null, // only for entrance animations
};
const sep = () => (S.server?.platform === "windows" ? "\\" : "/");
function setFolder(folder) {
  S.folder = folder || null;
  const b = $("#projFolder");
  b.title = folder ? "Abrir " + folder : "Abrir la carpeta del proyecto";
}

// ---------------------------------------------------------- model helpers --
const clipDur = (c) => Math.max(0, c.out - c.in);
let layoutCache = null; // set only for the duration of one playback frame
function mainLayout() {
  if (layoutCache) return layoutCache;
  let t = 0;
  return S.p.main.map((c, i) => { const r = { c, i, start: t, end: t + clipDur(c) }; t = r.end; return r; });
}
function mainEnd() { return S.p.main.reduce((a, c) => a + clipDur(c), 0); }
function totalDur() {
  let e = mainEnd();
  for (const a of S.p.audio) e = Math.max(e, a.start + clipDur(a));
  for (const t of S.p.texts) e = Math.max(e, t.start + t.dur);
  return e;
}
function mainAt(t) {
  const L = mainLayout();
  for (const r of L) if (t >= r.start && t < r.end) return r;
  return null;
}
function findItem(kind, id) {
  const arr = kind === "main" ? S.p.main : kind === "aud" ? S.p.audio : S.p.texts;
  return arr.find((x) => x.id === id);
}
function fadeFactor(local, dur, fi, fo) {
  let f = 1;
  if (fi > 0 && local < fi) f = Math.min(f, local / fi);
  if (fo > 0 && local > dur - fo) f = Math.min(f, (dur - local) / fo);
  return clamp(f, 0, 1);
}
const M = (id) => S.p.media[id];

// ---------------------------------------------------------------- history --
function commit(key) {
  const now = Date.now();
  if (key && key === S.lastKey && now - S.lastKeyT < 1500) { S.lastKeyT = now; return; }
  S.lastKey = key; S.lastKeyT = now;
  S.undo.push(JSON.stringify(S.p));
  if (S.undo.length > 200) S.undo.shift();
  S.redo = [];
}
function undo() {
  if (!S.undo.length) return;
  S.redo.push(JSON.stringify(S.p)); S.p = JSON.parse(S.undo.pop()); S.lastKey = null;
  afterLoad(false);
}
function redo() {
  if (!S.redo.length) return;
  S.undo.push(JSON.stringify(S.p)); S.p = JSON.parse(S.redo.pop()); S.lastKey = null;
  afterLoad(false);
}
function changed() { renderAll(); scheduleAutosave(); }
function afterLoad(full = true) {
  if (S.sel && !findItem(S.sel.kind, S.sel.id)) S.sel = null;
  $("#projName").value = S.p.name || "Proyecto sin título";
  if (full) S.t = 0;
  S.t = clamp(S.t, 0, totalDur());
  changed();
}
let autosaveT = null;
function saveNow() {
  clearTimeout(autosaveT); autosaveT = null;
  if (!S.pid) return Promise.resolve();
  const pid = S.pid;
  return api.post("/api/projects/" + pid, { project: S.p, path: S.projectPath })
    .then((r) => { if (S.pid === pid && r.folder && r.folder !== S.folder) setFolder(r.folder); })
    .catch(() => {});
}
function scheduleAutosave() {
  clearTimeout(autosaveT);
  if (S.pid) autosaveT = setTimeout(saveNow, 800);
}
window.addEventListener("pagehide", () => {
  // last-chance save when the tab closes (fetch keepalive survives unload)
  if (!autosaveT || !S.pid) return;
  fetch("/api/projects/" + S.pid, { method: "POST", keepalive: true, headers: { "Content-Type": "application/json", "X-SimpleCut": "1" }, body: JSON.stringify({ project: S.p, path: S.projectPath }) }).catch(() => {});
});

// ----------------------------------------------------------------- media ---
async function importPaths(paths) {
  if (!paths.length) return [];
  const r = await api.post("/api/import", { paths });
  for (const e of r.errors) toast("No se pudo abrir " + baseName(e.path) + ": " + e.error, 5000);
  for (const m of r.media) registerMedia(m);
  return r.media;
}
function mediaStat(m) {
  return { proxy: m.proxy, progress: m.progress, error: m.error, vsrc: m.vsrc, vprogress: m.vprogress, verror: m.verror, damaged: m.damaged };
}
function registerMedia(m) {
  const { proxy, progress, error, vsrc, vprogress, verror, vjob, direct, damaged, ...info } = m;
  S.p.media[m.id] = Object.assign(S.p.media[m.id] || {}, info);
  S.mstat[m.id] = mediaStat(m);
  if (proxy === "ready") loadPeaks(m.id);
}
// Still waiting on the server: audio/thumbnail, or a fallback video proxy.
function mediaPending(id, st) {
  if (st.proxy === "error") return false;
  if (st.proxy !== "ready") return true;
  return !!M(id)?.hasVideo && !st.vsrc && !st.verror;
}
async function loadPeaks(mid) {
  const m = M(mid);
  for (const a of m.audio || []) {
    const key = mid + ":" + a.index;
    if (S.peaks[key]) continue;
    try {
      const r = await fetch(`/cache/${mid}/a${a.index}.peaks`);
      if (r.ok) S.peaks[key] = new Uint8Array(await r.arrayBuffer());
    } catch { /* ignore */ }
  }
  renderTimeline();
}
setInterval(async () => {
  for (const [id, st] of Object.entries(S.mstat)) {
    if (!mediaPending(id, st)) continue;
    try {
      const m = await api.get("/api/media/" + id);
      const was = st;
      S.mstat[id] = mediaStat(m);
      if (m.proxy === "error") { toast("Error preparando " + m.name, 6000); renderMedia(); }
      else if (m.verror) { toast("No se pudo generar la vista previa de " + m.name, 6000); renderPreview(); }
      else if (m.proxy === "ready" && (was.proxy !== "ready" || m.vsrc !== was.vsrc)) {
        if (m.damaged && !was.damaged) toast(`«${m.name}» tiene fotogramas dañados (la grabación se guardó mal). Se verá con cortes grises.`, 7000);
        loadPeaks(id); renderMedia(); renderTimeline(); renderPreview();
      } else updateMediaProgress(id);
    } catch { /* ignore */ }
  }
}, 700);

const isVertical = () => S.p.canvas.h > S.p.canvas.w;
const isLandscape = (m) => !!m && m.width > m.height;
// A landscape clip on a vertical canvas looks best whole over a blurred copy
// of itself (Shorts style); everywhere else the clip just fits.
const defaultFit = (m) => (isVertical() && isLandscape(m) ? "blur" : "contain");
function autoCanvas(m) {
  if (!m.hasVideo || S.p.main.length) return;
  // The format may be fixed (Short/Video chosen on the hub), but the frame
  // rate always follows the first clip: GD captures are 60 fps.
  if (S.p.ratioAuto) {
    const r = m.width >= m.height * 1.2 ? "16:9" : m.height >= m.width * 1.2 ? "9:16" : "1:1";
    setRatio(r, false);
  }
  const fps = [24, 25, 30, 50, 60].reduce((a, b) => (Math.abs(b - m.fps) < Math.abs(a - m.fps) ? b : a), 30);
  S.p.fps = fps;
}
function addMediaToTimeline(mid, opts = {}) {
  const m = M(mid);
  if (!m) return;
  commit();
  if (m.hasVideo && opts.lane !== "aud") {
    autoCanvas(m);
    const c = { id: uid(), mediaId: mid, in: 0, out: m.duration, fit: defaultFit(m), vFadeIn: 0, vFadeOut: 0, aFadeIn: 0, aFadeOut: 0, audio: (m.audio || []).map(() => ({ volume: 1, muted: false })) };
    const idx = opts.index ?? S.p.main.length;
    S.p.main.splice(idx, 0, c);
    S.sel = { kind: "main", id: c.id };
    S.flashId = c.id;
  } else {
    const start = opts.time ?? S.t;
    const dur = m.duration;
    const lane = opts.laneIdx ?? freeLane(S.p.audio, start, dur);
    const a = { id: uid(), mediaId: mid, stream: 0, start, in: 0, out: dur, volume: 1, muted: false, aFadeIn: 0, aFadeOut: 0, lane };
    S.p.audio.push(a);
    S.sel = { kind: "aud", id: a.id };
    S.flashId = a.id;
  }
  changed();
}
function freeLane(items, start, dur, skipId) {
  for (let lane = 0; lane < 20; lane++) {
    const clash = items.some((x) => x.id !== skipId && (x.lane || 0) === lane && start < (x.start + (x.dur ?? clipDur(x))) - 0.001 && start + dur > x.start + 0.001);
    if (!clash) return lane;
  }
  return 0;
}

// ---------------------------------------------------------------- render ---
function renderAll() { renderMedia(); renderTimeline(); renderInspector(); renderPreview(); updateTransport(); }

function renderMedia() {
  const list = $("#mediaList");
  const ids = Object.keys(S.p.media);
  if (!ids.length) { list.innerHTML = ""; return; }
  list.innerHTML = ids.map((id) => {
    const m = M(id), st = S.mstat[id] || {};
    const ready = st.proxy === "ready";
    const thumb = m.hasVideo && ready ? `style="background-image:url('/cache/${id}/thumb.jpg')"` : "";
    const icon = m.hasVideo ? (ready ? "" : ic("loader", "spin")) : ic("music");
    const tracks = (m.audio || []).length;
    return `<div class="mcard" draggable="true" data-mid="${id}" title="${esc(m.path)}">
      <div class="thumb" ${thumb}>${st.proxy === "error" ? ic("triangle-alert") : icon}</div>
      <span class="dur">${fmt(m.duration, false)}</span>
      <button class="add" data-add="${id}" title="Agregar al timeline" aria-label="Agregar al timeline">${ic("plus")}</button>
      <div class="meta"><div class="name">${esc(m.name)}</div>
      <div class="sub">${m.hasVideo ? `${m.width}×${m.height}` : "Audio"}${tracks > 1 ? `<span class="badge">${tracks} pistas</span>` : ""}</div></div>
      ${ready ? "" : `<div class="prog" style="width:${Math.round((st.progress || 0) * 100)}%"></div>`}
    </div>`;
  }).join("");
  const fresh = ids.filter((id) => !S.seenMedia.has(id));
  fresh.forEach((id) => S.seenMedia.add(id));
  if (G && fresh.length) {
    G.from(fresh.map((id) => $(`.mcard[data-mid="${id}"]`, list)).filter(Boolean),
      { autoAlpha: 0, y: 12, scale: 0.94, duration: 0.45, ease: "back.out(1.6)", stagger: 0.05, clearProps: "transform,opacity,visibility" });
  }
}
function updateMediaProgress(id) {
  const el = $(`.mcard[data-mid="${id}"] .prog`);
  if (el) el.style.width = Math.round((S.mstat[id].progress || 0) * 100) + "%";
  if (mainAt(S.t)?.c.mediaId === id) renderPreview();
}

// ----- timeline
function zoomToPps(v) { return 2 * Math.pow(1.07, v); }
function lanesDef() {
  const textLanes = S.p.texts.length ? Math.max(...S.p.texts.map((t) => t.lane || 0)) + 1 : 1;
  const embCount = Math.max(0, ...S.p.main.map((c) => (M(c.mediaId)?.audio || []).length));
  const audLanes = (S.p.audio.length ? Math.max(...S.p.audio.map((a) => a.lane || 0)) + 1 : 0) + 1;
  const L = [];
  for (let i = textLanes - 1; i >= 0; i--) L.push({ kind: "text", idx: i, h: LANE_H.text, icon: "type", label: "Texto" + (textLanes > 1 ? " " + (i + 1) : "") });
  L.push({ kind: "main", h: LANE_H.main, icon: "film", label: "Video" });
  for (let s = 0; s < embCount; s++) {
    const src = S.p.main.map((c) => M(c.mediaId)).find((m) => m && m.audio && m.audio[s]);
    L.push({ kind: "emb", idx: s, h: LANE_H.emb, icon: "volume-2", label: src ? src.audio[s].title : "Audio " + (s + 1) });
  }
  for (let i = 0; i < audLanes; i++) L.push({ kind: "aud", idx: i, h: LANE_H.aud, icon: "music", label: "Audio extra" + (audLanes > 1 ? " " + (i + 1) : "") });
  return L;
}
const waveCache = new Map();
function drawWave(canvas, mid, stream, tin, tout, vol) {
  const key = mid + ":" + stream;
  const peaks = S.peaks[key];
  const w = Math.max(1, Math.min(4000, Math.round(canvas.clientWidth || canvas.width)));
  const h = canvas.clientHeight || 30;
  canvas.width = w; canvas.height = h;
  if (!peaks) return;
  const ck = [key, tin.toFixed(2), tout.toFixed(2), w, h, vol.toFixed(2)].join("|");
  const ctx = canvas.getContext("2d");
  const cached = waveCache.get(ck);
  if (cached) { ctx.drawImage(cached, 0, 0); return; }
  ctx.fillStyle = "rgba(255,255,255,.55)";
  const pps = 50, dur = tout - tin, mid2 = h / 2;
  const g = clamp(vol, 0, 2) / 1.2;
  for (let x = 0; x < w; x++) {
    const a = Math.floor((tin + (x / w) * dur) * pps), b = Math.max(a + 1, Math.floor((tin + ((x + 1) / w) * dur) * pps));
    let pk = 0;
    for (let i = a; i < b && i < peaks.length; i++) if (peaks[i] > pk) pk = peaks[i];
    const amp = Math.min(1, (pk / 255) * g) * (h / 2 - 2);
    if (amp > 0.5) ctx.fillRect(x, mid2 - amp, 1, amp * 2);
  }
  if (waveCache.size > 300) waveCache.clear();
  const off = document.createElement("canvas"); off.width = w; off.height = h;
  off.getContext("2d").drawImage(canvas, 0, 0);
  waveCache.set(ck, off);
}
let tlRaf = 0;
function renderTimeline() {
  if (tlRaf) return;
  tlRaf = requestAnimationFrame(() => { tlRaf = 0; renderTimelineNow(); });
}
function renderTimelineNow() {
  const L = lanesDef();
  const pps = S.pps;
  const scroll = $("#tlScroll");
  const total = totalDur();
  const width = Math.max(scroll.clientWidth, (total + 30) * pps);
  $("#tlContent").style.width = width + "px";

  $("#tlHeads").innerHTML = L.map((l) => `<div class="lane-head" style="--h:${l.h}px">${ic(l.icon)}<span class="t">${esc(l.label)}</span></div>`).join("");

  // ruler
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const major = steps.find((s) => s * pps >= 80) || 600;
  const minor = steps.slice().reverse().find((s) => s < major && s * pps >= 12 && (major / s) % 1 === 0);
  let r = "";
  for (let t = 0; t * pps < width; t += major) r += `<div class="tick" style="left:${t * pps}px">${fmt(t, major < 1)}</div>`;
  if (minor) for (let t = 0; t * pps < width; t += minor) if (Math.abs(t / major - Math.round(t / major)) > 1e-6) r += `<div class="tick minor" style="left:${t * pps}px"></div>`;
  $("#ruler").innerHTML = r;

  const isSel = (k, id) => S.sel && S.sel.kind === k && S.sel.id === id;
  const ML = mainLayout();
  let html = "";
  const waves = [];
  for (const l of L) {
    html += `<div class="lane ${l.kind === "main" ? "main" : ""}" style="--h:${l.h}px" data-lane="${l.kind}" data-idx="${l.idx ?? 0}">`;
    if (l.kind === "main") {
      for (const { c, start } of ML) {
        const m = M(c.mediaId) || {};
        const w = clipDur(c) * pps;
        const bg = S.mstat[c.mediaId]?.proxy === "ready" ? `background-image:url('/cache/${c.mediaId}/thumb.jpg')` : "";
        html += `<div class="clip v ${isSel("main", c.id) ? "sel" : ""}" data-kind="main" data-id="${c.id}" style="left:${start * pps}px;width:${w}px;${bg}">
          <span class="lbl">${esc(m.name || "?")} · ${fmt(clipDur(c), false)}</span>
          ${c.vFadeIn > 0 ? `<div class="fade in" style="width:${Math.min(w, c.vFadeIn * pps)}px"></div>` : ""}
          ${c.vFadeOut > 0 ? `<div class="fade out" style="width:${Math.min(w, c.vFadeOut * pps)}px"></div>` : ""}
          <div class="h l"></div><div class="h r"></div></div>`;
      }
      if (!ML.length) html += `<div class="tl-empty">Arrastra aquí un video, o haz doble clic en un medio.</div>`;
    } else if (l.kind === "emb") {
      for (const { c, start } of ML) {
        const m = M(c.mediaId);
        if (!m || !m.audio || !m.audio[l.idx]) continue;
        const cfg = (c.audio || [])[l.idx] || { volume: 1 };
        const muted = cfg.muted || cfg.volume <= 0.001;
        const wid = uid();
        waves.push([wid, c.mediaId, l.idx, c.in, c.out, muted ? 0 : cfg.volume]);
        const selS = isSel("main", c.id) ? "sel" : "";
        html += `<div class="clip a ${muted ? "muted" : ""} ${selS}" data-kind="main" data-id="${c.id}" data-stream="${l.idx}" style="left:${start * pps}px;width:${clipDur(c) * pps}px">
          <canvas id="w${wid}"></canvas><span class="lbl">${cfg.muted ? ic("volume-x") + "Silenciada" : Math.round(cfg.volume * 100) + "%"}</span>
          ${c.aFadeIn > 0 ? `<div class="fade in" style="width:${c.aFadeIn * pps}px"></div>` : ""}
          ${c.aFadeOut > 0 ? `<div class="fade out" style="width:${c.aFadeOut * pps}px"></div>` : ""}</div>`;
      }
    } else if (l.kind === "aud") {
      for (const a of S.p.audio.filter((a) => (a.lane || 0) === l.idx)) {
        const m = M(a.mediaId) || {};
        const wid = uid();
        waves.push([wid, a.mediaId, a.stream || 0, a.in, a.out, a.muted ? 0 : a.volume]);
        html += `<div class="clip m ${a.muted ? "muted" : ""} ${isSel("aud", a.id) ? "sel" : ""}" data-kind="aud" data-id="${a.id}" style="left:${a.start * pps}px;width:${clipDur(a) * pps}px">
          <canvas id="w${wid}"></canvas><span class="lbl">${ic("music")}${esc(m.name || "?")} · ${Math.round(a.volume * 100)}%</span>
          ${a.aFadeIn > 0 ? `<div class="fade in" style="width:${a.aFadeIn * pps}px"></div>` : ""}
          ${a.aFadeOut > 0 ? `<div class="fade out" style="width:${a.aFadeOut * pps}px"></div>` : ""}
          <div class="h l"></div><div class="h r"></div></div>`;
      }
    } else if (l.kind === "text") {
      for (const t of S.p.texts.filter((t) => (t.lane || 0) === l.idx)) {
        html += `<div class="clip t ${isSel("text", t.id) ? "sel" : ""}" data-kind="text" data-id="${t.id}" style="left:${t.start * pps}px;width:${t.dur * pps}px">
          <span class="lbl">${ic("type")}${esc(t.text.split("\n")[0] || "Texto")}</span><div class="h l"></div><div class="h r"></div></div>`;
      }
    }
    html += `</div>`;
  }
  $("#lanes").innerHTML = html;
  $("#playhead").style.height = 26 + L.reduce((a, l) => a + l.h, 0) + "px";
  for (const [wid, mid, s, tin, tout, vol] of waves) {
    const cv = document.getElementById("w" + wid);
    if (cv) drawWave(cv, mid, s, tin, tout, vol);
  }
  updatePlayhead();
  if (S.flashId && G) {
    const els = $$(`#lanes .clip[data-id="${S.flashId}"]`);
    if (els.length) G.from(els, { scaleX: 0.4, autoAlpha: 0, transformOrigin: "left center", duration: 0.45, ease: "expo.out", stagger: 0.04, clearProps: "transform,opacity,visibility" });
  }
  S.flashId = null;
  $("#btnUndo").disabled = !S.undo.length;
  $("#btnRedo").disabled = !S.redo.length;
  $("#btnDelete").disabled = !S.sel;
}
function updatePlayhead() {
  $("#playhead").style.left = S.t * S.pps + "px";
}
function updateTransport() {
  $("#tcCur").textContent = fmt(S.t);
  $("#tcTotal").textContent = fmt(totalDur());
  const pb = $("#btnPlay"), want = S.playing ? "pause" : "play";
  if (pb.dataset.ic !== want) { pb.dataset.ic = want; pb.innerHTML = ic(want); pb.setAttribute("aria-label", S.playing ? "Pausar" : "Reproducir"); }
  $$("#ratioSel button").forEach((b) => b.classList.toggle("active", b.dataset.ratio === S.p.ratio));
}

// ----------------------------------------------------------------- preview --
const vA = $("#vA"), vB = $("#vB"), vBlur = $("#vBlur");
let activeV = vA;
function stageLayout() {
  const wrap = $("#stageWrap");
  const W = wrap.clientWidth - 28, H = wrap.clientHeight - 28;
  const ar = S.p.canvas.w / S.p.canvas.h;
  let w = W, h = W / ar;
  if (h > H) { h = H; w = H * ar; }
  const st = $("#stage");
  st.style.width = Math.max(10, w) + "px";
  st.style.height = Math.max(10, h) + "px";
  renderTexts();
}
new ResizeObserver(() => { stageLayout(); renderTimeline(); }).observe($("#stageWrap"));

// Video plays straight from the original file when the browser can decode it
// (vsrc "source"), otherwise from the VP8 proxy. Audio always comes from the
// per-track files, so the <video> elements stay muted.
function proxyReady(mid) { const st = S.mstat[mid]; return st?.proxy === "ready" && !!st.vsrc && M(mid)?.hasVideo; }
function videoUrl(mid) { return S.mstat[mid]?.vsrc === "source" ? `/src/${mid}` : `/cache/${mid}/proxy.webm`; }
function loadVideo(el, mid) {
  const url = videoUrl(mid);
  if (el.__mid === mid && el.__url === url) return;
  el.__mid = mid; el.__url = url; el.__seeking = false; el.__pending = null;
  el.muted = true;
  el.src = url;
  el.load();
}
// The browser couldn't decode the original (e.g. unusual profile): ask the
// server for a proxy and drop the source from every element using it.
async function sourceFailed(el) {
  const mid = el.__mid;
  if (!mid || S.mstat[mid]?.vsrc !== "source") return;
  for (const v of [vA, vB, vBlur]) if (v.__mid === mid) { v.__mid = null; v.__url = null; v.removeAttribute("src"); v.load(); }
  S.mstat[mid] = { ...S.mstat[mid], vsrc: null };
  renderPreview();
  try { S.mstat[mid] = mediaStat(await api.post(`/api/media/${mid}/proxy`, {})); } catch { /* polling retries */ }
  renderPreview();
}
function videoFor(mid) {
  for (const el of [vA, vB]) if (el.__mid === mid) return el;
  const el = activeV === vA ? vB : vA;
  loadVideo(el, mid);
  return el;
}
function seekVideo(el, t) {
  if (el.readyState < 1) { el.__pending = t; return; }
  if (el.__seeking) { el.__pending = t; return; }
  if (Math.abs(el.currentTime - t) < 0.015) return;
  el.__seeking = true;
  el.currentTime = t;
}
for (const el of [vA, vB, vBlur]) {
  el.addEventListener("seeked", () => {
    el.__seeking = false;
    if (el.__pending != null) { const p = el.__pending; el.__pending = null; seekVideo(el, p); }
  });
  el.addEventListener("error", () => { if (el.__url?.startsWith("/src/")) sourceFailed(el); });
  el.addEventListener("loadedmetadata", () => {
    if (el.__url?.startsWith("/src/") && !el.videoWidth) return sourceFailed(el);
    if (el.__pending != null) { const p = el.__pending; el.__pending = null; seekVideo(el, p); }
    else renderPreview();
  });
}
// Keep a playing media element locked to the timeline clock. Small drift is
// absorbed by nudging playbackRate (inaudible/invisible); hard seeks, which
// stall the element for a moment, only happen for large jumps.
function nudge(el, target) {
  const d = el.currentTime - target;
  if (Math.abs(d) > 0.5) { el.currentTime = target; setRate(el, 1); return; }
  // hysteresis: start correcting above 40 ms, settle back to 1.0 below 10 ms,
  // so timer jitter doesn't make the rate (and the pitch) wobble
  const ad = Math.abs(d);
  if (ad < 0.01) return setRate(el, 1);
  if (el.playbackRate === 1 && ad < 0.04) return;
  setRate(el, d > 0 ? 0.97 : 1.03);
}
function setRate(el, r) { if (el.playbackRate !== r) el.playbackRate = r; }
function startEl(el, target) {
  if (Math.abs(el.currentTime - target) > 0.04) { try { el.currentTime = target; } catch { /* not ready */ } }
  setRate(el, 1);
  el.play().catch(() => {});
}
function syncVideo(el, local, playing, cid) {
  if (playing) {
    // entering another clip of the same file (e.g. after a cut): jump now
    const jump = cid && el.__cid !== cid;
    el.__cid = cid;
    if (el.paused) startEl(el, local);
    else if (jump && Math.abs(el.currentTime - local) > 0.04) el.currentTime = local;
    else nudge(el, local);
  } else {
    if (!el.paused) el.pause();
    seekVideo(el, local);
  }
}
// Zoom / position of a clip inside the canvas. Same maths as
// export._framed_chain: picture = fitted size x zoom, centred, then moved
// by panX/panY canvas widths/heights (-1..1, 0 = centred). Free like
// CapCut: the picture can leave the canvas; whatever is outside is cropped.
function frameTransform(c, m) {
  if (!m?.width || ((c.zoom || 1) === 1 && !c.panX && !c.panY)) return "";
  // translate() percentages are of the element, which is the whole stage
  return `translate(${((c.panX || 0) * 100).toFixed(3)}%, ${((c.panY || 0) * 100).toFixed(3)}%) scale(${c.zoom || 1})`;
}
function renderPreview() {
  const t = S.t;
  const cur = mainAt(t);
  const msg = $("#stageMsg");
  msg.textContent = "";
  let shown = null, blurOn = false;
  if (cur) {
    const c = cur.c, mid = c.mediaId;
    const local = c.in + (t - cur.start);
    if (proxyReady(mid)) {
      shown = videoFor(mid);
      activeV = shown;
      syncVideo(shown, local, S.playing, c.id);
      shown.classList.toggle("cover", c.fit === "cover");
      const tf = frameTransform(c, M(mid));
      if (shown.__tf !== tf) { shown.__tf = tf; shown.style.transform = tf; }
      const f = fadeFactor(t - cur.start, clipDur(c), c.vFadeIn, c.vFadeOut);
      shown.style.opacity = f;
      if (c.fit === "blur") {
        blurOn = true;
        loadVideo(vBlur, mid);
        vBlur.style.opacity = f;
        syncVideo(vBlur, local, S.playing, c.id);
      }
      // Preload the next clip's media into the other element.
      const nxt = S.p.main[cur.i + 1];
      if (nxt && nxt.mediaId !== mid && proxyReady(nxt.mediaId) && cur.end - t < 3) {
        const other = shown === vA ? vB : vA;
        if (other.__mid !== nxt.mediaId) { loadVideo(other, nxt.mediaId); }
        if (!S.playing || other.paused) seekVideo(other, nxt.in);
      }
    } else {
      const st = S.mstat[mid] || {};
      msg.textContent = st.proxy === "error" || st.verror ? "No se pudo generar la vista previa de este clip." :
        st.proxy !== "ready" ? "Preparando…" :
        `Preparando vista previa… ${Math.round((st.vprogress || 0) * 100)}%`;
    }
  } else if (!S.p.main.length) {
    msg.innerHTML = "Importa un video desde <b>Medios</b> para empezar";
  }
  for (const el of [vA, vB]) {
    el.classList.toggle("on", el === shown);
    if (el !== shown && !el.paused) el.pause();
  }
  vBlur.classList.toggle("on", blurOn);
  if (!blurOn && !vBlur.paused) vBlur.pause();
  renderTexts();
  syncAudio(t);
}

// ----- text overlays
const textEls = new Map();
function renderTexts() {
  const layer = $("#textLayer");
  const H = $("#stage").clientHeight;
  const live = new Set();
  for (const tx of S.p.texts) {
    const on = S.t >= tx.start && S.t < tx.start + tx.dur;
    if (!on && !(S.sel?.kind === "text" && S.sel.id === tx.id && !S.playing && S.t >= tx.start - 0.001 && S.t <= tx.start + tx.dur)) continue;
    live.add(tx.id);
    let el = textEls.get(tx.id);
    if (!el) {
      el = document.createElement("div");
      el.className = "tov";
      el.dataset.id = tx.id;
      layer.appendChild(el);
      textEls.set(tx.id, el);
    }
    const fs = tx.size * H;
    const op = String(fadeFactor(S.t - tx.start, tx.dur, tx.fadeIn, tx.fadeOut) || (S.playing ? 0 : 1));
    if (el.style.opacity !== op) el.style.opacity = op;
    el.classList.toggle("sel", S.sel?.kind === "text" && S.sel.id === tx.id);
    const sig = [tx.text, tx.x, tx.y, tx.font, fs, tx.color, tx.outline, tx.outlineColor, tx.box, tx.boxColor].join("|");
    if (el.__sig === sig) continue;
    el.__sig = sig;
    el.textContent = tx.text;
    el.style.left = tx.x * 100 + "%";
    el.style.top = tx.y * 100 + "%";
    el.style.fontFamily = `"scf-${tx.font}", sans-serif`;
    el.style.fontSize = fs + "px";
    el.style.color = tx.color;
    el.style.webkitTextStroke = tx.outline ? `${fs * 0.14}px ${tx.outlineColor || "#000"}` : "0";
    el.style.background = tx.box ? hexA(tx.boxColor || "#000000", 0.6) : "transparent";
    el.style.padding = tx.box ? `${fs * 0.3}px` : "0";
  }
  for (const [id, el] of textEls) if (!live.has(id)) { el.remove(); textEls.delete(id); }
}
function hexA(hex, a) {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
// drag text on the preview to move it
function clipUnderPlayhead() {
  const r = mainAt(S.t);
  const m = r && M(r.c.mediaId);
  return r && m?.hasVideo ? { c: r.c, m } : null;
}
$("#stage").addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest(".tov")) return;
  const hit = clipUnderPlayhead();
  if (!hit) return;
  const { c, m } = hit;
  if (S.playing) pause();
  S.sel = { kind: "main", id: c.id };
  renderInspector(); renderTimeline();
  const rect = $("#stage").getBoundingClientRect();
  const x0 = e.clientX, y0 = e.clientY, p0x = c.panX || 0, p0y = c.panY || 0;
  let moved = false;
  $("#stage").setPointerCapture(e.pointerId);
  const move = (ev) => {
    const dx = ev.clientX - x0, dy = ev.clientY - y0;
    if (!moved && Math.hypot(dx, dy) < 3) return;
    if (!moved) { commit(); moved = true; }
    // the picture follows the pointer 1:1 (pan is in canvas sizes)
    c.panX = clamp(p0x + dx / rect.width, -1, 1);
    c.panY = clamp(p0y + dy / rect.height, -1, 1);
    renderPreview();
  };
  const up = () => {
    $("#stage").removeEventListener("pointermove", move);
    $("#stage").removeEventListener("pointerup", up);
    $("#stage").removeEventListener("pointercancel", up);
    if (moved) { renderInspector(); scheduleAutosave(); }
  };
  $("#stage").addEventListener("pointermove", move);
  $("#stage").addEventListener("pointerup", up);
  $("#stage").addEventListener("pointercancel", up);
});
$("#stage").addEventListener("wheel", (e) => {
  const hit = clipUnderPlayhead();
  if (!hit) return;
  e.preventDefault();
  const { c } = hit;
  commit("zoom:" + c.id);
  // proportional to the wheel travel, so a fast spin zooms further
  const dy = e.deltaY * (e.deltaMode === 1 ? 33 : 1);
  c.zoom = clamp(Math.round((c.zoom || 1) * Math.exp(-dy * 0.0015) * 100) / 100, 1, 3);
  S.sel = { kind: "main", id: c.id };
  renderPreview(); renderInspector(); renderTimeline(); scheduleAutosave();
}, { passive: false });
$("#textLayer").addEventListener("pointerdown", (e) => {
  const el = e.target.closest(".tov");
  if (!el) return;
  const tx = findItem("text", el.dataset.id);
  if (!tx) return;
  e.preventDefault();
  S.sel = { kind: "text", id: tx.id };
  renderInspector(); renderTimeline();
  const st = $("#stage").getBoundingClientRect();
  const ox = tx.x, oy = tx.y, sx = e.clientX, sy = e.clientY;
  let moved = false;
  const move = (ev) => {
    if (!moved) { commit(); moved = true; }
    tx.x = clamp(ox + (ev.clientX - sx) / st.width, 0, 1);
    tx.y = clamp(oy + (ev.clientY - sy) / st.height, 0, 1);
    if (Math.abs(tx.x - 0.5) < 0.015) tx.x = 0.5; // snap to center
    renderTexts();
  };
  const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); if (moved) { changed(); } };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
});

// ----- audio engine (one <audio> per track so tracks can be mixed; all of
// them routed through Web Audio for >100% gain and a single, known latency)
let actx = null;
const asrc = new Map(); // key -> {el, gain, g}
function ensureCtx() {
  if (!actx) {
    try { actx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" }); } catch { actx = null; }
  }
  if (actx && actx.state === "suspended") actx.resume().catch(() => {});
  return actx;
}
// Browsers only allow starting audio after a user gesture: create the
// context on the first one so it's already running when Play is pressed.
for (const ev of ["pointerdown", "keydown"]) window.addEventListener(ev, ensureCtx, { capture: true, passive: true });
// Seconds between an element producing a sample and it reaching the speakers.
function audioLatency() {
  if (!actx || actx.state !== "running") return 0;
  return clamp((actx.baseLatency || 0) + (actx.outputLatency || 0), 0, 0.4);
}
function getSrc(key, url) {
  let s = asrc.get(key);
  if (!s) {
    const el = new Audio();
    el.preload = "auto";
    el.src = url;
    s = { el, gain: null, g: -1 };
    asrc.set(key, s);
  }
  if (!s.gain && actx) {
    try {
      const node = actx.createMediaElementSource(s.el);
      s.gain = actx.createGain();
      node.connect(s.gain).connect(actx.destination);
      s.g = -1;
    } catch { /* keep element volume */ }
  }
  return s;
}
function setGain(s, g) {
  if (Math.abs(s.g - g) < 0.002) return; // avoid piling up automation events
  s.g = g;
  if (s.gain) {
    if (actx.state === "running") s.gain.gain.setTargetAtTime(g, actx.currentTime, 0.015);
    else s.gain.gain.value = g;
  } else s.el.volume = clamp(g, 0, 1);
}
// Audio tracks that should sound at timeline time t (plus clips starting
// soon, flagged `soon`, so they're buffered and seeked before they're due).
function audioWanted(t, lookahead = 0) {
  const want = [];
  const L = mainLayout();
  for (const r of L) {
    if (!(t < r.end && t + lookahead >= r.start)) continue;
    const c = r.c, m = M(c.mediaId);
    if (!m || S.mstat[c.mediaId]?.proxy !== "ready") continue;
    const soon = t < r.start;
    const lt = soon ? r.start : t;
    const local = c.in + (lt - r.start);
    const f = fadeFactor(lt - r.start, clipDur(c), c.aFadeIn, c.aFadeOut);
    (m.audio || []).forEach((a, s) => {
      const cfg = (c.audio || [])[s] || { volume: 1 };
      // keyed per media+track: consecutive pieces of a split clip reuse it
      want.push({ key: `m:${c.mediaId}:${s}`, cid: c.id, url: `/cache/${c.mediaId}/a${a.index}.webm`, local, soon, g: cfg.muted ? 0 : cfg.volume * f });
    });
  }
  for (const a of S.p.audio) {
    const end = a.start + clipDur(a);
    if (!(t < end && t + lookahead >= a.start) || S.mstat[a.mediaId]?.proxy !== "ready") continue;
    const soon = t < a.start;
    const lt = soon ? a.start : t;
    const f = fadeFactor(lt - a.start, clipDur(a), a.aFadeIn, a.aFadeOut);
    want.push({ key: `a:${a.id}`, cid: a.id, url: `/cache/${a.mediaId}/a${a.stream || 0}.webm`, local: a.in + (lt - a.start), soon, g: a.muted ? 0 : a.volume * f });
  }
  // a playing entry wins over a "soon" one with the same key
  const by = new Map();
  for (const w of want) if (!by.has(w.key) || by.get(w.key).soon) by.set(w.key, w);
  return [...by.values()];
}
function syncAudio(t) {
  const lat = audioLatency();
  const keys = new Set();
  for (const w of audioWanted(t, S.playing ? 2.5 : 0)) {
    const s = getSrc(w.key, w.url);
    keys.add(w.key);
    if (w.soon || !S.playing) {
      // not sounding yet: park it at its start point so it starts instantly
      if (!s.el.paused && !w.soon) s.el.pause();
      if (s.el.paused) park(s.el, w.local + lat);
      continue;
    }
    setGain(s, w.g);
    // audio is pushed ahead by the output latency so it's heard in sync
    const target = w.local + lat;
    const jump = s.cid !== w.cid;
    s.cid = w.cid;
    if (s.el.paused) startEl(s.el, target);
    else if (jump && Math.abs(s.el.currentTime - target) > 0.04) s.el.currentTime = target;
    else nudge(s.el, target);
  }
  for (const [k, s] of asrc) if (!keys.has(k) && !s.el.paused) s.el.pause();
}
// Seek a paused element to `t`, deferring until its metadata is loaded.
function park(el, t) {
  el.__park = t;
  if (el.readyState < 1) {
    if (!el.__parkHook) { el.__parkHook = true; el.addEventListener("loadedmetadata", () => { if (el.paused && el.__park != null) park(el, el.__park); }); }
    return;
  }
  if (Math.abs(el.currentTime - t) > 0.04) { try { el.currentTime = t; } catch { /* */ } }
}
function stopAudio() { for (const s of asrc.values()) { if (!s.el.paused) s.el.pause(); setRate(s.el, 1); } }
function dropAudio() {
  for (const s of asrc.values()) {
    s.el.pause(); s.el.removeAttribute("src"); s.el.load();
    try { s.gain?.disconnect(); } catch { /* */ }
  }
  asrc.clear();
}
// Resolve once el can play from its current position (or after `ms`).
function whenReady(el, ms) {
  if (el.readyState >= 3 && !el.seeking) return Promise.resolve();
  return new Promise((res) => {
    const done = () => { clearTimeout(to); el.removeEventListener("canplay", ok); el.removeEventListener("seeked", ok); res(); };
    const ok = () => { if (el.readyState >= 3 && !el.seeking) done(); };
    const to = setTimeout(done, ms);
    el.addEventListener("canplay", ok); el.addEventListener("seeked", ok);
  });
}

// ----- transport
let playToken = 0;
async function play() {
  if (S.playing || S.prerolling) return pause();
  ensureCtx();
  if (actx && actx.state !== "running") await actx.resume().catch(() => {});
  if (S.t >= totalDur() - 0.01) S.t = 0;
  // Pre-roll: seek every element that must sound/show at S.t and wait until
  // they can actually play, so nothing starts late relative to the clock.
  const token = ++playToken;
  S.prerolling = true;
  updateTransport();
  renderPreview(); // parks audio + seeks video at S.t (deferred until metadata)
  const els = audioWanted(S.t).map((w) => asrc.get(w.key)?.el).filter(Boolean);
  const cur = mainAt(S.t);
  if (cur && proxyReady(cur.c.mediaId)) els.push(videoFor(cur.c.mediaId));
  if (cur?.c.fit === "blur") els.push(vBlur);
  const t0 = performance.now();
  await Promise.all(els.map((el) => whenReady(el, 1500)));
  // a seek requested on metadata may have started after the first check
  await Promise.all(els.map((el) => whenReady(el, Math.max(200, 1500 - (performance.now() - t0)))));
  if (token !== playToken) return; // paused or seeked meanwhile
  S.prerolling = false;
  S.playing = true;
  S.clock = { t0: S.t, p0: performance.now() };
  updateTransport();
  renderPreview(); // starts every element at the same instant
  requestAnimationFrame(tick);
}
function pause() {
  playToken++;
  S.prerolling = false;
  S.playing = false;
  stopAudio();
  for (const el of [vA, vB, vBlur]) { el.pause(); setRate(el, 1); }
  updateTransport();
  renderPreview();
}
function tick(now) {
  if (!S.playing) return;
  const t = S.clock.t0 + (now - S.clock.p0) / 1000;
  const total = totalDur();
  if (t >= total) { S.t = total; pause(); updatePlayhead(); return; }
  S.t = t;
  layoutCache = mainLayout();
  try { renderPreview(); } finally { layoutCache = null; }
  updatePlayhead();
  $("#tcCur").textContent = fmt(S.t);
  // keep the playhead in view
  const sc = $("#tlScroll"), x = S.t * S.pps;
  if (x > sc.scrollLeft + sc.clientWidth - 40) sc.scrollLeft = x - 80;
  requestAnimationFrame(tick);
}
function seek(t) {
  if (S.prerolling) pause();
  S.t = clamp(t, 0, Math.max(totalDur(), 0));
  if (S.playing) S.clock = { t0: S.t, p0: performance.now() };
  updatePlayhead();
  $("#tcCur").textContent = fmt(S.t);
  renderPreview();
}

// ------------------------------------------------------------- editing -----
function splitAt(t = S.t) {
  let target = S.sel ? findItem(S.sel.kind, S.sel.id) : null;
  let kind = S.sel?.kind;
  const spans = (k, it) => {
    if (!it) return false;
    if (k === "main") { const r = mainLayout().find((r) => r.c === it); return r && t > r.start + 0.05 && t < r.end - 0.05; }
    const s = it.start, e = it.start + (k === "text" ? it.dur : clipDur(it));
    return t > s + 0.05 && t < e - 0.05;
  };
  if (!spans(kind, target)) {
    const r = mainAt(t);
    if (!r || !spans("main", r.c)) { toast("Coloca el cursor sobre un clip para dividirlo"); return; }
    target = r.c; kind = "main";
  }
  commit();
  if (kind === "main") {
    const r = mainLayout().find((r) => r.c === target);
    const local = target.in + (t - r.start);
    const b = Object.assign(clone(target), { id: uid(), in: local, vFadeIn: 0, aFadeIn: 0 });
    Object.assign(target, { out: local, vFadeOut: 0, aFadeOut: 0 });
    S.p.main.splice(r.i + 1, 0, b);
    S.sel = { kind: "main", id: b.id };
  } else if (kind === "aud") {
    const local = target.in + (t - target.start);
    const b = Object.assign(clone(target), { id: uid(), in: local, start: t, aFadeIn: 0 });
    Object.assign(target, { out: local, aFadeOut: 0 });
    S.p.audio.push(b);
    S.sel = { kind: "aud", id: b.id };
  } else {
    const b = Object.assign(clone(target), { id: uid(), start: t, dur: target.start + target.dur - t, fadeIn: 0 });
    Object.assign(target, { dur: t - target.start, fadeOut: 0 });
    S.p.texts.push(b);
    S.sel = { kind: "text", id: b.id };
  }
  changed();
}
// Q / W: cut away everything before / after the playhead in one stroke
// (CapCut's trim-left / trim-right). Acts on the selected item when the
// playhead is over it, otherwise on the main-track clip under the playhead.
function trimTo(side, t = S.t) {
  let target = S.sel ? findItem(S.sel.kind, S.sel.id) : null;
  let kind = S.sel?.kind;
  const range = (k, it) => {
    if (!it) return null;
    if (k === "main") { const r = mainLayout().find((r) => r.c === it); return r ? [r.start, r.end] : null; }
    return [it.start, it.start + (k === "text" ? it.dur : clipDur(it))];
  };
  const inside = (r) => !!r && t > r[0] + 0.02 && t < r[1] - 0.02;
  if (!inside(range(kind, target))) {
    const r = mainAt(t);
    if (!r || !inside([r.start, r.end])) { toast("Coloca el cursor sobre un clip"); return; }
    target = r.c; kind = "main";
  }
  const s0 = range(kind, target)[0];
  const off = t - s0;
  commit();
  if (kind === "text") {
    if (side === "left") Object.assign(target, { start: t, dur: target.dur - off, fadeIn: 0 });
    else Object.assign(target, { dur: off, fadeOut: 0 });
  } else if (side === "left") {
    target.in += off; target.aFadeIn = 0;
    if (kind === "main") target.vFadeIn = 0; else target.start = t;
  } else {
    target.out = target.in + off; target.aFadeOut = 0;
    if (kind === "main") target.vFadeOut = 0;
  }
  S.sel = { kind, id: target.id };
  changed();
  // The main track is magnetic: trimming a clip's start pulls it back, so the
  // playhead follows to the new cut.
  if (side === "left" && kind === "main") seek(s0);
}
function deleteSel() {
  if (!S.sel) return;
  commit();
  const k = S.sel.kind;
  const arr = k === "main" ? "main" : k === "aud" ? "audio" : "texts";
  S.p[arr] = S.p[arr].filter((x) => x.id !== S.sel.id);
  S.sel = null;
  S.t = clamp(S.t, 0, totalDur());
  changed();
}
function toggleFade(which) {
  let it = S.sel ? findItem(S.sel.kind, S.sel.id) : null, kind = S.sel?.kind;
  if (!it) { const r = mainAt(S.t); if (r) { it = r.c; kind = "main"; S.sel = { kind, id: it.id }; } }
  if (!it) { toast("Selecciona un clip"); return; }
  commit();
  const d = 0.6;
  if (kind === "main") {
    const v = which === "in" ? "vFadeIn" : "vFadeOut", a = which === "in" ? "aFadeIn" : "aFadeOut";
    const on = !(it[v] > 0 || it[a] > 0);
    it[v] = on ? Math.min(d, clipDur(it) / 2) : 0; it[a] = it[v];
  } else if (kind === "aud") {
    const a = which === "in" ? "aFadeIn" : "aFadeOut";
    it[a] = it[a] > 0 ? 0 : Math.min(1, clipDur(it) / 2);
  } else {
    const a = which === "in" ? "fadeIn" : "fadeOut";
    it[a] = it[a] > 0 ? 0 : Math.min(0.4, it.dur / 2);
  }
  changed();
  toast(which === "in" ? "Fade in aplicado (clic de nuevo para quitarlo)" : "Fade out aplicado (clic de nuevo para quitarlo)");
}
const TEXT_PRESETS = {
  title: { size: 0.09, color: "#ffffff", outline: true, box: false, y: 0.5, text: "Título" },
  subtitle: { size: 0.05, color: "#ffffff", outline: true, box: false, y: 0.82, text: "Escribe tu texto" },
  box: { size: 0.045, color: "#ffffff", outline: false, box: true, boxColor: "#000000", y: 0.8, text: "Etiqueta" },
  yellow: { size: 0.065, color: "#ffd400", outline: true, box: false, y: 0.75, text: "¡Destacado!" },
};
function addText(preset = "subtitle") {
  commit();
  const pr = TEXT_PRESETS[preset];
  const dur = 3;
  const font = (S.server?.fonts || [])[0]?.id || "sans";
  const t = { id: uid(), x: 0.5, font, outlineColor: "#000000", fadeIn: 0, fadeOut: 0, ...pr, start: S.t, dur };
  t.lane = freeLane(S.p.texts, t.start, dur);
  S.p.texts.push(t);
  S.sel = { kind: "text", id: t.id };
  changed();
  setTimeout(() => { const ta = $("#inspector textarea"); if (ta) { ta.focus(); ta.select(); } }, 30);
}
function setRatio(r, doCommit = true) {
  if (doCommit) { commit(); S.p.ratioAuto = false; }
  const wasVertical = isVertical();
  S.p.ratio = r;
  const [w, h] = RATIOS[r];
  S.p.canvas = { w, h };
  // Switching orientation re-picks the framing of landscape clips that still
  // use the default one, so 16:9 -> 9:16 gives a ready Short in one click.
  if (isVertical() !== wasVertical) {
    for (const c of S.p.main) {
      const m = M(c.mediaId);
      if (!isLandscape(m)) continue;
      if (isVertical() && c.fit === "contain") c.fit = "blur";
      else if (!isVertical() && c.fit === "blur") c.fit = "contain";
    }
  }
  stageLayout();
  if (doCommit) changed();
}

// ------------------------------------------------- timeline interactions ---
function xToTime(clientX) {
  const rect = $("#tlContent").getBoundingClientRect();
  return Math.max(0, (clientX - rect.left) / S.pps);
}
function snapPoints(excludeId) {
  const pts = [0, S.t];
  for (const r of mainLayout()) { pts.push(r.start, r.end); }
  for (const a of S.p.audio) if (a.id !== excludeId) pts.push(a.start, a.start + clipDur(a));
  for (const t of S.p.texts) if (t.id !== excludeId) pts.push(t.start, t.start + t.dur);
  return pts;
}
function snap(t, excludeId, showLine = true) {
  if (!$("#snapChk").checked) return t;
  const th = 8 / S.pps;
  let best = t, bd = th;
  for (const p of snapPoints(excludeId)) { const d = Math.abs(p - t); if (d < bd) { bd = d; best = p; } }
  if (showLine) showSnap(best !== t ? best : null);
  return best;
}
// Move an item of length `dur`, snapping either its start or its end.
function snapMove(raw, dur, id) {
  raw = Math.max(0, raw);
  const s1 = snap(raw, id, false), s2 = snap(raw + dur, id, false);
  if (s1 !== raw) { showSnap(s1); return s1; }
  if (s2 !== raw + dur) { showSnap(s2); return Math.max(0, s2 - dur); }
  showSnap(null);
  return raw;
}
function showSnap(t) {
  let el = $("#snapline");
  if (t == null) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement("div"); el.id = "snapline"; el.className = "snapline"; $("#tlContent").appendChild(el); }
  el.style.left = t * S.pps + "px";
}
function laneAt(clientY) {
  for (const el of $$("#lanes .lane")) {
    const r = el.getBoundingClientRect();
    if (clientY >= r.top && clientY < r.bottom) return { kind: el.dataset.lane, idx: +el.dataset.idx, el };
  }
  return null;
}

function startScrub(e) {
  e.preventDefault();
  if (S.playing) pause();
  seek(xToTime(e.clientX));
  const move = (ev) => seek(xToTime(ev.clientX));
  const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}
$("#ruler").addEventListener("pointerdown", startScrub);
$(".ph-knob").addEventListener("pointerdown", startScrub);

$("#lanes").addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  const clipEl = e.target.closest(".clip");
  if (!clipEl) { S.sel = null; renderInspector(); renderTimeline(); renderTexts(); startScrub(e); return; }
  e.preventDefault();
  const kind = clipEl.dataset.kind, id = clipEl.dataset.id;
  const it = findItem(kind, id);
  if (!it) return;
  S.sel = { kind, id, stream: clipEl.dataset.stream != null ? +clipEl.dataset.stream : undefined };
  renderInspector(); renderTimeline(); renderTexts();
  const handle = e.target.classList.contains("h") ? (e.target.classList.contains("l") ? "l" : "r") : null;
  const sx = e.clientX, t0 = xToTime(e.clientX);
  const orig = clone(it);
  let moved = false, insertIdx = null;
  const mark = document.createElement("div");
  mark.className = "insert-mark";
  const dur0 = kind === "text" ? it.dur : clipDur(it);
  const media = M(it.mediaId);

  const move = (ev) => {
    if (!moved && Math.abs(ev.clientX - sx) < 4 && !(kind !== "main" && Math.abs(ev.clientY - e.clientY) > 6)) return;
    if (!moved) { commit(); moved = true; }
    const dt = xToTime(ev.clientX) - t0;
    if (kind === "main") {
      const r = mainLayout().find((r) => r.c === it);
      if (handle === "l") {
        it.in = clamp(orig.in + dt, 0, orig.out - 0.1);
      } else if (handle === "r") {
        const end = snap(r.start + (orig.out - orig.in) + dt, null);
        it.out = clamp(orig.in + (end - r.start), orig.in + 0.1, media.duration);
      } else {
        // reorder: find insertion index from pointer position
        const tt = xToTime(ev.clientX);
        const L = mainLayout().filter((x) => x.c !== it);
        let idx = L.length, acc = 0;
        for (let i = 0; i < L.length; i++) { const d = clipDur(L[i].c); if (tt < acc + d / 2) { idx = i; break; } acc += d; }
        let pos = 0; for (let i = 0; i < idx; i++) pos += clipDur(L[i].c);
        insertIdx = idx;
        const lane = $('#lanes .lane[data-lane="main"]');
        if (!mark.parentNode) lane.appendChild(mark);
        mark.style.left = pos * S.pps - 1 + "px";
        clipEl.style.opacity = 0.5;
        clipEl.style.transform = `translateX(${ev.clientX - sx}px)`;
        return;
      }
    } else if (kind === "aud") {
      if (handle === "l") {
        const ns = snap(orig.start + dt, id);
        const d = clamp(ns - orig.start, -orig.in, clipDur(orig) - 0.1);
        it.in = orig.in + d; it.start = orig.start + d;
      } else if (handle === "r") {
        const ne = snap(orig.start + clipDur(orig) + dt, id);
        it.out = clamp(orig.in + (ne - orig.start), orig.in + 0.1, media.duration);
      } else {
        it.start = snapMove(orig.start + dt, dur0, id);
        const ln = laneAt(ev.clientY);
        if (ln && ln.kind === "aud") it.lane = ln.idx;
      }
    } else if (kind === "text") {
      if (handle === "l") {
        const ns = clamp(snap(orig.start + dt, id), 0, orig.start + orig.dur - 0.1);
        it.start = ns; it.dur = orig.start + orig.dur - ns;
      } else if (handle === "r") {
        const ne = snap(orig.start + orig.dur + dt, id);
        it.dur = Math.max(0.1, ne - orig.start);
      } else {
        it.start = snapMove(orig.start + dt, dur0, id);
        const ln = laneAt(ev.clientY);
        if (ln && ln.kind === "text") it.lane = ln.idx;
      }
    }
    renderTimeline(); renderPreview(); updateTransport();
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    mark.remove(); showSnap(null);
    if (kind === "main" && !handle && moved && insertIdx != null) {
      const from = S.p.main.indexOf(it);
      S.p.main.splice(from, 1);
      S.p.main.splice(insertIdx, 0, it);
    }
    if (!moved) {
      // simple click: move playhead there too (like CapCut)
      if (!handle) seek(xToTime(e.clientX));
      return;
    }
    changed();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
});

// drag & drop from the media bin
$("#mediaList").addEventListener("dragstart", (e) => {
  const card = e.target.closest(".mcard");
  if (!card) return;
  e.dataTransfer.setData("text/plain", "media:" + card.dataset.mid);
  e.dataTransfer.effectAllowed = "copy";
});
$("#mediaList").addEventListener("dblclick", (e) => {
  const card = e.target.closest(".mcard");
  if (card) addMediaToTimeline(card.dataset.mid);
});
$("#mediaList").addEventListener("click", (e) => {
  const b = e.target.closest("[data-add]");
  if (b) addMediaToTimeline(b.dataset.add);
});
const tlScroll = $("#tlScroll");
tlScroll.addEventListener("dragover", (e) => {
  e.preventDefault();
  $$("#lanes .lane.drop").forEach((l) => l.classList.remove("drop"));
  const ln = laneAt(e.clientY);
  if (ln) ln.el.classList.add("drop");
});
tlScroll.addEventListener("dragleave", () => $$("#lanes .lane.drop").forEach((l) => l.classList.remove("drop")));
tlScroll.addEventListener("drop", (e) => {
  e.preventDefault();
  $$("#lanes .lane.drop").forEach((l) => l.classList.remove("drop"));
  const data = e.dataTransfer.getData("text/plain");
  if (!data.startsWith("media:")) return;
  const mid = data.slice(6), m = M(mid);
  if (!m) return;
  const ln = laneAt(e.clientY);
  const t = xToTime(e.clientX);
  if (ln && ln.kind === "aud" || !m.hasVideo) {
    addMediaToTimeline(mid, { lane: "aud", time: snap(t, null, false), laneIdx: ln && ln.kind === "aud" ? ln.idx : undefined });
  } else {
    let idx = S.p.main.length;
    for (const r of mainLayout()) if (t < (r.start + r.end) / 2) { idx = r.i; break; }
    addMediaToTimeline(mid, { index: idx });
  }
});

// zoom
function setZoom(v, anchorT = S.t) {
  const sc = $("#tlScroll");
  const px = anchorT * S.pps - sc.scrollLeft;
  $("#zoom").value = v;
  paintRange($("#zoom"));
  S.pps = zoomToPps(+v);
  renderTimelineNow();
  sc.scrollLeft = anchorT * S.pps - px;
}
$("#zoom").addEventListener("input", (e) => setZoom(+e.target.value));
tlScroll.addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setZoom(clamp(+$("#zoom").value + (e.deltaY < 0 ? 4 : -4), 0, 100), xToTime(e.clientX));
}, { passive: false });
tlScroll.addEventListener("scroll", () => { $("#tlHeads").scrollTop = tlScroll.scrollTop; });
// The mouse wheel moves horizontal surfaces sideways, eased by GSAP so a
// burst of wheel ticks glides instead of jumping. Ctrl+wheel stays zoom and
// Shift+wheel keeps the browser default (vertical lanes on a tall timeline).
function smoothWheelX(el) {
  let target = 0;
  el.addEventListener("wheel", (e) => {
    if (e.ctrlKey || e.shiftKey) return;
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const max = el.scrollWidth - el.clientWidth;
    if (!d || max <= 0) return;
    e.preventDefault();
    if (!G || !G.isTweening(el)) target = el.scrollLeft;
    target = clamp(target + d * (e.deltaMode === 1 ? 40 : 1.2), 0, max);
    if (G && !REDUCED) G.to(el, { scrollLeft: target, duration: 0.5, ease: "power3.out", overwrite: true });
    else el.scrollLeft = target;
  }, { passive: false });
}
smoothWheelX(tlScroll);

// --------------------------------------------------------------- inspector --
function slider(label, key, val, min, max, step, fmtv, attrs = "") {
  return `<div class="field"><label>${label}</label><input type="range" data-k="${key}" min="${min}" max="${max}" step="${step}" value="${val}" ${attrs}><span class="val">${fmtv(val)}</span></div>`;
}
// Range inputs paint their filled part from --p (see app.css).
function paintRange(el) {
  const min = +el.min || 0, max = el.max === "" ? 100 : +el.max;
  el.style.setProperty("--p", ((+el.value - min) / (max - min || 1)) * 100 + "%");
}
const paintRanges = (root = document) => $$('input[type="range"]', root).forEach(paintRange);
document.addEventListener("input", (e) => { if (e.target.type === "range") paintRange(e.target); }, true);
const pct = (v) => Math.round(v * 100) + "%";
const secs = (v) => (+v).toFixed(1) + " s";
function renderInspector() {
  const el = $("#inspector");
  const it = S.sel ? findItem(S.sel.kind, S.sel.id) : null;
  if (!it) {
    el.innerHTML = `<div class="insp"><h3>Proyecto</h3>
      <div class="field"><label>Lienzo</label><span style="grid-column:2/4">${S.p.canvas.w}×${S.p.canvas.h} (${S.p.ratio})</span></div>
      <div class="field"><label>Fotogramas</label><select data-proj="fps" style="grid-column:2/4">${[24, 25, 30, 50, 60].map((f) => `<option ${S.p.fps == f ? "selected" : ""}>${f}</option>`).join("")}</select></div>
      <div class="field"><label>Duración</label><span style="grid-column:2/4">${fmt(totalDur())}</span></div></div>`;
    paintRanges(el);
    return;
  }
  const k = S.sel.kind;
  let h = `<div class="insp">`;
  if (k === "main") {
    const m = M(it.mediaId) || {};
    const d = clipDur(it);
    h += `<h3>${ic("film")}<span class="t">${esc(m.name || "Clip")}</span></h3>
      <div class="field"><label>Duración</label><span style="grid-column:2/4">${fmt(d)}</span></div>
      <div class="field"><label>Del original</label><span class="val" style="grid-column:2/4;text-align:left">${fmt(it.in)} → ${fmt(it.out)}</span></div>
      <h4>Video</h4>
      <div class="field"><label>Encuadre</label><div class="seg" data-seg="fit">
        <button data-v="contain" class="${it.fit === "contain" ? "active" : ""}" title="Todo el video visible, barras negras">Ajustar</button>
        <button data-v="cover" class="${it.fit === "cover" ? "active" : ""}" title="Llena el lienzo recortando bordes">Rellenar</button>
        <button data-v="blur" class="${it.fit === "blur" ? "active" : ""}" title="Video completo sobre fondo desenfocado">Desenfoque</button></div></div>
      ${slider("Zoom", "zoom", it.zoom || 1, 1, 3, 0.01, pct)}
      ${slider("Horizontal", "panX", it.panX || 0, -1, 1, 0.01, pct)}
      ${slider("Vertical", "panY", it.panY || 0, -1, 1, 0.01, pct)}
      ${(it.zoom || 1) !== 1 || it.panX || it.panY ? `<div class="btn-row" style="margin:-2px 0 6px"><button class="small-btn" data-act="frame-reset">${ic("crosshair")}Centrar</button></div>` : ""}
      ${slider("Fade in", "vFadeIn", it.vFadeIn || 0, 0, Math.min(5, d / 2), 0.1, secs)}
      ${slider("Fade out", "vFadeOut", it.vFadeOut || 0, 0, Math.min(5, d / 2), 0.1, secs)}
      <h4>Audio (${(m.audio || []).length} ${(m.audio || []).length === 1 ? "pista" : "pistas"})</h4>`;
    (m.audio || []).forEach((a, s) => {
      const cfg = (it.audio || [])[s] || { volume: 1, muted: false };
      h += `<div class="track-card" style="${S.sel.stream === s ? "outline:1px solid var(--accent)" : ""}">
        <div class="tc-head">${ic("volume-2")}<span class="t" title="${esc(a.title)}">${esc(a.title)}</span>
        <button class="mute ${cfg.muted ? "on" : ""}" data-mute="${s}" aria-pressed="${!!cfg.muted}">${ic(cfg.muted ? "volume-x" : "volume-2")}${cfg.muted ? "Silenciada" : "Silenciar"}</button></div>
        ${slider("Volumen", "vol:" + s, cfg.volume, 0, 2, 0.01, pct)}
        <div class="btn-row" style="margin-bottom:8px"><button class="small-btn" data-applyall="${s}" title="Usar este volumen y silencio en todos los clips">Aplicar a todos</button></div>
      </div>`;
    });
    if ((m.audio || []).length) {
      h += slider("Fade in", "aFadeIn", it.aFadeIn || 0, 0, Math.min(5, d / 2), 0.1, secs);
      h += slider("Fade out", "aFadeOut", it.aFadeOut || 0, 0, Math.min(5, d / 2), 0.1, secs);
    }
  } else if (k === "aud") {
    const m = M(it.mediaId) || {};
    const d = clipDur(it);
    h += `<h3>${ic("music")}<span class="t">${esc(m.name || "Audio")}</span></h3>
      <div class="field"><label>Duración</label><span style="grid-column:2/4">${fmt(d)}</span></div>`;
    if ((m.audio || []).length > 1) {
      h += `<div class="field"><label>Pista</label><select data-k="stream" style="grid-column:2/4">${m.audio.map((a, i) => `<option value="${i}" ${it.stream == i ? "selected" : ""}>${esc(a.title)}</option>`).join("")}</select></div>`;
    }
    h += `<div class="field"><label>Silenciar</label><span style="grid-column:2/4"><button class="mute ${it.muted ? "on" : ""}" data-amute="1" aria-pressed="${!!it.muted}">${ic(it.muted ? "volume-x" : "volume-2")}${it.muted ? "Silenciado" : "Silenciar"}</button></span></div>
      ${slider("Volumen", "volume", it.volume, 0, 2, 0.01, pct)}
      ${slider("Fade in", "aFadeIn", it.aFadeIn || 0, 0, Math.min(10, d / 2), 0.1, secs)}
      ${slider("Fade out", "aFadeOut", it.aFadeOut || 0, 0, Math.min(10, d / 2), 0.1, secs)}`;
  } else {
    const fonts = S.server?.fonts || [];
    h += `<h3>${ic("type")}Texto</h3>
      <textarea data-k="text" spellcheck="true">${esc(it.text)}</textarea>
      <div class="field" style="margin-top:10px"><label>Fuente</label><select data-k="font" style="grid-column:2/4">${fonts.map((f) => `<option value="${f.id}" ${it.font === f.id ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select></div>
      ${slider("Tamaño", "size", it.size, 0.02, 0.2, 0.005, (v) => Math.round(v * 1000) / 10 + "")}
      <div class="field"><label>Color</label><input type="color" data-k="color" value="${it.color}" style="grid-column:2/4"></div>
      <div class="field"><label>Contorno</label><label class="chk" style="grid-column:2/4"><input type="checkbox" data-k="outline" ${it.outline ? "checked" : ""}> Borde negro</label></div>
      <div class="field"><label>Fondo</label><label class="chk" style="grid-column:2/4"><input type="checkbox" data-k="box" ${it.box ? "checked" : ""}> Caja detrás del texto</label></div>
      <h4>Posición</h4>
      ${slider("Horizontal", "x", it.x, 0, 1, 0.005, pct)}
      ${slider("Vertical", "y", it.y, 0, 1, 0.005, pct)}
      <h4>Tiempo</h4>
      <div class="field"><label>Duración</label><input type="number" data-k="dur" min="0.1" step="0.1" value="${it.dur.toFixed(1)}" style="grid-column:2/4"></div>
      ${slider("Fade in", "fadeIn", it.fadeIn || 0, 0, Math.min(3, it.dur / 2), 0.1, secs)}
      ${slider("Fade out", "fadeOut", it.fadeOut || 0, 0, Math.min(3, it.dur / 2), 0.1, secs)}`;
  }
  h += `<h4>Acciones</h4><div class="btn-row"><button class="small-btn" data-act="split">${ic("scissors")}Dividir</button><button class="small-btn" data-act="delete">${ic("trash-2")}Eliminar</button></div></div>`;
  el.innerHTML = h;
  paintRanges(el);
}
$("#inspector").addEventListener("input", (e) => {
  const t = e.target;
  if (t.dataset.proj === "fps") return;
  const k = t.dataset.k;
  if (!k || !S.sel) return;
  const it = findItem(S.sel.kind, S.sel.id);
  if (!it) return;
  commit("insp:" + S.sel.id + ":" + k);
  let v = t.type === "checkbox" ? t.checked : t.type === "range" || t.type === "number" ? +t.value : t.value;
  if (k.startsWith("vol:")) {
    const s = +k.slice(4);
    it.audio = it.audio || [];
    it.audio[s] = Object.assign({ volume: 1, muted: false }, it.audio[s], { volume: v });
  } else if (k === "stream") {
    it.stream = +v;
  } else if (k === "dur") {
    if (!(v > 0.05)) return;
    it.dur = v;
  } else {
    it[k] = v;
  }
  const valEl = t.parentElement.querySelector(".val");
  if (valEl) valEl.textContent = k.startsWith("vol:") || ["volume", "x", "y", "zoom", "panX", "panY"].includes(k) ? pct(v) : k === "size" ? Math.round(v * 1000) / 10 + "" : secs(v);
  renderTimeline(); renderPreview(); updateTransport(); scheduleAutosave();
});
$("#inspector").addEventListener("change", (e) => {
  if (e.target.dataset.proj === "fps") { commit(); S.p.fps = +e.target.value; changed(); return; }
  if (["checkbox", "select-one", "color"].includes(e.target.type)) renderInspector();
});
$("#inspector").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || !S.sel) return;
  const it = findItem(S.sel.kind, S.sel.id);
  if (!it) return;
  if (b.dataset.act === "split") return splitAt();
  if (b.dataset.act === "delete") return deleteSel();
  if (b.dataset.act === "frame-reset") { commit(); it.zoom = 1; it.panX = 0; it.panY = 0; return changed(); }
  if (b.parentElement.dataset.seg === "fit") { commit(); it.fit = b.dataset.v; return changed(); }
  if (b.dataset.mute != null) {
    commit(); const s = +b.dataset.mute;
    it.audio = it.audio || [];
    it.audio[s] = Object.assign({ volume: 1, muted: false }, it.audio[s]);
    it.audio[s].muted = !it.audio[s].muted;
    return changed();
  }
  if (b.dataset.amute) { commit(); it.muted = !it.muted; return changed(); }
  if (b.dataset.applyall != null) {
    commit(); const s = +b.dataset.applyall;
    const cfg = Object.assign({ volume: 1, muted: false }, (it.audio || [])[s]);
    for (const c of S.p.main) {
      if ((M(c.mediaId)?.audio || []).length > s) { c.audio = c.audio || []; c.audio[s] = { ...cfg }; }
    }
    toast("Aplicado a todos los clips");
    return changed();
  }
});

// ------------------------------------------------------------------ export --
function presetEstimate(id) {
  const P = S.server.presets[id];
  const [cw, ch] = [S.p.canvas.w, S.p.canvas.h];
  let long = P.long;
  const d = totalDur();
  if (P.target_mb) {
    const mb = +$("#targetMb").value || P.target_mb;
    const budget = (mb * 1048576 * 8 * 0.93) / Math.max(d, 0.1) - P.abr;
    if (budget < 700000) long = 854;
  }
  let w = cw, h = ch;
  if (long && Math.max(cw, ch) > long) { const f = long / Math.max(cw, ch); w = Math.round(cw * f / 2) * 2; h = Math.round(ch * f / 2) * 2; }
  return { w, h, fps: Math.min(S.p.fps, P.fps_max) };
}
const ENC_NAMES = { libx264: "x264 (CPU, mejor calidad)", h264_nvenc: "NVENC (GPU NVIDIA)", h264_vaapi: "VA-API (GPU Intel/AMD)", libopenh264: "OpenH264 (básico)" };
function renderExportInfo() {
  const e = presetEstimate(S.preset);
  const enc = S.server.encoders.video[0];
  $("#targetRow").classList.toggle("hidden", !S.server.presets[S.preset].target_mb);
  $("#expInfo").textContent = `${e.w}×${e.h} · ${e.fps} fps · ${fmt(totalDur(), false)} · ${ENC_NAMES[enc] || enc || "sin codificador"}`;
  const warnRatio = S.preset === "social" && !isVertical();
  $("#expRatio").classList.toggle("hidden", !warnRatio);
  $$("#presetList .preset").forEach((b) => b.classList.toggle("active", b.dataset.p === S.preset));
  const base = (S.p.name || "video").normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "video";
  const out = $("#outPath");
  const dir = S.folder ? S.folder + sep() + "exports" : S.server.videosDir;
  if (!out.dataset.touched) out.value = `${dir}${sep()}${base}-${S.preset.replace("_", "-")}.mp4`;
}
function openExport() {
  if (totalDur() < 0.1) { toast("Agrega algo al timeline primero"); return; }
  // A vertical canvas is a Short: preselect the Reels/TikTok/Shorts preset.
  if (isVertical()) S.preset = "social";
  else if (S.preset === "social") S.preset = "whatsapp";
  if (S.playing) pause();
  const P = S.server.presets;
  $("#presetList").innerHTML = Object.entries(P).map(([id, p]) =>
    `<button type="button" class="preset" data-p="${id}"><b>${esc(p.label)} ${p.tag ? `<span class="tag">${esc(p.tag)}</span>` : ""}</b><p>${esc(p.desc)}</p></button>`).join("");
  $("#expProgress").classList.add("hidden");
  $("#expErr").classList.add("hidden");
  $("#btnReveal").classList.add("hidden");
  $("#btnExpGo").disabled = !S.server.encoders.video.length;
  $("#btnExpGo").textContent = "Exportar";
  renderExportInfo();
  $("#exportDlg").showModal();
  if (G) {
    G.fromTo("#exportDlg", { autoAlpha: 0, y: 24, scale: 0.97 }, { autoAlpha: 1, y: 0, scale: 1, duration: 0.4, ease: EASE });
    G.from("#presetList .preset", { autoAlpha: 0, y: 10, duration: 0.35, ease: EASE, stagger: 0.035, delay: 0.08, clearProps: "all" });
  }
}
$("#presetList").addEventListener("click", (e) => {
  const b = e.target.closest(".preset");
  if (!b) return;
  S.preset = b.dataset.p;
  renderExportInfo();
});
$("#targetMb").addEventListener("input", renderExportInfo);
$("#btnMakeVertical").addEventListener("click", () => { setRatio("9:16"); renderExportInfo(); });
$("#outPath").addEventListener("input", (e) => { e.target.dataset.touched = "1"; });
$("#btnPickOut").addEventListener("click", async () => {
  const r = await api.post("/api/pick", { kind: "export", suggest: $("#outPath").value });
  if (r.paths[0]) { $("#outPath").value = r.paths[0]; $("#outPath").dataset.touched = "1"; }
});
$("#btnExpClose").addEventListener("click", () => {
  if (S.exportJob) api.post(`/api/export/${S.exportJob}/cancel`).catch(() => {});
  $("#exportDlg").close();
});
$("#btnReveal").addEventListener("click", () => api.post("/api/reveal", { path: $("#outPath").value }));
$("#btnExpGo").addEventListener("click", async () => {
  if (S.exportJob) { await api.post(`/api/export/${S.exportJob}/cancel`); return; }
  const out = $("#outPath").value.trim();
  if (!out) return;
  const body = { project: S.p, preset: S.preset, out, targetMb: +$("#targetMb").value || null, separateAudio: $("#sepAudio").checked };
  $("#expErr").classList.add("hidden");
  $("#btnReveal").classList.add("hidden");
  $("#expProgress").classList.remove("hidden");
  if (G) G.killTweensOf("#expBar");
  $("#expBar").style.width = "0%"; $("#expBar").style.backgroundPosition = "0% 0"; $("#expPct").textContent = "Iniciando…";
  try {
    const r = await api.post("/api/export", body);
    S.exportJob = r.id;
    $("#btnExpGo").textContent = "Cancelar";
    pollExport();
  } catch (err) { showExpErr(err.message); }
});
function showExpErr(msg) {
  $("#expErr").textContent = msg;
  $("#expErr").classList.remove("hidden");
  $("#expProgress").classList.add("hidden");
}
async function pollExport() {
  if (!S.exportJob) return;
  const j = await api.get("/api/export/" + S.exportJob).catch(() => null);
  if (!j) return setTimeout(pollExport, 800);
  const p = Math.round((j.progress || 0) * 100);
  if (G) G.to("#expBar", { width: p + "%", duration: 0.45, ease: "power2.out", overwrite: "auto" });
  else $("#expBar").style.width = p + "%";
  $("#expPct").textContent = p + "%";
  if (j.state === "running") return setTimeout(pollExport, 400);
  S.exportJob = null;
  $("#btnExpGo").textContent = "Exportar";
  if (j.state === "done") {
    $("#expPct").textContent = `¡Listo! ${(j.size / 1048576).toFixed(1)} MB`;
    $("#btnReveal").classList.remove("hidden");
    if (G) {
      G.to("#expBar", { width: "100%", backgroundPosition: "100% 0", duration: 0.6, ease: EASE });
      G.fromTo("#expPct", { scale: 0.8 }, { scale: 1, duration: 0.5, ease: "back.out(3)" });
    }
    toast("Video exportado: " + baseName(j.out), 4000);
  } else if (j.state === "cancelled") {
    $("#expProgress").classList.add("hidden");
    toast("Exportación cancelada");
  } else showExpErr(j.error || "Error desconocido");
}

// ------------------------------------------------------- project file ops --
async function saveProject(as = false) {
  let path = S.projectPath;
  if (!path || as) {
    const r = await api.post("/api/pick", { kind: "project_save", name: S.p.name, folder: S.folder });
    if (!r.paths[0]) return;
    path = r.paths[0];
  }
  await api.post("/api/project/save", { path, project: S.p });
  S.projectPath = path;
  scheduleAutosave();
  toast("Proyecto guardado");
}
// Opens a .scut file: it becomes a library project linked to that file.
async function openProject() {
  const r = await api.post("/api/pick", { kind: "project_open" });
  if (!r.paths[0]) return;
  const p = await api.post("/api/project/load", { path: r.paths[0] });
  const { id } = await api.post("/api/projects", { project: p, path: r.paths[0] });
  await openLibraryProject(id);
  toast("Proyecto abierto");
}
// Drop everything tied to the previous project: media elements, caches,
// history. Otherwise videos and undo steps leak between projects.
function resetClientState() {
  if (S.playing) pause();
  S.playing = false;
  S.undo = []; S.redo = []; S.lastKey = null;
  S.sel = null; S.t = 0;
  S.mstat = {}; S.peaks = {};
  waveCache.clear();
  dropAudio();
  for (const v of [vA, vB, vBlur]) { v.__mid = null; v.__url = null; v.pause(); v.removeAttribute("src"); v.load(); }
  for (const el of textEls.values()) el.remove();
  textEls.clear();
  const out = $("#outPath"); out.value = ""; delete out.dataset.touched;
  S.seenMedia.clear(); S.flashId = null;
  $("#tlScroll").scrollLeft = 0;
}
async function loadProject(p, path) {
  resetClientState();
  S.p = Object.assign(newProject(), p);
  S.projectPath = path || null;
  const paths = Object.values(S.p.media).map((m) => m.path);
  try { await importPaths(paths); } catch (e) { toast(e.message); }
  stageLayout();
  afterLoad(true);
}

// ------------------------------------------------------------------- hub ---
// Home screen in the CapCut mould: sidebar, a big "create" card, recent
// clips (one keystroke turns one into a project) and the project grid.
// Every project is a folder in Videos/GD/02_Proyectos.
const hubEl = $("#hub");
const H = { projects: [], lib: null, filter: "", entered: false, cur: null };
const RATIO_HUE = { "16:9": 0, "9:16": 300, "1:1": 120, "4:5": 40 }; // offsets from --hue
// Format for new projects, remembered per browser: Short (9:16) or Video (16:9).
let NEW_FORMAT = "9:16";
try { NEW_FORMAT = localStorage.getItem("simplecut.format") === "16:9" ? "16:9" : "9:16"; } catch { /* storage blocked */ }
function withFormat(p) {
  const [w, h] = RATIOS[NEW_FORMAT];
  return Object.assign(p, { ratio: NEW_FORMAT, ratioAuto: false, canvas: { w, h } });
}
function renderFormat() {
  $$("#fmtSel button").forEach((b) => {
    const on = b.dataset.fmt === NEW_FORMAT;
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", on);
  });
  $("#createLabel").textContent = NEW_FORMAT === "9:16" ? "Crear Short" : "Crear video";
}
$("#fmtSel").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-fmt]");
  if (!b) return;
  NEW_FORMAT = b.dataset.fmt;
  try { localStorage.setItem("simplecut.format", NEW_FORMAT); } catch { /* ignore */ }
  renderFormat();
});
renderFormat();
const EDITOR_PARTS = () => [$(".topbar"), ...$$(".workspace > *"), $(".timeline-area"), $("#editorKeys")];

// The whole palette hangs off --hue; GSAP turns it once every 90 s. The
// variable is only written when the integer value changes (~4×/s), so the
// cost of restyling the page is negligible even during playback.
(function startHue() {
  if (!G || REDUCED) return;
  const o = { h: 265 }; let last = -1;
  G.to(o, { h: 265 + 360, duration: 90, ease: "none", repeat: -1, onUpdate() {
    const h = Math.round(o.h) % 360;
    if (h !== last) { last = h; document.documentElement.style.setProperty("--hue", h); }
  } });
})();
// Pointer-follow highlight on the big buttons.
for (const el of $$(".create-card, .quick")) {
  el.addEventListener("pointermove", (e) => {
    const r = el.getBoundingClientRect();
    el.style.setProperty("--mx", e.clientX - r.left + "px");
    el.style.setProperty("--my", e.clientY - r.top + "px");
  });
}

function setHash(pid) {
  const h = pid ? "#p=" + pid : "";
  if (location.hash !== h) history.replaceState(null, "", location.pathname + h);
}
// While the hub fades out the editor already owns the keyboard.
function hubVisible() { return !hubEl.classList.contains("hidden") && !hubEl.dataset.leaving; }

async function openLibraryProject(pid, { animate = true, from = null } = {}) {
  await saveNow();
  if (G && animate && from) G.to(from, { scale: 1.04, duration: 0.25, ease: EASE });
  const doc = await api.get("/api/projects/" + pid);
  S.pid = null; // don't autosave while loading
  await loadProject(doc.project || {}, doc.path);
  S.pid = pid;
  setFolder(doc.folder);
  setHash(pid);
  document.title = (S.p.name || "Proyecto") + " · SimpleCut";
  await enterEditor(animate);
  stageLayout(); renderAll();
}
// Crossfade to the editor. Never await the tween: rAF is throttled in
// background tabs, so waiting on it would stall loading the project.
function enterEditor(animate) {
  if (!hubVisible()) return;
  const done = () => {
    delete hubEl.dataset.leaving;
    hubEl.classList.add("hidden");
    if (G) G.set(hubEl, { clearProps: "all" });
  };
  if (!G || !animate) return done();
  hubEl.dataset.leaving = "1";
  hubEl.style.pointerEvents = "none";
  G.to(hubEl, { autoAlpha: 0, scale: 1.02, duration: 0.3, ease: "power2.in", onComplete: done });
  G.from(EDITOR_PARTS(), { opacity: 0.25, y: 10, duration: 0.45, ease: "expo.out", stagger: 0.04, clearProps: "transform,opacity" });
}
async function newLibraryProject(project, from) {
  await saveNow();
  const { id } = await api.post("/api/projects", { project: project || withFormat(newProject()) });
  await openLibraryProject(id, { from });
  return id;
}
// "Geometry Dash 2026.11.25 - 16.26.00.03.DVR.mp4" -> "GD 2026-11-25 16.26"
function clipTitle(name) {
  const m = name.match(/(\d{4})\.(\d{2})\.(\d{2})\s*-\s*(\d{2})\.(\d{2})/);
  if (m) return `GD ${m[1]}-${m[2]}-${m[3]} ${m[4]}.${m[5]}`;
  return name.replace(/\.[^.]+$/, "").replace(/\.DVR$/i, "");
}
async function newProjectFromPath(path, from) {
  const p = withFormat(newProject());
  p.name = clipTitle(baseName(path));
  await newLibraryProject(p, from);
  const ms = await importPaths([path]);
  if (ms[0]) { addMediaToTimeline(ms[0].id); S.undo = []; renderTimeline(); }
  toast("Proyecto creado con " + baseName(path));
}
// Paths compare case- and separator-insensitively (Windows).
const pathKey = (p) => String(p || "").replace(/\//g, "\\").toLowerCase();
// Projects that already use this clip, most recently edited first.
function projectsUsing(path) {
  const k = pathKey(path);
  return H.projects.filter((p) => (p.sources || []).some((s) => pathKey(s) === k));
}
// Choosing a clip opens the project that already uses it instead of making a
// second, identically named one. `fresh` forces a new project on purpose.
async function openOrCreateFromPath(path, from, fresh = false) {
  const used = fresh ? null : projectsUsing(path)[0];
  if (used) return openLibraryProject(used.id, { from });
  return newProjectFromPath(path, from);
}
async function newProjectFromImport() {
  const r = await api.post("/api/pick", { kind: "media" });
  if (r.paths[0]) await openOrCreateFromPath(r.paths[0], $("#hubImport"));
}
async function showHub() {
  await saveNow();
  resetClientState();
  S.p = newProject(); S.pid = null; S.projectPath = null;
  setFolder(null);
  setHash(null);
  document.title = "SimpleCut";
  if (G) { G.killTweensOf(hubEl); G.set(hubEl, { clearProps: "all" }); }
  delete hubEl.dataset.leaving;
  hubEl.classList.remove("hidden");
  // the staggered entrance plays once per session; coming back is instant
  await renderHub();
}

const relFmt = new Intl.RelativeTimeFormat("es", { numeric: "auto" });
function ago(ts) {
  const d = (ts * 1000 - Date.now()) / 1000;
  const units = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [u, s] of units) if (Math.abs(d) >= s) return relFmt.format(Math.round(d / s), u);
  return "hace un momento";
}

async function renderHub() {
  const [projects, lib] = await Promise.all([
    api.get("/api/projects").catch((e) => { toast(e.message); return []; }),
    api.get("/api/library").catch(() => null),
  ]);
  H.projects = projects; H.lib = lib;
  const first = !H.entered;
  renderSidebar(first);
  renderCards(first);
  if (first && G) {
    // One authored moment: the create row rises in; everything else is
    // already (nearly) visible and only settles, so nothing waits on motion.
    G.from(".create-row > *", { opacity: 0.2, y: 18, scale: 0.98, duration: 0.55, ease: "expo.out", stagger: 0.06, clearProps: "transform,opacity" });
  }
  H.entered = true;
}

function renderSidebar(animate) {
  const lib = H.lib;
  $("#projCount").textContent = H.projects.length || "";
  $("#clipCount").textContent = lib?.recent?.length || "";
  const last = lib?.recent?.[0];
  $("#lastClipName").textContent = last ? clipTitle(last.name) + (projectsUsing(last.path).length ? " · abrir proyecto" : "") : "—";
  $("#hubFromClip").disabled = !last;
  if (!lib) return;
  const cats = lib.categories.filter((c) => c.size > 1e6).sort((a, b) => b.size - a.size);
  const used = cats.reduce((a, c) => a + c.size, 0) || 1;
  const col = (i) => `hsl(calc(var(--hue) + ${i * 70}) 85% 66%)`;
  $("#libSize").textContent = fmtBytes(used);
  $("#storeBar").innerHTML = cats.map((c, i) => `<i style="width:${(c.size / used) * 100}%;background:${col(i)}"></i>`).join("");
  $("#storeLegend").innerHTML = cats.map((c, i) => `<button data-path="${esc(c.path)}" title="Abrir ${esc(c.path)}"><i style="background:${col(i)}"></i>${esc(c.label)}<b>${fmtBytes(c.size)}</b></button>`).join("");
  if (G && animate) G.from("#storeBar i", { scaleX: 0, transformOrigin: "left", duration: 0.9, ease: "expo.out", stagger: 0.08, delay: 0.3 });
}
$("#storeLegend").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-path]");
  if (b) api.post("/api/reveal", { path: b.dataset.path }).catch((er) => toast(er.message));
});
$("#hubProjectsFolder").addEventListener("click", () => api.post("/api/reveal", { path: S.server.projectsRoot }).catch((e) => toast(e.message)));
$$(".side-nav .nav-item").forEach((b) => b.addEventListener("click", () => {
  $$(".side-nav .nav-item").forEach((x) => x.classList.toggle("active", x === b));
  const target = $("#" + b.dataset.go);
  if (b.dataset.go === "hubBody") target.scrollTo({ top: 0 }); else target.scrollIntoView({ block: "start" });
}));

function clipCard(c) {
  const obs = /00_Raw-OBS/i.test(c.path);
  const used = projectsUsing(c.path);
  const title = used.length ? `Abrir «${used[0].name}»` : "Crear un proyecto con este clip";
  return `<div class="card${used.length ? " used" : ""}" tabindex="0" role="button" data-clip="${esc(c.path)}" title="${esc(title)}" style="--h:calc(var(--hue) + ${obs ? 200 : 120})">
    <div class="thumb" style="background-image:url('/api/clipthumb?p=${encodeURIComponent(c.path)}')">
      <span class="chip c">${obs ? "OBS" : "NVIDIA"}</span>
      ${used.length ? `<span class="chip in-use">${ic("folder-open")}${used.length > 1 ? used.length + " proyectos" : "En proyecto"}</span>
      <span class="menu"><button data-act="fresh" title="Nuevo proyecto con este clip (Shift+Enter)" aria-label="Nuevo proyecto con este clip">${ic("plus")}</button></span>` : ""}
      <span class="play-hint"><span>${ic(used.length ? "play" : "plus")}</span></span>
    </div>
    <div class="info"><div class="name">${esc(clipTitle(c.name))}</div><div class="sub">${ago(c.mtime)} · ${fmtBytes(c.size)}</div></div>
  </div>`;
}
function projectCard(p) {
  const hueOff = RATIO_HUE[p.ratio] ?? 0;
  const thumb = p.thumb ? `style="background-image:url('/cache/${p.thumb}/thumb.jpg')"` : "";
  return `<div class="card" tabindex="0" role="button" data-pid="${p.id}" title="${esc(p.folder)}" style="--h:calc(var(--hue) + ${hueOff})">
    <div class="thumb" ${thumb}>${p.thumb ? "" : `<span class="ph">${ic("scissors")}</span>`}
      <span class="chip c">${esc(p.ratio)}</span>
      <span class="menu">
        <button data-act="rename" title="Renombrar (R)" aria-label="Renombrar">${ic("pencil")}</button>
        <button data-act="dup" title="Duplicar (D)" aria-label="Duplicar">${ic("copy")}</button>
        <button data-act="folder" title="Abrir carpeta (E)" aria-label="Abrir carpeta">${ic("folder-open")}</button>
        <button data-act="del" title="Mover a la papelera (Supr)" aria-label="Mover a la papelera">${ic("trash-2")}</button>
      </span>
      ${p.duration > 0 ? `<span class="dur">${fmt(p.duration, false)}</span>` : ""}
    </div>
    <div class="info"><div class="name">${esc(p.name)}</div>
      <div class="sub">${ago(p.updated)} · ${p.clips} ${p.clips === 1 ? "clip" : "clips"}${p.exports ? ` · ${p.exports} exportado${p.exports === 1 ? "" : "s"}` : ""}</div></div>
  </div>`;
}
function renderCards(animate) {
  const f = H.filter.toLowerCase();
  const clips = (H.lib?.recent || []).filter((c) => !f || c.name.toLowerCase().includes(f) || clipTitle(c.name).toLowerCase().includes(f));
  const projs = H.projects.filter((p) => !f || p.name.toLowerCase().includes(f));
  $("#clipList").innerHTML = clips.length ? clips.map(clipCard).join("")
    : `<p class="list-empty">${f ? "Ningún clip coincide." : "Sin clips todavía."}</p>`;
  $("#projList").innerHTML = projs.length ? projs.map(projectCard).join("")
    : `<p class="list-empty">${f ? "Ningún proyecto coincide." : "Sin proyectos todavía."}</p>`;
  if (G && animate) {
    G.from("#clipList .card", { opacity: 0.3, x: 16, duration: 0.5, ease: "expo.out", stagger: 0.03, clearProps: "transform,opacity" });
    G.from("#projList .card", { opacity: 0.3, y: 12, duration: 0.5, ease: "expo.out", stagger: { each: 0.025, grid: "auto", from: "start" }, clearProps: "transform,opacity" });
  }
}
const shortRoot = () => String(S.server.projectsRoot || "").replace(/^.*?([\\/]GD[\\/])/, "GD" + sep());

// ----- keyboard: arrows move between cards (grid-aware), Enter opens
const allCards = () => $$("#clipList .card, #projList .card");
function focusCard(el) {
  if (!el) return;
  $$(".card.cur").forEach((c) => c.classList.remove("cur"));
  el.classList.add("cur");
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: REDUCED ? "auto" : "smooth" });
}
function moveFocus(dir) {
  const cards = allCards();
  if (!cards.length) return;
  const cur = document.activeElement?.closest?.(".card") || $(".card.cur");
  if (!cur) return focusCard(cards[0]);
  const i = cards.indexOf(cur);
  if (dir === "left") return focusCard(cards[i - 1]);
  if (dir === "right") return focusCard(cards[i + 1]);
  // up/down: closest card horizontally on the next visual row
  const r = cur.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cand = cards.filter((c) => {
    const b = c.getBoundingClientRect();
    return dir === "down" ? b.top > r.bottom - 4 : b.bottom < r.top + 4;
  });
  if (!cand.length) return;
  const rowTop = dir === "down" ? Math.min(...cand.map((c) => c.getBoundingClientRect().top)) : Math.max(...cand.map((c) => c.getBoundingClientRect().top));
  const row = cand.filter((c) => Math.abs(c.getBoundingClientRect().top - rowTop) < 6);
  row.sort((a, b) => Math.abs(a.getBoundingClientRect().left + a.offsetWidth / 2 - cx) - Math.abs(b.getBoundingClientRect().left + b.offsetWidth / 2 - cx));
  focusCard(row[0]);
}

async function hubActivate(card, act) {
  if (!card) return;
  if (card.dataset.clip) return openOrCreateFromPath(card.dataset.clip, card, act === "fresh");
  const pid = card.dataset.pid;
  if (!pid) return;
  if (act === "folder") return api.post(`/api/projects/${pid}/reveal`);
  if (act === "dup") {
    await api.post(`/api/projects/${pid}/duplicate`);
    toast("Proyecto duplicado");
    return renderHub();
  }
  if (act === "del") {
    const b = $('[data-act="del"]', card);
    if (!card.dataset.confirm) {
      card.dataset.confirm = "1";
      b.classList.add("confirm"); b.textContent = "¿Papelera?";
      if (G) G.fromTo(card, { x: -5 }, { x: 0, duration: 0.5, ease: "elastic.out(1, 0.3)" });
      setTimeout(() => { if (card.isConnected) { delete card.dataset.confirm; b.classList.remove("confirm"); b.innerHTML = ic("trash-2"); } }, 3000);
      return;
    }
    if (G) await G.to(card, { autoAlpha: 0, scale: 0.9, y: 10, duration: 0.3, ease: "power2.in" });
    await api.post(`/api/projects/${pid}/delete`);
    toast("Carpeta del proyecto movida a la papelera (los clips originales no se tocan)", 4200);
    return renderHub();
  }
  if (act === "rename") {
    const nameEl = $(".name", card);
    const inp = document.createElement("input");
    inp.className = "name-edit"; inp.value = nameEl.textContent; inp.spellcheck = false;
    nameEl.replaceWith(inp); inp.focus(); inp.select();
    let done = false;
    const finish = async (ok) => {
      if (done) return; done = true;
      if (ok && inp.value.trim() && inp.value.trim() !== nameEl.textContent) {
        await api.post(`/api/projects/${pid}`, { rename: inp.value.trim() }).catch((er) => toast(er.message));
      }
      await renderHub();
      focusCard($(`.card[data-pid="${pid}"]`));
    };
    inp.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); if (ev.key === "Escape") finish(false); });
    inp.addEventListener("blur", () => finish(true));
    inp.addEventListener("click", (ev) => ev.stopPropagation());
    return;
  }
  return openLibraryProject(pid, { from: card });
}
for (const id of ["#projList", "#clipList"]) {
  $(id).addEventListener("click", (e) => {
    const card = e.target.closest(".card");
    if (!card || e.target.closest(".name-edit")) return;
    const act = e.target.closest("[data-act]")?.dataset.act;
    hubActivate(card, act).catch((er) => toast(er.message, 5000));
  });
  $(id).addEventListener("focusin", (e) => {
    const card = e.target.closest(".card");
    if (card) { $$(".card.cur").forEach((c) => c !== card && c.classList.remove("cur")); card.classList.add("cur"); }
  });
}
smoothWheelX($("#clipList"));
$("#hubFilter").addEventListener("input", (e) => { H.filter = e.target.value.trim(); renderCards(false); });
$("#hubFilter").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape") { e.target.value = ""; H.filter = ""; renderCards(false); e.target.blur(); }
  if (e.key === "ArrowDown" || e.key === "Enter") { e.preventDefault(); focusCard(allCards()[0]); }
});
document.addEventListener("keydown", (e) => {
  if (!hubVisible() || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea") return;
  const run = (p) => Promise.resolve(p).catch((er) => toast(er.message, 5000));
  const card = document.activeElement?.closest?.(".card");
  const k = e.key;
  const arrows = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
  if (arrows[k]) { e.preventDefault(); moveFocus(arrows[k]); }
  else if (k === "Enter" && card) { e.preventDefault(); run(hubActivate(card, e.shiftKey ? "fresh" : undefined)); }
  else if (k === "/") { e.preventDefault(); $("#hubFilter").focus(); }
  else if (k === "n" || k === "N") run(newLibraryProject(null, $("#hubNew")));
  else if (k === "o" || k === "O") run(openProject());
  else if (k === "i" || k === "I") run(newProjectFromImport());
  else if ((k === "l" || k === "L") && H.lib?.recent?.[0]) run(openOrCreateFromPath(H.lib.recent[0].path, $("#hubFromClip")));
  else if (card?.dataset.pid) {
    const act = { r: "rename", R: "rename", d: "dup", D: "dup", e: "folder", E: "folder", Delete: "del", Backspace: "del" }[k];
    if (act) { e.preventDefault(); run(hubActivate(card, act)); }
  }
});
$("#hubNew").addEventListener("click", () => newLibraryProject(null, $("#hubNew")).catch((e) => toast(e.message)));
$("#hubFromClip").addEventListener("click", () => { const c = H.lib?.recent?.[0]; if (c) openOrCreateFromPath(c.path, $("#hubFromClip")).catch((e) => toast(e.message)); });
$("#hubImport").addEventListener("click", () => newProjectFromImport().catch((e) => toast(e.message)));
$("#hubOpenScut").addEventListener("click", () => openProject().catch((e) => toast(e.message)));
$("#btnHub").addEventListener("click", () => showHub().catch((e) => toast(e.message)));
$("#projFolder").addEventListener("click", () => { if (S.pid) api.post(`/api/projects/${S.pid}/reveal`).catch((e) => toast(e.message)); });

// ------------------------------------------------------------- wiring ------
$$(".tab").forEach((b) => b.addEventListener("click", () => {
  $$(".tab").forEach((x) => x.classList.toggle("active", x === b));
  $$(".tabpane").forEach((p) => p.classList.toggle("hidden", p.id !== "tab-" + b.dataset.tab));
  if (G) G.from("#tab-" + b.dataset.tab, { autoAlpha: 0, y: 8, duration: 0.3, ease: EASE, clearProps: "all" });
}));
$("#btnImport").addEventListener("click", async () => {
  try {
    const r = await api.post("/api/pick", { kind: "media" });
    const ms = await importPaths(r.paths);
    if (ms.length) { renderMedia(); scheduleAutosave(); }
  } catch (e) { toast(e.message, 5000); }
});
$$(".tp").forEach((b) => b.addEventListener("click", () => addText(b.dataset.preset)));
$("#btnAddText").addEventListener("click", () => addText("subtitle"));
$("#btnSplit").addEventListener("click", () => splitAt());
$("#btnTrimL").addEventListener("click", () => trimTo("left"));
$("#btnTrimR").addEventListener("click", () => trimTo("right"));
$("#btnDelete").addEventListener("click", deleteSel);
$("#btnFadeIn").addEventListener("click", () => toggleFade("in"));
$("#btnFadeOut").addEventListener("click", () => toggleFade("out"));
$("#btnPlay").addEventListener("click", play);
$("#btnStart").addEventListener("click", () => seek(0));
$("#btnEnd").addEventListener("click", () => seek(totalDur()));
$("#btnUndo").addEventListener("click", undo);
$("#btnRedo").addEventListener("click", redo);
$("#btnExport").addEventListener("click", openExport);
$("#btnSave").addEventListener("click", () => saveProject().catch((e) => toast(e.message)));
$$("#ratioSel button").forEach((b) => b.addEventListener("click", () => setRatio(b.dataset.ratio)));
$("#projName").addEventListener("change", (e) => {
  commit(); S.p.name = e.target.value.trim() || "Proyecto sin título";
  document.title = S.p.name + " · SimpleCut";
  scheduleAutosave();
});

document.addEventListener("keydown", (e) => {
  const tag = (e.target.tagName || "").toLowerCase();
  const typing = tag === "textarea" || (tag === "input" && !["range", "checkbox"].includes(e.target.type)) || tag === "select";
  const ctrl = e.ctrlKey || e.metaKey;
  if (hubVisible()) return; // hub has its own controls
  if (ctrl && e.shiftKey && e.key.toLowerCase() === "h") { e.preventDefault(); showHub().catch((er) => toast(er.message)); return; }
  if (ctrl && e.key.toLowerCase() === "s") { e.preventDefault(); saveProject(e.shiftKey).catch((er) => toast(er.message)); return; }
  if (ctrl && e.key.toLowerCase() === "o") { e.preventDefault(); openProject().catch((er) => toast(er.message)); return; }
  if (ctrl && e.key.toLowerCase() === "e") { e.preventDefault(); openExport(); return; }
  if (typing || $("#exportDlg").open) return;
  if (ctrl && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (ctrl && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
  if (ctrl) return;
  const fstep = 1 / (S.p.fps || 30);
  switch (e.key) {
    case " ": e.preventDefault(); play(); break;
    case "s": case "S": splitAt(); break;
    case "q": case "Q": trimTo("left"); break;
    case "w": case "W": trimTo("right"); break;
    case "Delete": case "Backspace": deleteSel(); break;
    case "t": case "T": addText("subtitle"); break;
    case "ArrowLeft": e.preventDefault(); seek(S.t - (e.shiftKey ? 1 : fstep)); break;
    case "ArrowRight": e.preventDefault(); seek(S.t + (e.shiftKey ? 1 : fstep)); break;
    case "Home": seek(0); break;
    case "End": seek(totalDur()); break;
    case "+": case "=": setZoom(clamp(+$("#zoom").value + 6, 0, 100)); break;
    case "-": setZoom(clamp(+$("#zoom").value - 6, 0, 100)); break;
    case "Escape": S.sel = null; renderInspector(); renderTimeline(); renderTexts(); break;
  }
});

// ------------------------------------------------------------------- boot --
// Heartbeat + goodbye: the local server quits a few seconds after the last
// editor tab closes. Each tab has its own id so closing one of two tabs
// doesn't stop the other; a reload says goodbye and the new page pings
// again within the server's grace period.
const TAB_ID = (uid() + uid()).slice(0, 12);
const ping = () => fetch("/api/ping?tab=" + TAB_ID).catch(() => {});
setInterval(ping, 20000);
document.addEventListener("visibilitychange", ping);
window.addEventListener("pageshow", ping); // back from the bfcache
window.addEventListener("pagehide", () => {
  fetch("/api/bye", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json", "X-SimpleCut": "1" }, body: JSON.stringify({ tab: TAB_ID }) }).catch(() => {});
});

(async function boot() {
  ping();
  S.server = await api.get("/api/state");
  // fonts used by text overlays (same files as the export)
  const style = document.createElement("style");
  style.textContent = S.server.fonts.map((f) => `@font-face{font-family:"scf-${f.id}";src:url("/font/${f.id}");}`).join("\n") +
    `\n.tp{font-family:"scf-${S.server.fonts[0]?.id}",sans-serif}`;
  document.head.appendChild(style);
  const enc = S.server.encoders;
  const warn = [];
  if (!enc.video.length) warn.push("ffmpeg no tiene ningún codificador H.264, no se podrá exportar.");
  else if (!enc.video.includes("libx264")) {
    warn.push(`Usando ${ENC_NAMES[enc.video[0]]} para exportar.`);
  }
  if (!enc.full_decoders) {
    warn.push(S.server.platform === "windows"
      ? "Tu ffmpeg no abre videos HEVC/H.265. Instala la versión completa en una terminal: <code>winget install Gyan.FFmpeg</code>"
      : "Tu ffmpeg es la versión limitada de Fedora: no abre videos HEVC/H.265 y no incluye x264. Para soporte completo ejecuta en una terminal: <code>sudo dnf swap ffmpeg-free ffmpeg --allowerasing</code>");
  }
  if (warn.length) { $("#warn").innerHTML = warn.join(" "); $("#warn").classList.remove("hidden"); }
  S.pps = zoomToPps(+$("#zoom").value);
  paintRanges();
  stageLayout();
  renderAll();
  // Launching the app always lands on the hub; a reload of an editor tab
  // (#p=<id> in the URL) returns to that same project.
  const pid = (location.hash.match(/^#p=([0-9a-f]{12})$/) || [])[1];
  if (pid) {
    try { await openLibraryProject(pid, { animate: false }); return; } catch { /* deleted: fall back to the hub */ }
  }
  await showHub();
})();
