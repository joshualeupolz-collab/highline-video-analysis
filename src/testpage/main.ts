import { findBounces, type BounceResult } from "../analysis/bounce";
import { evaluateCutPoints } from "../analysis/evaluate";
import type { AnalysisResult } from "../analysis/types";
import { drawTimeline, type TimelineView } from "./timeline";

/** Hand-marked ground truth, stored as `<video>.bdc.json`. */
interface ManualMarks {
  format: "highline-bdc/1";
  video: string;
  duration: number;
  /** Bottom dead centers in seconds. */
  bdc: number[];
  /** Hard cuts (changes of shot) in seconds. */
  cuts: number[];
  /** Trick names per bounce: the bounce from BDC `start` to the next BDC `end`. */
  tricks: Trick[];
  savedAt?: string;
}

interface Trick {
  start: number;
  end: number;
  name: string;
}

interface Entry {
  file: File;
  url: string;
  marks: ManualMarks;
  auto: (AnalysisResult & Partial<BounceResult>) | null;
}

/** Frame duration of the current video (30 fps assumed). */
const FRAME = 1 / 30;
/** Media time of the frame the browser actually shows (from requestVideoFrameCallback), or null. */
let shownTime: number | null = null;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const video = $<HTMLVideoElement>("video");
const list = $<HTMLSelectElement>("videoList");
const overview = $<HTMLCanvasElement>("overview");
const detail = $<HTMLCanvasElement>("detail");
const statusEl = $("status");
const overlay = $<HTMLCanvasElement>("overlay");
const trickInput = $<HTMLInputElement>("trick");
const blind = $<HTMLInputElement>("blind");

const entries: Entry[] = [];
const pendingJson = new Map<string, ManualMarks>();
let current: Entry | null = null;
let analyzing: AbortController | null = null;

// ---------- storage ----------

const storageKey = (f: File) => `bdc:${f.name}:${f.size}`;

function persist(e: Entry) {
  try {
    localStorage.setItem(storageKey(e.file), JSON.stringify(e.marks));
  } catch {
    /* storage unavailable: marks live until the page is closed */
  }
}

function restore(f: File): ManualMarks | null {
  try {
    const raw = localStorage.getItem(storageKey(f));
    return raw ? (JSON.parse(raw) as ManualMarks) : null;
  } catch {
    return null;
  }
}

/** Results are kept too, so a page that the phone threw away meanwhile shows them again at once. Raise when they change. */
const RESULT_VERSION = 1;
const resultKey = (f: File) => `bdc:auto${RESULT_VERSION}:${f.name}:${f.size}`;

function persistResult(e: Entry) {
  try {
    const text = JSON.stringify(e.auto, (_, v) => (typeof v === "number" ? Number(v.toFixed(3)) : v));
    // Only the latest few, storage is small
    const old = Object.keys(localStorage).filter((k) => k.startsWith("bdc:auto"));
    if (old.length > 10) for (const k of old) localStorage.removeItem(k);
    localStorage.setItem(resultKey(e.file), text);
  } catch {
    /* storage unavailable or full */
  }
}

function restoreResult(f: File): Entry["auto"] {
  try {
    const raw = localStorage.getItem(resultKey(f));
    return raw ? (JSON.parse(raw) as Entry["auto"]) : null;
  } catch {
    return null;
  }
}

try {
  blind.checked = localStorage.getItem("bdc:blind") === "1";
} catch {
  /* ignore */
}

// ---------- loading files ----------

function baseName(name: string) {
  return name.replace(/\.(bdc|auto)\.json$/i, "").replace(/\.[^.]+$/, "");
}

function normaliseMarks(raw: Partial<ManualMarks>, video: string): ManualMarks {
  const nums = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is number => typeof x === "number") : []);
  return {
    format: "highline-bdc/1",
    video: raw.video ?? video,
    duration: raw.duration ?? 0,
    bdc: nums(raw.bdc).sort((a, b) => a - b),
    cuts: nums(raw.cuts).sort((a, b) => a - b),
    tricks: Array.isArray(raw.tricks)
      ? raw.tricks.filter((t) => t && typeof t.start === "number" && typeof t.name === "string")
      : [],
  };
}

