// Liveshard: Shardloom's shards, played live to whatever the microphone hears. The projects list, the editor and the
// show.

import { html, render, useEffect, useRef, useState } from "../vendor/standalone.module.js";
import * as store from "./store.js";
import * as formats from "./formats.js";
import * as fxlib from "./fx.js";
import * as eventlib from "./events.js";
import * as visuallib from "./visuals.js";
import * as pacelib from "./pace.js";
import * as prismlib from "./prism.js";
import * as poollib from "./pool.js";
import * as packlib from "./pack.js";
import * as miclib from "./mic.js";
import { Renderer, playingFrames } from "./renderer.js";
import { TrimEditor } from "./trim.js";
import { Listener, BeatClock, LiveAnalysis, LiveEngine, DEFAULTS } from "./live.js";
import { Lane, Modulation, Source, CHOICES, fromDict, normalise, starterProject, newSourceId, kindOf, sourceSpans } from "./project.js";

export const VERSION = "0.4.0";

// ---- app state -------------------------------------------------------------------

const S = {
  view: "projects",
  projects: [],
  id: null, name: "", project: null,
  settings: null,                 // how this project listens (DEFAULTS and the input), kept with the project
  files: new Map(),               // path -> Blob
  info: {},                       // path -> {duration, width, height}
  thumbs: {},                     // path -> object URL
  pool: null, frames: null,
  engine: null, renderer: null, canvas: null,
  mic: null, live: null, t0: 0, T: 0, listening: false, starting: false,
  inputs: [],
  tab: "listen", pattern: 0, show: false,
  recorder: null, recordings: [],
  busy: null, toast: null, dialog: null,
  trim: null,                     // the trim editor while open: {src, blob}
  usage: null,
};
let update = () => {};
const say = (text, seconds = 4) => {
  S.toast = text;
  update();
  clearTimeout(say.timer);
  say.timer = setTimeout(() => { S.toast = null; update(); }, seconds * 1000);
};

const clock = s => {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
};
const mb = n => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
const safeName = name => name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").trim() || "file";

// The live picture has no titles or fades: program time is live time.
const LIVE = { songTime: T => T, titlesAt: () => [], fade: () => 1 };

// Asks for files; resolves with the chosen ones (never, if the picker is cancelled on some phones).
function pick(accept, multiple = false) {
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = "none";
    input.onchange = () => { resolve([...input.files]); input.remove(); };
    input.oncancel = () => { resolve([]); input.remove(); };
    document.body.appendChild(input);
    input.click();
  });
}

// Shares a file (on phones: to Photos, Files, apps) or downloads it.
async function saveFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// Runs work(task) as the one busy job, with progress shown; task.report(done, total), task.cancelled.
async function run(label, work) {
  if (S.busy) {
    say(`Wait for ${S.busy.label.toLowerCase()} to finish.`);
    return null;
  }
  const task = { label, done: 0, total: 0, cancelled: false,
    report(done, total) { task.done = done; task.total = total; update(); } };
  S.busy = task;
  update();
  try {
    return await work(task);
  } catch (e) {
    if (!task.cancelled) {
      console.error(e);
      say(`${label} failed: ${e.message || e}`, 10);
    }
    return null;
  } finally {
    S.busy = null;
    update();
  }
}

// ---- projects ----------------------------------------------------------------------

async function refreshProjects() {
  const rows = await store.all("projects");
  S.projects = rows.map(([, r]) => r).sort((a, b) => b.updated - a.updated);
  S.usage = await store.usage();
  update();
}

const SHAPES = [["youtube-1080", "Wide", 16, 9], ["instagram-reel", "Tall", 9, 16], ["instagram-square", "Square", 1, 1]];

function setShape(p, format) {
  const f = formats.BY_KEY[format] || formats.BY_KEY["youtube-1080"];
  p.output.format = f.key;
  p.width = f.width;
  p.height = f.height;
}

async function createProject(name, format) {
  const seed = 1 + Math.floor(Math.random() * 99999);
  const p = starterProject("", "pool", 3, seed);
  p.cut.seed = seed;
  p.fps = 30;
  setShape(p, format);
  // Live, the patterns take turns for longer, and the music moves the picture a little more.
  p.song = [{ pattern: 0, repeats: 8 }, { pattern: 1, repeats: 8 }];
  const id = uid();
  await store.put("projects", id, { id, name, updated: Date.now(), project: p, live: { ...DEFAULTS } });
  store.persist();
  await openProject(id);
}

async function openProject(id) {
  closeProject();
  const rec = await store.get("projects", id);
  if (!rec) return say("That project is gone.");
  S.id = id;
  S.name = rec.name;
  S.project = fromDict(rec.project);
  // A Shardloom project's fixed tempo was for its song; here the music sets the tempo.
  S.project.grid = null;
  S.settings = { ...DEFAULTS, device: "", voice: false, quality: 1280, ...(rec.live || {}) };
  S.tab = S.project.sources.length ? "listen" : "media";
  S.view = "edit";
  S.recordings = (await store.all("renders")).filter(([, r]) => r.projectId === id).map(([k, r]) => ({ key: k, ...r }))
    .sort((a, b) => b.created - a.created);
  update();
  for (const s of S.project.sources) thumbnail(s);
  S.pool = await store.get("pools", id);
  if (S.pool) {
    S.frames = await new poollib.PoolFrames(id, S.pool).load();
  } else if (S.project.sources.length) {
    await cut();
  }
  refreshInputs();
  update();
}

function closeProject() {
  if (S.project) saveNow();
  stopRecording();
  stopListening();
  if (S.frames) S.frames.close();
  if (S.renderer) S.renderer.dispose();
  for (const url of Object.values(S.thumbs)) URL.revokeObjectURL(url);
  Object.assign(S, { id: null, project: null, settings: null, files: new Map(), info: {}, thumbs: {}, pool: null,
    frames: null, engine: null, renderer: null, canvas: null, live: null, recordings: [], trim: null, show: false });
}

let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!S.id || !S.project) return Promise.resolve();
  return store.put("projects", S.id, { id: S.id, name: S.name, updated: Date.now(), project: S.project, live: S.settings })
    .catch(e => say(`Could not save: ${e.message}`, 8));
}

// After any change to the project: save soon and carry on playing with it.
function changed(what = "") {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
  if (S.engine) {
    S.engine.songMode = S.project.song.length > 0;
    if (what === "lanes") makeEngine();
    else S.engine.reset();
  }
  update();
}

// After a change to how it listens.
function tuned() {
  if (S.live) S.live.listener.set(S.settings);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
  update();
}

// ---- media ----------------------------------------------------------------------------

async function fileBlob(path) {
  let b = S.files.get(path);
  if (!b) {
    b = await store.get("files", `${S.id}/${path}`);
    if (!b) throw new Error(`${path} is missing from the project`);
    S.files.set(path, b);
  }
  return b;
}
const files = { blob: fileBlob };

// Copies a chosen file into the project (once) and returns its path, media/<name>.
async function importFile(file) {
  const name = safeName(file.name);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
  const existing = new Set((await store.keysWithPrefix("files", `${S.id}/media/`)).map(k => k.slice(S.id.length + 1)));
  let path = `media/${name}`, n = 2;
  while (existing.has(path)) {
    const old = await fileBlob(path);
    if (old.size === file.size) return path;
    path = `media/${stem}-${n++}${ext}`;
  }
  await store.put("files", `${S.id}/${path}`, file);
  S.files.set(path, file);
  return path;
}

async function addMedia() {
  const chosen = await pick("video/*,image/*", true);
  if (!chosen.length) return;
  await run("Adding media", async task => {
    let n = 0;
    for (const file of chosen) {
      const kind = kindOf(file.name, file.type);
      task.report(n++, chosen.length);
      if (kind !== "video" && kind !== "photo") {
        say(`${file.name}: not a video or a photo`);
        continue;
      }
      try {
        await probe(file, kind);
      } catch (e) {
        say(`${file.name}: ${e.message}`, 8);
        continue;
      }
      const path = await importFile(file);
      const p = S.project;
      const src = Source({ path, kind, id: newSourceId(p) });
      p.sources.push(src);
      S.info[path] = S.info[file.name];
      thumbnail(src);
    }
    changed();
  });
}

async function probe(blob, kind) {
  if (kind === "photo") {
    const img = await createImageBitmap(blob);
    const info = { duration: 0, width: img.width, height: img.height };
    img.close();
    S.info[blob.name] = info;
    return info;
  }
  const g = await new poollib.VideoGrabber(blob).open();
  const info = { duration: g.duration, width: g.width, height: g.height };
  g.close();
  S.info[blob.name] = info;
  return info;
}

async function thumbnail(src) {
  if (S.thumbs[src.path]) return;
  try {
    const blob = await fileBlob(src.path);
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 80;
    const ctx = c.getContext("2d");
    if (src.kind === "photo") {
      const img = await createImageBitmap(blob, { imageOrientation: "from-image" });
      S.info[src.path] = S.info[src.path] || { duration: 0, width: img.width, height: img.height };
      const s = Math.max(128 / img.width, 80 / img.height);
      ctx.drawImage(img, (128 - img.width * s) / 2, (80 - img.height * s) / 2, img.width * s, img.height * s);
      img.close();
    } else {
      const g = await new poollib.VideoGrabber(blob).open();
      S.info[src.path] = { duration: g.duration, width: g.width, height: g.height };
      await g.seek(g.duration * 0.25);
      const s = Math.max(128 / g.width, 80 / g.height);
      ctx.drawImage(g.video, (128 - g.width * s) / 2, (80 - g.height * s) / 2, g.width * s, g.height * s);
      g.close();
    }
    const thumb = await new Promise(r => c.toBlob(r, "image/jpeg", 0.8));
    S.thumbs[src.path] = URL.createObjectURL(thumb);
    update();
  } catch { /* no picture: the list shows a blank */ }
}

