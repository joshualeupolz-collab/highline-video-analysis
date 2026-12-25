/**
 * Follows the athlete's height over the whole video, without any model.
 *
 * Frame-to-frame motion vanishes exactly where it matters: at the bottom and at the top the athlete
 * hardly moves. So every frame is compared with the *background* instead: the median of frames
 * from up to 1.5 s before and after, moved by the camera shift in between. By then the athlete is
 * somewhere else, and what differs is the whole body. The best smooth path through all frames
 * (Viterbi, in coordinates of the scene) is the athlete.
 */
import { resample } from "../motion";
import type { GrayFrame } from "../types";
import { cameraShift, pyramid, type Pyramid } from "./camera";

export interface TrackOptions {
  /** Frames per second used for the path (the camera shift uses every frame that is pushed). */
  fps: number;
  /** Frames for the background: at most `reach` and at least `nearest` seconds away, `overlap` of the picture in common. */
  reach: number;
  nearest: number;
  overlap: number;
  /** Differences above this (gray levels) do not count more. */
  clip: number;
  /** Side of the grid cells of the path search in pixels. */
  cell: number;
  /** Cost of moving: per (frame height per second)². */
  move: number;
  /** 0 = movement in the picture counts (a camera that follows keeps the athlete in place), 1 = against the background. */
  scene: number;
  /** Size of the smoothing window relative to the body's extent. */
  window: number;
}

export const defaultTrackOptions: TrackOptions = {
  fps: 10,
  reach: 2.4,
  nearest: 0.3,
  overlap: 0.55,
  clip: 60,
  cell: 4,
  move: 0.6,
  scene: 0.3,
  window: 0.8,
};

export interface HeightTrack {
  /** Times (s) of the samples. */
  times: number[];
  /** Height of the body in the scene, in pixels of the analysed picture (+ = lower), per sample. */
  y: number[];
  x: number[];
  /** Place in the picture. */
  px: number[];
  py: number[];
  /** Number of the shot (changes at hard cuts). */
  shot: number[];
  /** Vertical extent (standard deviation, pixels) of the body. */
  extent: number;
  cuts: number[];
  width: number;
  height: number;
}

interface Kept {
  time: number;
  data: Uint8Array;
  camX: number;
  camY: number;
  shot: number;
}

export class HeightTracker {
  private readonly o: TrackOptions;
  private readonly kept: Kept[] = [];
  private camX = 0;
  private camY = 0;
  private shot = 0;
  private width = 0;
  private height = 0;
  private last: { frame: GrayFrame; pyramid: Pyramid } | null = null;
  private speed: [number, number] = [0, 0];
  /** Camera shift per pushed frame. */
  readonly shifts: { time: number; dx: number; dy: number; agree: number; cut: boolean }[] = [];
  readonly cuts: number[] = [];

  constructor(options: Partial<TrackOptions> = {}) {
    this.o = { ...defaultTrackOptions, ...options };
  }

  push(frame: GrayFrame): void {
    this.width = frame.width;
    this.height = frame.height;
    const p = pyramid(frame);
    if (this.last) {
      const m = cameraShift(this.last.pyramid, p, this.speed);
      const cut = isCut(this.last.frame, frame, m);
      this.shifts.push({ time: frame.time, ...m, cut });
      if (cut) {
        this.shot++;
        this.cuts.push(frame.time);
        this.speed = [0, 0];
      } else {
        this.camX += m.dx;
        this.camY += m.dy;
        this.speed = [m.dx, m.dy];
      }
    }
    this.last = { frame, pyramid: p };
    const before = this.kept[this.kept.length - 1];
    if (before && before.shot === this.shot && frame.time - before.time < 0.95 / this.o.fps) return;
    const data = new Uint8Array(frame.data.length);
    for (let i = 0; i < data.length; i++) data[i] = frame.data[i] + 0.5;
    this.kept.push({ time: frame.time, data, camX: this.camX, camY: this.camY, shot: this.shot });
  }

  finish(): HeightTrack {
    const steps = this.steps();
    for (;;) {
      const s = steps.next();
      if (s.done) return s.value;
    }
  }

