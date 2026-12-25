/**
 * Finds people in single frames with MediaPipe's object detector (EfficientDet-Lite0). It sees
 * whole bodies in any posture and much smaller than the pose model does, so it is used to decide
 * *who* is tracked and to find that person again when the pose is lost.
 */
import type { FrameFeed } from "../frameFeed";
import { firstReachable, loadModel, type ModelSource } from "./assets";

/** A person in one frame: centre and size of the box in frame-width units. */
export interface PersonBox {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
  /** Colours of the upper and lower half of the body (normalised histograms), to tell people apart. */
  look: number[];
}

export interface PersonDetector {
  /** People inside the given squares (frame-width units: centre x, y and side), merged. */
  detect(tiles: Tile[]): PersonBox[];
  /**
   * Call before detecting after any wait: reloads the model if the page was in the background since,
   * because a phone may then have dropped the graphics memory and the model silently finds nothing.
   */
  ready(): Promise<void>;
  close(): void;
}

export interface Tile {
  x: number;
  y: number;
  size: number;
}

const INPUT = 384;

/** Squares that cover the whole frame with overlap; `zoom` > 1 uses smaller squares for tiny people. */
export function coverTiles(width: number, height: number, zoom = 1): Tile[] {
  const H = height / width;
  const size = Math.min(1, H) / zoom;
  const along = (length: number) => {
    if (length <= size * 1.02) return [length / 2];
    const n = Math.ceil((length - size) / (size * 0.7)) + 1;
    return Array.from({ length: n }, (_, i) => size / 2 + ((length - size) * i) / (n - 1));
  };
  return along(H).flatMap((y) => along(1).map((x) => ({ x, y, size })));
}

type Detector = {
  detect(image: CanvasImageSource): {
    detections: { boundingBox?: { originX: number; originY: number; width: number; height: number }; categories: { score: number }[] }[];
  };
  close(): void;
};

export async function createPersonDetector(
  feed: FrameFeed,
  o: { wasmBases: string[]; detectorUrls: string[]; minScore: number },
): Promise<PersonDetector> {
  const { FilesetResolver, ObjectDetector } = await import("@mediapipe/tasks-vision");
  const wasm = await firstReachable(o.wasmBases, (u) => `${u}/vision_wasm_internal.js`);
  const model: ModelSource = await loadModel(o.detectorUrls);
  const create = async () => (await ObjectDetector.createFromOptions(await FilesetResolver.forVisionTasks(wasm), {
    baseOptions: { ...model, delegate: "CPU" },
    runningMode: "IMAGE",
    scoreThreshold: o.minScore,
    maxResults: 12,
    categoryAllowlist: ["person"],
  })) as unknown as Detector;
  let detector = await create();
  let stale = false;
  const onVisibility = () => {
    if (document.visibilityState === "hidden") stale = true;
  };
  document.addEventListener("visibilitychange", onVisibility);

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = INPUT;
  const ctx = canvas.getContext("2d")!;
  const small = document.createElement("canvas");
  small.width = LOOK_W;
  small.height = LOOK_H;
  const sctx = small.getContext("2d", { willReadFrequently: true })!;
  const W = feed.width;
  const H = feed.height / feed.width;

  return {
    detect(tiles) {
      const all: (Omit<PersonBox, "look"> & { cut: boolean })[] = [];
      for (const t of tiles) {
        const x0 = t.x - t.size / 2;
        const y0 = t.y - t.size / 2;
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, INPUT, INPUT);
        ctx.drawImage(feed.image, x0 * W, y0 * W, t.size * W, t.size * W, 0, 0, INPUT, INPUT);
        for (const d of detector.detect(canvas).detections) {
          const b = d.boundingBox;
          if (!b) continue;
          const k = t.size / INPUT;
          const w = b.width * k;
          const h = b.height * k;
          const x = x0 + b.originX * k + w / 2;
          const y = y0 + b.originY * k + h / 2;
          // Cut off by the tile (not by the frame): another tile shows more of this person
          const e = 0.01 * t.size;
          const cut =
            (x - w / 2 < x0 + e && x0 > e) || (y - h / 2 < y0 + e && y0 > e) ||
            (x + w / 2 > x0 + t.size - e && x0 + t.size < 1 - e) || (y + h / 2 > y0 + t.size - e && y0 + t.size < H - e);
          all.push({ x, y, w, h, score: d.categories[0].score, cut });
        }
      }
      return mergeBoxes(all).map((b) => ({ ...b, look: look(b) }));
    },
    async ready() {
      while (stale) {
        stale = false;
        const fresh = await create();
        detector.close();
        detector = fresh;
      }
    },
    close() {
      document.removeEventListener("visibilitychange", onVisibility);
      detector.close();
    },
  };

  function look(b: Omit<PersonBox, "look">): number[] {
    sctx.fillStyle = "#000";
    sctx.fillRect(0, 0, LOOK_W, LOOK_H);
    sctx.drawImage(feed.image, (b.x - b.w / 2) * W, (b.y - b.h / 2) * W, b.w * W, b.h * W, 0, 0, LOOK_W, LOOK_H);
    return lookOf(sctx.getImageData(0, 0, LOOK_W, LOOK_H).data);
  }
}

