/** Measures, for one pose at a time, where a line might leave the body: at the feet, hands or hips. */
import { capsuleMask, rayScores, type LineImage, type RayOptions } from "./lineRays";
import { KEYPOINTS, type KeypointName } from "./types";

type P = [number, number];
export type Contact = "feet" | "hands" | "hips";

/** What one pose sample saw of the line: ray scores from the possible contact points. */
export interface LineObservation {
  time: number;
  /** Typical torso length (frame-width units). */
  torso: number;
  /** Torso tilt in degrees (0 = upright), to tell standing from hanging. */
  tilt: number;
  /** Feet below the hips and hands above the shoulders, in torso lengths. */
  feetDown: number;
  handsUp: number;
  contacts: { via: Contact; point: P; scores: number[]; shifts: number[] }[];
}

const at = (points: number[], name: KeypointName, minVis = 0.3): P | null => {
  const i = KEYPOINTS.indexOf(name) * 3;
  return points[i + 2] >= minVis ? [points[i], points[i + 1]] : null;
};
const mean = (ps: (P | null)[]): P | null => {
  const v = ps.filter((p): p is P => !!p);
  return v.length ? [v.reduce((a, p) => a + p[0], 0) / v.length, v.reduce((a, p) => a + p[1], 0) / v.length] : null;
};

/** The body as thick limbs, to be ignored by the line search. */
export function bodyMask(points: number[], torso: number, width: number, height: number): Uint8Array {
  const limbs: [KeypointName, KeypointName, number][] = [
    ["leftShoulder", "leftElbow", 0.14], ["rightShoulder", "rightElbow", 0.14],
    ["leftElbow", "leftWrist", 0.12], ["rightElbow", "rightWrist", 0.12],
    ["leftHip", "leftKnee", 0.2], ["rightHip", "rightKnee", 0.2],
    ["leftKnee", "leftAnkle", 0.15], ["rightKnee", "rightAnkle", 0.15],
    ["leftHeel", "leftToe", 0.1], ["rightHeel", "rightToe", 0.1],
    ["leftShoulder", "leftHip", 0.24], ["rightShoulder", "rightHip", 0.24],
    ["leftShoulder", "rightShoulder", 0.2],
  ];
  const capsules: { a: P; b: P; r: number }[] = [];
  for (const [a, b, r] of limbs) {
    const pa = at(points, a);
    const pb = at(points, b);
    if (pa && pb) capsules.push({ a: pa, b: pb, r: r * torso });
  }
  const s = mean([at(points, "leftShoulder"), at(points, "rightShoulder")]);
  const nose = at(points, "nose");
  if (s && nose) capsules.push({ a: s, b: [nose[0] + 0.2 * (nose[0] - s[0]), nose[1] + 0.2 * (nose[1] - s[1])], r: 0.24 * torso });
  return capsuleMask(width, height, capsules);
}

export interface ObserverOptions {
  /** Earlier frames are kept this long (seconds) and at this distance, to tell the line from the background. */
  history: number;
  historyStep: number;
  /** The contact point must have moved at least this far against the background (frame widths). */
  minMove: number;
  rays: Partial<RayOptions>;
}

export const defaultObserverOptions: ObserverOptions = { history: 2.4, historyStep: 0.2, minMove: 0.06, rays: {} };

export class LineObserver {
  private readonly o: ObserverOptions;
  private past: { time: number; image: LineImage; mask: Uint8Array; camera: P; shot: number; contacts: Partial<Record<Contact, P>> }[] = [];

  constructor(options: Partial<ObserverOptions> = {}) {
    this.o = { ...defaultObserverOptions, ...options };
  }

  /**
   * `points` is the pose in this frame, `torso` the typical torso length, `camera` the accumulated
   * movement of the background (frame widths) and `shot` the number of the shot (changes at cuts).
   */
  observe(image: LineImage, time: number, points: number[], torso: number, camera: P, shot = 0): LineObservation {
    const mask = bodyMask(points, torso, image.width, image.height);
    const s = mean([at(points, "leftShoulder"), at(points, "rightShoulder")]);
    const h = mean([at(points, "leftHip"), at(points, "rightHip")]);
    const tilt = s && h ? (Math.atan2(s[0] - h[0], -(s[1] - h[1])) * 180) / Math.PI : NaN;
    const spots: Partial<Record<Contact, P>> = {};
    // The line runs under the soles: heel and toe, a little further down than the ankle
    const foot = (side: "left" | "right"): P | null => {
      const sole = mean([at(points, `${side}Heel`), at(points, `${side}Toe`)]);
      const ankle = at(points, `${side}Ankle`);
      return sole && ankle ? [sole[0] + 0.2 * (sole[0] - ankle[0]), sole[1] + 0.2 * (sole[1] - ankle[1])] : (sole ?? ankle);
    };
    const feet = mean([foot("left"), foot("right")]);
    // Hands are a little further out than the wrists
    const hand = (side: "left" | "right"): P | null => {
      const e = at(points, `${side}Elbow`);
      const w = at(points, `${side}Wrist`);
      return e && w ? [w[0] + 0.25 * (w[0] - e[0]), w[1] + 0.25 * (w[1] - e[1])] : w;
    };
    const hands = mean([hand("left"), hand("right")]);
    if (feet) spots.feet = feet;
    if (hands) spots.hands = hands;
    if (h) spots.hips = h;

    // Clearly standing: only the feet can be on the line (saves most of the work)
    const nose = at(points, "nose");
    const standing = feet && h && s && Math.abs(tilt) < 50 && feet[1] - h[1] > 0.6 * torso && (!hands || !nose || hands[1] > nose[1]);
    const contacts: LineObservation["contacts"] = [];
    for (const via of ["feet", "hands", "hips"] as Contact[]) {
      const p = spots[via];
      if (standing && via !== "feet") continue;
      if (!p || p[0] < 0 || p[0] > 1 || p[1] < 0 || p[1] > image.height / image.width) continue;
      // The earlier frame in which this contact was furthest from its place now (against the background)
      let ref: (typeof this.past)[number] | null = null;
      let far = this.o.minMove;
      for (const q of this.past) {
        const b = q.contacts[via];
        if (!b || q.shot !== shot) continue;
        const d = Math.abs(b[1] - q.camera[1] - (p[1] - camera[1])) - 0.01 * (time - q.time);
        if (d > far) {
          far = d;
          ref = q;
        }
      }
      const rays = rayScores(image, p, torso, mask, ref && { image: ref.image, mask: ref.mask, dx: camera[0] - ref.camera[0], dy: camera[1] - ref.camera[1] }, this.o.rays);
      contacts.push({ via, point: p, ...rays });
    }
    const newest = this.past[this.past.length - 1];
    if (!newest || time - newest.time >= this.o.historyStep) {
      this.past.push({ time, image, mask, camera, shot, contacts: spots });
      while (this.past.length && time - this.past[0].time > this.o.history) this.past.shift();
    }
    return {
      time,
      torso,
      tilt,
      feetDown: feet && h ? (feet[1] - h[1]) / torso : 0,
      handsUp: hands && s ? (s[1] - hands[1]) / torso : 0,
      contacts,
    };
  }
}