  /** The same in small steps (yields the progress 0..1), so that a page stays usable meanwhile. */
  *steps(): Generator<number, HeightTrack> {
    const { o, kept, width: w, height: h } = this;
    const maps: Float32Array[] = [];
    for (let i = 0; i < kept.length; i++) {
      maps.push(this.foreground(i));
      yield (0.7 * i) / kept.length;
    }
    // The size of the body decides how much smoothing the path search needs: start small, measure, repeat
    let extent = 0.05 * Math.max(w, h);
    let path: { x: number; y: number }[] = [];
    for (let round = 0; round < 3; round++) {
      path = yield* this.path(maps, o.window * extent, 0.7 + 0.1 * round);
      const sizes: number[] = [];
      path = path.map((p, i) => {
        const c = centroid(maps[i], w, h, p.x, p.y, 2.2 * extent);
        if (c.mass > 0) sizes.push(c.sy);
        return c.mass > 0 ? { x: c.x, y: c.y } : p;
      });
      sizes.sort((a, b) => a - b);
      const measured = sizes.length ? sizes[sizes.length >> 1] : extent;
      extent = Math.max(0.02 * h, Math.min(0.2 * h, measured));
    }
    return {
      times: kept.map((k) => k.time),
      px: path.map((p) => p.x),
      py: path.map((p) => p.y),
      x: path.map((p, i) => p.x - kept[i].camX),
      y: path.map((p, i) => p.y - kept[i].camY),
      shot: kept.map((k) => k.shot),
      extent,
      cuts: this.cuts,
      width: w,
      height: h,
    };
  }

