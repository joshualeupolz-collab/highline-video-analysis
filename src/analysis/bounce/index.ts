/** Entry point: findBounces(videoFile) → the bottom of every bounce. */
import { readFrames, type ExactFrameInfo } from "../exactFrames";
import type { AnalysisResult } from "../types";
import { pickBounces, type PickOptions } from "./pick";
import { HeightTracker, type HeightTrack, type TrackOptions } from "./track";

export interface FindBouncesOptions {
  track?: Partial<TrackOptions>;
  pick?: Partial<PickOptions>;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  forceSeek?: boolean;
}

export const BOUNCE_FPS = 15;
export const BOUNCE_SIZE = 160;

export type BounceResult = AnalysisResult & { info: ExactFrameInfo; body: HeightTrack };

export async function findBounces(file: Blob, o: FindBouncesOptions = {}): Promise<BounceResult> {
  const tracker = new HeightTracker(o.track);
  const info = await readFrames(file, (frame) => tracker.push(frame), {
    fps: BOUNCE_FPS,
    size: BOUNCE_SIZE,
    signal: o.signal,
    forceSeek: o.forceSeek,
    onProgress: (f) => o.onProgress?.(0.6 * f),
  });
  // In small steps, so that the page stays usable
  const steps = tracker.steps();
  let pause = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return { ...bouncesOf(step.value, info.duration, o.pick), info };
    if (performance.now() - pause > 40) {
      o.onProgress?.(0.6 + 0.4 * step.value);
      await new Promise((r) => setTimeout(r));
      if (o.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      pause = performance.now();
    }
  }
}

/** From the tracked height to the cut points and the chart signals. */
export function bouncesOf(body: HeightTrack, duration: number, pick?: Partial<PickOptions>): AnalysisResult & { body: HeightTrack } {
  const { cutPoints, period, height, rate } = pickBounces(body.times, body.y, body.shot, duration, pick);
  return { cutPoints, period, body, signals: { rate, t0: 0, height, motion: [], camVy: [], cuts: body.cuts } };
}