const LOOK_W = 16;
const LOOK_H = 32;
/** Limits of the colour classes: red against green, blue against yellow (relative to the brightness), brightness. */
const RED_GREEN = [-0.12, 0.06, 0.2, 0.38, 0.55];
const BLUE_YELLOW = [-0.3, -0.1, 0.05];
const BRIGHT = [60, 125, 185];
const BINS = 96;
const classOf = (limits: number[], v: number) => limits.reduce((n, l) => n + (v >= l ? 1 : 0), 0);

/** Colour histogram of the upper and lower half of a 16 × 32 px person picture; the middle counts most. */
export function lookOf(rgba: Uint8ClampedArray | number[]): number[] {
  const out = new Array<number>(BINS * 2).fill(0);
  for (let y = 2; y < LOOK_H - 2; y++) {
    for (let x = 0; x < LOOK_W; x++) {
      const i = (y * LOOK_W + x) * 4;
      const [r, g, b] = [rgba[i], rgba[i + 1], rgba[i + 2]];
      const max = Math.max(r, g, b, 30);
      const u = (x + 0.5) / LOOK_W - 0.5;
      const weight = Math.exp(-(u * u) / (2 * 0.18 * 0.18));
      const bin = classOf(RED_GREEN, (r - g) / max) * 16 + classOf(BLUE_YELLOW, (b - (r + g) / 2) / max) * 4 + classOf(BRIGHT, (r + g + b) / 3);
      out[(y < LOOK_H / 2 ? 0 : BINS) + bin] += weight;
    }
  }
  for (const s of [0, BINS]) {
    let sum = 0;
    for (let i = 0; i < BINS; i++) sum += out[s + i];
    for (let i = 0; i < BINS; i++) out[s + i] = Math.round((out[s + i] / (sum || 1)) * 1000) / 1000;
  }
  return out;
}

/**
 * Likeness of two looks, 0..1 (Bhattacharyya coefficient, mean of upper and lower body). Somebody
 * upside down has the trousers on top, so the halves are also compared crosswise.
 */
export function sameLook(a: number[], b: number[]): number {
  const n = a.length / 2;
  const half = (i: number, j: number) => {
    let s = 0;
    for (let k = 0; k < n; k++) s += Math.sqrt(a[i * n + k] * b[j * n + k]);
    return s;
  };
  return Math.max(half(0, 0) + half(1, 1), half(0, 1) + half(1, 0) - 0.05) / 2;
}

function overlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): number {
  const w = Math.min(a.x + a.w / 2, b.x + b.w / 2) - Math.max(a.x - a.w / 2, b.x - b.w / 2);
  const h = Math.min(a.y + a.h / 2, b.y + b.h / 2) - Math.max(a.y - a.h / 2, b.y - b.h / 2);
  return w > 0 && h > 0 ? (w * h) / Math.min(a.w * a.h, b.w * b.h) : 0;
}

/** Drops boxes that show the same person again; whole boxes win over ones cut off by a tile. */
export function mergeBoxes<T extends { x: number; y: number; w: number; h: number; score: number; cut: boolean }>(boxes: T[]): Omit<T, "cut">[] {
  const sorted = [...boxes].sort((a, b) => Number(a.cut) - Number(b.cut) || b.score - a.score);
  const kept: T[] = [];
  for (const b of sorted) {
    // Weak boxes touching a clear person are usually hair, shadows or the line
    if (!kept.some((q) => overlap(q, b) > (b.score < 0.6 * q.score ? 0.1 : 0.4))) kept.push(b);
  }
  return kept.map(({ cut: _, ...b }) => b);
}
