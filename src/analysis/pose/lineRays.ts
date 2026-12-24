/**
 * How line-like is the picture along rays from a contact point (feet, hands, hips)?
 *
 * The tensioned line is a thin straight band that starts near the contact point. For every
 * direction a strip of the picture along that ray is cut out, and a matched filter looks for a band
 * that is brighter, darker or differently coloured than both of its sides:
 * - in brightness and in two colour differences, so a red line on green trees counts too;
 * - shifted a little sideways, because a pose is never exactly on the line;
 * - ignoring everything covered by the athlete's own body;
 * - minus what was already there when the line was elsewhere (branches, joints of a wall, other
 *   lines), using earlier frames shifted by the camera movement.
 */

/** Small colour picture as three planes: brightness, red–green, blue–yellow. */
export interface LineImage {
  width: number;
  height: number;
  planes: [Float32Array, Float32Array, Float32Array];
}

export function lineImage(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, channels = 4): LineImage {
  const n = width * height;
  const y = new Float32Array(n);
  const rg = new Float32Array(n);
  const by = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += channels) {
    const r = rgba[j];
    const g = rgba[j + 1];
    const b = rgba[j + 2];
    y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    rg[i] = r - g;
    by[i] = b - (r + g) / 2;
  }
  return { width, height, planes: [y, rg, by] };
}

export interface RayOptions {
  /** Number of directions over the full circle. */
  directions: number;
  /** Ray start (torso lengths) and length (frame widths). */
  startTorso: number;
  reach: number;
  /** Additional length per torso length: in close-ups the body hides more of the line. */
  reachTorso: number;
  /** Half distance between a band's middle and its sides, in pixels of a 480 px wide picture. */
  widths: number[];
  /** Largest sideways shift of the band against the contact point (torso lengths, and at most frame widths). */
  shiftTorso: number;
  maxShift: number;
  /** Differences above this (gray levels) do not count more, so single bright spots do not win. */
  clip: number;
  /** Length (frame widths) over which the band keeps its colour; taped lines change it on the way. */
  segment: number;
  /** How much of the background's own line-likeness is subtracted. */
  background: number;
}

export const defaultRayOptions: RayOptions = {
  directions: 150,
  startTorso: 0.35,
  reach: 0.27,
  reachTorso: 1.4,
  widths: [2, 5],
  shiftTorso: 0.35,
  maxShift: 0.07,
  clip: 24,
  segment: 0.07,
  background: 0.8,
};

export interface Rays {
  /** Line-likeness per direction (index i = i * 360 / directions degrees), about 1 = noise. */
  scores: number[];
  /** Sideways shift (frame widths, to the right of the direction) at which that score was found. */
  shifts: number[];
}

/** Marks the pixels covered by capsules (e.g. limbs) in a mask of the picture's size. */
export function capsuleMask(width: number, height: number, capsules: { a: [number, number]; b: [number, number]; r: number }[]): Uint8Array {
  const mask = new Uint8Array(width * height);
  for (const { a, b, r } of capsules) {
    const R = r * width;
    const [ax, ay, bx, by] = [a[0] * width, a[1] * width, b[0] * width, b[1] * width];
    const l2 = (bx - ax) ** 2 + (by - ay) ** 2 || 1e-6;
    const y0 = Math.max(0, Math.floor(Math.min(ay, by) - R));
    const y1 = Math.min(height - 1, Math.ceil(Math.max(ay, by) + R));
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - R));
    const x1 = Math.min(width - 1, Math.ceil(Math.max(ax, bx) + R));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / l2));
        const dx = x - ax - t * (bx - ax);
        const dy = y - ay - t * (by - ay);
        if (dx * dx + dy * dy <= R * R) mask[y * width + x] = 1;
      }
    }
  }
  return mask;
}

/** How much the middle differs from both sides in the same way (else it is an edge and not a band). */
function band(left: number, mid: number, right: number, clip: number): number {
  const a = mid - left;
  const b = mid - right;
  if (a > 0 && b > 0) return Math.min(a, b, clip);
  if (a < 0 && b < 0) return Math.max(a, b, -clip);
  return 0;
}

/**
 * Raw band strength for every direction and shift: [direction][shift], NaN where too little of the
 * ray is visible.
 */
