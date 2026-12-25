/** Picks the bottoms of the bounces from the athlete's height over time. */
import { autocorrelation, findPeaks, gaussianSmooth, movingAverage, resampleUniform } from "../signal";
import type { CutPoint } from "../types";

export interface PickOptions {
  /** Rate of the uniform height signal in Hz. */
  rate: number;
  /** Smoothing (seconds, Gaussian sigma). */
  smooth: number;
  minPeriod: number;
  maxPeriod: number;
  /** A bottom must be at least this deep, relative to the typical depth of the video's bounces. */
  minDepth: number;
  /** Least depth in pixels of the small analysis picture: below this nobody is bouncing. */
  minRise: number;
  /** How strongly the bounces are expected to be regular. */
  regular: number;
  /** The cut point is the centre of the part of the bottom within this fraction of its depth. */
  plateau: number;
}

export const defaultPickOptions: PickOptions = {
  rate: 15,
  smooth: 0.15,
  minPeriod: 2,
  maxPeriod: 5,
  minDepth: 0.15,
  minRise: 3,
  regular: 6,
  plateau: 0.15,
};

export interface Bounces {
  cutPoints: CutPoint[];
  period: number;
  /** Uniform height signal over the whole video (+ = lower), slow drift removed. */
  height: number[];
  rate: number;
}

interface Candidate {
  time: number;
  depth: number;
}

export function pickBounces(times: number[], y: number[], shot: number[], duration: number, options: Partial<PickOptions> = {}): Bounces {
  const o = { ...defaultPickOptions, ...options };
  const { rate } = o;
  const count = Math.max(1, Math.floor(duration * rate) + 1);
  const height = new Array<number>(count).fill(0);
  const shots: { first: number; h: number[] }[] = [];
  for (let a = 0; a < times.length; ) {
    let b = a;
    while (b + 1 < times.length && shot[b + 1] === shot[a]) b++;
    const first = Math.ceil(times[a] * rate - 1e-6);
    const n = Math.floor(times[b] * rate + 1e-6) - first + 1;
    if (b - a >= 4 && n >= 4) {
      const h = gaussianSmooth(resampleUniform(times.slice(a, b + 1), y.slice(a, b + 1), rate, first / rate, n), o.smooth * rate);
      shots.push({ first, h });
    }
    a = b + 1;
  }
  const period = estimatePeriod(shots.map((s) => s.h), o);
  const T = Number.isFinite(period) ? period : 3.2;

  const lists = shots.map((s) => candidates(s.h, s.first, T, o).filter((c) => c.depth >= o.minRise));
  const depths = lists.flat().map((c) => c.depth).sort((a, b) => b - a);
  // Typical depth: the median of as many bottoms as fit into the video
  const expected = Math.max(1, Math.round(duration / T));
  const typical = depths.length ? depths[Math.min(depths.length - 1, Math.floor(Math.min(expected, depths.length) / 2))] : 1;

  const cutPoints: CutPoint[] = [];
  for (const list of lists) {
    for (const c of choose(list, T, typical, o)) {
      cutPoints.push({ time: c.time, confidence: Math.min(1, c.depth / typical), method: "motion" });
    }
  }
  for (const s of shots) {
    const trend = movingAverage(s.h, Math.round(T * rate));
    s.h.forEach((v, i) => {
      if (s.first + i < count) height[s.first + i] = v - trend[i];
    });
  }
  return { cutPoints: cutPoints.sort((a, b) => a.time - b.time), period, height, rate };
}

function estimatePeriod(shots: number[][], o: PickOptions): number {
  const lo = Math.round(o.minPeriod * o.rate);
  const hi = Math.round(o.maxPeriod * o.rate);
  const acc = new Array<number>(hi - lo + 1).fill(0);
  let weight = 0;
  for (const h of shots) {
    if (h.length < 2 * lo) continue;
    const trend = movingAverage(h, Math.round(4 * o.rate));
    const ac = autocorrelation(h.map((v, i) => v - trend[i]), lo, Math.min(hi, h.length - lo));
    ac.forEach((v, i) => (acc[i] += v * h.length));
    weight += h.length;
  }
  if (!weight) return NaN;
  const peaks = findPeaks(acc.map((v) => v / weight)).filter((p) => p.value > 0.1);
  if (!peaks.length) return NaN;
  const best = Math.max(...peaks.map((p) => p.value));
  return (lo + peaks.find((p) => p.value > 0.7 * best)!.position) / o.rate;
}

