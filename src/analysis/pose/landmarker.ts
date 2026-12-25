/**
 * Browser pose tracking with MediaPipe Pose Landmarker, for one person per video. First it is
 * settled who that is (`findSubject`); then the pose model runs on a square crop around that person
 * (predicted from the last poses, else from the person detector).
 */
import type { FrameFeed } from "../frameFeed";
import type { FrameMotion } from "../types";
import { cameraAt, cameraPath } from "./camera";
import { firstReachable, loadModel } from "./assets";
import { poseBox, poseFeatures } from "./features";
import { coverTiles, createPersonDetector, sameLook, type PersonBox, type PersonDetector, type Tile } from "./person";
import { fillLines, trackLine } from "./line";
import { LineObserver, type LineObservation } from "./lineObserver";
import { lineImage } from "./lineRays";
import { cropFromPose, fromCrop, squareCrop, type Crop } from "./roi";
import { chooseSubject, findPeople, personAt, type Person, type SubjectChoice, type SubjectPoint } from "./subject";
import { trackPoses, type PoseCandidate, type PoseSample } from "./track";
import { KEYPOINTS, MEDIAPIPE_INDEX, type PoseTrack, type SubjectInfo } from "./types";

export type PoseModel = "lite" | "full" | "heavy";

export interface PoseOptions {
  /** Pose samples per second of video in calm phases. */
  fps: number;
  /**
   * Samples per second while the body turns or moves fast (every frame), and while it is hard to
   * recognise; for at least `denseHold` seconds.
   */
  denseFps: number;
  unclearFps: number;
  denseHold: number;
  /** Turn rate (degrees per second) and centre speed (torso lengths per second) that switch to dense sampling. */
  denseTurn: number;
  denseSpeed: number;
  model: PoseModel;
  /** Folder with the MediaPipe wasm files. Tried in order; the first that answers is used. */
  wasmBases: string[];
  /** Model file URLs per model, tried in order. */
  modelUrls: (model: PoseModel) => string[];
  /** Side of the square image the crop is scaled to before running the model. */
  inputSize: number;
  /** Crop side relative to the larger side of the body's keypoint box. */
  padding: number;
  /** Person detector model URLs, tried in order. */
  detectorUrls: string[];
  /** Frames spread over the video in which people are looked for before tracking. */
  peopleFrames: number;
  /** The person to follow, if the user pointed at them. */
  subject?: SubjectPoint;
  /**
   * Called when it is not clear who is meant (several people visible most of the time, or nobody
   * found reliably). Resolve with the place the user clicked, or null to go on with the best guess.
   */
  chooseSubject?: (choice: SubjectChoice) => Promise<SubjectPoint | null>;
  /** Seconds between checks that the tracked pose is still the right person. */
  checkEvery: number;
  /** The same while the pose is unsure. */
  checkUnsure: number;
  /** Width of the gray frames used by the motion analysis. */
  grayWidth: number;
  minConfidence: number;
  /** Also look for the tensioned line, at most `lineFps` times per second. */
  line: boolean;
  lineFps: number;
  /** Fastest turn (degrees per second) assumed when predicting where the body will be. */
  turnRate: number;
  /** "GPU" (falls back to CPU if unavailable) or "CPU". GPU is faster on phones; without a real GPU it is very slow. */
  delegate: "GPU" | "CPU";
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/** Torso length relative to the larger side of the body's box. */
const TORSO = 0.37;

const VERSION = "1.0.1";

export const defaultPoseOptions: PoseOptions = {
  fps: 10,
  denseFps: 30,
  unclearFps: 15,
  denseHold: 0.4,
  denseTurn: 300,
  denseSpeed: 12,
  model: "full",
  wasmBases: ["./mediapipe", `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}/wasm`],
  modelUrls: (m) => [
    `./mediapipe/pose_landmarker_${m}.task`,
    // Same model as base64 in JSON ({ "base64": "..." }) for hosts that do not serve .task files
    `./mediapipe/pose_landmarker_${m}.json`,
    `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${m}/float16/latest/pose_landmarker_${m}.task`,
  ],
  detectorUrls: [
    "./mediapipe/efficientdet_lite0.tflite",
    "./mediapipe/efficientdet_lite0.json",
    "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/latest/efficientdet_lite0.tflite",
  ],
  peopleFrames: 24,
  checkEvery: 0.4,
  checkUnsure: 0.12,
  inputSize: 256,
  padding: 2,
  grayWidth: 160,
  minConfidence: 0.1,
  delegate: "GPU",
  line: true,
  lineFps: 10,
  turnRate: 1000,
};

type Landmarker = {
  detect(image: CanvasImageSource): { landmarks: { x: number; y: number; visibility?: number }[][] };
  close(): void;
};

export async function createLandmarker(o: PoseOptions, warm: CanvasImageSource): Promise<{ landmarker: Landmarker; delegate: "GPU" | "CPU" }> {
  const { FilesetResolver, PoseLandmarker } = await import("@mediapipe/tasks-vision");
  const wasmBase = await firstReachable(o.wasmBases, (u) => `${u}/vision_wasm_internal.js`);
  const model = await loadModel(o.modelUrls(o.model));
  const fileset = await FilesetResolver.forVisionTasks(wasmBase);
  const make = (delegate: "GPU" | "CPU") =>
    PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { ...model, delegate },
      runningMode: "IMAGE",
      numPoses: 1,
      minPoseDetectionConfidence: o.minConfidence,
      minPosePresenceConfidence: o.minConfidence,
      minTrackingConfidence: o.minConfidence,
    });
  // Also warms up: the first inference (GPU shader compilation) can take seconds
  const speed = (l: Landmarker) => {
    l.detect(warm);
    l.detect(warm);
    const started = performance.now();
    for (let i = 0; i < 3; i++) l.detect(warm);
    return (performance.now() - started) / 3;
  };
  let gpu: Landmarker | null = null;
  let gpuMs = Infinity;
  if (o.delegate === "GPU") {
    try {
      gpu = (await make("GPU")) as unknown as Landmarker;
      gpuMs = speed(gpu);
      if (gpuMs < 40) return { landmarker: gpu, delegate: "GPU" };
    } catch {
      /* no WebGL2: use the CPU */
      gpu?.close();
      gpu = null;
    }
  }
  // A weak GPU can be slower than the CPU: take the faster one
  const cpu = (await make("CPU")) as unknown as Landmarker;
  if (gpu && gpuMs <= speed(cpu)) {
    cpu.close();
    return { landmarker: gpu, delegate: "GPU" };
  }
  if (!gpu) speed(cpu);
  gpu?.close();
  return { landmarker: cpu, delegate: "CPU" };
}

