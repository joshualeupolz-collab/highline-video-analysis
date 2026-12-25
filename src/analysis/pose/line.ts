/**
 * Follows the tensioned highline through the whole video.
 *
 * The line runs straight from the contact point (feet when standing, hands when hanging, hips when
 * sitting or lying) towards both anchors and kinks at the contact: a V. `lineObserver.ts` measures
 * per pose sample how line-like every direction around the possible contact points is; here the
 * most plausible V over time is picked from that.
 */
import type { Contact, LineObservation } from "./lineObserver";

export interface LineEstimate {
  /** Where the two halves meet (frame-width units). */
  contact: [number, number];
  /** Directions of the two line halves from the contact point (degrees, 0 = right, 90 = down). */
  angles: [number, number];
  /** The halves are drawn from `start` to `start + reach` (frame-width units) away from the contact. */
  start: number;
  reach: number;
  /** Mean line-likeness of the two halves (about 1 = noise). */
  score: number;
  via: Contact;
  /** Whether each half was actually seen around this time (else it is calculated from the rest of the video). */
  seen?: [boolean, boolean];
}

export interface LineTrackOptions {
  /** The two halves' main directions must differ by at least this angle (degrees). */
  minOpening: number;
  /** A half may deviate from its main direction by up to this angle (degrees). */
  maxDeviation: number;
  /** Deviation (degrees) from the main / calculated direction that costs one unit of evidence. */
  deviationScale: number;
  refinedScale: number;
  /** Typical change of a half's direction per second (degrees). */
  turnPerSecond: number;
  /** Cost of changing the contact, and of a contact that does not suit the posture. */
  switchCost: number;
  postureCost: number;
  /** Line-likeness (1 = noise) that counts as nothing, and the most that counts. */
  floor: number;
  cap: number;
  /** A half counts as seen from this line-likeness on (median over neighbouring samples). */
  minSeen: number;
  /** Time window (seconds) in which direction is related to the athlete's height. */
  heightWindow: number;
}

export const defaultLineTrackOptions: LineTrackOptions = {
  minOpening: 110,
  maxDeviation: 36,
  deviationScale: 30,
  refinedScale: 13,
  turnPerSecond: 60,
  switchCost: 3,
  postureCost: 2,
  floor: 1.4,
  cap: 4,
  minSeen: 2.2,
  heightWindow: 5,
};

const VIAS: Contact[] = ["feet", "hands", "hips"];

/**
 * 1. Main directions: the anchors do not move, so over the video each half points in about the same
 *    direction. The two directions whose surroundings hold a line most often win.
 * 2. Contact: feet, hands or hips per sample (Viterbi with a switching cost and a posture prior).
 * 3. Per half the direction over time (Viterbi: line-like, near the main direction, slow change).
 * 4. The V gets steeper the lower the athlete is. From the samples where a half was clearly seen,
 *    its direction is calculated from the athlete's height nearby in time; step 3 is then repeated
 *    close to that calculated direction. So a half hidden for a moment still points the right way,
 *    and a branch that looks like a line does not win.
 *
 * `cameraY(time)` is the background's vertical movement (frame widths), to get the real height.
 * Returns one estimate per observation, or null where there is no contact point.
 */