/** Depth when one side is cut off: enough if the body stayed below for a moment (the turn), or is seen rising again. */
function cutOff(short: { rise: number; seen: number }, whole: { rise: number }): number {
  return Math.min(whole.rise, Math.max(3 * short.rise, short.seen >= 0.25 ? 0.7 * whole.rise : 0));
}

/** Local maxima of the height with their depth: how far the body rises on both sides within one period. */
function candidates(h: number[], first: number, T: number, o: PickOptions): Candidate[] {
  const reach = Math.round(0.75 * T * o.rate);
  const out: Candidate[] = [];
  // The video (or shot) starts or ends at the bottom: lowest there, and no longer moving
  const still = Math.round(0.2 * o.rate);
  for (const [i, d] of [[0, 1], [h.length - 1, -1]] as const) {
    let low = h[i];
    let k = 1;
    for (; k <= reach && h[i + d * k] !== undefined && h[i + d * k] <= h[i]; k++) low = Math.min(low, h[i + d * k]);
    const depth = h[i] - low;
    if (depth > 0 && k > still && h[i] - h[i + d * still] < 0.08 * depth) out.push({ time: (first + i) / o.rate, depth: 0.8 * depth });
  }
  for (let i = 1; i < h.length - 1; i++) {
    if (!(h[i] >= h[i - 1] && h[i] > h[i + 1])) continue;
    const side = (d: 1 | -1) => {
      let low = h[i];
      let k = 1;
      for (; k <= reach; k++) {
        const v = h[i + d * k];
        if (v === undefined || v > h[i]) break;
        if (v < low) low = v;
      }
      return { rise: h[i] - low, open: h[i + d * k] === undefined, seen: (k - 1) / o.rate };
    };
    const l = side(-1);
    const r = side(1);
    // At the start or end of a shot one side may be cut off, but some of the turn must be visible
    let depth = Math.min(l.rise, r.rise);
    if (l.open && l.rise < r.rise) depth = cutOff(l, r);
    if (r.open && r.rise < l.rise) depth = cutOff(r, l);
    if (!(depth > 0)) continue;
    // Centre of the plateau
    const level = h[i] - o.plateau * depth;
    let a = i;
    let b = i;
    while (a > 0 && h[a - 1] >= level && i - a < reach) a--;
    while (b < h.length - 1 && h[b + 1] >= level && b - i < reach) b++;
    let s = 0;
    let st = 0;
    for (let k = a; k <= b; k++) {
      s += h[k] - level;
      st += (h[k] - level) * k;
    }
    out.push({ time: (first + (s > 0 ? st / s : i)) / o.rate, depth });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** The best sequence of bottoms: deep ones, about one period apart (or several, when some are missing). */
function choose(list: Candidate[], T: number, typical: number, o: PickOptions): Candidate[] {
  const value = list.map((c) => Math.min(1.2, c.depth / typical) - o.minDepth);
  const best: number[] = [];
  const back: number[] = [];
  list.forEach((c, i) => {
    best[i] = value[i];
    back[i] = -1;
    for (let j = 0; j < i; j++) {
      const ratio = (c.time - list[j].time) / T;
      if (ratio < 0.45) continue;
      const n = Math.max(1, Math.round(ratio));
      const off = Math.log(ratio / n);
      const v = best[j] + value[i] - o.regular * off * off - 0.15 * (n - 1);
      if (v > best[i]) {
        best[i] = v;
        back[i] = j;
      }
    }
  });
  let at = -1;
  best.forEach((v, i) => {
    if (v > 0 && (at < 0 || v > best[at])) at = i;
  });
  const out: Candidate[] = [];
  for (; at >= 0; at = back[at]) out.unshift(list[at]);
  return out;
}