/**
 * Runs the pose model over the whole video on one person, `subject` (from `findSubject`).
 * `motions` gives the camera movement.
 */
export async function trackPose(
  feed: FrameFeed,
  motions: FrameMotion[],
  subject: Subject,
  options: Partial<PoseOptions> = {},
): Promise<PoseTrack> {
  const o = { ...defaultPoseOptions, ...options };
  const { image, width: W, height: H } = feed;
  const warm = document.createElement("canvas");
  warm.width = o.inputSize;
  warm.height = o.inputSize;
  if (!(image instanceof HTMLVideoElement) || image.readyState >= 2) warm.getContext("2d")!.drawImage(image, 0, 0, o.inputSize, o.inputSize);
  let { landmarker, delegate } = await createLandmarker(o, warm);
  const canvas = document.createElement("canvas");
  canvas.width = o.inputSize;
  canvas.height = o.inputSize;
  // On the GPU the crop must stay there: reading video frames back is slow on phones
  const ctx = canvas.getContext("2d", { willReadFrequently: delegate === "CPU" })!;
  const samples: PoseSample[] = [];
  const lineObs: LineObservation[] = [];

  /** Milliseconds and number of calls per kind of work, to see where a slow device spends its time. */
  const work: Record<string, { ms: number; calls: number }> = {};
  const timed = <T>(kind: string, run: () => T): T => {
    const started = performance.now();
    const result = run();
    const w = (work[kind] ??= { ms: 0, calls: 0 });
    w.ms += performance.now() - started;
    w.calls++;
    return result;
  };
  const detector = { detect: (tiles: Tile[]) => timed("person", () => subject.detector.detect(tiles)) };
  /**
   * Runs the pose model on a crop. With `only`, everything around that box is painted gray and the
   * contrast is raised: the model then finds small people it otherwise misses in front of trees
   * (or takes someone else for).
   */
  const run = (crop: Crop, only: PersonBox | null = null): number[] | null => {
    const S = o.inputSize;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, S, S);
    // Crop pixels → canvas: turn by -angle around the crop centre and scale to S
    ctx.translate(S / 2, S / 2);
    ctx.scale(S / crop.size, S / crop.size);
    ctx.rotate((-crop.angle * Math.PI) / 180);
    ctx.translate(-crop.cx, -crop.cy);
    ctx.drawImage(image, 0, 0, W, H);
    if (only) {
      ctx.globalCompositeOperation = "overlay";
      ctx.globalAlpha = 0.6;
      ctx.drawImage(image, 0, 0, W, H);
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      const w = 1.4 * only.w * W;
      const h = 1.4 * only.h * W;
      const far = 4 * crop.size;
      ctx.beginPath();
      ctx.rect(crop.cx - far, crop.cy - far, 2 * far, 2 * far);
      ctx.rect(only.x * W - w / 2, only.y * W - h / 2, w, h);
      ctx.fillStyle = "#777";
      ctx.fill("evenodd");
    }
    const res = timed("pose", () => landmarker.detect(canvas));
    const lm = res.landmarks[0];
    if (!lm) return null;
    const points: number[] = [];
    for (const k of KEYPOINTS) {
      const p = lm[MEDIAPIPE_INDEX[k]];
      const [px, py] = fromCrop(crop, p.x, p.y);
      points.push(round(px / W), round(py / W), round(p.visibility ?? 1, 2));
    }
    return points;
  };

  // Small copy of the frame for the line search (480 px wide)
  const lineW = Math.min(480, W);
  const lineH = Math.round((H * lineW) / W);
  const lineCanvas = document.createElement("canvas");
  lineCanvas.width = lineW;
  lineCanvas.height = lineH;
  const lineCtx = lineCanvas.getContext("2d", { willReadFrequently: true })!;
  // Average all pixels when shrinking: a thin line must not fall between the samples
  lineCtx.imageSmoothingQuality = "high";
  const observer = new LineObserver();
  const path = cameraPath(motions, o.grayWidth);
  // Typical torso length: a foreshortened torso in one frame must not change the scale of the search
  const torso = TORSO * subject.height;
  let observedAt = -Infinity;
  const observeLine = (time: number, points: number[]) => {
    if (time - observedAt < 0.9 / o.lineFps) return;
    observedAt = time;
    lineCtx.drawImage(image, 0, 0, lineW, lineH);
    const picture = lineImage(lineCtx.getImageData(0, 0, lineW, lineH).data, lineW, lineH);
    const c = cameraAt(path, time);
    lineObs.push(observer.observe(picture, time, points, torso, [c.camX, c.camY], c.shot));
  };

  // Online state: the last two picked poses give speed and turn rate for the prediction
  let last: { time: number; points: number[] } | null = null;
  let velocity = { x: 0, y: 0, turn: 0 };
  let denseUntil = -1;
  let closerUntil = -1;
  let clearAt = -Infinity;
  let unsure = false;
  let currentTime = 0;
  let dense = 0;
  let viaPerson = false;
  let checkedAt = -Infinity;
  /** Where the person detector saw the subject. */
  const seen: { time: number; box: PersonBox }[] = [];
  const minCrop = 1.2 * subject.height * W;

  /** Looks for the subject with the person detector. */
  const look = (time: number, recent: typeof last): PersonBox | null => {
    const at = recent ? centreOf(recent.points) : null;
    const before = seen[seen.length - 1];
    let near: { x: number; y: number; time: number } | null = null;
    if (recent && at) {
      const dt = time - recent.time;
      near = { x: at[0] + velocity.x * dt, y: at[1] + velocity.y * dt, time };
    } else if (before) near = { x: before.box.x, y: before.box.y, time: before.time };
    let box: PersonBox | null = null;
    // Close to the expected place first (bigger in the picture, quicker), else everywhere
    if (near && time - near.time < 0.6) {
      const size = Math.min(Math.max(4 * subject.height, 0.3), Math.min(1, H / W));
      box = subject.pick(detector.detect([{ x: near.x, y: near.y, size }]), near, time);
    }
    if (!box && !recent) box = subject.pick(detector.detect(coverTiles(W, H)), near, time);
    if (box) seen.push({ time, box });
    return box;
  };

  try {
    await subject.detector.ready();
    await feed.play(
      (time) => {
        currentTime = time;
        if (time < Math.max(denseUntil, closerUntil)) dense++;
        let recent = last && time - last.time < 0.6 ? last : null;

        // Look for the subject: regularly as a check, and always when not tracking or unsure
        let box: PersonBox | null = null;
        const inverted = !!recent && isInverted(recent.points);
        if (!recent || time - checkedAt >= (unsure ? o.checkUnsure : Infinity) || time - checkedAt >= (inverted ? 0.35 * o.checkEvery : o.checkEvery)) {
          checkedAt = time;
          box = look(time, recent);
          // The pose sits somewhere else: it slipped onto another person or the background
          const at = recent ? centreOf(recent.points) : null;
          if (box && at && !inside(at, box, 0.25)) recent = null;
        }

        const crops: [PoseCandidate["source"], Crop][] = [];
        if (recent) {
          // Predict: the body keeps moving and turning as it did
          const dt = time - recent.time;
          const crop = cropFromPose({ time: recent.time, points: recent.points, source: "track" }, W, H, o.padding, minCrop);
          if (crop) {
            const turn = Math.max(-o.turnRate, Math.min(o.turnRate, velocity.turn));
            const predicted = squareCrop(crop.cx + velocity.x * W * dt, crop.cy + velocity.y * W * dt, crop.size, W, H, crop.angle + turn * dt);
            crops.push(["track", predicted]);
            // Second look: upright crop (the model knows upright people best), or a wider one
            crops.push(["track", Math.abs(predicted.angle) > 25 ? { ...predicted, angle: 0 } : { ...predicted, size: Math.min(predicted.size * 1.4, Math.min(W, H)) }]);
          }
        }
        // Second look only when the first does not fit the prediction (saves about half the time)
        const fitsPrediction = (points: number[]) => {
          if (!recent) return meanVis(points) >= 0.6;
          const dt = time - recent.time;
          const a = poseFeatures({ time: recent.time, points: recent.points, source: "track" });
          const b = poseFeatures({ time, points, source: "track" });
          const turn = Math.max(-o.turnRate, Math.min(o.turnRate, velocity.turn));
          const expected = a.tilt + turn * dt;
          const dTilt = Math.abs(((b.tilt - expected + 540) % 360) - 180);
          const ca = centreOf(recent.points);
          const cb = centreOf(points);
          const moved = ca && cb ? Math.hypot(cb[0] - (ca[0] + velocity.x * dt), cb[1] - (ca[1] + velocity.y * dt)) : Infinity;
          return meanVis(points) >= 0.5 && dTilt < 40 && moved < 0.5 * (a.scale || 0.1);
        };
        /** A body of about the right size where the subject is (seen or expected). */
        const plausible = (points: number[], box: PersonBox | null, recent: typeof last) => {
          const centre = centreOf(points);
          const extent = poseBox({ time, points, source: "track" });
          if (!centre || !extent || meanVis(points) < 0.3) return false;
          const size = Math.max(extent[2] - extent[0], extent[3] - extent[1]) / subject.height;
          if (size < 0.3 || size > 1.8) return false;
          if (box) return inside(centre, box, 0.1);
          const before = recent && centreOf(recent.points);
          if (!before) return true;
          const dt = time - recent.time;
          return Math.hypot(centre[0] - before[0] - velocity.x * dt, centre[1] - before[1] - velocity.y * dt) < 0.5 * subject.height;
        };
        const candidates: PoseCandidate[] = [];
        let fits = false;
        // The plain crop failed last time: one try is enough before the detected person is looked at alone
        if (viaPerson) crops.length = Math.min(crops.length, 1);
        for (const [source, crop] of crops) {
          const points = run(crop);
          if (!points || !plausible(points, box, recent)) continue;
          candidates.push({ points, source });
          if ((fits = fitsPrediction(points))) break;
        }
        // Not (clearly) found where expected: look at the detected person alone. An upside-down body
        // is checked upright now and then, because the model also "finds" upright people the wrong
        // way up in a turned crop and would then stay with that.
        const check = !fits || (inverted && checkedAt === time);
        if (check) {
          const before = seen[seen.length - 1];
          if (!box && recent && before && time - before.time < o.checkUnsure) {
            // Seen a moment ago: moved on with the body (the detector is the slowest part)
            const dt = time - before.time;
            box = { ...before.box, x: before.box.x + velocity.x * dt, y: before.box.y + velocity.y * dt };
          } else if (!box && checkedAt < time) {
            checkedAt = time;
            box = look(time, recent);
          }
          if (box) {
            const side = Math.max(box.w, box.h) * W;
            const crops = [[2.8, 0], [2.2, 0], [3.4, 0], [2.2, 180]];
            for (const [k, angle] of inverted ? [crops[0], crops[3], crops[1]] : crops) {
              if (angle && !inverted && candidates.length) break;
              const points = run(squareCrop(box.x * W, box.y * W, k * side, W, H, angle), box);
              if (!points || !plausible(points, box, recent)) continue;
              candidates.push({ points, source: "person" });
              if ((fits = fitsPrediction(points)) || meanVis(points) >= 0.75) break;
            }
          }
        }
        samples.push({ time, candidates });
        const unclear = !fits || candidates.length > 1;
        // Sample densely where it gets unclear, but not for long: a body that stays hard to see
        // does not get clearer with more samples
        unsure = unclear;
        if (!unclear) clearAt = time;
        if (unclear && recent && time - clearAt < 0.5) closerUntil = time + o.denseHold;
        if (!candidates.length) return;

        // Online pick (only to steer the next crop): closest to the predicted pose
        let pick = candidates[0];
        if (recent) {
          const dt = time - recent.time;
          const dist = (pts: number[]) => {
            let s = 0;
            let n = 0;
            for (let k = 0; k < KEYPOINTS.length; k++) {
              if (pts[k * 3 + 2] < 0.3 || recent.points[k * 3 + 2] < 0.3) continue;
              s += Math.hypot(pts[k * 3] - (recent.points[k * 3] + velocity.x * dt), pts[k * 3 + 1] - (recent.points[k * 3 + 1] + velocity.y * dt));
              n++;
            }
            return n ? s / n : Infinity;
          };
          pick = candidates.reduce((a, b) => (dist(b.points) < dist(a.points) ? b : a));
          const pa = poseFeatures({ time: recent.time, points: recent.points, source: "track" });
          const pb = poseFeatures({ time, points: pick.points, source: "track" });
          const ca = centreOf(recent.points);
          const cb = centreOf(pick.points);
          if (ca && cb && dt > 0) {
            const k = 0.5; // smoothing of the velocity estimate
            velocity.x = velocity.x * (1 - k) + ((cb[0] - ca[0]) / dt) * k;
            velocity.y = velocity.y * (1 - k) + ((cb[1] - ca[1]) / dt) * k;
          }
          if (Number.isFinite(pa.tilt) && Number.isFinite(pb.tilt) && dt > 0) {
            const d = ((pb.tilt - pa.tilt + 540) % 360) - 180;
            velocity.turn = velocity.turn * 0.5 + (d / dt) * 0.5;
          }
        } else {
          pick = candidates.reduce((a, b) => (meanVis(b.points) > meanVis(a.points) ? b : a));
          velocity = { x: 0, y: 0, turn: 0 };
        }
        // The upright pose wins over an upside-down one that is not clearer
        if (inverted && isInverted(pick.points)) {
          const upright = candidates.filter((c) => !isInverted(c.points)).sort((a, b) => meanVis(b.points) - meanVis(a.points))[0];
          if (upright && meanVis(upright.points) >= Math.max(0.55, meanVis(pick.points) - 0.05)) {
            pick = upright;
            velocity = { x: 0, y: 0, turn: 0 };
          }
        }
        viaPerson = pick.source === "person";
        last = { time, points: pick.points };
        const torsoLen = poseFeatures({ time, points: pick.points, source: "track" }).scale || 0.1;
        if (Math.abs(velocity.turn) > o.denseTurn || Math.hypot(velocity.x, velocity.y) / torsoLen > o.denseSpeed) {
          denseUntil = time + o.denseHold;
        }
        if (o.line) timed("line", () => observeLine(time, pick.points));
      },
      {
        fps: o.fps,
        pauseWhileWorking: true,
        onResume: async () => {
          // The graphics memory may be gone after the screen was off (the CPU delegate uses it too)
          await subject.detector.ready();
          landmarker.close();
          ({ landmarker, delegate } = await createLandmarker(o, warm));
        },
        nextStep: () => 1 / (currentTime < denseUntil ? o.denseFps : currentTime < closerUntil ? Math.max(o.fps, o.unclearFps) : o.fps),
        onProgress: o.onProgress,
        signal: o.signal,
      },
    );
  } finally {
    landmarker.close();
  }
  dropStrays(samples, seen);

  // Offline: best path through all candidates, outliers out, gaps filled, smoothed
  const frames = trackPoses(samples);
  const found = new Set(samples.filter((x) => x.candidates.length).map((x) => x.time));
  const missed = samples.filter((x) => !found.has(x.time)).map((x) => round(x.time, 3));
  if (o.line) {
    const lines = trackLine(lineObs, (t) => cameraAt(path, t).camY);
    fillLines(frames, lineObs.map((x) => x.time), lines);
  }
  const sampled = samples.length;
  return { keypoints: KEYPOINTS, videoWidth: W, videoHeight: H, frames, sampled, missed, dense, work, delegate, subject: { ...subject.info, seen: seen.map(({ time, box: b }) => ({ time: round(time, 3), x: round(b.x), y: round(b.y), w: round(b.w), h: round(b.h) })) } };
}