async function openFiles(files: FileList | File[]) {
  const arr = Array.from(files);
  for (const f of arr.filter((f) => /\.json$/i.test(f.name))) {
    try {
      const data = JSON.parse(await f.text());
      if (Array.isArray(data.cutPoints)) {
        // An .auto.json analysis file
        const target = entries.find((e) => baseName(e.file.name) === baseName(f.name));
        if (target) target.auto = data as AnalysisResult;
        continue;
      }
      const marks = normaliseMarks(data, f.name);
      const target = entries.find((e) => baseName(e.file.name) === baseName(marks.video || f.name));
      if (target) applyMarks(target, marks);
      else pendingJson.set(baseName(marks.video || f.name), marks);
    } catch (err) {
      alert(`Could not read ${f.name}: ${err}`);
    }
  }
  let firstNew: Entry | null = null;
  for (const f of arr.filter((f) => f.type.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/i.test(f.name))) {
    if (entries.some((e) => e.file.name === f.name && e.file.size === f.size)) continue;
    const e: Entry = {
      file: f,
      url: URL.createObjectURL(f),
      marks: normaliseMarks(restore(f) ?? {}, f.name),
      auto: restoreResult(f),
    };
    const pending = pendingJson.get(baseName(f.name));
    if (pending) {
      applyMarks(e, pending);
      pendingJson.delete(baseName(f.name));
    }
    entries.push(e);
    firstNew ??= e;
  }
  renderList();
  if (firstNew) select(firstNew);
  else if (current) refresh();
}

function applyMarks(e: Entry, marks: ManualMarks) {
  const has = e.marks.bdc.length + e.marks.cuts.length > 0;
  if (has && !confirm(`Replace your current marks for ${e.file.name} with the ones from the JSON file?`)) return;
  e.marks = { ...marks, video: e.file.name };
  persist(e);
}

function renderList() {
  list.innerHTML = "";
  for (const [i, e] of entries.entries()) {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = `${e.file.name}  (${e.marks.bdc.length} marks${e.auto ? ", analysed" : ""})`;
    list.append(o);
  }
  if (current) list.value = String(entries.indexOf(current));
  $("empty").hidden = entries.length > 0;
  $("main").hidden = entries.length === 0;
}

function select(e: Entry) {
  analyzing?.abort();
  shownTime = null;
  $("textBox").hidden = true;
  current = e;
  video.src = e.url;
  video.playbackRate = Number(($("rate") as HTMLSelectElement).value);
  renderList();
  refresh();
  if (e.auto) statusEl.textContent = `${e.auto.cutPoints.length} bounces (result from before)`;
  else if (!analyzing) void runAnalysis();
}

// ---------- marks ----------

function time() {
  return video.currentTime;
}

function addMark(kind: "bdc" | "cuts", t = time()) {
  if (!current) return;
  const arr = current.marks[kind];
  if (arr.some((x) => Math.abs(x - t) < 0.05)) return;
  arr.push(Number(t.toFixed(3)));
  arr.sort((a, b) => a - b);
  changed();
}

function deleteNearest() {
  if (!current) return;
  const t = time();
  let best: { kind: "bdc" | "cuts"; i: number; d: number } | null = null;
  for (const kind of ["bdc", "cuts"] as const) {
    current.marks[kind].forEach((x, i) => {
      const d = Math.abs(x - t);
      if (d < 1 && (!best || d < best.d)) best = { kind, i, d };
    });
  }
  if (best) {
    const b = best as { kind: "bdc" | "cuts"; i: number };
    current.marks[b.kind].splice(b.i, 1);
    changed();
  }
}

function jump(dir: 1 | -1) {
  if (!current) return;
  const t = time();
  const all = [...current.marks.bdc, ...(showAuto() ? (current.auto?.cutPoints.map((c) => c.time) ?? []) : [])].sort(
    (a, b) => a - b,
  );
  const target = dir > 0 ? all.find((x) => x > t + 0.02) : [...all].reverse().find((x) => x < t - 0.02);
  if (target !== undefined) seek(target);
}

function changed() {
  if (!current) return;
  current.marks.duration = video.duration || current.marks.duration;
  persist(current);
  renderList();
  refresh();
}

function seek(t: number) {
  video.pause();
  video.currentTime = Math.max(0, Math.min(video.duration || 0, t));
  refresh();
}

/** Steps exactly `n` frames from the frame on screen, landing in the middle of the target frame. */
function stepFrames(n: number) {
  const now = shownTime ?? time();
  const index = Math.round(now / FRAME) + n;
  seek((index + 0.5) * FRAME);
}

const showAuto = () => !blind.checked;

// ---------- drawing ----------