function poolSize() {
  const p = S.project;
  return formats.poolSize(p.width, p.height, Number(p.cut.detail || 360));
}

function poolStale() {
  const p = S.project;
  if (!p.sources.length) return false;
  const [w, h] = poolSize();
  return !S.pool || S.pool.recipe !== poollib.recipe(p, w, h);
}

async function cut() {
  const p = S.project;
  if (!p.sources.some(s => s.enabled)) return say("Tick at least one video or photo to cut from.");
  const [w, h] = poolSize();
  const made = await run("Cutting shards", task => poollib.buildPool(p, S.id, files, w, h,
    (d, t) => task.report(d, t), () => task.cancelled));
  if (!made) return;
  if (S.frames) S.frames.close();
  S.pool = made;
  S.frames = await new poollib.PoolFrames(S.id, made).load();
  makeEngine();
  changed();
  say(`${made.shards.length} shards cut.`);
}

// ---- listening ----------------------------------------------------------------------------

async function refreshInputs() {
  try {
    S.inputs = await miclib.inputs();
  } catch {
    S.inputs = [];
  }
  update();
}

// The engine playing the shards to the live analysis (once there are both).
function makeEngine() {
  if (!S.live || !S.pool || !S.pool.shards.length) {
    S.engine = null;
    return;
  }
  S.engine = new LiveEngine(S.project, S.pool.shards, S.live, S.pool.fps);
  S.engine.songMode = S.project.song.length > 0;
  S.engine.livePattern = Math.min(S.pattern, S.project.patterns.length - 1);
  S.engine.reset();
}

async function startListening() {
  if (S.listening || S.starting) return;
  S.starting = true;
  update();
  const mic = new miclib.Mic((samples, time) => {
    if (S.mic === mic && S.live) S.live.listener.push(samples, time - S.t0);
  });
  try {
    await mic.open(S.settings.device, { voice: S.settings.voice });
  } catch (e) {
    mic.close();
    S.starting = false;
    say(e.message || String(e), 10);
    return;
  }
  mic.onEnded = () => { if (S.mic === mic) { stopListening(); say("The input was disconnected."); } };
  S.mic = mic;
  S.t0 = mic.now();
  S.T = 0;
  S.live = new LiveAnalysis(new Listener(S.settings), new BeatClock(120));
  S.listening = true;
  S.starting = false;
  makeEngine();
  keepAwake(true);
  refreshInputs();
  update();
}

function stopListening() {
  stopRecording();
  if (S.mic) S.mic.close();
  S.mic = null;
  S.listening = false;
  S.starting = false;
  keepAwake(false);
  update();
}

// A tap on the beat: sets the beat now (and, after a few, the tempo).
function tap() {
  if (!S.live || !S.mic) return;
  // The time of the tap itself, not of the last frame drawn.
  const t = Math.max(S.T, S.mic.now() - S.t0 + Number(S.settings.lead || 0));
  S.live.clock.tick(t);
  const bpm = S.live.listener.tap(t);
  S.live.clock.tapBeat(bpm);
  update();
}

function forgetTaps() {
  if (S.live) S.live.listener.forgetTaps();
  update();
}

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* not offered, or the page is hidden */ }
}

// ---- recording ----------------------------------------------------------------------------

const RECORD_TYPES = ["video/mp4;codecs=avc1.640028,mp4a.40.2", "video/mp4;codecs=avc1,mp4a", "video/mp4",
  "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];

function startRecording() {
  if (S.recorder || !S.canvas || !S.listening) return;
  if (!window.MediaRecorder || !S.canvas.captureStream) return say("This browser can't record the picture.");
  const stream = S.canvas.captureStream(30);
  if (S.settings.recordSound !== false && S.mic && S.mic.stream) {
    for (const t of S.mic.stream.getAudioTracks()) stream.addTrack(t);
  }
  const type = RECORD_TYPES.find(t => MediaRecorder.isTypeSupported(t)) || "";
  let rec;
  try {
    rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 8_000_000 });
  } catch (e) {
    return say(`Can't record: ${e.message}`);
  }
  const chunks = [];
  const started = Date.now();
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.onstop = async () => {
    const mime = rec.mimeType || type || "video/webm";
    const blob = new Blob(chunks, { type: mime.split(";")[0] });
    if (!blob.size) return say("Nothing was recorded.");
    const ext = mime.includes("mp4") ? "mp4" : "webm";
    const stamp = new Date(started).toISOString().slice(0, 19).replace(/[T:]/g, "-");
    const key = `${S.id}/${stamp}`;
    const r = { projectId: S.id, name: `${safeName(S.name)} ${stamp}.${ext}`, blob, size: blob.size, created: started,
      seconds: (Date.now() - started) / 1000 };
    try {
      await store.put("renders", key, r);
    } catch (e) {
      say(`Could not keep the recording: ${e.message}`, 8);
    }
    S.recordings = [{ key, ...r }, ...S.recordings];
    update();
    say(`Recorded ${clock(r.seconds)}. It's under Listen, Recordings.`);
  };
  rec.start(1000);
  S.recorder = rec;
  S.recordStart = Date.now();
  update();
}

function stopRecording() {
  if (!S.recorder) return;
  const rec = S.recorder;
  S.recorder = null;
  try { rec.stop(); } catch { /* already stopped */ }
  update();
}

// ---- the picture ----------------------------------------------------------------------------

// The size the picture is drawn at: the project's shape in the editor; the window's in the show.
function pictureSize() {
  const p = S.project;
  const longest = Number(S.settings.quality) || 1280;
  if (S.show) {
    const w = Math.max(1, window.innerWidth), h = Math.max(1, window.innerHeight);
    const native = Math.max(w, h) * Math.min(2, window.devicePixelRatio || 1);
    return formats.previewSize(w * 1000, h * 1000, Math.min(longest, native));
  }
  const room = Math.min(screen.width * devicePixelRatio, window.innerWidth >= 900 ? 960 : 720);
  return formats.previewSize(p.width, p.height, Math.max(320, Math.min(longest, room)));
}

let lastMeters = 0, lastUi = 0;

function loop(now) {
  requestAnimationFrame(loop);
  if (S.view !== "edit" || !S.project) return;
  if (S.listening && S.mic && S.live) {
    S.T = Math.max(0, S.mic.now() - S.t0 + Number(S.settings.lead || 0));
    S.live.tick(S.T);
    if (S.engine && S.renderer) {
      try {
        const state = S.renderer.frame(S.engine, LIVE, S.T);
        if (state) S.frames.prefetch(playingFrames(state));
      } catch (e) {
        console.error(e);
      }
    }
  }
  if (now - lastMeters > 33) {
    lastMeters = now;
    drawMeters();
  }
  // Panels that show what is playing now catch up a few times a second.
  if (S.listening && now - lastUi > 400 && (S.tab === "timing" || S.tab === "listen" || S.recorder)) {
    lastUi = now;
    update();
  }
}
requestAnimationFrame(loop);

// The input's level, the bands, the intensity and the beat, small.
function drawMeters() {
  const a = S.live;
  const m = a && S.listening ? a.at(S.T) : null;
  const l = a ? a.listener : null;
  for (const el of document.querySelectorAll(".bpm")) {
    el.textContent = !S.listening ? "—" : !a.clock.locked ? "listening…" : `${a.tempo.toFixed(1)} BPM`;
  }
  for (const el of document.querySelectorAll(".lamp")) {
    const on = m ? m.beat : 0;
    el.style.opacity = String(0.15 + 0.85 * on);
    el.style.background = a && a.clock.locked && !l.gated ? "var(--good)" : "var(--faint)";
  }
  for (const c of document.querySelectorAll("canvas.meters")) {
    const w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) continue;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const rows = [["input", l ? Math.min(1, Math.max(0, (l.dbfs + 90) / 90)) : 0, "#8a8a99"],
      ["bass", m ? m.bass : 0, "#ff4f9a"], ["mid", m ? m.mid : 0, "#ffb057"], ["high", m ? m.high : 0, "#5ad1e0"],
      ["onset", m ? m.onset : 0, "#a7f3d0"], ["intensity", m ? m.intensity : 0, "#5aa2ff"], ["beat", m ? m.beat : 0, "#e8e8ee"]];
    const rh = h / rows.length;
    g.font = "11px system-ui, sans-serif";
    g.textBaseline = "middle";
    rows.forEach(([name, v, colour], i) => {
      const y = i * rh;
      g.fillStyle = "#6b6b78";
      g.fillText(name, 0, y + rh / 2);
      g.fillStyle = "#24242c";
      g.fillRect(64, y + 2, w - 64, rh - 4);
      g.fillStyle = colour;
      g.fillRect(64, y + 2, (w - 64) * Math.min(1, Math.max(0, v)), rh - 4);
      if (name === "input") {
        // The gate: quieter than this is silence.
        const gx = 64 + (w - 64) * Math.min(1, Math.max(0, (Number(S.settings.gate) + 90) / 90));
        g.fillStyle = "#ffb057";
        g.fillRect(gx - 1, y, 2, rh);
      }
    });
  }
}

// drawMeters draws on these wherever they are shown.
const Meters = ({ height = 112 }) => html`<canvas class="meters" style=${`height:${height}px`} aria-label="What the input hears"></canvas>`;
const Bpm = () => html`<span class="bpm">—</span>`;
const Lamp = () => html`<span class="lamp" aria-hidden="true"></span>`;

// ---- packing ----------------------------------------------------------------------------------

async function packProject(id) {
  await run("Packing", async task => {
    const rec = await store.get("projects", id);
    const keys = await store.keysWithPrefix("files", `${id}/media/`);
    const list = [];
    for (const k of keys) list.push([k.slice(id.length + 1), await store.get("files", k)]);
    task.report(1, 2);
    const zip = await packlib.pack(rec.project, list);
    S.dialog = { kind: "packed", blob: zip, name: `${safeName(rec.name)}.zip` };
  });
}