  /** How much every pixel differs from the background, noise removed. */
  foreground(i: number): Float32Array {
    const { o, kept, width: w, height: h } = this;
    const cur = kept[i];
    // On each side: the frame furthest away (in time) that still shows mostly the same scene, and some
    // in between. A fast camera leaves the scene quickly, but then the athlete moves quickly too.
    const refs: { data: Uint8Array; dx: number; dy: number }[] = [];
    const sides = [-1, 1].map((d) => {
      let far = 0;
      for (let k = 1; ; k++) {
        const f = kept[i + d * k];
        if (!f || f.shot !== cur.shot || Math.abs(f.time - cur.time) > o.reach) break;
        const overlap = (1 - Math.abs(cur.camX - f.camX) / w) * (1 - Math.abs(cur.camY - f.camY) / h);
        if (Math.abs(cur.camX - f.camX) >= w || Math.abs(cur.camY - f.camY) >= h || overlap < o.overlap) break;
        far = k;
      }
      return { d, far };
    });
    const least = Math.ceil(o.nearest * o.fps);
    for (const { d, far } of sides) {
      // At the start and end of a shot one side has to do
      const parts = sides.some((q) => q.far < least) ? [1, 0.85, 0.7, 0.55, 0.4, 0.25] : [1, 0.7, 0.45, 0.22];
      const used = new Set<number>();
      for (const part of parts) {
        const k = Math.round(part * far);
        if (k < least || used.has(k)) continue;
        used.add(k);
        const f = kept[i + d * k];
        refs.push({ data: f.data, dx: Math.round(cur.camX - f.camX), dy: Math.round(cur.camY - f.camY) });
      }
    }
    const out = new Float32Array(w * h);
    if (refs.length < 2) return out;
    const bg = new Int16Array(w * h).fill(-1);
    const v = new Float64Array(refs.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let n = 0;
        for (const r of refs) {
          const sx = x - r.dx;
          const sy = y - r.dy;
          if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
          const value = r.data[sy * w + sx];
          let a = n++;
          for (; a > 0 && v[a - 1] > value; a--) v[a] = v[a - 1];
          v[a] = value;
        }
        if (n >= 2) bg[y * w + x] = n & 1 ? v[n >> 1] : (v[n / 2 - 1] + v[n / 2]) / 2;
      }
    }
    const hist = new Uint32Array(256);
    let count = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const at = y * w + x;
        if (bg[at] < 0) continue;
        // The camera shift is only known to about a pixel: compare with the closest neighbour
        let best = 255;
        const c = cur.data[at];
        for (let q = -1; q <= 1; q++) {
          for (let p = -1; p <= 1; p++) {
            const b = bg[at + q * w + p];
            if (b < 0) continue;
            const d = Math.abs(c - b);
            if (d < best) best = d;
          }
        }
        out[at] = best;
        hist[best | 0]++;
        count++;
      }
    }
    // Noise level: 80 % of the picture is background
    let q = 0;
    for (let acc = 0; q < 255; q++) if ((acc += hist[q]) >= 0.8 * count) break;
    const thr = Math.max(5, 1.5 * q);
    for (let k = 0; k < out.length; k++) out[k] = Math.min(o.clip, Math.max(0, out[k] - thr));
    return out;
  }

  private *path(maps: Float32Array[], sigma: number, done: number): Generator<number, { x: number; y: number }[]> {
    const { o, kept, width: w, height: h } = this;
    const gw = Math.ceil(w / o.cell);
    const gh = Math.ceil(h / o.cell);
    const n = gw * gh;
    const back: Int32Array[] = [];
    let score = new Float64Array(n);
    let unary: Float64Array;
    for (let i = 0; i < maps.length; i++) {
      unary = cells(maps[i], w, h, gw, gh, o.cell, sigma / o.cell);
      const from = new Int32Array(n);
      const same = i > 0 && kept[i].shot === kept[i - 1].shot;
      if (!same) {
        const best = i ? argmax(score) : 0;
        const base = i ? score[best] : 0;
        score = unary.map((u) => u + base);
        from.fill(best);
      } else {
        const dt = Math.max(0.02, kept[i].time - kept[i - 1].time);
        const k = (o.move * (o.cell / h) ** 2) / dt / dt * (dt / 0.1) ** 1;
        const next = spread(score, gw, gh, (o.scene * (kept[i].camX - kept[i - 1].camX)) / o.cell, (o.scene * (kept[i].camY - kept[i - 1].camY)) / o.cell, k, from);
        for (let c = 0; c < n; c++) next[c] += unary[c];
        score = next;
      }
      back.push(from);
      if (i % 20 === 0) yield done + (0.1 * i) / maps.length;
    }
    const out: { x: number; y: number }[] = new Array(maps.length);
    let at = argmax(score);
    for (let i = maps.length - 1; i >= 0; i--) {
      out[i] = { x: ((at % gw) + 0.5) * o.cell, y: (Math.floor(at / gw) + 0.5) * o.cell };
      at = back[i][at];
    }
    return out;
  }
}

function argmax(a: ArrayLike<number>): number {
  let best = 0;
  for (let i = 1; i < a.length; i++) if (a[i] > a[best]) best = i;
  return best;
}

/** max over q of score[q] − k·|p − shift − q|², row and column wise; `from` gets the best q. */
function spread(score: Float64Array, w: number, h: number, sx: number, sy: number, k: number, from: Int32Array) {
  const R = 14;
  const tmp = new Float64Array(w * h);
  const fx = new Int32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let best = -Infinity;
      let arg = 0;
      const c = x - sx;
      const lo = Math.max(0, Math.min(w - 1, Math.round(c) - R));
      const hi = Math.max(0, Math.min(w - 1, Math.round(c) + R));
      for (let q = lo; q <= hi; q++) {
        const v = score[y * w + q] - k * (c - q) * (c - q);
        if (v > best) (best = v), (arg = q);
      }
      tmp[y * w + x] = best;
      fx[y * w + x] = arg;
    }
  }
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const c = y - sy;
    const lo = Math.max(0, Math.min(h - 1, Math.round(c) - R));
    const hi = Math.max(0, Math.min(h - 1, Math.round(c) + R));
    for (let x = 0; x < w; x++) {
      let best = -Infinity;
      let arg = 0;
      for (let q = lo; q <= hi; q++) {
        const v = tmp[q * w + x] - k * (c - q) * (c - q);
        if (v > best) (best = v), (arg = q);
      }
      out[y * w + x] = best;
      from[y * w + x] = arg * w + fx[arg * w + x];
    }
  }
  return out;
}

