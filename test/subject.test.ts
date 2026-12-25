import { describe, expect, it } from "vitest";
import type { FrameFeed } from "../src/analysis/frameFeed";
import { coverTiles, lookOf, mergeBoxes, sameLook, type PersonBox, type PersonDetector } from "../src/analysis/pose/person";
import { chooseSubject, groupPeople, personAt, type PersonFrame } from "../src/analysis/pose/subject";

/** 16 × 32 px picture: the upper half in one colour, the lower half in another. */
const person = (top: number[], bottom: number[]) => {
  const px: number[] = [];
  for (let y = 0; y < 32; y++) for (let x = 0; x < 16; x++) px.push(...(y < 16 ? top : bottom), 255);
  return lookOf(px);
};
const SKIN = [200, 150, 120];
const RED = [180, 30, 40];
const DARK = [30, 30, 35];
const WHITE = [230, 230, 230];
const athlete = person(SKIN, DARK);
const other = person(RED, WHITE);
const box = (x: number, y: number, look: number[], h = 0.2): PersonBox => ({ x, y, w: h / 2, h, score: 0.7, look });

describe("looks", () => {
  it("tells people apart and recognises them upside down", () => {
    expect(sameLook(athlete, athlete)).toBeCloseTo(1);
    expect(sameLook(athlete, person(DARK, SKIN))).toBeGreaterThan(0.9);
    expect(sameLook(athlete, other)).toBeLessThan(0.5);
  });
});

describe("mergeBoxes / coverTiles", () => {
  it("keeps the whole box instead of the one cut off by a tile", () => {
    const whole = { x: 0.5, y: 0.5, w: 0.1, h: 0.2, score: 0.6, cut: false };
    const part = { x: 0.5, y: 0.45, w: 0.1, h: 0.1, score: 0.9, cut: true };
    expect(mergeBoxes([part, whole])).toEqual([{ x: 0.5, y: 0.5, w: 0.1, h: 0.2, score: 0.6 }]);
  });
  it("covers portrait frames from top to bottom", () => {
    const tiles = coverTiles(1080, 1920);
    expect(Math.min(...tiles.map((t) => t.y - t.size / 2))).toBeCloseTo(0);
    expect(Math.max(...tiles.map((t) => t.y + t.size / 2))).toBeCloseTo(1920 / 1080);
  });
});

/** The athlete bounces in the middle; somebody else appears at the top edge in some frames. */
const frames = (n: number, otherIn: (i: number) => boolean, otherAt: (i: number) => [number, number]): PersonFrame[] =>
  Array.from({ length: n }, (_, i) => ({
    time: i,
    boxes: [box(0.5, 0.8 + 0.15 * (i % 2 ? 1 : -1), athlete), ...(otherIn(i) ? [box(...otherAt(i), other)] : [])],
  }));

describe("chooseSubject", () => {
  it("takes the one who is always there, not the one who bounces in now and then", () => {
    const f = frames(20, (i) => i % 5 === 0, () => [0.6, 0.15]);
    expect(groupPeople(f)).toHaveLength(2);
    const { people, clear } = chooseSubject(f, 16 / 9);
    expect(clear).toBe(true);
    expect(people[0].sightings).toHaveLength(20);
  });
  it("asks when two people are visible all the time", () => {
    const { clear } = chooseSubject(frames(20, () => true, (i) => [0.4, 0.9 + 0.15 * (i % 2 ? 1 : -1)]), 16 / 9);
    expect(clear).toBe(false);
  });
  it("asks when nobody is found", () => {
    expect(chooseSubject([{ time: 0, boxes: [] }], 1)).toEqual({ people: [], clear: false });
  });
});

describe("personAt", () => {
  const f = frames(20, () => true, () => [0.8, 0.3]);
  const feed = { width: 1080, height: 1920, seek: async (t: number) => t } as unknown as FrameFeed;
  const detector: PersonDetector = { detect: () => f[4].boxes, ready: async () => undefined, close: () => undefined };
  it("returns everything that belongs to the person the user tapped", async () => {
    const p = await personAt(feed, detector, f, { time: 4, x: 0.8, y: 0.33 });
    expect(p!.sightings).toHaveLength(20);
    expect(sameLook(p!.look, other)).toBeGreaterThan(0.95);
  });
  it("returns nothing for a tap on the background", async () => {
    expect(await personAt(feed, detector, f, { time: 4, x: 0.1, y: 1.5 })).toBeNull();
  });
});