function strengths(
  img: LineImage,
  mask: Uint8Array | null,
  cx: number,
  cy: number,
  r0: number,
  reach: number,
  o: RayOptions,
  S: number,
  grid: number,
  wanted: Uint8Array | null = null,
): (Float32Array | null)[] {
  const k = img.width / 480;
  const { width: w, height: h, planes } = img;
  // Pixels across the ray are `grid` picture pixels apart (coarser in close-ups, where the line is wide)
  const widths = [...new Set(o.widths.map((d) => Math.max(1, Math.round((d * k) / grid))))];
  const D = Math.max(...widths);
  // About 50 rows along the ray are enough to average out noise
  const step = Math.max(3 * k, (reach * w) / 50);
  const nr = Math.round((reach * w) / step);
  const perSegment = Math.max(4, Math.round((o.segment * w) / step));
  const ns = 2 * (S + D) + 1;
  const [p0, p1, p2] = planes;
  const row0 = new Float32Array(ns);
  const row1 = new Float32Array(ns);
  const row2 = new Float32Array(ns);
  const covered = new Uint8Array(ns);
  const nShift = 2 * S + 1;
  const out: (Float32Array | null)[] = [];
  const sums = new Float32Array(3 * widths.length * nShift);
  const count = new Float32Array(widths.length * nShift);
  const total = new Float32Array(widths.length * nShift);
  const seen = new Float32Array(widths.length * nShift);
  for (let i = 0; i < o.directions; i++) {
    if (wanted && !wanted[i]) {
      out.push(null);
      continue;
    }
    const a = (i * 2 * Math.PI) / o.directions;
    const ux = Math.cos(a);
    const uy = Math.sin(a);
    total.fill(0);
    seen.fill(0);
    sums.fill(0);
    count.fill(0);
    const flush = () => {
      for (let q = 0; q < count.length; q++) {
        const n = count[q];
        if (n >= 3) {
          // Signed means: noise averages out, a band of one colour does not
          const m0 = sums[q * 3] / n;
          const m1 = sums[q * 3 + 1] / n;
          const m2 = sums[q * 3 + 2] / n;
          total[q] += n * Math.sqrt(m0 * m0 + m1 * m1 + m2 * m2);
          seen[q] += n;
        }
        count[q] = 0;
        sums[q * 3] = sums[q * 3 + 1] = sums[q * 3 + 2] = 0;
      }
    };
    for (let j = 0; j < nr; j++) {
      const r = r0 + j * step;
      // One row of pixels across the ray
      for (let s = 0; s < ns; s++) {
        const off = (s - S - D) * grid;
        const x = Math.round(cx + r * ux - off * uy);
        const y = Math.round(cy + r * uy + off * ux);
        if (x < 0 || y < 0 || x >= w || y >= h) {
          covered[s] = 1;
          continue;
        }
        const at = y * w + x;
        covered[s] = mask ? mask[at] : 0;
        row0[s] = p0[at];
        row1[s] = p1[at];
        row2[s] = p2[at];
      }
      for (let q = 0, wi = 0; wi < widths.length; wi++) {
        const d = widths[wi];
        for (let s = 0; s < nShift; s++, q++) {
          const m = s + D;
          if (covered[m] || covered[m - d] || covered[m + d]) continue;
          const q3 = q * 3;
          sums[q3] += band(row0[m - d], row0[m], row0[m + d], o.clip);
          sums[q3 + 1] += band(row1[m - d], row1[m], row1[m + d], o.clip);
          sums[q3 + 2] += band(row2[m - d], row2[m], row2[m + d], o.clip);
          count[q]++;
        }
      }
      if ((j + 1) % perSegment === 0) flush();
    }
    flush();
    const best = new Float32Array(nShift).fill(NaN);
    for (let q = 0, wi = 0; wi < widths.length; wi++) {
      for (let s = 0; s < nShift; s++, q++) {
        const length = (seen[q] * step) / w;
        if (length < 0.08) continue;
        // Less visible length = less certain
        const v = (total[q] / seen[q]) * Math.sqrt(Math.min(1, length / 0.25));
        if (!(best[s] >= v)) best[s] = v;
      }
    }
    out.push(best);
  }
  return out;
}

export interface Background {
  image: LineImage;
  /** Mask of the athlete's body in that frame. */
  mask: Uint8Array | null;
  /** Movement of the background from that frame to the current one (frame widths). */
  dx: number;
  dy: number;
}

/** Scores of the rays from `point` (frame-width units). */
export function rayScores(
  img: LineImage,
  point: [number, number],
  torso: number,
  mask: Uint8Array | null = null,
  background: Background | null = null,
  options: Partial<RayOptions> = {},
): Rays {
  const o = { ...defaultRayOptions, ...options };
  const w = img.width;
  const reachAcross = Math.min(o.shiftTorso * torso, o.maxShift) * w;
  const grid = reachAcross > 18 ? 2 : 1;
  const S = Math.max(2, Math.round(reachAcross / grid));
  const r0 = o.startTorso * torso * w;
  const reach = Math.min(0.8, o.reach + o.reachTorso * torso);
  const now = strengths(img, mask, point[0] * w, point[1] * w, r0, reach, o, S, grid);
  const n = o.directions;
  const all: number[] = [];
  for (const r of now) for (const v of r!) if (v === v) all.push(v);
  all.sort((a, b) => a - b);
  const noise = (all.length ? all[all.length >> 1] : 1) + 0.3;
  // The background only matters where something line-like was found
  let before: (Float32Array | null)[] | null = null;
  if (background) {
    const wanted = new Uint8Array(n);
    now.forEach((r, i) => {
      if (r!.some((v) => v > 1.6 * noise)) wanted[i] = wanted[(i + 1) % n] = wanted[(i + n - 1) % n] = 1;
    });
    before = strengths(background.image, background.mask, (point[0] - background.dx) * w, (point[1] - background.dy) * w, r0, reach, o, S, grid, wanted);
  }
  const scores: number[] = [];
  const shifts: number[] = [];
  for (let i = 0; i < n; i++) {
    const row = now[i]!;
    let best = 0;
    let at = 0;
    for (let s = 0; s < row.length; s++) {
      let v = row[s];
      if (v !== v) continue;
      if (before) {
        // Same place a little earlier, give or take a pixel or two and one direction step
        let b = 0;
        for (const di of [-1, 0, 1]) {
          const old = before[(i + di + n) % n];
          if (!old) continue;
          for (let ds = -2; ds <= 2; ds++) {
            const q = old[s + ds];
            if (q > b) b = q;
          }
        }
        v -= o.background * Math.max(0, b - noise);
      }
      const off = (s - S) / S;
      v = (v / noise) * (1 - 0.25 * off * off);
      if (v > best) {
        best = v;
        at = ((s - S) * grid) / w;
      }
    }
    scores.push(Math.round(best * 100) / 100);
    shifts.push(Math.round(at * 1e4) / 1e4);
  }
  return { scores, shifts };
}
