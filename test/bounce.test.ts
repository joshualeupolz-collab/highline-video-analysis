import { describe, expect, it } from "vitest";
import { cameraShift, pyramid } from "../src/analysis/bounce/camera";
import { pickBounces } from "../src/analysis/bounce/pick";
import { HeightTracker } from "../src/analysis/bounce/track";
import { graySize, shrink, turn } from "../src/analysis/exactFrames";
import type { GrayFrame } from "../src/analysis/types";

/** A scene with smooth random texture, seen by a camera at (cx, cy), with a dark "athlete" in it. */
const W = 160;
const H = 160;
const noise = (() => {
  let seed = 7;
  const n = 128;
  const grid = Float64Array.from({ length: n * n }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 160 + 60);
  return (x: number, y: number) => {
    const u = x / 5 + 1000 * n;
    const v = y / 5 + 1000 * n;
    const i = Math.floor(u);
    const j = Math.floor(v);
    const at = (a: number, b: number) => grid[(b % n) * n + (a % n)];
    const f = u - i;
    const g = v - j;
    return (at(i, j) * (1 - f) + at(i + 1, j) * f) * (1 - g) + (at(i, j + 1) * (1 - f) + at(i + 1, j + 1) * f) * g;
  };
})();

function scene(time: number, cx: number, cy: number, athlete: { x: number; y: number; w: number; h: number } | null, offset = 0): GrayFrame {
  const data = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = x + cx;
      const sy = y + cy;
      const inside = athlete && Math.abs(sx - athlete.x) < athlete.w / 2 && Math.abs(sy - athlete.y) < athlete.h / 2;
      data[y * W + x] = inside ? 20 : noise(sx + offset, sy);
    }
  }
  return { data, width: W, height: H, time };
}

const T = 3.2;
/** Lowest at 1, 1 + T, 1 + 2T … (y grows downwards). */
const heightAt = (t: number, amp: number) => 80 + amp * Math.cos((2 * Math.PI * (t - 1)) / T);

function run(camera: (t: number) => [number, number], amp: number, size = { w: 8, h: 24 }, seconds = 11, fps = 15, cutAt = Infinity) {
  const tracker = new HeightTracker();
  for (let i = 0; i < seconds * fps; i++) {
    const t = i / fps;
    const [cx, cy] = camera(t);
    tracker.push(scene(t, cx, cy, { x: 80, y: heightAt(t, amp), ...size }, t >= cutAt ? 300 : 0));
  }
  const h = tracker.finish();
  return { h, r: pickBounces(h.times, h.y, h.shot, seconds) };
}

const expectBottoms = (found: { time: number }[], truth: number[]) => {
  expect(found.map((c) => c.time).length).toBe(truth.length);
  truth.forEach((t, i) => expect(Math.abs(found[i].time - t)).toBeLessThan(0.15));
};

describe("camera movement by vote", () => {
  it("finds the shift of the background although a big athlete stands still in the picture", () => {
    const a = scene(0, 0, 0, { x: 80, y: 80, w: 60, h: 120 });
    const b = scene(0, 6, -9, { x: 86, y: 71, w: 60, h: 120 });
    const s = cameraShift(pyramid(a), pyramid(b));
    expect(s.dx).toBeCloseTo(-6, 0);
    expect(s.dy).toBeCloseTo(9, 0);
  });
});

describe("bounces", () => {
  const truth = [1, 1 + T, 1 + 2 * T, 1 + 3 * T];
  it("fixed camera", () => expectBottoms(run(() => [0, 0], 40).r.cutPoints, truth));
  it("camera that follows the athlete", () => {
    expectBottoms(run((t) => [0, heightAt(t, 60) - 80], 60).r.cutPoints, truth);
  });
  it("camera that follows only half way and pans", () => {
    expectBottoms(run((t) => [6 * t, 0.5 * (heightAt(t, 50) - 80)], 50).r.cutPoints, truth);
  });
  it("gives the same answer for the same frames", () => {
    expect(run(() => [0, 0], 40).r).toEqual(run(() => [0, 0], 40).r);
  });
  it("starts a new shot at a hard cut", () => {
    const { h } = run(() => [0, 0], 40, undefined, 11, 15, 5);
    expect(h.cuts).toHaveLength(1);
    expect(h.cuts[0]).toBeCloseTo(5, 1);
  });
  it("finds nothing when nobody bounces", () => {
    const times = Array.from({ length: 100 }, (_, i) => i / 10);
    expect(pickBounces(times, times.map(() => 50), times.map(() => 0), 10).cutPoints).toEqual([]);
  });
  it("keeps a bottom at the very start, and one just before a cut", () => {
    const times = Array.from({ length: 96 }, (_, i) => i / 10);
    const y = times.map((t) => 40 * Math.cos((2 * Math.PI * t) / T));
    const shot = times.map((t) => (t < 6.8 ? 0 : 1));
    const found = pickBounces(times, y, shot, 9.6).cutPoints.map((c) => c.time);
    expect(found[0]).toBeLessThan(0.2);
    expect(found.some((t) => Math.abs(t - 3.2) < 0.1)).toBe(true);
    expect(found.some((t) => Math.abs(t - 6.4) < 0.15)).toBe(true);
  });
});

describe("exact frames", () => {
  it("keeps the shape, with the shorter side at the wanted size", () => {
    expect(graySize(720, 1280, 160)).toEqual({ width: 160, height: 284 });
    expect(graySize(1920, 1080, 160)).toEqual({ width: 284, height: 160 });
  });
  it("averages blocks, also with 10 bits per pixel", () => {
    expect([...shrink(Uint8Array.from([9, 10, 20, 30, 40, 9, 30, 40, 50, 60]), 1, 5, 4, 2, 2, 1)]).toEqual([25, 45]);
    expect([...shrink(Uint8Array.from([0, 2, 0, 2]), 0, 4, 2, 1, 1, 1, 4)]).toEqual([128]);
  });
  it("turns pictures clockwise", () => {
    const a = Float32Array.from([1, 2, 3, 4, 5, 6]); // 3 × 2
    expect([...turn(a, 3, 2, 90)]).toEqual([4, 1, 5, 2, 6, 3]);
    expect([...turn(a, 3, 2, 180)]).toEqual([6, 5, 4, 3, 2, 1]);
    expect([...turn(a, 3, 2, 270)]).toEqual([3, 6, 2, 5, 1, 4]);
    expect([...turn(a, 3, 2, 0, true)]).toEqual([3, 2, 1, 6, 5, 4]);
  });
});