function views(): [TimelineView, TimelineView] {
  const sig = current?.auto?.signals;
  const d = video.duration || (sig ? sig.height.length / sig.rate : 1);
  const t = time();
  const span = Math.min(8, d);
  const start = Math.max(0, Math.min(d - span, t - span / 2));
  return [
    { start: 0, end: d },
    { start, end: start + span },
  ];
}

function refresh() {
  if (!current) return;
  $("time").textContent = `${time().toFixed(2)} s`;
  const scrub = $("scrub") as HTMLInputElement;
  if (video.duration) scrub.max = String(video.duration);
  if (document.activeElement !== scrub) scrub.value = String(time());
  $("playBtn").textContent = video.paused ? "▶" : "❚❚";
  const [a, b] = views();
  const data = {
    auto: showAuto() ? current.auto : null,
    signals: current.auto?.signals ?? null,
    manual: current.marks.bdc,
    manualCuts: current.marks.cuts,
    playhead: time(),
  };
  drawTimeline(overview, a, data);
  drawTimeline(detail, b, data);
  drawBody();
  renderTrick();
  renderStats();
}

/** A ring around the spot whose movement is measured. Not always the athlete: see CLAUDE.md, round 9. */
function drawBody() {
  const r = video.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(r.width * dpr);
  const h = Math.round(r.height * dpr);
  if (overlay.width !== w || overlay.height !== h) {
    overlay.width = w;
    overlay.height = h;
    overlay.style.width = `${r.width}px`;
    overlay.style.height = `${r.height}px`;
  }
  overlay.style.left = `${video.offsetLeft}px`;
  overlay.style.top = `${video.offsetTop}px`;
  const ctx = overlay.getContext("2d")!;
  ctx.clearRect(0, 0, w, h);
  const body = current?.auto?.body;
  if (!body || !showAuto() || !$<HTMLInputElement>("showBody").checked || !video.videoWidth) return;
  const t = shownTime ?? time();
  let i = body.times.findIndex((x) => x > t);
  if (i < 0) i = body.times.length - 1;
  const a = Math.max(0, i - 1);
  const same = body.shot[a] === body.shot[i];
  const f = same && body.times[i] > body.times[a] ? Math.max(0, Math.min(1, (t - body.times[a]) / (body.times[i] - body.times[a]))) : 0;
  // The picture inside the element (it may have black bars in full screen)
  const k = Math.min(w / video.videoWidth, h / video.videoHeight);
  const unit = (k * video.videoWidth) / body.width;
  const x = (w - k * video.videoWidth) / 2 + (body.px[a] + f * (body.px[i] - body.px[a])) * unit;
  const y = (h - k * video.videoHeight) / 2 + (body.py[a] + f * (body.py[i] - body.py[a])) * unit;
  const radius = Math.max(10 * dpr, 2.2 * body.extent * unit);
  ctx.strokeStyle = "#fb923c";
  ctx.lineWidth = 2.5 * dpr;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, 2 * Math.PI);
  ctx.stroke();
}

/** The bounce around time t: from the last BDC at or before t to the next one. */
function bounceAt(t: number): { start: number; end: number } | null {
  const marks = current?.marks.bdc.length ? current.marks.bdc : (current?.auto?.cutPoints.map((c) => c.time) ?? []);
  const start = [...marks].reverse().find((x) => x <= t + 0.01);
  const end = marks.find((x) => x > t + 0.01);
  if (start === undefined || end === undefined) return null;
  return { start, end };
}

function renderTrick() {
  if (!current) return;
  const b = bounceAt(time());
  trickInput.disabled = !b;
  $("trickRange").textContent = b ? `${b.start.toFixed(2)}–${b.end.toFixed(2)} s` : "mark BDCs first";
  const t = b ? current.marks.tricks.find((x) => Math.abs(x.start - b.start) < 0.15) : undefined;
  if (document.activeElement !== trickInput) trickInput.value = t?.name ?? "";
  const names = new Set(entries.flatMap((e) => e.marks.tricks.map((x) => x.name)));
  const dl = $("trickNames");
  if (dl.childElementCount !== names.size) {
    dl.innerHTML = "";
    for (const n of names) {
      const o = document.createElement("option");
      o.value = n;
      dl.append(o);
    }
  }
}

function setTrick(name: string) {
  if (!current) return;
  const b = bounceAt(time());
  if (!b) return;
  current.marks.tricks = current.marks.tricks.filter((x) => Math.abs(x.start - b.start) >= 0.15);
  if (name.trim()) current.marks.tricks.push({ start: b.start, end: b.end, name: name.trim() });
  current.marks.tricks.sort((x, y) => x.start - y.start);
  changed();
}

