import { interpolatePose } from "./track";
import { mixLines } from "./line";
import type { PoseFrame, PoseTrack } from "./types";

/**
 * The pose for the video frame at time `t`: the sample of exactly that frame if there is one,
 * else interpolated between the samples before and after (each at most `maxGap` seconds away).
 */
export function poseAt(track: PoseTrack, t: number, frameDuration = 1 / 30, maxGap = 0.25): PoseFrame | null {
  const frames = track.frames;
  let lo = 0;
  let hi = frames.length - 1;
  if (hi < 0) return null;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].time < t) lo = mid + 1;
    else hi = mid;
  }
  const after = frames[lo];
  const before = lo > 0 ? frames[lo - 1] : null;
  for (const f of [after, before]) if (f && Math.abs(f.time - t) < frameDuration / 2) return f;
  if (before && after && after.time > t && t - before.time <= maxGap && after.time - t <= maxGap) {
    const f = (t - before.time) / (after.time - before.time);
    const line = before.line && after.line ? mixLines(before.line, after.line, f) : undefined;
    return { time: t, points: interpolatePose(before.points, after.points, f), source: "interpolated", ...(line && { line }) };
  }
  return null;
}
