import { describe, expect, it } from "vitest";
import { fillLines, trackLine, type LineEstimate } from "../src/analysis/pose/line";
import type { LineObservation } from "../src/analysis/pose/lineObserver";
import { capsuleMask, lineImage, rayScores } from "../src/analysis/pose/lineRays";

const W = 480;
const H = 640;
/** Noisy picture with 3 px wide coloured half lines from (cx, cy). */
function picture(lines: { cx: number; cy: number; angle: number; rgb: number[] }[]) {
  let seed = 3;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 40 - 20;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const n = rnd();
    data.set([90 + n, 120 + n, 80 + n, 255], i * 4);
  }
  for (const l of lines) {
    const ux = Math.cos((l.angle * Math.PI) / 180);
    const uy = Math.sin((l.angle * Math.PI) / 180);
    for (let r = 0; r < 500; r += 0.5) {
      for (const s of [-1, 0, 1]) {
        const x = Math.round(l.cx + r * ux - s * uy);
        const y = Math.round(l.cy + r * uy + s * ux);
        if (x >= 0 && x < W && y >= 0 && y < H) data.set([...l.rgb, 255], (y * W + x) * 4);
      }
    }
  }
  return lineImage(data, W, H);
}
const best = (scores: number[], from: number, to: number) => {
  const step = 360 / scores.length;
  let at = -1;
  scores.forEach((s, i) => {
    if (i * step >= from && i * step <= to && (at < 0 || s > scores[at])) at = i;
  });
  return { angle: at * step, score: scores[at] };
};
const RED = [170, 60, 60];

describe("rayScores", () => {
  it("finds a V from a contact point that is a little beside the line", () => {
    const img = picture([{ cx: 240, cy: 300, angle: 15, rgb: RED }, { cx: 240, cy: 300, angle: 170, rgb: RED }]);
    const r = rayScores(img, [0.5, 306 / W], 0.1);
    const a = best(r.scores, 0, 90);
    const b = best(r.scores, 90, 270);
    expect(Math.abs(a.angle - 15)).toBeLessThanOrEqual(3);
    expect(Math.abs(b.angle - 170)).toBeLessThanOrEqual(3);
    expect(Math.min(a.score, b.score)).toBeGreaterThan(3);
    // The line is 6 px above the contact point
    expect(r.shifts[Math.round(a.angle / 2.4)] * W).toBeLessThan(-3);
  });

  it("gives nothing line-like in noise", () => {
    expect(Math.max(...rayScores(picture([]), [0.5, 0.6], 0.1).scores)).toBeLessThan(2);
  });

  it("ignores what was there before the line moved, and what the body covers", () => {
    const branch = { cx: 240, cy: 300, angle: 40, rgb: [30, 30, 30] };
    const now = picture([branch, { cx: 240, cy: 300, angle: 200, rgb: RED }]);
    const earlier = picture([branch, { cx: 240, cy: 360, angle: 200, rgb: RED }]);
    const plain = rayScores(now, [0.5, 300 / W], 0.1);
    const clean = rayScores(now, [0.5, 300 / W], 0.1, null, { image: earlier, mask: null, dx: 0, dy: 0 });
    expect(best(plain.scores, 30, 50).score).toBeGreaterThan(3);
    expect(best(clean.scores, 30, 50).score).toBeLessThan(0.4 * best(plain.scores, 30, 50).score);
    expect(best(clean.scores, 190, 210).score).toBeGreaterThan(3);
    const arm = capsuleMask(W, H, [{ a: [0.5, 300 / W], b: [1, 0.95 + 300 / W - 0.53], r: 0.06 }]);
    expect(best(rayScores(now, [0.5, 300 / W], 0.1, arm).scores, 36, 44).score).toBeLessThan(2);
  });
});

describe("trackLine", () => {
  const D = 180; // 2° steps
  const scores = (peaks: number[]) => {
    const s = Array.from({ length: D }, (_, i) => 1 + (i % 3) * 0.1);
    for (const p of peaks) s[Math.round(p / 2) % D] = 6;
    return s;
  };
  const sample = (i: number, feet: number[], hands: number[], hanging = false): LineObservation => ({
    time: i / 10,
    torso: 0.1,
    tilt: hanging ? 170 : 0,
    feetDown: hanging ? -1 : 1.5,
    handsUp: hanging ? 1 : 0,
    contacts: [
      { via: "feet", point: [0.5, 0.6], scores: scores(feet), shifts: new Array(D).fill(0) },
      { via: "hands", point: [0.5, 0.3], scores: scores(hands), shifts: new Array(D).fill(0) },
    ],
  });
  const off = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
  const near = (angles: number[], want: number[], tolerance = 3) => want.every((w) => angles.some((a) => off(a, w) <= tolerance));

  it("keeps a steady line and ignores a one-frame distraction", () => {
    const obs = Array.from({ length: 20 }, (_, i) => (i === 10 ? sample(i, [], [90, 270]) : sample(i, [340, 200], [])));
    const lines = trackLine(obs);
    expect(lines[5]).toMatchObject({ via: "feet", seen: [true, true] });
    expect(lines[10]).toMatchObject({ via: "feet", seen: [false, false] });
    for (const l of lines) expect(near(l!.angles, [340, 200])).toBe(true);
  });

  it("moves the contact to the hands while hanging", () => {
    const obs = Array.from({ length: 40 }, (_, i) => (i >= 15 && i < 30 ? sample(i, [], [340, 200], true) : sample(i, [340, 200], [])));
    const via = trackLine(obs).map((l) => l?.via);
    expect([via[5], via[22], via[36]]).toEqual(["feet", "hands", "feet"]);
  });

  it("calculates a hidden half from the athlete's height", () => {
    // Bouncing: the lower the feet, the steeper the right half. It is hidden now and then, and a
    // branch shows up instead.
    const obs = Array.from({ length: 80 }, (_, i) => {
      const h = Math.sin(i / 5);
      const right = 330 - 14 * h;
      const s = sample(i, i % 13 >= 10 ? [200, 5] : [200, right], []);
      s.contacts = s.contacts.map((c) => ({ ...c, point: [0.5, 0.6 + 0.1 * h] }));
      return s;
    });
    const lines = trackLine(obs);
    const errors = lines.map((l, i) => Math.min(...l!.angles.map((a) => off(a, 330 - 14 * Math.sin(i / 5)))));
    expect(errors.filter((e) => e > 6).length).toBeLessThanOrEqual(4);
  });
});

describe("fillLines", () => {
  it("puts lines in between onto the frames in between", () => {
    const line = (x: number, a: number): LineEstimate => ({ contact: [x, 0.5], angles: [a, 180], start: 0, reach: 0.3, score: 3, via: "feet", seen: [true, true] });
    const frames: { time: number; line?: LineEstimate }[] = [0, 0.05, 0.1, 0.15].map((time) => ({ time }));
    fillLines(frames, [0, 0.1], [line(0.4, 350), line(0.5, 10)]);
    expect(frames[1].line!.contact[0]).toBeCloseTo(0.45);
    expect(frames[1].line!.angles[0]).toBeCloseTo(0);
    expect(frames[2].line!.contact[0]).toBeCloseTo(0.5);
    expect(frames[3].line).toBeUndefined();
  });
});