function renderStats() {
  const el = $("stats");
  if (!current) return;
  const auto = current.auto;
  const parts: string[] = [];
  if (auto) {
    parts.push(
      `<p>Automatic: <b>${auto.cutPoints.length}</b> BDCs, bounce period <b>${
        Number.isFinite(auto.period) ? auto.period.toFixed(2) + " s" : "–"
      }</b>, ${auto.signals.cuts.length} video cut(s) detected.</p>`,
    );
  }
  parts.push(`<p>Your marks: <b>${current.marks.bdc.length}</b> BDCs, ${current.marks.cuts.length} cut(s).</p>`);
  if (auto && current.marks.bdc.length && showAuto()) {
    const ev = evaluateCutPoints(
      current.marks.bdc,
      auto.cutPoints.map((c) => c.time),
      0.3,
    );
    const pct = (x: number) => (Number.isFinite(x) ? `${Math.round(x * 100)} %` : "–");
    parts.push(`<table>
      <tr><th>Found (within ±0.3 s)</th><td class="${ev.recall >= 0.9 ? "ok" : "bad"}">${ev.matches.length} / ${
        current.marks.bdc.length
      } = ${pct(ev.recall)}</td></tr>
      <tr><th>Correct suggestions</th><td>${ev.matches.length} / ${auto.cutPoints.length} = ${pct(ev.precision)}</td></tr>
      <tr><th>Mean error</th><td>${Number.isFinite(ev.meanAbsError) ? ev.meanAbsError.toFixed(2) + " s" : "–"}</td></tr>
      <tr><th>Missed</th><td class="mono">${ev.missed.map((x) => x.toFixed(2)).join(", ") || "–"}</td></tr>
      <tr><th>Extra</th><td class="mono">${ev.extra.map((x) => x.toFixed(2)).join(", ") || "–"}</td></tr>
    </table>`);
  }
  el.innerHTML = parts.join("");
}

// ---------- timeline interaction ----------

function attachTimeline(canvas: HTMLCanvasElement, which: 0 | 1) {
  let dragIndex = -1;
  const toTime = (ev: PointerEvent) => {
    const v = views()[which];
    const r = canvas.getBoundingClientRect();
    return v.start + ((ev.clientX - r.left) / r.width) * (v.end - v.start);
  };
  canvas.addEventListener("pointerdown", (ev) => {
    if (!current) return;
    canvas.setPointerCapture(ev.pointerId);
    const v = views()[which];
    const r = canvas.getBoundingClientRect();
    const t = toTime(ev);
    const tol = (12 / r.width) * (v.end - v.start);
    let best = -1;
    current.marks.bdc.forEach((x, i) => {
      if (Math.abs(x - t) <= tol && (best < 0 || Math.abs(x - t) < Math.abs(current!.marks.bdc[best] - t))) best = i;
    });
    dragIndex = best;
    if (dragIndex < 0) seek(t);
  });
  canvas.addEventListener("pointermove", (ev) => {
    if (!current || !canvas.hasPointerCapture(ev.pointerId)) return;
    const t = Math.max(0, Math.min(video.duration || Infinity, toTime(ev)));
    if (dragIndex >= 0) {
      current.marks.bdc[dragIndex] = Number(t.toFixed(3));
      video.currentTime = t;
      refresh();
    } else seek(t);
  });
  const end = (ev: PointerEvent) => {
    if (!current || !canvas.hasPointerCapture(ev.pointerId)) return;
    canvas.releasePointerCapture(ev.pointerId);
    if (dragIndex >= 0) {
      current.marks.bdc.sort((a, b) => a - b);
      dragIndex = -1;
      changed();
    }
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
}

// ---------- analysis ----------

/** Keeps the phone's screen on (the browser stops videos when it goes off). Returns the function that ends it. */
function keepScreenOn(): () => void {
  let lock: WakeLockSentinel | null = null;
  let over = false;
  const request = async () => {
    if (over || document.visibilityState === "hidden") return;
    try {
      const l = await navigator.wakeLock?.request("screen");
      if (over) void l?.release();
      else lock = l ?? null;
    } catch {
      /* not allowed (e.g. battery saver): the analysis goes on when the page is back */
    }
  };
  // The lock is lost whenever the page goes to the background
  document.addEventListener("visibilitychange", request);
  void request();
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", request);
    void lock?.release();
  };
}