/** The person to follow. */
export interface Subject {
  detector: PersonDetector;
  /** Typical body height (frame-width units). */
  height: number;
  info: Omit<SubjectInfo, "seen">;
  /** The subject among the boxes of one frame, or null. `near` is where they are expected or were last seen. */
  pick(boxes: PersonBox[], near: { x: number; y: number; time: number } | null, now?: number): PersonBox | null;
}

/**
 * Finds the people in the video and settles whom to follow: the person the user pointed at, the
 * clear main person, or the one the user picks when asked. Close `detector` when done.
 */
export async function findSubject(feed: FrameFeed, options: Partial<PoseOptions> = {}): Promise<Subject> {
  const o = { ...defaultPoseOptions, ...options };
  const detector = await createPersonDetector(feed, { wasmBases: o.wasmBases, detectorUrls: o.detectorUrls, minScore: 0.2 });
  try {
    return await decideSubject(feed, detector, o);
  } catch (err) {
    detector.close();
    throw err;
  }
}

async function decideSubject(feed: FrameFeed, detector: PersonDetector, o: PoseOptions): Promise<Subject> {
  const search = { count: o.peopleFrames, signal: o.signal, onProgress: o.onProgress };
  let frames = await findPeople(feed, detector, search);
  let choice = chooseSubject(frames, feed.height / feed.width);
  if (!choice.clear && !o.subject) {
    // Look at as many other frames before bothering the user
    frames = [...frames, ...(await findPeople(feed, detector, { ...search, offset: 0.75 }))].sort((a, b) => a.time - b.time);
    choice = chooseSubject(frames, feed.height / feed.width);
  }
  let person: Person | null = null;
  let by: SubjectInfo["by"] = "auto";
  let click = o.subject ?? (!choice.clear && o.chooseSubject ? await o.chooseSubject(choice) : null);
  while (click) {
    person = await personAt(feed, detector, frames, click);
    if (person) by = "user";
    if (person || !o.chooseSubject) break;
    click = await o.chooseSubject({ ...choice, missed: true });
  }
  if (!person) {
    person = choice.people[0] ?? null;
    by = !person ? "none" : choice.clear ? "auto" : "guess";
  }
  // Other people: seen together with the subject, or looking clearly different
  const together = (p: Person) => p.sightings.some((q) => person?.sightings.some((r) => r.time === q.time));
  const others = choice.people.filter((p) => p !== person && p.sightings.length >= 2 && (together(p) || sameLook(p.look, person?.look ?? p.look) < 0.8));
  const heights = person?.sightings.map((s) => Math.max(s.box.w, s.box.h)).sort((a, b) => a - b) ?? [];
  const height = heights.length ? heights[heights.length >> 1] : 0.25;
  return {
    detector,
    height,
    info: { by, people: choice.people.filter((p) => p.sightings.length >= 2).length },
    pick(boxes, near, now) {
      let best: PersonBox | null = null;
      let bestScore = 0;
      for (const b of boxes) {
        const like = person ? sameLook(b.look, person.look) : 0.7;
        const other = Math.max(0, ...others.map((p) => sameLook(b.look, p.look)));
        if (like < 0.45 || other > like + 0.04) continue;
        const size = Math.max(b.w, b.h) / height;
        let score = like * Math.exp(-6 * Math.max(0, other + 0.05 - like)) * (0.5 + 0.5 * b.score) * Math.exp(-Math.abs(Math.log(size)));
        if (near) {
          // Within reach of the expected place: about a body height, more the longer ago it was
          const d = Math.hypot(b.x - near.x, b.y - near.y) / height;
          const reach = 1 + 3 * Math.max(0, (now ?? near.time) - near.time);
          score *= Math.exp(-((d / reach) ** 2) / 2);
        }
        if (score > bestScore) {
          best = b;
          bestScore = score;
        }
      }
      return bestScore > 0.08 ? best : null;
    },
  };
}