/** Foreground per cell, smoothed (taller than wide, like a body), scaled so that the strongest place is 1. */
function cells(map: Float32Array, w: number, h: number, gw: number, gh: number, cell: number, sigma: number): Float64Array {
  let g: Float64Array = new Float64Array(gw * gh);
  for (let y = 0; y < h; y++) {
    const gy = Math.floor(y / cell) * gw;
    for (let x = 0; x < w; x++) g[gy + Math.floor(x / cell)] += map[y * w + x];
  }
  g = blur(blur(g, gw, gh, Math.max(0.7, sigma * 0.7), 1), gw, gh, Math.max(0.7, sigma), gw);
  let max = 1e-9;
  for (const v of g) if (v > max) max = v;
  // Hardly anything there (athlete hidden or nothing moves): do not blow up the noise
  const scale = 1 / Math.max(max, 0.5 * cell * cell);
  for (let i = 0; i < g.length; i++) g[i] *= scale;
  return g;
}

function blur(a: Float64Array, w: number, h: number, sigma: number, stride: number): Float64Array {
  const r = Math.ceil(2.5 * sigma);
  const kernel = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)));
  const total = kernel.reduce((s, v) => s + v, 0);
  const out = new Float64Array(a.length);
  const horizontal = stride === 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      const p = horizontal ? x : y;
      const n = horizontal ? w : h;
      for (let i = -r; i <= r; i++) {
        if (p + i < 0 || p + i >= n) continue;
        s += kernel[i + r] * a[y * w + x + i * stride];
      }
      out[y * w + x] = s / total;
    }
  }
  return out;
}

function centroid(map: Float32Array, w: number, h: number, x0: number, y0: number, r: number) {
  let x = x0;
  let y = y0;
  let mass = 0;
  let sy = 0;
  for (let it = 0; it < 3; it++) {
    let m = 0;
    let mx = 0;
    let my = 0;
    let myy = 0;
    for (let yy = Math.max(0, Math.round(y - r)); yy <= Math.min(h - 1, Math.round(y + r)); yy++) {
      for (let xx = Math.max(0, Math.round(x - 0.7 * r)); xx <= Math.min(w - 1, Math.round(x + 0.7 * r)); xx++) {
        const v = map[yy * w + xx];
        m += v;
        mx += v * xx;
        my += v * yy;
        myy += v * yy * yy;
      }
    }
    mass = m;
    if (!(m > 0)) break;
    x = mx / m;
    y = my / m;
    sy = Math.sqrt(Math.max(0, myy / m - y * y));
  }
  return { x, y, sy, mass };
}

/** A hard cut: even after the best shift the two frames have little in common. */
export function isCut(a: GrayFrame, b: GrayFrame, m: { dx: number; dy: number; agree: number }): boolean {
  return m.agree < 0.4 && similarity(a, b, m.dx, m.dy) < 0.35 && similarity(a, b, 0, 0) < 0.35;
}

/** Correlation (−1..1) of the overlap of two frames, on a coarse grid. */
export function similarity(a: GrayFrame, b: GrayFrame, dx: number, dy: number): number {
  const w = Math.round(a.width / 4);
  const h = Math.round(a.height / 4);
  const p = resample(a, w, h);
  const q = resample(b, w, h);
  const ox = Math.round(dx / 4);
  const oy = Math.round(dy / 4);
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let y = Math.max(0, oy); y < Math.min(h, h + oy); y++) {
    for (let x = Math.max(0, ox); x < Math.min(w, w + ox); x++) {
      const u = p[(y - oy) * w + x - ox];
      const v = q[y * w + x];
      n++;
      sa += u;
      sb += v;
      saa += u * u;
      sbb += v * v;
      sab += u * v;
    }
  }
  if (n < 0.1 * w * h) return 0;
  return (sab - (sa * sb) / n) / Math.sqrt(Math.max(1e-6, (saa - (sa * sa) / n) * (sbb - (sb * sb) / n)));
}