async function runAnalysis() {
  if (!current) return;
  if (analyzing) {
    analyzing.abort();
    return;
  }
  const entry = current;
  const ctl = new AbortController();
  analyzing = ctl;
  const btn = document.querySelector<HTMLButtonElement>('[data-act="analyze"]')!;
  btn.textContent = "Stop analysis";
  const started = performance.now();
  const letSleep = keepScreenOn();
  try {
    entry.auto = await findBounces(entry.file, {
      signal: ctl.signal,
      onProgress: (f) => (statusEl.textContent = `looking for the bounces… ${Math.round(f * 100)} %`),
    });
    persistResult(entry);
    const info = entry.auto.info!;
    statusEl.textContent =
      `done in ${((performance.now() - started) / 1000).toFixed(1)} s · ${entry.auto.cutPoints.length} bounces · ` +
      `${info.frames} frames ${info.method === "decode" ? "read" : "stepped through"}`;
  } catch (err) {
    statusEl.textContent = (err as Error).name === "AbortError" ? "stopped" : `error: ${err}`;
  } finally {
    letSleep();
    analyzing = null;
    btn.textContent = "Run automatic analysis";
    renderList();
    if (current === entry) refresh();
    // Another video was opened meanwhile: go on with that one
    else if (current && !current.auto) void runAnalysis();
  }
}

// ---------- full screen ----------

/** Full screen for the whole stage (video + buttons); CSS fallback where the API is missing (iPhone). */
function toggleFullscreen() {
  const stage = $("stage") as HTMLElement & { webkitRequestFullscreen?: () => void };
  const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
  if (document.fullscreenElement || doc.webkitFullscreenElement) {
    (document.exitFullscreen?.() ?? doc.webkitExitFullscreen?.()) as unknown;
    return;
  }
  if (stage.classList.contains("pseudo-fs")) {
    stage.classList.remove("pseudo-fs");
    refresh();
    return;
  }
  const request = stage.requestFullscreen?.bind(stage) ?? stage.webkitRequestFullscreen?.bind(stage);
  if (request) {
    Promise.resolve(request()).catch(() => stage.classList.add("pseudo-fs"));
  } else stage.classList.add("pseudo-fs");
  refresh();
}
document.addEventListener("fullscreenchange", () => setTimeout(refresh, 50));

// ---------- saving ----------

/** Minimal shape of the claude.ai artifact runtime, present only when the page is hosted there. */
type ArtifactRuntime = {
  use(name: "downloads"): Promise<{ save(r: { filename: string; data: string }): Promise<unknown> } | null>;
};