async function importPack() {
  const [file] = await pick(".zip,application/zip");
  if (!file) return;
  await run("Opening the packed project", async task => {
    const { project, files: media } = await packlib.unpack(file);
    const p = fromDict(project);
    // A Shardloom project's song isn't needed here: the music comes in live.
    const keep = new Set(p.sources.map(s => s.path));
    const id = uid();
    let n = 0;
    for (const [path, blob] of media) {
      if (keep.has(path)) await store.put("files", `${id}/${path}`, blob);
      task.report(++n, media.size);
    }
    p.music = "";
    p.grid = null;
    const name = file.name.replace(/\.zip$/i, "");
    await store.put("projects", id, { id, name, updated: Date.now(), project: p, live: { ...DEFAULTS } });
    S.importedId = id;
  });
  if (S.importedId) {
    const id = S.importedId;
    S.importedId = null;
    await openProject(id);
  }
}

// ---- small controls ---------------------------------------------------------------------------

const pct = v => `${Math.round(v * 100)}%`;
const fix = n => v => Number(v).toFixed(n);

function Slider({ label, value, min = 0, max = 1, step = 0.01, fmt = fix(2), on, title = "", disabled = false }) {
  return html`<div class="slider" title=${title}>
    <label>${label}</label>
    <input type="range" min=${min} max=${max} step=${step} value=${value} disabled=${disabled} aria-label=${label}
      onInput=${e => on(e.currentTarget.valueAsNumber)} />
    <output>${fmt(value)}</output>
  </div>`;
}

function Field({ label, children }) {
  return html`<div class="field"><label>${label}</label><div class="row tight">${children}</div></div>`;
}

function Select({ value, options, on, disabled = false, label = "" }) {
  return html`<select value=${String(value)} disabled=${disabled} aria-label=${label} onChange=${e => on(e.currentTarget.value)}>
    ${options.map(([v, l]) => html`<option value=${String(v)}>${l}</option>`)}
  </select>`;
}

function Check({ label, value, on, disabled = false }) {
  return html`<label class="check"><input type="checkbox" checked=${!!value} disabled=${disabled}
    onChange=${e => on(e.currentTarget.checked)} /><span>${label}</span></label>`;
}

function FxSliders({ amounts, names, onChange }) {
  return Object.entries(names).map(([name, about]) => html`<${Slider} label=${name.replace("_", " ")} title=${about}
    value=${amounts[name] || 0} fmt=${v => (v > 0 ? v.toFixed(2) : "off")}
    on=${v => { if (v > 0) amounts[name] = Math.round(v * 1000) / 1000; else delete amounts[name]; onChange(); }} />`);
}

const SOURCE_LABELS = fxlib.SOURCE_LABELS;
const sourceOptions = () => fxlib.SOURCES.map(s => [s, SOURCE_LABELS[s] || s]);

// A level of a source: BPM for the tempo, a percentage for the rest.
const levelLabel = source => v => (source === "tempo" ? `${Math.round(fxlib.tempoBpm(v))} BPM` : pct(v));

// "above" / "below" and the level a source crosses, for anything the music switches on.
function Crossing({ source, mode, level, set, disabled = false, label = "level" }) {
  return html`
    <${Field} label="when it is"><${Select} value=${mode} disabled=${disabled} label="when it is"
      options=${[["above", source === "tempo" ? "faster than" : "above"], ["below", source === "tempo" ? "slower than" : "below"]]}
      on=${v => set("mode", v)} /></${Field}>
    <${Slider} label=${label} value=${level} disabled=${disabled} fmt=${levelLabel(source)}
      step=${source === "tempo" ? 1 / 120 : 0.01} on=${v => set("level", Math.round(v * 1000) / 1000)}
      title=${source === "tempo" ? "The song's tempo, 60 to 180 BPM." : "0% to 100% of the music's range."} />`;
}

// The colour delay's frames apart and colour order (project.prism), shared by the rgb delay effect and the quiet
// passages' colour delay.
function DelayOptions({ disabled = false }) {
  const p = S.project;
  const s = prismlib.settings(p);
  const set = (k, v) => { p.prism = { ...s, [k]: v }; changed(); };
  return html`
    <${Slider} label="frames apart" value=${s.gap} min=${1} max=${30} step=${1} disabled=${disabled} fmt=${v => v}
      on=${v => set("gap", v)} title="How many frames each colour of the colour delay runs behind the one before it." />
    <${Field} label="colour order"><${Select} value=${s.order} disabled=${disabled} label="colour order"
      options=${prismlib.ORDERS.map(o => [o, ORDER_LABELS[o]])} on=${v => set("order", v)} /></${Field}>`;
}

// ---- projects screen ------------------------------------------------------------------------------

function Projects() {
  const u = S.usage;
  return html`<div class="projects">
    <div class="brand"><img src="icons/icon.svg" alt="" /><div><h1>Liveshard</h1>
      <div class="faint">Shards of your clips, played live to the beat the microphone hears. v${VERSION}</div></div></div>
    <div class="row">
      <button class="primary" onClick=${() => { S.dialog = { kind: "new", name: "", format: SHAPES[0][0] }; update(); }}>New project</button>
      <button onClick=${importPack}>Open a packed project…</button>
    </div>
    <h2>Projects</h2>
    ${!S.projects.length && html`<p class="muted">No projects yet. Start one, add some videos or photos, then press Listen.</p>`}
    ${S.projects.map(r => html`<div class="card project-item">
      <div class="grow" onClick=${() => openProject(r.id)} style="cursor:pointer">
        <div class="name">${r.name}</div>
        <div class="faint">${r.project.sources.length} ${r.project.sources.length === 1 ? "clip" : "clips"} ·
          ${new Date(r.updated).toLocaleDateString()}</div>
      </div>
      <button class="small" onClick=${() => openProject(r.id)}>Open</button>
      <button class="small" title="A zip of the project and its media, to keep or to open in Shardloom"
        onClick=${() => packProject(r.id)}>Pack</button>
      <button class="small danger" onClick=${() => { S.dialog = { kind: "delete", id: r.id, name: r.name }; update(); }}>Delete</button>
    </div>`)}
    ${u && u.quota ? html`<p class="faint">Using ${mb(u.usage || 0)} of the ${mb(u.quota)} this browser allows.</p>` : null}
    <h2>About</h2>
    <p class="faint">Liveshard listens through the microphone (or any audio input), finds the beat and plays shards of
      your clips to it, with the music driving the colour and effects. The sound is analysed on this device and never
      recorded unless you press Record. Your media and recordings are kept in the browser, not uploaded.</p>
    <p class="faint">It is the live sibling of <a href="https://github.com/gutterwall/shardloom">Shardloom</a>, and
      shares its shards, sequencer and effects: a project packed in Shardloom opens here, and the other way round.
      Add Liveshard to your home screen to use it like an app, offline too.</p>
  </div>`;
}

// ---- editor -------------------------------------------------------------------------------------

function usePicture(box) {
  const [pw, ph] = pictureSize();
  useEffect(() => {
    if (!box.current || !S.pool) return;
    const key = `${pw}x${ph}`;
    if (!S.renderer || S.renderer.key !== key || S.renderer.frames !== S.frames) {
      if (S.recorder) stopRecording();
      if (S.renderer) { S.renderer.dispose(); S.canvas?.remove(); }
      S.canvas = document.createElement("canvas");
      try {
        S.renderer = new Renderer(S.canvas, pw, ph, S.frames);
        S.renderer.key = key;
        S.renderer.titleImages = {};
      } catch (e) {
        say(e.message, 10);
        S.renderer = null;
        return;
      }
    }
    if (S.canvas.parentNode !== box.current) box.current.prepend(S.canvas);
  });
}

function ListenButton({ big = false }) {
  if (S.listening) {
    return html`<button class=${`${big ? "" : "small"} on-air`} onClick=${stopListening}>■ Stop</button>`;
  }
  return html`<button class=${`primary ${big ? "" : "small"}`} disabled=${S.starting} onClick=${startListening}>
    ${S.starting ? "Starting…" : "● Listen"}</button>`;
}

function Stage() {
  const box = useRef(null);
  const p = S.project;
  usePicture(box);
  const steps = [];
  if (!p.sources.length) steps.push("Add videos or photos (Media).");
  if (p.sources.length && !S.pool) steps.push("Press Cut shards (Media).");
  if (!S.listening) steps.push("Press Listen, and play some music.");
  const ready = S.pool && S.listening;
  return html`<div class="stage">
    <div class="screen" ref=${box} style=${`--ar:${p.width / p.height}`} onDblClick=${() => setShow(true)}>
      ${!ready && html`<div class="hint">${steps.map(s => html`<div>${s}</div>`)}</div>`}
    </div>
    <div class="transport">
      <${ListenButton} />
      <button class="small" disabled=${!S.listening} onClick=${tap} title="Tap on the beat (T)">Tap</button>
      <${Lamp} /><${Bpm} />
      <span class="grow"></span>
      ${S.recorder ? html`<button class="small on-air" onClick=${stopRecording}>■ ${clock((Date.now() - S.recordStart) / 1000)}</button>`
        : html`<button class="small" disabled=${!S.listening || !S.engine} onClick=${startRecording} title="Record the picture and the sound">● Rec</button>`}
      <button class="small" disabled=${!S.pool} onClick=${() => setShow(true)} title="Full screen (F)">Show</button>
    </div>
  </div>`;
}

