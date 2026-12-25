/**
 * Decides which person in the video is meant. One video shows one athlete; other people may bounce
 * on neighbouring lines, stand around or film. People are found in frames spread over the whole
 * video, grouped by how they look, and rated by how long they are visible, how big and central they
 * are and whether they move up and down like someone on a bouncing line.
 */
import type { FrameFeed } from "../frameFeed";
import { coverTiles, sameLook, type PersonBox, type PersonDetector } from "./person";

export interface PersonFrame {
  time: number;
  boxes: PersonBox[];
  /** Where the background has moved to by now (frame-width units), to see who really moves. */
  camera?: [number, number];
}

/** One person seen in several frames. */
export interface Person {
  /** Typical look: mean of the sightings' colour histograms. */
  look: number[];
  sightings: { time: number; box: PersonBox }[];
  /** Share of the looked-at frames in which this person was found. */
  presence: number;
  /** Vertical movement against the background, in body heights. */
  bounce: number;
  /** Rating as the video's main person, 0..1. */
  score: number;
}

export interface SubjectChoice {
  /** Most likely first. */
  people: Person[];
  /** Is the first one clearly the main person? If not, better ask. */
  clear: boolean;
  /** Asked again, because nobody was found where the user pointed. */
  missed?: boolean;
}

/** A click of the user: this person is meant. Frame-width units, seconds. */
export interface SubjectPoint {
  time: number;
  x: number;
  y: number;
}

/** From this likeness on two sightings can be the same person. */
const SAME = 0.72;

function meanLook(s: Person["sightings"]): number[] {
  const n = s[0].box.look.length;
  const out = new Array<number>(n).fill(0);
  let sum = 0;
  for (const { box } of s) {
    sum += box.score;
    for (let i = 0; i < n; i++) out[i] += box.look[i] * box.score;
  }
  return out.map((v) => v / sum);
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];

/** Groups sightings into people: the two most alike groups are merged until none are alike enough. */
export function groupPeople(frames: PersonFrame[]): Person["sightings"][] {
  let groups = frames.flatMap((f) => f.boxes.map((box) => [{ time: f.time, box }]));
  let looks = groups.map(meanLook);
  const size = (g: Person["sightings"]) => median(g.map((s) => Math.max(s.box.w, s.box.h)));
  for (;;) {
    let best = SAME;
    let pair: [number, number] | null = null;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        // The same person cannot be in one picture twice
        if (groups[i].some((a) => groups[j].some((b) => a.time === b.time))) continue;
        const ratio = Math.abs(Math.log(size(groups[i]) / size(groups[j])));
        const like = sameLook(looks[i], looks[j]) - 0.15 * Math.max(0, ratio - 0.4);
        if (like > best) {
          best = like;
          pair = [i, j];
        }
      }
    }
    if (!pair) return groups;
    const merged = [...groups[pair[0]], ...groups[pair[1]]].sort((a, b) => a.time - b.time);
    groups = groups.filter((_, k) => k !== pair![0] && k !== pair![1]);
    looks = looks.filter((_, k) => k !== pair![0] && k !== pair![1]);
    groups.push(merged);
    looks.push(meanLook(merged));
  }
}

export function chooseSubject(frames: PersonFrame[], height: number): SubjectChoice {
  const camera = new Map(frames.map((f) => [f.time, f.camera ?? [0, 0]]));
  const groups = groupPeople(frames);
  const biggest = Math.max(1e-6, ...groups.map((g) => median(g.map((s) => s.box.h * s.box.w))));
  const people = groups.map((sightings): Person => {
    const h = median(sightings.map((s) => s.box.h));
    const ys = sightings.map((s) => s.box.y - camera.get(s.time)![1]);
    // Typical change between sightings: tells bouncing from a slow drift of the camera path
    const steps = ys.slice(1).map((y, i) => Math.abs(y - ys[i]));
    const bounce = steps.length ? median(steps) / h : 0;
    const presence = sightings.length / frames.length;
    const confidence = sightings.reduce((a, s) => a + s.box.score, 0) / sightings.length;
    const central = sightings.reduce((a, s) => {
      const dx = (s.box.x - 0.5) / 0.5;
      const dy = (s.box.y - height / 2) / (height / 2);
      return a + Math.exp(-(dx * dx + 0.5 * dy * dy));
    }, 0) / sightings.length;
    const area = median(sightings.map((s) => s.box.h * s.box.w)) / biggest;
    const score = presence * (0.5 + 0.5 * confidence) * (0.5 + 0.5 * central) * (0.5 + 0.5 * Math.sqrt(area)) * (0.4 + 0.6 * Math.min(1, bounce / 0.4));
    return { look: meanLook(sightings), sightings, presence, bounce, score };
  });
  people.sort((a, b) => b.score - a.score);
  const [first, second] = people;
  // Unclear: somebody else is rated nearly as high, or nobody was seen often enough
  const together = second ? second.sightings.filter((s) => first.sightings.some((q) => q.time === s.time)).length : 0;
  const clear = !!first && first.sightings.length >= 3 && first.presence >= 0.4 && (!second || second.score < 0.5 * first.score || together < 2);
  return { people, clear };
}

/** Looks for people in `count` frames spread over the video; `offset` 0..1 shifts them, to look at others. */
export async function findPeople(
  feed: FrameFeed,
  detector: PersonDetector,
  o: { count: number; offset?: number; camera?: (time: number) => [number, number]; onProgress?: (f: number) => void; signal?: AbortSignal },
): Promise<PersonFrame[]> {
  const frames: PersonFrame[] = [];
  for (let i = 0; i < o.count; i++) {
    if (o.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const time = await feed.seek((feed.duration * (i + (o.offset ?? 0.25))) / o.count);
    await detector.ready();
    frames.push({ time, boxes: detector.detect(coverTiles(feed.width, feed.height)), camera: o.camera?.(time) });
    o.onProgress?.((i + 1) / o.count);
  }
  return frames;
}

/** The person at the place the user clicked, with everything that belongs to them in the other frames. */
export async function personAt(
  feed: FrameFeed,
  detector: PersonDetector,
  frames: PersonFrame[],
  click: SubjectPoint,
): Promise<Person | null> {
  const H = feed.height / feed.width;
  const time = await feed.seek(click.time);
  await detector.ready();
  const near = (b: PersonBox) => Math.hypot(Math.max(0, Math.abs(click.x - b.x) - b.w / 2), Math.max(0, Math.abs(click.y - b.y) - b.h / 2));
  let boxes: PersonBox[] = [];
  let hit: PersonBox | undefined;
  // Whole frame first, then closer and closer around the click for tiny people. A finger is not
  // precise: the nearest person within reach counts.
  for (const size of [0, 0.6, 0.35, 0.2]) {
    boxes = detector.detect(size ? [{ x: click.x, y: click.y, size: size * Math.min(1, H) }] : coverTiles(feed.width, feed.height));
    hit = boxes.filter((b) => near(b) < 0.04).sort((a, b) => near(a) - near(b) || a.w * a.h - b.w * b.h)[0];
    if (hit) break;
  }
  if (!hit) return null;
  const all = [...frames.filter((f) => Math.abs(f.time - time) > 1e-3), { time, boxes, camera: [0, 0] as [number, number] }];
  const person = chooseSubject(all, H).people.find((p) => p.sightings.some((s) => s.box === hit));
  return person ?? null;
}