/** Is a point inside a box widened by `margin` (share of its larger side)? */
function inside(p: [number, number], b: PersonBox, margin: number): boolean {
  const m = margin * Math.max(b.w, b.h);
  return Math.abs(p[0] - b.x) < b.w / 2 + m && Math.abs(p[1] - b.y) < b.h / 2 + m;
}

/** Drops poses that are far away from where the person detector saw the subject just before and after. */
function dropStrays(samples: PoseSample[], seen: { time: number; box: PersonBox }[]) {
  let i = 0;
  for (const s of samples) {
    while (i + 1 < seen.length && seen[i + 1].time <= s.time) i++;
    const a = seen[i];
    const b = seen[i + 1];
    if (!a || !b || a.time > s.time || b.time - a.time > 1.2) continue;
    const f = (s.time - a.time) / (b.time - a.time || 1);
    const x = a.box.x + (b.box.x - a.box.x) * f;
    const y = a.box.y + (b.box.y - a.box.y) * f;
    const reach = Math.max(a.box.w, a.box.h, b.box.w, b.box.h);
    s.candidates = s.candidates.filter((c) => {
      const p = centreOf(c.points);
      return p && Math.hypot(p[0] - x, p[1] - y) < reach;
    });
  }
}

function isInverted(points: number[]): boolean {
  return Math.abs(poseFeatures({ time: 0, points, source: "track" }).tilt) > 100;
}

function meanVis(points: number[]): number {
  let s = 0;
  for (let k = 0; k < KEYPOINTS.length; k++) s += points[k * 3 + 2];
  return s / KEYPOINTS.length;
}

function centreOf(points: number[]): [number, number] | null {
  const ids = [KEYPOINTS.indexOf("leftHip"), KEYPOINTS.indexOf("rightHip"), KEYPOINTS.indexOf("leftShoulder"), KEYPOINTS.indexOf("rightShoulder")];
  const v = ids.filter((i) => points[i * 3 + 2] >= 0.3);
  if (!v.length) return null;
  return [v.reduce((a, i) => a + points[i * 3], 0) / v.length, v.reduce((a, i) => a + points[i * 3 + 1], 0) / v.length];
}

function round(v: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
