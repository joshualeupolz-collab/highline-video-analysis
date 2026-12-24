import { detectCutPoints, type DetectOptions } from "./detect";
import { MotionTracker, type MotionOptions } from "./motion";
import { cameraPath } from "./pose/camera";
import type { PoseOptions } from "./pose/landmarker";
import type { PoseTrack } from "./pose/types";
import { poseSignals, refineWithPose, type RefineOptions } from "./pose/refine";
import type { AnalysisResult, FrameMotion } from "./types";
import { openVideo, type FrameFeed } from "./frameFeed";
import { defaultFrameSourceOptions, sampleFrames, type FrameSourceOptions } from "./videoFrames";

export interface AnalyzeOptions {
  frames?: Partial<FrameSourceOptions>;
  motion?: Partial<MotionOptions>;
  detect?: Partial<DetectOptions>;
  /** Run the body pose model too (slower; loads ~20 MB of model and wasm the first time). */
  pose?: boolean | Partial<PoseOptions>;
  refine?: Partial<RefineOptions>;
  /** Called with the phase and its progress 0..1. "people" = who is in the video (only with `pose`). */
  onProgress?: (phase: "people" | "motion" | "pose", fraction: number) => void;
  signal?: AbortSignal;
}

/** Browser entry point: analyze(videoFile) → { cutPoints, period, signals, pose? }. */
export async function analyze(video: Blob | HTMLVideoElement, options: AnalyzeOptions = {}): Promise<AnalysisResult> {
  const { feed, close } = await openVideo(video);
  try {
    return await analyzeFeed(feed, options);
  } finally {
    close();
  }
}

/** The same for any source of pictures. */
export async function analyzeFeed(feed: FrameFeed, options: AnalyzeOptions = {}): Promise<AnalysisResult> {
  if (!options.pose) return (await analyzeMotion(feed, options)).result;

  const pose = await import("./pose/landmarker");
  const poseOptions: Partial<PoseOptions> = { signal: options.signal, ...(typeof options.pose === "object" ? options.pose : {}) };
  // First whom to follow: if that is unclear, the user is asked right at the start
  const subject = await pose.findSubject(feed, { onProgress: (f) => options.onProgress?.("people", f), ...poseOptions });
  let motions: FrameMotion[];
  let result: AnalysisResult;
  let track: PoseTrack;
  const { frames: frameOptions } = withDefaults(options);
  try {
    ({ motions, result } = await analyzeMotion(feed, options));
    track = await pose.trackPose(feed, motions, subject, {
      grayWidth: frameOptions.width,
      onProgress: (f) => options.onProgress?.("pose", f),
      ...poseOptions,
    });
  } finally {
    subject.detector.close();
  }
  const path = cameraPath(motions, frameOptions.width);
  return {
    ...result,
    cutPoints: refineWithPose(result.cutPoints, track, path, options.refine),
    pose: { track, signals: poseSignals(track, path, result.signals.rate, result.signals.height.length) },
  };
}

const withDefaults = (options: AnalyzeOptions) => ({ frames: { ...defaultFrameSourceOptions, ...options.frames } });

/** Approach A: camera and foreground motion → cut points. */
async function analyzeMotion(feed: FrameFeed, options: AnalyzeOptions): Promise<{ motions: FrameMotion[]; result: AnalysisResult }> {
  const tracker = new MotionTracker(options.motion);
  const motions: FrameMotion[] = [];
  const duration = await sampleFrames(
    feed,
    (frame) => {
      const m = tracker.push(frame);
      if (m) motions.push(m);
    },
    { signal: options.signal, onProgress: (f) => options.onProgress?.("motion", f), ...withDefaults(options).frames },
  );
  return { motions, result: detectCutPoints(motions, duration, options.detect) };
}