export function trackLine(
  obs: LineObservation[],
  cameraY: (time: number) => number = () => 0,
  options: Partial<LineTrackOptions> = {},
): (LineEstimate | null)[] {
  const o = { ...defaultLineTrackOptions, ...options };
  const first = obs.find((x) => x.contacts.length);
  if (!first) return obs.map(() => null);
  const dirs = first.contacts[0].scores.length;
  const step = 360 / dirs;
  const T = obs.length;
  const mod = (i: number) => ((i % dirs) + dirs) % dirs;
  const R = Math.round(o.maxDeviation / step);

  /** Evidence per direction: nothing for noise, capped, widened by one step. */
  const evidence = obs.map((x) =>
    VIAS.map((v) => {
      const c = x.contacts.find((k) => k.via === v);
      if (!c) return null;
      const e = c.scores.map((s) => Math.min(o.cap, Math.max(0, s - o.floor)));
      return e.map((s, i) => Math.max(s, 0.8 * e[mod(i + 1)], 0.8 * e[mod(i - 1)]));
    }),
  );
  const windowMax = (e: number[], d: number) => {
    let best = 0;
    for (let k = -R; k <= R; k++) best = Math.max(best, e[mod(d + k)] * (1 - 0.5 * (Math.abs(k) / R) ** 2));
    return best;
  };

  // 1. Main directions
  const votes = new Array<number>(dirs).fill(0);
  for (let t = 0; t < T; t++) {
    const upright = Math.abs(obs[t].tilt) < 60;
    const e = evidence[t][upright ? 0 : 1] ?? evidence[t][0] ?? evidence[t][1];
    if (e) for (let i = 0; i < dirs; i++) votes[i] += windowMax(e, i);
  }
  const apart = (i: number, j: number) => {
    const d = Math.abs(i - j) % dirs;
    return Math.min(d, dirs - d) * step;
  };
  let main: [number, number] = [0, dirs >> 1];
  let bestPair = -Infinity;
  for (let i = 0; i < dirs; i++) {
    for (let j = i + 1; j < dirs; j++) {
      const open = apart(i, j);
      if (open < o.minOpening) continue;
      // The two halves of a taut line are nearly opposite each other
      const v = (votes[i] + votes[j]) * (1 - 0.2 * ((180 - open) / 70) ** 2);
      if (v > bestPair) {
        bestPair = v;
        main = [i, j];
      }
    }
  }

  // 2. Contact per sample
  const gain = obs.map((x, t) =>
    VIAS.map((v, c) => {
      const e = evidence[t][c];
      if (!e) return -20;
      // Does this contact suit the posture? 0 = yes, 1 = hardly
      const odd =
        v === "feet" ? (x.feetDown > 0.5 ? 0 : x.feetDown > 0 ? 0.5 : 1) : v === "hands" ? (x.handsUp > 0.5 ? 0.2 : x.handsUp > -0.3 ? 0.7 : 1.2) : 1;
      return windowMax(e, main[0]) + windowMax(e, main[1]) - odd * o.postureCost;
    }),
  );
  const choice = viterbi(T, VIAS.length, (t, c) => -gain[t][c], (_, a, b) => (a === b ? 0 : o.switchCost));

  // Height of the contact against the background: what the direction depends on
  const height = obs.map((x, t) => {
    const c = x.contacts.find((k) => k.via === VIAS[choice[t]]);
    return c ? c.point[1] - cameraY(x.time) : NaN;
  });

  // 3. and 4. Direction per half, as continuous angle offsets from the main direction
  const K = 2 * R + 1;
  const halves = main.map((d) => {
    const run = (expected: number[] | null) =>
      viterbi(
        T,
        K,
        (t, k) => {
          const e = evidence[t][choice[t]];
          const off = (k - R) * step;
          const far = expected ? (off - expected[t]) / o.refinedScale : off / o.deviationScale;
          return -(e ? e[mod(d + k - R)] : 0) + Math.min(far * far, 9);
        },
        (t, a, b) => {
          const dt = Math.max(1 / 30, obs[t].time - obs[t - 1].time);
          // After a gap or a cut the direction is free again
          if (dt > 1) return 0;
          return (((a - b) * step) / Math.max(1.5 * step, o.turnPerSecond * dt)) ** 2;
        },
      );
    let path = run(null);
    let expected: number[] | null = null;
    for (let pass = 0; pass < 2; pass++) {
      expected = fitToHeight(
        obs.map((x) => x.time),
        height,
        path.map((k) => (k - R) * step),
        path.map((k, t) => evidence[t][choice[t]]?.[mod(d + k - R)] ?? 0),
        o.heightWindow,
      ).map((v) => Math.max(-o.maxDeviation, Math.min(o.maxDeviation, v)));
      path = run(expected);
    }
    return { path, expected: expected! };
  });

  // Seen: line-like over neighbouring samples, not just once
  const strength = halves.map(({ path }, i) =>
    path.map((k, t) => {
      const c = obs[t].contacts.find((q) => q.via === VIAS[choice[t]]);
      if (!c) return 0;
      const at = mod(main[i] + k - R);
      return Math.max(c.scores[at], c.scores[mod(at + 1)], c.scores[mod(at - 1)]);
    }),
  );

  return obs.map((x, t) => {
    const c = x.contacts.find((k) => k.via === VIAS[choice[t]]);
    if (!c) return null;
    const lines = halves.map(({ path, expected }, i) => {
      const near = [t - 1, t, t + 1].filter((q) => q >= 0 && q < T && Math.abs(obs[q].time - x.time) < 0.25).map((q) => strength[i][q]).sort((a, b) => a - b);
      const seen = near[near.length >> 1] >= o.minSeen && strength[i][t] >= o.floor;
      // The best of the neighbouring direction steps
      let at = mod(main[i] + path[t] - R);
      for (const n of [at + 1, at - 1]) if (c.scores[mod(n)] > c.scores[at]) at = mod(n);
      const angle = seen ? at * step : main[i] * step + expected[t];
      return { angle: (angle + 360) % 360, shift: seen ? c.shifts[at] : 0, seen };
    });
    return {
      contact: apex(c.point, lines, x.torso),
      angles: [lines[0].angle, lines[1].angle],
      start: 0.35 * x.torso,
      reach: 0.35,
      score: Math.round(((strength[0][t] + strength[1][t]) / 2) * 100) / 100,
      via: c.via,
      seen: [lines[0].seen, lines[1].seen],
    };
  });
}