// The show: just the picture, filling the screen, with a few controls that come up on a tap.
function setShow(on) {
  S.show = on;
  if (on) {
    const el = document.documentElement;
    if (el.requestFullscreen && !document.fullscreenElement) el.requestFullscreen().catch(() => {});
    pokeShow();
  } else if (document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
  update();
}

function pokeShow() {
  S.showControls = true;
  clearTimeout(pokeShow.timer);
  pokeShow.timer = setTimeout(() => { S.showControls = false; update(); }, 3000);
  update();
}

function Show() {
  const box = useRef(null);
  usePicture(box);
  return html`<div class="show" onPointerDown=${pokeShow}>
    <div class="show-screen" ref=${box}>
      ${!S.listening && html`<div class="hint"><div>Not listening.</div><div><${ListenButton} big=${true} /></div></div>`}
    </div>
    <div class=${`show-controls ${S.showControls ? "on" : ""}`}>
      <${ListenButton} />
      <button class="small" disabled=${!S.listening} onClick=${tap}>Tap</button>
      <${Lamp} /><${Bpm} />
      <span class="grow"></span>
      ${S.recorder ? html`<button class="small on-air" onClick=${stopRecording}>■ ${clock((Date.now() - S.recordStart) / 1000)}</button>`
        : html`<button class="small" disabled=${!S.listening || !S.engine} onClick=${startRecording}>● Rec</button>`}
      <button class="small" onClick=${() => setShow(false)}>Exit</button>
    </div>
  </div>`;
}

const TABS = [["listen", "Listen"], ["media", "Media"], ["layers", "Layers"], ["effects", "Shard effects"], ["timing", "Shard timing"]];

function Editor() {
  const stale = poolStale();
  return html`<div class="editor">
    <div class="topbar">
      <button class="ghost icon" aria-label="Projects" onClick=${() => { closeProject(); S.view = "projects"; refreshProjects(); update(); }}>‹</button>
      <div class="title" onClick=${() => { S.dialog = { kind: "rename", name: S.name }; update(); }}>${S.name}</div>
      <button class="small" disabled=${!S.pool} onClick=${() => setShow(true)}>Show</button>
    </div>
    <div class="main">
      <${Stage} />
      <div class="side">
        <div class="tabs" role="tablist">${TABS.map(([k, l]) => html`<button role="tab" class=${S.tab === k ? "on" : ""}
          onClick=${() => { S.tab = k; update(); }}>${l}${k === "media" && (stale || !S.project.sources.length) ? html`<span class="dot"></span>` : null}</button>`)}</div>
        <div class="panel" key=${S.tab}>${{ listen: ListenPanel, media: MediaPanel, layers: LayersPanel, effects: EffectsPanel,
          timing: TimingPanel }[S.tab]()}</div>
      </div>
    </div>
  </div>`;
}

// ---- Listen --------------------------------------------------------------------------------------

function ListenPanel() {
  const st = S.settings, p = S.project;
  const a = S.live, l = a ? a.listener : null;
  const set = (k, v) => { st[k] = v; tuned(); };
  const status = !S.listening ? "Not listening." : !l.total ? "Waiting for sound…" : l.gated ? "Quiet: below the gate."
    : !a.clock.locked ? "Listening for a beat…" : a.confidence > 0.3 ? "Locked onto the beat." : "Keeping time (the beat is unclear).";
  const deviceOptions = [["", "Default input"], ...S.inputs.map(d => [d.id, d.label])];
  if (st.device && !S.inputs.some(d => d.id === st.device)) deviceOptions.push([st.device, "The input chosen before"]);
  const restart = async () => { if (S.listening) { stopListening(); await startListening(); } };
  return html`
    <div class="row"><${ListenButton} big=${true} /><span class="muted">${status}</span></div>
    <${Meters} />

    <h2>Input</h2>
    <${Field} label="from"><${Select} label="Audio input" value=${st.device} options=${deviceOptions}
      on=${v => { set("device", v); restart(); }} /></${Field}>
    ${!S.inputs.some(d => d.label && !d.label.startsWith("Input ")) && html`<p class="faint">The inputs' names show
      once Liveshard may use the microphone (press Listen).</p>`}
    <${Check} label="Phone-call sound processing" value=${st.voice} on=${v => { set("voice", v); restart(); }} />
    <p class="faint">Off for music: echo cancelling and noise suppression are made for voices and squash the beat.</p>
    <${Slider} label="gate" value=${st.gate} min=${-90} max=${-20} step=${1} fmt=${v => `${v} dB`}
      on=${v => set("gate", v)} title="Sound quieter than this is taken as silence (the orange line on the input meter)." />
    <p class="faint">Quieter than the gate (the orange line) is silence: the picture rests and the beat keeps time. Raise it
      in a noisy room, lower it if the music is quiet or far away.${l ? ` The input is at ${Math.round(l.dbfs)} dB.` : ""}</p>

    <h2>Beat</h2>
    <div class="row">
      <button class="tap" disabled=${!S.listening} onClick=${tap}>Tap</button>
      <div><div><${Lamp} /> <${Bpm} /></div>
        <div class="faint">${l && l.tapped ? `Tapped ${l.tapped.toFixed(1)} BPM: it listens for the beat near that.` : "Tap along to set the beat (T on a keyboard)."}</div></div>
    </div>
    ${l && l.tapped && html`<button class="small" onClick=${forgetTaps}>Forget the tapped tempo</button>`}
    <${Field} label="tempo"><${Select} label="Tempo" value=${st.follow ? "follow" : "hold"}
      options=${[["follow", "follows the music"], ["hold", "held (change it by tapping)"]]} on=${v => set("follow", v === "follow")} /></${Field}>
    <${Field} label="shards change"><${Select} label="Shards change" value=${p.tempo_scale}
      options=${[[0.5, "at half the tempo"], [1, "at the tempo"], [2, "at twice the tempo"]]}
      on=${v => { p.tempo_scale = Number(v); changed(); }} /></${Field}>
    <${Slider} label="slowest" value=${st.minBpm} min=${40} max=${160} step=${1} fmt=${v => `${v} BPM`}
      on=${v => { st.minBpm = v; st.maxBpm = Math.max(st.maxBpm, v + 20); tuned(); }} />
    <${Slider} label="fastest" value=${st.maxBpm} min=${60} max=${240} step=${1} fmt=${v => `${v} BPM`}
      on=${v => { st.maxBpm = v; st.minBpm = Math.min(st.minBpm, v - 20); tuned(); }} />
    <p class="faint">The tempo is looked for between these. If it hears twice or half the real tempo, narrow them or tap.</p>
    <${Slider} label="picture ahead" value=${st.lead} min=${0} max=${0.3} step=${0.005} fmt=${v => `${Math.round(v * 1000)} ms`}
      on=${v => set("lead", v)} title="How far the picture runs ahead of the sound it hears, to make up for the delays of the microphone and the screen." />
    <p class="faint">If the cuts land late, move the picture ahead; early, move it back.</p>

    <h2>Picture</h2>
    <${Field} label="show size"><${Select} label="Show size" value=${st.quality}
      options=${[[720, "720 (lightest)"], [1280, "1280"], [1920, "1920 (sharpest)"]]} on=${v => set("quality", Number(v))} /></${Field}>
    <p class="faint">The longest side of the picture. Smaller runs smoother on phones and older computers.</p>
    <${Check} label="Record the sound with the picture" value=${st.recordSound !== false} on=${v => set("recordSound", v)} />

    <h2>Recordings</h2>
    ${!S.recordings.length && html`<p class="faint">Press Rec while it plays to record the picture (and the sound).</p>`}
    ${S.recordings.map(r => html`<div class="card row" key=${r.key}>
      <div class="grow"><div>${r.name}</div><div class="faint">${clock(r.seconds)} · ${mb(r.size)} · ${new Date(r.created).toLocaleString()}</div></div>
      <button class="small primary" onClick=${() => saveFile(r.blob, r.name)}>Save</button>
      <button class="small" onClick=${() => { S.dialog = { kind: "watch", url: URL.createObjectURL(r.blob) }; update(); }}>Watch</button>
      <button class="small danger" onClick=${async () => { await store.del("renders", r.key); S.recordings = S.recordings.filter(x => x !== r); update(); }}>✕</button>
    </div>`)}`;
}

// ---- Media --------------------------------------------------------------------------------------

function MediaPanel() {
  const p = S.project, cut = p.cut;
  const stale = poolStale();
  const [w, h] = poolSize();
  const cutting = S.busy && S.busy.label === "Cutting shards";
  return html`
    <h2>Videos and photos</h2>
    <button onClick=${addMedia}>Add videos and photos…</button>
    ${!p.sources.length && html`<p class="faint">Shards are cut at random from these, then played to the beat.</p>`}
    ${p.sources.map((s, i) => html`<${SourceCard} s=${s} i=${i} key=${s.id} />`)}

    <h2>Shape</h2>
    <div class="shapes">${SHAPES.map(([key, label, sw, sh]) => html`<button class=${p.output.format === key ? "on" : ""}
      onClick=${() => { setShape(p, key); changed(); }}><div class="box" style=${`width:${sw > sh ? 40 : 40 * sw / sh}px;height:${sh > sw ? 40 : 40 * sh / sw}px`}></div>${label}</button>`)}</div>
    <p class="faint">The shape shards are cut for. In the show, the picture fills the screen.</p>

    <h2>Cut</h2>
    <${Slider} label="video shards" value=${cut.count} min=${4} max=${400} step=${1} fmt=${v => v}
      on=${v => { cut.count = v; changed(); }} />
    <${Slider} label="shortest" value=${cut.min} min=${0.05} max=${4} step=${0.05} fmt=${v => `${v.toFixed(2)} s`}
      on=${v => { cut.min = v; cut.max = Math.max(cut.max, v); changed(); }} />
    <${Slider} label="longest" value=${cut.max} min=${cut.min} max=${8} step=${0.05} fmt=${v => `${v.toFixed(2)} s`}
      on=${v => { cut.max = v; changed(); }} />
    <${Field} label="seed">
      <input type="number" value=${cut.seed} style="width:110px" onChange=${e => { cut.seed = Math.trunc(e.currentTarget.valueAsNumber || 1); changed(); }} />
      <button class="small" title="The same seed always cuts the same shards"
        onClick=${() => { cut.seed = 1 + Math.floor(Math.random() * 99999); changed(); }}>new</button>
    </${Field}>
    <${Field} label="shard detail">
      <${Select} value=${cut.detail} options=${Object.entries(formats.DETAIL)} on=${v => { cut.detail = Number(v); changed(); }} />
    </${Field}>
    <p class="faint">Shards ${w}×${h}. Higher detail looks sharper on a big screen but takes more room and time.</p>
    <div class="row">
      <button class=${stale ? "warn" : ""} disabled=${cutting || !p.sources.length} onClick=${cutShards}>Cut shards</button>
      ${cutting ? html`<span>cutting…</span>` : stale ? html`<span class="warn-text">${S.pool ? "out of date" : "not cut yet"}</span>`
        : S.pool ? html`<span class="faint">${S.pool.shards.length} shards, up to date</span>` : null}
    </div>`;
}

const cutShards = () => cut();

// Opens the trim editor on a video of the project.
async function openTrim(s) {
  try {
    const blob = await fileBlob(s.path);
    S.trim = { src: s, blob };
    update();
  } catch (e) {
    say(e.message);
  }
}

function SourceCard({ s, i }) {
  const p = S.project;
  const info = S.info[s.path];
  const move = d => {
    const j = i + d;
    if (j < 0 || j >= p.sources.length) return;
    [p.sources[i], p.sources[j]] = [p.sources[j], p.sources[i]];
    changed();
  };
  const remove = () => {
    const gone = p.sources.splice(i, 1)[0];
    for (const lane of p.lanes) {
      if (lane.sources) {
        lane.sources = lane.sources.filter(x => x !== gone.id);
        if (!lane.sources.length) lane.sources = null;
      }
    }
    changed();
  };
  return html`<details class="card">
    <summary>
      <div class="source grow">
        <input type="checkbox" checked=${s.enabled} title="Use this in the cut" onClick=${e => e.stopPropagation()}
          onChange=${e => { s.enabled = e.currentTarget.checked; changed(); }} />
        ${S.thumbs[s.path] ? html`<img class="thumb" src=${S.thumbs[s.path]} alt="" />` : html`<div class="thumb"></div>`}
        <div style="min-width:0"><div class="name">${s.path.split("/").pop()}</div>
          <div class="faint">${s.kind}${info ? ` · ${info.width}×${info.height}${s.kind === "video" ? ` · ${clock(info.duration)}` : ""}` : ""}${s.ranges && s.ranges.length ? ` · ${s.ranges.length} parts` : ""}</div></div>
        <div class="row tight">
          <button class="small ghost" aria-label="Move up" onClick=${e => { e.preventDefault(); move(-1); }}>↑</button>
          <button class="small ghost" aria-label="Move down" onClick=${e => { e.preventDefault(); move(1); }}>↓</button>
          <button class="small ghost danger" aria-label="Remove" onClick=${e => { e.preventDefault(); remove(); }}>✕</button>
        </div>
      </div>
    </summary>
    ${s.kind === "video" ? html`
      <${Slider} label="share of cuts" value=${s.weight} min=${0} max=${4} step=${0.1} fmt=${v => `×${v.toFixed(1)}`}
        on=${v => { s.weight = v; changed(); }} />
      ${s.ranges && s.ranges.length ? html`<p class="faint">${s.ranges.length} parts, ${clock(sourceSpans(s, info ? info.duration : 1e9)
        .reduce((n, [a, b]) => n + b - a, 0))} used</p>` : html`
      <${Slider} label="from" value=${s.start} min=${0} max=${info ? info.duration : 60} step=${0.1} fmt=${v => `${v.toFixed(1)} s`}
        on=${v => { s.start = v; if (s.end !== null && s.end < v) s.end = v; changed(); }} />
      <${Slider} label="to" value=${s.end === null ? (info ? info.duration : 60) : s.end} min=${0} max=${info ? info.duration : 60}
        step=${0.1} fmt=${v => `${v.toFixed(1)} s`}
        on=${v => { s.end = info && v >= info.duration - 0.05 ? null : Math.max(v, s.start); changed(); }} />`}
      <div class="row"><button class="small" onClick=${() => openTrim(s)}>Trim…</button>
        <span class="faint">Watch the video and choose the parts shards are cut from.</span></div>`
    : html`
      <${Field} label="motion"><${Select} value=${s.motion} on=${v => { s.motion = v; changed(); }}
        options=${[["still", "still"], ["zoom_in", "zoom in"], ["zoom_out", "zoom out"], ["pan", "pan"], ["random", "random"]]} /></${Field}>
      <${Slider} label="shards" value=${s.shards} min=${1} max=${8} step=${1} fmt=${v => v} on=${v => { s.shards = v; changed(); }} />`}
    <div class="row"><span class="faint">in layers</span>
      ${p.lanes.map(lane => html`<${Check} label=${lane.name} value=${lane.sources === null || lane.sources.includes(s.id)}
        on=${v => {
          const ids = p.sources.map(x => x.id);
          let cur = lane.sources === null ? ids : [...lane.sources];
          cur = cur.filter(x => x !== s.id).concat(v ? [s.id] : []);
          lane.sources = ids.every(x => cur.includes(x)) ? null : cur;
          changed();
        }} />`)}
    </div>
  </details>`;
}

// ---- Layers -------------------------------------------------------------------------------------

const CHOICE_LABELS = { random: "Random", bag: "Shuffle (each once)", no_repeat: "Random, no repeats", intensity: "Follow the music" };

function LayersPanel() {
  const p = S.project;
  const pi = Math.min(S.pattern, p.patterns.length - 1);
  const pat = p.patterns[pi];
  const timed = pacelib.settings(p).on;
  const targets = [...Object.keys(fxlib.ALL_FX).map(n => [`master.${n}`, `whole picture: ${n}`]),
    ...Object.keys(fxlib.FX).map(n => [`all.${n}`, `every layer: ${n}`]),
    ...p.lanes.flatMap((l, li) => Object.keys(fxlib.FX).map(n => [`lane${li}.${n}`, `${l.name}: ${n}`]))];
  const addLane = () => {
    p.lanes.push(Lane({ name: `Layer ${p.lanes.length + 1}`, blend: "screen", opacity: 0.8, choice: "intensity" }));
    normalise(p);
    changed("lanes");
  };
  const removeLane = li => {
    p.lanes.splice(li, 1);
    for (const pt of p.patterns) pt.steps.splice(li, 1);
    p.modulations = p.modulations.filter(m => m.target.split(".")[0] !== `lane${li}`).map(m => {
      const [scope, name] = m.target.split(".");
      const n = scope.startsWith("lane") ? Number(scope.slice(4)) : -1;
      return n > li ? { ...m, target: `lane${n - 1}.${name}` } : m;
    });
    changed("lanes");
  };
  return html`
    <h2>Layers</h2>
    <p class="faint">Each layer plays shards on top of the ones above it, mixed by its blend.</p>
    ${p.lanes.map((lane, li) => html`<details class="card" key=${li}>
      <summary><span class="grow">${lane.name}</span>${lane.mute ? html`<span class="faint">muted</span>` : null}</summary>
      <${Field} label="name"><input type="text" value=${lane.name} onChange=${e => { lane.name = e.currentTarget.value || `Layer ${li + 1}`; changed(); }} /></${Field}>
      <${Check} label="Muted" value=${lane.mute} on=${v => { lane.mute = v; changed(); }} />
      <${Field} label="blend"><${Select} value=${lane.blend} options=${fxlib.BLEND_MODES.map(b => [b, b])} on=${v => { lane.blend = v; changed(); }} /></${Field}>
      <${Slider} label="opacity" value=${lane.opacity} on=${v => { lane.opacity = v; changed(); }} />
      <${Field} label="picks shards"><${Select} value=${lane.choice} options=${CHOICES.map(c => [c, CHOICE_LABELS[c]])} on=${v => { lane.choice = v; changed(); }} /></${Field}>
      <h2>Effects on this layer</h2>
      <${FxSliders} amounts=${lane.fx} names=${fxlib.FX} onChange=${() => changed()} />
      ${p.lanes.length > 1 && html`<button class="small danger" onClick=${() => removeLane(li)}>Remove this layer</button>`}
    </details>`)}
    ${p.lanes.length < 4 && html`<button class="small" onClick=${addLane}>+ Layer</button>`}

    <h2>Steps</h2>
    ${timed ? html`<p class="warn-text">Shard timing is on, so these steps don't cut the shards (Shard timing tab).</p>` : null}
    <div class="row">
      ${p.patterns.map((pt, k) => html`<button class=${`small ${k === pi ? "primary" : ""}`} onClick=${() => {
        S.pattern = k;
        // With no arrangement, the pattern shown is the one playing (from the start of its next bar).
        if (S.engine && !p.song.length) S.engine.queuedPattern = k;
        update();
      }}>${pt.name}</button>`)}
      ${p.patterns.length < 8 && html`<button class="small" onClick=${() => {
        const copy = JSON.parse(JSON.stringify(pat));
        copy.name = "ABCDEFGH"[p.patterns.length];
        p.patterns.push(copy);
        S.pattern = p.patterns.length - 1;
        changed();
      }}>+ copy</button>`}
    </div>
    <div class="grid" style=${`grid-template-columns: 64px repeat(${pat.length}, minmax(0, 1fr)); margin-top: 8px`}>
      ${p.lanes.map((lane, li) => [html`<div class="lane-name">${lane.name}</div>`,
        pat.steps[li].map((st, si) => html`<button class=${`cell ${si % 4 === 0 ? "beat" : ""} ${st.on ? "on" : ""}`}
          aria-label=${`${lane.name} step ${si + 1}`} onClick=${() => { st.on = !st.on; changed(); }}></button>`)])}
    </div>
    <p class="faint">A lit step cuts to a new shard on that 16th of a bar.</p>
    <h2>Arrangement</h2>
    <p class="faint">${p.song.length ? "The patterns play in this order, round and round, a bar at a time."
      : `Only pattern ${pat.name} plays: tap another to switch at the next bar. Add entries to play patterns in turn.`}</p>
    ${p.song.map((e, k) => html`<div class="row" key=${k}>
      <${Select} value=${e.pattern} options=${p.patterns.map((pt, j) => [j, `Pattern ${pt.name}`])} on=${v => { e.pattern = Number(v); changed(); }} />
      <span>×</span><input type="number" min="1" max="64" value=${e.repeats} style="width:70px"
        onChange=${ev => { e.repeats = Math.max(1, Math.trunc(ev.currentTarget.valueAsNumber || 1)); changed(); }} />
      <button class="small ghost danger" onClick=${() => { p.song.splice(k, 1); changed(); }}>✕</button>
    </div>`)}
    <button class="small" onClick=${() => { p.song.push({ pattern: pi, repeats: 4 }); changed(); }}>+ Entry</button>

    <h2>Whole picture</h2>
    <${FxSliders} amounts=${p.master_fx} names=${fxlib.ALL_FX} onChange=${() => changed()} />
    <p class="faint">rgb delay: red, green and blue each from frames a few apart, so whatever moves splits into its
      colours and whatever holds still stays in true colour. On the whole picture it works on every layer.</p>
    <${DelayOptions} />

    <h2>The music moves these</h2>
    ${p.modulations.map((m, k) => html`<div class="card" key=${k}>
      <div class="row"><${Select} value=${m.source} options=${sourceOptions()} label="music"
          on=${v => { m.source = v; changed(); }} />
        <${Select} value=${m.mode || "follow"} label="how" options=${[["follow", "moves"],
          ["above", `switches on when ${m.source === "tempo" ? "fast" : "high"}`],
          ["below", `switches on when ${m.source === "tempo" ? "slow" : "low"}`]]}
          on=${v => { m.mode = v; changed(); }} />
        <${Select} value=${m.target} options=${targets} label="effect" on=${v => { m.target = v; changed(); }} />
        <button class="small ghost danger" onClick=${() => { p.modulations.splice(k, 1); changed(); }}>✕</button></div>
      ${(m.mode === "above" || m.mode === "below") && html`<${Slider} label=${m.source === "tempo" ? "tempo" : "level"}
        value=${m.level ?? 0.5} fmt=${levelLabel(m.source)} step=${m.source === "tempo" ? 1 / 120 : 0.01}
        on=${v => { m.level = Math.round(v * 1000) / 1000; changed(); }}
        title=${`It switches on while the ${SOURCE_LABELS[m.source] || m.source} is ${m.mode} this.`} />`}
      <${Slider} label="amount" value=${m.amount} min=${-1} max=${1} on=${v => { m.amount = v; changed(); }} />
    </div>`)}
    <p class="faint">Moves: the effect follows the music. Switches on: the effect comes in while the music is above
      (or below) a level, such as a fast or slow tempo, or high or low energy.</p>
    <button class="small" onClick=${() => { p.modulations.push(Modulation()); changed(); }}>+ Link</button>

    <h2>Colour</h2>
    <${Field} label="palette changes"><${Select} value=${p.palette_mode}
      options=${[["intensity", "when the music changes"], ["bars", "every few bars"], ["off", "never"]]}
      on=${v => { p.palette_mode = v; changed(); }} /></${Field}>
    ${p.palette_mode === "bars" && html`<${Slider} label="bars" value=${p.palette_bars} min=${1} max=${32} step=${1} fmt=${v => v}
      on=${v => { p.palette_bars = v; changed(); }} />`}`;
}

// ---- Shard effects ------------------------------------------------------------------------------------

function syncLabel(sync) {
  if (sync <= -0.95) return "between";
  if (sync >= 0.95) return "on pulse";
  if (Math.abs(sync) < 0.05) return "any";
  return `${sync < 0 ? "betw." : "on"} ${Math.round(Math.abs(sync) * 100)}%`;
}

function tryEffect(name) {
  if (!S.engine || !S.listening) return say("Press Listen first (and cut shards).");
  S.engine.events.fire(name, S.T);
}

// The mirror's own settings, under its sliders.
function MirrorOptions({ s, save }) {
  const set = (k, v) => { s[k] = v; save(); };
  const n = Math.max(1, S.project.lanes.length);
  return html`
    <${Field} label="style"><${Select} value=${s.style}
      options=${[["mirror", "Mirror"], ["quad", "Quad mirror"], ["kaleido", "Kaleidoscope"]]}
      on=${v => set("style", v)} /></${Field}>
    ${s.style === "kaleido" && html`<${Slider} label="segments" value=${s.segments} min=${3} max=${12} step=${1}
      fmt=${v => v} on=${v => set("segments", v)} />`}
    <${Field} label="zoom"><${Select} value=${s.zoom}
      options=${[["middle", "from the middle"], ["edges", "from the edges"], ["none", "none"]]}
      on=${v => set("zoom", v)} /></${Field}>
    ${s.zoom !== "none" && html`<${Slider} label="zoom depth" value=${s.depth}
      on=${v => set("depth", Math.round(v * 1000) / 1000)} />`}
    <${Slider} label="leaf colours" value=${s.leaves ?? 0} fmt=${v => (v <= 0 ? "off" : v.toFixed(2))}
      on=${v => set("leaves", Math.round(v * 1000) / 1000)}
      title="Each leaf turns over its own share of red, green and blue, so every leaf has a different colour." />
    <${Slider} label="layers" value=${Math.min(s.layers, n)} min=${1} max=${n} step=${1} fmt=${v => v}
      on=${v => set("layers", v)} title="How many layers each strike folds." />
    <${Check} label="On the beat" value=${!!s.beat} on=${v => set("beat", v)} />
    <p class="faint">On the beat: the zoom punches in on every beat and the pattern turns a notch each beat.
      Off: it zooms and turns smoothly through the strike.</p>`;
}

// The kaleidoscope prism's own settings, under its sliders.
function FacetOptions({ s, save }) {
  const set = (k, v) => { s[k] = v; save(); };
  const n = Math.max(1, S.project.lanes.length);
  return html`
    <${Field} label="style"><${Select} value=${s.style}
      options=${[["ring", "Ring (a middle and a ring round it)"], ["row", "Row (side by side)"],
        ["fractal", "Fractal (images within images)"]]}
      on=${v => set("style", v)} /></${Field}>
    <${Slider} label="images" value=${s.faces} min=${3} max=${8} step=${1} fmt=${v => v}
      on=${v => set("faces", v)} title="How many faces the glass has round the ring, or side by side." />
    <${Slider} label="spread" value=${s.spread} on=${v => set("spread", Math.round(v * 1000) / 1000)}
      title="How far apart the images sit." />
    <${Slider} label="rainbow" value=${s.fringe} fmt=${v => (v <= 0 ? "off" : v.toFixed(2))}
      on=${v => set("fringe", Math.round(v * 1000) / 1000)}
      title="How far the glass splits each image into its colours, more towards the outside." />
    <${Slider} label="layers" value=${Math.min(s.layers, n)} min=${1} max=${n} step=${1} fmt=${v => v}
      on=${v => set("layers", v)} title="How many layers each strike splits." />
    <${Check} label="On the beat" value=${!!s.beat} on=${v => set("beat", v)} />
    <p class="faint">On the beat: the images spring apart on every beat and the glass turns half a face.
      Off: they drift apart and back and the glass turns slowly through the strike.</p>`;
}

// The diffraction grating's own settings, under its sliders.
function GratingOptions({ s, save }) {
  const set = (k, v) => { s[k] = v; save(); };
  const n = Math.max(1, S.project.lanes.length);
  return html`
    <${Field} label="style"><${Select} value=${s.style}
      options=${[["lines", "Lines (one way)"], ["cross", "Cross (as rave glasses)"], ["star", "Star (three ways)"]]}
      on=${v => set("style", v)} /></${Field}>
    <${Slider} label="rainbows" value=${s.orders} min=${1} max=${3} step=${1} fmt=${v => v}
      on=${v => set("orders", v)} title="How many rainbows repeat on each side of a light, each further out and fainter." />
    <${Slider} label="spread" value=${s.spread} on=${v => set("spread", Math.round(v * 1000) / 1000)}
      title="How far the rainbows reach from the lights." />
    <${Slider} label="lights from" value=${s.level} max=${0.95} on=${v => set("level", Math.round(v * 1000) / 1000)}
      title="How bright a part of the picture must be to throw rainbows: high for only the lights, low for more of it." />
    <${Slider} label="layers" value=${Math.min(s.layers, n)} min=${1} max=${n} step=${1} fmt=${v => v}
      on=${v => set("layers", v)} title="How many layers each strike goes on." />
    <${Check} label="On the beat" value=${!!s.beat} on=${v => set("beat", v)} />
    <p class="faint">On the beat: the rainbows flare out on every beat. Off: they stretch out and back through the
      strike.</p>`;
}

// The Light filters' own settings (Blast, Love, Vortex), under their sliders.
const LIGHT_FILTER_SLIDERS = {
  blast: [["rays", "beams", 1, 4, "How many lines the beams run along through each light."],
    ["size", "reach", 0, 1, "How far the beams reach."]],
  love: [["size", "heart size", 0, 1, "How big the hearts are."]],
  vortex: [["arms", "arms", 1, 4, "How many spirals wind out from each light."],
    ["size", "size", 0, 1, "How far the spirals reach."]],
};
function LightFilterOptions({ name, s, save }) {
  const set = (k, v) => { s[k] = v; save(); };
  const n = Math.max(1, S.project.lanes.length);
  const r3 = v => Math.round(v * 1000) / 1000;
  return html`
    ${LIGHT_FILTER_SLIDERS[name].map(([k, label, min, max, title]) => (max > 1
      ? html`<${Slider} label=${label} value=${s[k]} min=${min} max=${max} step=${1} fmt=${v => v}
          on=${v => set(k, v)} title=${title} />`
      : html`<${Slider} label=${label} value=${s[k]} on=${v => set(k, r3(v))} title=${title} />`))}
    <${Slider} label="lights from" value=${s.level} max=${0.95} on=${v => set("level", r3(v))}
      title="How bright a part of the picture must be to set it off: high for only the lights, low for more of it." />
    <${Slider} label="glow" value=${s.glow} fmt=${v => (v <= 0 ? "off" : v.toFixed(2))} on=${v => set("glow", r3(v))}
      title="The soft glow round the lights, as the filter's diffusing film gives." />
    <${Slider} label="layers" value=${Math.min(s.layers, n)} min=${1} max=${n} step=${1} fmt=${v => v}
      on=${v => set("layers", v)} title="How many layers each strike goes on." />
    <${Check} label="On the beat" value=${!!s.beat} on=${v => set("beat", v)} />`;
}

// The visuals' own settings: which presets and ways of mixing in a strike may pick. At least one of each stays on.
function VisualOptions({ s, save }) {
  const group = (key, every, title) => {
    const on = visuallib.enabled(s, key, every);
    return html`<div class="faint">${title}</div><div class="row" style="flex-wrap:wrap">
      ${Object.keys(every).map(name => html`<${Check} key=${name} label=${every[name]} value=${on.includes(name)}
        on=${v => {
          const next = Object.keys(every).filter(n => (n === name ? v : on.includes(n)));
          s[key] = next.length ? next : [name];
          save();
        }} />`)}</div>`;
  };
  return html`
    ${group("blends", Object.fromEntries(Object.entries(visuallib.BLENDS).map(([k, [label]]) => [k, label])), "Mixed in as")}
    ${group("presets", Object.fromEntries(Object.entries(visuallib.PRESETS).map(([k, pr]) => [k, pr.label])), "Visuals")}
    <p class="faint">Each strike picks one visual, one way of mixing it in and the layer it goes over. Background
      puts it behind the whole picture, where it shows through the dark parts.</p>`;
}

// The Colour delay shard effect's own settings: the layer it takes over, and the colour delay's speed, hold, frames
// apart and colour order (project.prism, shared with the takeover in Shard timing).
function PrismOptions({ s, save }) {
  const p = S.project;
  const d = prismlib.settings(p);
  const setDelay = (k, v) => { p.prism = { ...d, [k]: v }; changed(); };
  const n = p.lanes.length;
  const layer = Math.min(n, Math.max(0, Math.round(Number(s.layer ?? 0))));
  return html`
    <${Field} label="takes over"><${Select} value=${String(layer)} label="takes over"
      options=${[["0", "a random layer"], ...p.lanes.map((lane, i) => [String(i + 1), `layer ${i + 1}: ${lane.name}`])]}
      on=${v => { s.layer = Number(v); save(); }} /></${Field}>
    <${Slider} label="speed" value=${d.slow} min=${0.05} max=${1} fmt=${pct}
      on=${v => setDelay("slow", Math.round(v * 100) / 100)} title="How fast the shard plays: 25% is a quarter of its speed." />
    <${Field} label="hold each shard"><${Select} value=${String(d.hold)} label="hold each shard"
      options=${prismlib.HOLDS.map(h => [String(h), `${h} beats`])} on=${v => setDelay("hold", Number(v))} /></${Field}>
    <${DelayOptions} />
    <p class="faint">Each strike takes over the layer (or a random one each time) under its blend, opacity and effects.
      Speed, hold, frames apart and colour order are shared with the Colour delay takeover in Shard timing, which still
      comes in by itself when the music goes above or below its level.</p>`;
}

// Colour flip's own setting, under its sliders.
function FlipOptions({ s, save }) {
  return html`
    <${Field} label="flashes"><${Select} value=${String(s.flashes)}
      options=${eventlib.FLASHES.map(f => [String(f), `${f} ${f === 1 ? "flash" : "flashes"} a beat`])}
      on=${v => { s.flashes = Number(v); save(); }} /></${Field}>`;
}

function EffectsPanel() {
  const p = S.project;
  const on = eventlib.NAMES.filter(n => eventlib.setting(p, n).rate > 0).length;
  const surprise = () => {
    const names = [...eventlib.NAMES].sort(() => Math.random() - 0.5).slice(0, 4);
    p.shard_fx = Object.fromEntries(names.map(n => [n, { rate: Math.round((0.15 + Math.random() * 0.35) * 100) / 100,
      sync: [-1, 0, 1][Math.floor(Math.random() * 3)], strength: Math.round((0.5 + Math.random() * 0.5) * 100) / 100 }]));
    changed();
  };
  return html`
    <p class="muted">Effects that strike now and then. How often, whether they land on the pulses (the beats and hits)
      or between them, and how hard they hit the picture.</p>
    <div class="row"><button class="small" onClick=${() => { p.shard_fx = {}; changed(); }}>All off</button>
      <button class="small" onClick=${surprise}>Surprise me</button><span class="faint">${on} on</span></div>
    ${eventlib.GROUPS.map(group => html`<h2>${group}</h2>
      ${eventlib.NAMES.filter(n => eventlib.EVENTS[n].group === group).map(name => {
        const ev = eventlib.EVENTS[name];
        const s = eventlib.setting(p, name);
        const set = (k, v) => {
          s[k] = Math.round(v * 1000) / 1000;
          p.shard_fx[name] = s;
          changed();
        };
        return html`<div class="fxrow" key=${name}>
          <div><div class=${s.rate > 0 ? "" : "muted"}>${ev.label}</div><div class="faint">${ev.about}</div></div>
          <button class="small" title="Set it off now (not saved)" onClick=${() => tryEffect(name)}>try</button>
          <${Slider} label="how often" value=${s.rate} fmt=${v => (v <= 0 ? "off" : pct(v))} on=${v => set("rate", v)} />
          <${Slider} label="pulse" value=${s.sync} min=${-1} max=${1} fmt=${syncLabel} on=${v => set("sync", v)}
            title="Left: strikes between the beats. Middle: anywhere. Right: on the beats and hits." />
          <${Slider} label="strength" value=${s.strength} on=${v => set("strength", v)} />
          <${Field} label="only when"><${Select} value=${s.when} label="only when"
            options=${[["always", "any time"], ...sourceOptions().map(([v, l]) => [v, `the ${l} is…`])]}
            on=${v => { s.when = v; p.shard_fx[name] = s; changed(); }} /></${Field}>
          ${s.when !== "always" && html`<${Crossing} source=${s.when} mode=${s.when_mode} level=${s.when_level}
            set=${(k, v) => { s[`when_${k}`] = v; p.shard_fx[name] = s; changed(); }} />`}
          ${name === "flip" && html`<${FlipOptions} s=${s} save=${() => { p.shard_fx[name] = s; changed(); }} />`}
          ${name === "mirror" && html`<${MirrorOptions} s=${s} save=${() => { p.shard_fx[name] = s; changed(); }} />`}
          ${name === "facets" && html`<${FacetOptions} s=${s} save=${() => { p.shard_fx[name] = s; changed(); }} />`}
          ${name === "grating" && html`<${GratingOptions} s=${s} save=${() => { p.shard_fx[name] = s; changed(); }} />`}
          ${eventlib.LIGHT_FILTERS.includes(name) && html`<${LightFilterOptions} name=${name} s=${s}
            save=${() => { p.shard_fx[name] = s; changed(); }} />`}
          ${name === "visuals" && html`<${VisualOptions} s=${s} save=${() => { p.shard_fx[name] = s; changed(); }} />`}
          ${name === "prism" && html`<${PrismOptions} s=${s} save=${() => { p.shard_fx[name] = s; changed(); }} />`}
        </div>`;
      })}`)}`;
}

// ---- Shard timing ---------------------------------------------------------------------------------------

function TimingPanel() {
  const p = S.project;
  const pace = pacelib.settings(p);
  const set = () => { p.pace = pace; changed(); };
  let intensity = 0.5, g = null;
  if (S.engine && S.listening) {
    intensity = S.live.at(S.T).intensity ?? 0.5;
    g = S.engine.stepAt(S.T);
  }
  const now = pacelib.shares(pace, intensity);
  const off = !pace.on;
  const surprise = () => {
    pace.weights = pacelib.LENGTHS.map(() => (Math.random() < 0.67 ? 0 : Math.round((0.2 + Math.random() * 0.8) * 100) / 100));
    if (!pace.weights.some(x => x)) pace.weights[2 + Math.floor(Math.random() * 3)] = 1;
    pace.tilt = Math.round((Math.random() * 1.2 - 0.6) * 100) / 100;
    pace.repeats = [1, 2, 4, 4, 4, 8][Math.floor(Math.random() * 6)];
    pace.intensity = Math.round((0.2 + Math.random() * 0.7) * 100) / 100;
    set();
  };
  return html`
    <${Check} label="Hold shards for beats at a time" value=${pace.on} on=${v => { pace.on = v; set(); }} />
    <p class="faint">Instead of the sequencer's cuts, each layer holds one shard and plays it over and over, then moves on.</p>
    <h2>Speed of change</h2>
    <${Slider} label="speed" value=${pace.tilt} min=${-1} max=${1} disabled=${off}
      fmt=${v => (v < -0.05 ? "faster" : v > 0.05 ? "slower" : "as weighted")} on=${v => { pace.tilt = v; set(); }}
      title="Leans every length below towards shorter (left) or longer (right)." />
    <${Slider} label="plays of each shard" value=${pace.repeats} min=${1} max=${16} step=${1} fmt=${v => v} disabled=${off}
      on=${v => { pace.repeats = v; set(); }} />
    <${Slider} label="faster when intense" value=${pace.intensity} disabled=${off} on=${v => { pace.intensity = v; set(); }}
      title="When the music gets more intense, shorter lengths come up more often (and in calm parts, longer ones)." />
    <h2>Lengths</h2>
    <p class="faint">Weights, and the chance of each right now (music intensity ${intensity.toFixed(2)}).</p>
    ${pacelib.LABELS.map((label, i) => html`<div class="share" key=${i}>
      <span>${label}</span>
      <input type="range" min="0" max="1" step="0.01" value=${pace.weights[i]} disabled=${off} aria-label=${`${label} weight`}
        onInput=${e => { pace.weights[i] = Math.round(e.currentTarget.valueAsNumber * 1000) / 1000; set(); }} />
      <div><div class="bar" style=${`width:${Math.round(now[i] * 100)}%; opacity:${now[i] > 0 ? 1 : 0.2}`}></div></div>
      <span class="faint" style="text-align:right">${pace.weights[i] <= 0 ? "off" : pct(now[i])}</span>
    </div>`)}
    <div class="row" style="margin-top:10px">
      <button class="small" disabled=${off} onClick=${surprise}>Surprise me</button>
      <button class="small" disabled=${off} onClick=${() => { p.pace = { ...pacelib.defaultPace(), on: pace.on }; changed(); }}>Reset</button>
    </div>
    ${pace.on && g !== null && S.engine ? html`<h2>Now</h2>${p.lanes.map((lane, li) => {
      const ph = S.engine.phrase(li, g);
      if (!ph) return null;
      const [first, every, plays, shard, beats] = ph;
      const play = Math.floor((g - first) / every) + 1;
      const k = pacelib.LENGTHS.indexOf(beats);
      return html`<p>${lane.name}: shard ${shard}, ${k >= 0 ? pacelib.LABELS[k] : `${beats} beats`}, play ${Math.min(play, plays)} of ${plays}</p>`;
    })}` : null}
    <${PrismSection} />`;
}

// ---- Colour delay (prism.js), at the end of the Shard timing tab ---------------------------------------------------

const ORDER_LABELS = { rgb: "red, green, blue", rbg: "red, blue, green", grb: "green, red, blue",
  gbr: "green, blue, red", brg: "blue, red, green", bgr: "blue, green, red" };

function PrismSection() {
  const p = S.project;
  const s = prismlib.settings(p);
  const set = () => { p.prism = s; changed(); };
  const off = !s.on;
  let now = null, intensity = null;
  if (S.engine && S.listening && s.on) {
    now = S.engine.prism.amount(S.T, s);
    intensity = S.engine.source(s.source, S.T);
  }
  return html`
    <h2>Colour delay</h2>
    <${Check} label="Colour delay takes over" value=${s.on} on=${v => { s.on = v; set(); }} />
    <p class="faint">When the music goes quiet (or whatever you choose below), one shard plays slowly with its red,
      green and blue a few frames apart: whatever moves splits into its colours, and whatever holds still lines up in
      true colour. When it passes, the layers and their effects come back. For the colour delay on the layers
      themselves, use the rgb delay effect.</p>
    <${Field} label="takes over when the"><${Select} value=${s.source} disabled=${off} label="takes over when the"
      options=${sourceOptions()} on=${v => { s.source = v; set(); }} /></${Field}>
    <${Crossing} source=${s.source} mode=${s.mode} level=${s.level} disabled=${off}
      set=${(k, v) => { s[k] = v; set(); }} />
    <${Slider} label="speed" value=${s.slow} min=${0.05} max=${1} step=${0.05} disabled=${off} fmt=${pct}
      on=${v => { s.slow = v; set(); }} title="How fast the shard plays: 25% is a quarter of its speed." />
    <${Field} label="hold each shard"><${Select} value=${s.hold} disabled=${off}
      options=${prismlib.HOLDS.map(h => [h, `${h} beats`])} on=${v => { s.hold = Number(v); set(); }} /></${Field}>
    <${DelayOptions} />
    <div class="row" style="margin-top:10px">
      <button class="small" disabled=${off} onClick=${() => { p.prism = { ...prismlib.defaultPrism(), on: s.on }; changed(); }}>Reset</button>
    </div>
    ${now !== null ? html`<p>Now: ${now >= 1 ? "colour delay" : now > 0 ? "crossing over" : "the layers"}
      (${SOURCE_LABELS[s.source] || s.source} ${levelLabel(s.source)(intensity)})</p>` : null}`;
}

// ---- overlays -----------------------------------------------------------------------------------------------

function Busy() {
  const b = S.busy;
  if (!b) return null;
  const frac = b.total ? b.done / b.total : 0;
  return html`<div class="busy" role="status">
    <div class="row"><strong class="grow">${b.label}…</strong>
      ${b.total ? html`<span class="faint">${b.done} / ${b.total}</span>` : null}
      ${b.label === "Cutting shards" && html`<button class="small" onClick=${() => { b.cancelled = true; }}>Cancel</button>`}</div>
    <div class="progress"><div style=${`width:${Math.round(frac * 100)}%`}></div></div>
  </div>`;
}

function Dialog() {
  const d = S.dialog;
  if (!d) return null;
  const close = () => { if (d.url) URL.revokeObjectURL(d.url); S.dialog = null; update(); };
  let body;
  if (d.kind === "new") {
    body = html`<h3>New project</h3>
      <input type="text" placeholder="Name" value=${d.name} style="width:100%" aria-label="Name" onInput=${e => { d.name = e.currentTarget.value; }} />
      <div class="shapes">${SHAPES.map(([key, label, w, h]) => html`<button class=${d.format === key ? "on" : ""}
        onClick=${() => { d.format = key; update(); }}><div class="box" style=${`width:${w > h ? 40 : 40 * w / h}px;height:${h > w ? 40 : 40 * h / w}px`}></div>${label}</button>`)}</div>
      <p class="faint">The shape shards are cut for. You can change it later (Media).</p>
      <div class="row"><button class="primary" onClick=${() => { const name = d.name.trim() || "My show"; S.dialog = null; createProject(name, d.format); }}>Create</button>
        <button onClick=${close}>Cancel</button></div>`;
  } else if (d.kind === "delete") {
    body = html`<h3>Delete ${d.name}?</h3><p>Its media, shards and recordings on this device go too.</p>
      <div class="row"><button class="danger" onClick=${async () => { S.dialog = null; await store.deleteProject(d.id); refreshProjects(); }}>Delete</button>
        <button onClick=${close}>Keep it</button></div>`;
  } else if (d.kind === "rename") {
    body = html`<h3>Rename</h3><input type="text" value=${d.name} style="width:100%" aria-label="Name" onInput=${e => { d.name = e.currentTarget.value; }} />
      <div class="row" style="margin-top:12px"><button class="primary" onClick=${() => { S.name = d.name.trim() || S.name; S.dialog = null; changed(); }}>Rename</button>
        <button onClick=${close}>Cancel</button></div>
      <hr /><button onClick=${() => { S.dialog = null; packProject(S.id); }}>Pack this project…</button>
      <p class="faint">A zip of the project and its media, to keep or to open in Shardloom.</p>`;
  } else if (d.kind === "packed") {
    body = html`<h3>Packed</h3><p>${d.name} (${mb(d.blob.size)})</p>
      <div class="row"><button class="primary" onClick=${() => saveFile(d.blob, d.name)}>Save</button><button onClick=${close}>Done</button></div>`;
  } else if (d.kind === "watch") {
    body = html`<video src=${d.url} controls playsinline autoplay style="width:100%;max-height:70dvh;background:#000"></video>
      <div class="row" style="margin-top:10px"><button onClick=${close}>Close</button></div>`;
  }
  return html`<div class="dialog-back" onClick=${e => { if (e.target === e.currentTarget) close(); }}><div class="dialog">${body}</div></div>`;
}

function App() {
  const [, tick] = useState(0);
  update = () => tick(n => n + 1);
  const editing = S.view === "edit" && S.project;
  return html`${editing ? (S.show ? html`<${Show} />` : html`<${Editor} />`) : html`<${Projects} />`}
    ${S.trim && S.project && html`<${TrimEditor} key=${S.trim.src.id} src=${S.trim.src} blob=${S.trim.blob}
      shortest=${Number(S.project.cut.min ?? 0.25)} onChange=${() => changed()} onClose=${() => { S.trim = null; update(); }} />`}
    <${Busy} />${S.toast && html`<div class="toast" role="alert">${S.toast}</div>`}<${Dialog} />`;
}

render(html`<${App} />`, document.getElementById("app"));
refreshProjects();
window.addEventListener("pagehide", () => { saveNow(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) saveNow();
  else if (S.listening) keepAwake(true);
});
document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement && S.show) { S.show = false; update(); } });
window.addEventListener("resize", () => update());
window.addEventListener("keydown", e => {
  if (S.view !== "edit" || e.ctrlKey || e.metaKey || e.altKey) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "") && document.activeElement.type !== "range"
    && document.activeElement.type !== "checkbox";
  if (typing || S.trim || S.dialog) return;
  if (e.key === "t" || e.key === "T") { tap(); e.preventDefault(); }
  else if (e.key === "f" || e.key === "F") { if (S.pool) setShow(!S.show); e.preventDefault(); }
  else if (e.key === "Escape" && S.show) setShow(false);
});
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener("devicechange", refreshInputs);
}
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => { /* works without it, just not offline */ });
}
// For tests and the curious.
window.liveshard = { S, openProject, createProject, startListening, stopListening, tap, setShow, cut,
  update: () => update(), changed };