async function download(name: string, data: unknown) {
  const text = JSON.stringify(data, null, 1);
  const runtime = (window as unknown as { claude?: ArtifactRuntime }).claude;
  const saver = runtime ? await runtime.use("downloads").catch(() => null) : null;
  if (saver) {
    // Hosted as a claude.ai artifact: plain download links are blocked there.
    try {
      await saver.save({ filename: name, data: text });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "declined") alert(`Could not save ${name} (${code ?? err}).`);
    }
    return;
  }
  const blob = new Blob([text], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- wiring ----------

const actions: Record<string, () => void> = {
  "back-big": () => seek(time() - 0.5),
  back: () => stepFrames(-1),
  play: () => (video.paused ? video.play() : video.pause()),
  fwd: () => stepFrames(1),
  "fwd-big": () => seek(time() + 0.5),
  mark: () => addMark("bdc"),
  cut: () => addMark("cuts"),
  delete: deleteNearest,
  prev: () => jump(-1),
  next: () => jump(1),
  analyze: runAnalysis,
  fullscreen: toggleFullscreen,
  save: () => {
    if (!current) return;
    const m = { ...current.marks, duration: video.duration, savedAt: new Date().toISOString() };
    void download(`${baseName(current.file.name)}.bdc.json`, m);
  },
  "save-auto": () => {
    if (!current?.auto) return alert("Run the analysis first.");
    void download(`${baseName(current.file.name)}.auto.json`, { ...current.auto, body: undefined });
  },
  adopt: () => {
    if (!current?.auto) return alert("Run the analysis first.");
    if (current.marks.bdc.length && !confirm("Replace your BDC marks with the automatic ones?")) return;
    current.marks.bdc = current.auto.cutPoints.map((c) => Number(c.time.toFixed(3)));
    changed();
  },
  text: () => {
    if (!current) return;
    const m = { ...current.marks, duration: video.duration, savedAt: new Date().toISOString() };
    $("textName").textContent = `videos/${baseName(current.file.name)}.bdc.json`;
    ($("marksText") as HTMLTextAreaElement).value = JSON.stringify(m);
    $("copyStatus").textContent = "";
    $("textBox").hidden = false;
  },
  copy: () => {
    const area = $("marksText") as HTMLTextAreaElement;
    area.select();
    const done = () => ($("copyStatus").textContent = "copied");
    const manual = () => ($("copyStatus").textContent = "select the text and copy it by hand");
    if (navigator.clipboard) navigator.clipboard.writeText(area.value).then(done, () => (document.execCommand("copy") ? done() : manual()));
    else if (document.execCommand("copy")) done();
    else manual();
  },
  clear: () => {
    if (!current || !confirm("Delete all your marks for this video?")) return;
    current.marks.bdc = [];
    current.marks.cuts = [];
    current.marks.tricks = [];
    changed();
  },
};

document.addEventListener("click", (ev) => {
  const act = (ev.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
  if (act) actions[act]?.();
});

document.addEventListener("keydown", (ev) => {
  const tag = (ev.target as HTMLElement).tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const map: Record<string, string> = {
    " ": "play",
    ArrowLeft: ev.shiftKey ? "back-big" : "back",
    ArrowRight: ev.shiftKey ? "fwd-big" : "fwd",
    m: "mark",
    M: "mark",
    c: "cut",
    C: "cut",
    Delete: "delete",
    Backspace: "delete",
    n: "next",
    N: "next",
    p: "prev",
    P: "prev",
    f: "fullscreen",
    F: "fullscreen",
    Escape: "exit-fullscreen",
  };
  const act = map[ev.key];
  if (act === "exit-fullscreen") {
    if ($("stage").classList.contains("pseudo-fs")) toggleFullscreen();
    return;
  }
  if (act) {
    ev.preventDefault();
    actions[act]();
  }
});

$<HTMLInputElement>("files").addEventListener("change", (ev) => {
  const input = ev.target as HTMLInputElement;
  if (input.files) void openFiles(input.files);
  input.value = "";
});
document.addEventListener("dragover", (ev) => ev.preventDefault());
document.addEventListener("drop", (ev) => {
  ev.preventDefault();
  if (ev.dataTransfer?.files.length) void openFiles(ev.dataTransfer.files);
});
list.addEventListener("change", () => select(entries[Number(list.value)]));
$<HTMLSelectElement>("rate").addEventListener("change", (ev) => {
  video.playbackRate = Number((ev.target as HTMLSelectElement).value);
});
blind.addEventListener("change", () => {
  try {
    localStorage.setItem("bdc:blind", blind.checked ? "1" : "0");
  } catch {
    /* ignore */
  }
  refresh();
});
video.addEventListener("loadedmetadata", refresh);
video.addEventListener("seeked", refresh);
video.addEventListener("ratechange", () => {
  // The analysis never touches the visible player, but keep the selector in sync anyway.
  ($("rate") as HTMLSelectElement).value = String(video.playbackRate);
});
trickInput.addEventListener("change", () => setTrick(trickInput.value));
($("scrub") as HTMLInputElement).addEventListener("input", (ev) => seek(Number((ev.target as HTMLInputElement).value)));
video.addEventListener("play", refresh);
video.addEventListener("pause", refresh);
$("showBody").addEventListener("change", refresh);
attachTimeline(overview, 0);
attachTimeline(detail, 1);
new ResizeObserver(refresh).observe(overview);
new ResizeObserver(refresh).observe(video);

// Hook for automated tests (scripts/browser-eval.mjs).
(window as unknown as { bdcBench: unknown }).bdcBench = {
  findBounces,
  state: () => ({ shownTime, currentTime: video.currentTime, frame: FRAME }),
};

// Redraw when the browser actually presents a new frame (after a seek or while playing)
{
  type Rvfc = (cb: (now: number, meta: { mediaTime: number }) => void) => number;
  const rvfc = (video as unknown as { requestVideoFrameCallback?: Rvfc }).requestVideoFrameCallback?.bind(video);
  if (rvfc) {
    const onShown = (_now: number, meta: { mediaTime: number }) => {
      shownTime = meta.mediaTime;
      refresh();
      rvfc(onShown);
    };
    rvfc(onShown);
  }
}

(function tick() {
  if (current && !video.paused) refresh();
  requestAnimationFrame(tick);
})();