/** Where the two halves meet: closest point to both, held near the pose's contact point. */
function apex(p: [number, number], lines: { angle: number; shift: number; seen: boolean }[], torso: number): [number, number] {
  // Minimise the squared distances to the lines + 0.05 × the squared distance to p (relative to p)
  let [a, b, d, u, v] = [0.05, 0, 0.05, 0, 0];
  for (const l of lines) {
    if (!l.seen) continue;
    const r = (l.angle * Math.PI) / 180;
    const nx = -Math.sin(r);
    const ny = Math.cos(r);
    a += nx * nx;
    b += nx * ny;
    d += ny * ny;
    u += nx * l.shift;
    v += ny * l.shift;
  }
  const det = a * d - b * b;
  let dx = (u * d - v * b) / det;
  let dy = (a * v - b * u) / det;
  const max = 0.6 * torso;
  const len = Math.hypot(dx, dy);
  if (len > max) {
    dx *= max / len;
    dy *= max / len;
  }
  return [Math.round((p[0] + dx) * 1e4) / 1e4, Math.round((p[1] + dy) * 1e4) / 1e4];
}

/** Cheapest path through `states` states over T steps. */
function viterbi(T: number, states: number, data: (t: number, s: number) => number, move: (t: number, from: number, to: number) => number): number[] {
  let cost = Array.from({ length: states }, (_, s) => data(0, s));
  const back: Int16Array[] = [new Int16Array(states)];
  for (let t = 1; t < T; t++) {
    const next = new Array<number>(states);
    const from = new Int16Array(states);
    for (let s = 0; s < states; s++) {
      let best = Infinity;
      for (let q = 0; q < states; q++) {
        const c = cost[q] + move(t, q, s);
        if (c < best) {
          best = c;
          from[s] = q;
        }
      }
      next[s] = best + data(t, s);
    }
    cost = next;
    back.push(from);
  }
  let s = cost.indexOf(Math.min(...cost));
  const path = new Array<number>(T).fill(0);
  for (let t = T - 1; t >= 0; t--) {
    path[t] = s;
    s = back[t][s];
  }
  return path;
}

/**
 * Direction offset expected at each time from the height at that time: weighted straight-line fit
 * offset = a + b · height over the samples nearby in time.
 */
export function fitToHeight(times: number[], height: number[], offset: number[], weight: number[], window: number): number[] {
  return times.map((t, i) => {
    let [w, wh, wo, whh, who] = [0, 0, 0, 0, 0];
    const h0 = Number.isFinite(height[i]) ? height[i] : 0;
    for (let j = 0; j < times.length; j++) {
      const dt = (times[j] - t) / window;
      if (Math.abs(dt) > 2.5 || !Number.isFinite(height[j]) || !(weight[j] > 0)) continue;
      const q = weight[j] * Math.exp((-dt * dt) / 2);
      const h = height[j] - h0;
      w += q;
      wh += q * h;
      wo += q * offset[j];
      whh += q * h * h;
      who += q * h * offset[j];
    }
    if (w < 1e-6) return 0;
    // Little spread in height: rather the mean than a wild slope
    const varH = whh - (wh * wh) / w + 0.002 * w;
    const slope = (who - (wh * wo) / w) / varH;
    return wo / w - slope * (wh / w);
  });
}

/**
 * Puts the line estimates onto the pose frames. Frames between two estimates get a line in between
 * them if both touch the body at the same place.
 */
export function fillLines(frames: { time: number; line?: LineEstimate }[], times: number[], lines: (LineEstimate | null)[]): void {
  let i = 0;
  for (const f of frames) {
    while (i + 1 < times.length && times[i + 1] <= f.time + 1e-4) i++;
    const a = lines[i];
    if (!a || times[i] > f.time + 1e-4) continue;
    if (f.time - times[i] < 1e-3) {
      f.line = a;
      continue;
    }
    const b = lines[i + 1];
    if (!b || times[i + 1] - times[i] > 0.3) continue;
    const q = (f.time - times[i]) / (times[i + 1] - times[i]);
    const line = mixLines(a, b, q);
    if (line) f.line = line;
  }
}

/** The line between two estimates, `q` = 0 (a) … 1 (b). None while it moves from one body part to another. */
export function mixLines(a: LineEstimate, b: LineEstimate, q: number): LineEstimate | undefined {
  if (a.via !== b.via) return undefined;
  const mix = (u: number, v: number) => Math.round((u + (v - u) * q) * 1e4) / 1e4;
  const turn = (u: number, v: number) => (mix(u, u + (((v - u + 540) % 360) - 180)) + 360) % 360;
  return {
    ...a,
    contact: [mix(a.contact[0], b.contact[0]), mix(a.contact[1], b.contact[1])],
    angles: [turn(a.angles[0], b.angles[0]), turn(a.angles[1], b.angles[1])],
    seen: a.seen && b.seen ? [a.seen[0] && b.seen[0], a.seen[1] && b.seen[1]] : a.seen,
  };
}
