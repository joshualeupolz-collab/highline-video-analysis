/**
 * Camera movement between two frames, by vote: the picture is cut into tiles, every tile says which
 * shifts fit it, and the shift that fits most tiles wins. The athlete can fill a good part of a
 * telephoto picture and be its sharpest part, but never most of the tiles.
 */
export interface Plane {
  data: Float32Array;
  width: number;
  height: number;
}

export interface CameraShift {
  /** Movement of the picture content in pixels. */
  dx: number;
  dy: number;
  /** Share of the (textured) tiles that agree, 0..1. Low at hard cuts. */
  agree: number;
}

/** Halves a picture. */
export function half(a: Plane): Plane {
  const width = a.width >> 1;
  const height = a.height >> 1;
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 2 * y * a.width + 2 * x;
      data[y * width + x] = (a.data[i] + a.data[i + 1] + a.data[i + a.width] + a.data[i + a.width + 1]) / 4;
    }
  }
  return { data, width, height };
}

export interface Pyramid {
  full: Plane;
  half: Plane;
  quarter: Plane;
}

export function pyramid(full: Plane): Pyramid {
  const h = half(full);
  return { full, half: h, quarter: half(h) };
}

/** Largest shift per step in pixels of the quarter-size picture. */
const REACH = 9;

export function cameraShift(a: Pyramid, b: Pyramid, guess: [number, number] = [0, 0]): CameraShift {
  const g: [number, number] = [guess[0] / 4, guess[1] / 4];
  // Mostly the camera goes on about as before: look there first, everywhere only when that is not clear
  const gx = Math.max(-REACH, Math.min(REACH, Math.round(g[0])));
  const gy = Math.max(-REACH, Math.min(REACH, Math.round(g[1])));
  let coarse = vote(a.quarter, b.quarter, gx, gy, 3, 5, g);
  if (coarse.agree < 0.55 || Math.abs(coarse.x - gx) > 2.4 || Math.abs(coarse.y - gy) > 2.4) {
    coarse = vote(a.quarter, b.quarter, 0, 0, REACH, 5, g);
  }
  const mid = vote(a.half, b.half, Math.round(coarse.x * 2), Math.round(coarse.y * 2), 2, 10, null);
  const fine = vote(a.full, b.full, Math.round(mid.x * 2), Math.round(mid.y * 2), 2, 20, null);
  return { dx: fine.x, dy: fine.y, agree: fine.agree };
}

function vote(a: Plane, b: Plane, cx: number, cy: number, r: number, tile: number, guess: [number, number] | null) {
  const { width: w, height: h } = a;
  const n = 2 * r + 1;
  const tx = Math.floor(w / tile);
  const ty = Math.floor(h / tile);
  const votes = new Float64Array(n * n);
  const sad = new Float64Array(n * n);
  const fit = new Float64Array(n * n);
  let tiles = 0;
  // At full size every second pixel is enough
  const step = tile >= 20 ? 2 : 1;
  for (let j = 0; j < ty; j++) {
    for (let i = 0; i < tx; i++) {
      const x0 = i * tile;
      const y0 = j * tile;
      // Texture of the tile: without any it fits everywhere and says nothing
      let sum = 0;
      let sq = 0;
      let c = 0;
      for (let y = y0; y < y0 + tile; y += step) {
        for (let x = x0; x < x0 + tile; x += step) {
          const v = b.data[y * w + x];
          sum += v;
          sq += v * v;
          c++;
        }
      }
      const sd = Math.sqrt(Math.max(0, sq / c - (sum / c) ** 2));
      if (sd < 2) continue;
      let min = Infinity;
      let mean = 0;
      let valid = 0;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const ox = cx + dx;
          const oy = cy + dy;
          const k = (dy + r) * n + dx + r;
          sad[k] = NaN;
          // Content at (x, y) in b was at (x − ox, y − oy) in a
          if (x0 - ox < 0 || y0 - oy < 0 || x0 + tile - ox > w || y0 + tile - oy > h) continue;
          let s = 0;
          for (let y = y0; y < y0 + tile; y += step) {
            let p = y * w + x0;
            let q = (y - oy) * w + x0 - ox;
            for (let x = 0; x < tile; x += step, p += step, q += step) s += Math.abs(b.data[p] - a.data[q]);
          }
          s /= c;
          sad[k] = s;
          mean += s;
          valid++;
          if (s < min) min = s;
        }
      }
      if (valid < 0.3 * n * n) continue;
      mean /= valid;
      const spreadOf = Math.max(0.8, 0.25 * (mean - min));
      tiles++;
      // Shifts this tile cannot judge (outside the picture) get an average vote
      let total = 0;
      for (let k = 0; k < sad.length; k++) {
        const v = sad[k] - min;
        fit[k] = v === v ? (v < 7 * spreadOf ? Math.exp(-v / spreadOf) : 0) : -1;
        if (fit[k] > 0) total += fit[k];
      }
      const average = total / valid;
      for (let k = 0; k < sad.length; k++) votes[k] += fit[k] < 0 ? average : fit[k];
    }
  }
  if (!tiles) return { x: guess ? guess[0] : cx, y: guess ? guess[1] : cy, agree: 0 };
  let best = 0;
  let bestV = -Infinity;
  for (let k = 0; k < votes.length; k++) {
    let v = votes[k];
    if (guess) {
      // The camera moves smoothly: a small preference for going on as before
      const dx = cx + (k % n) - r - guess[0];
      const dy = cy + Math.floor(k / n) - r - guess[1];
      v -= (0.12 * tiles * (dx * dx + dy * dy)) / (dx * dx + dy * dy + 9);
    }
    if (v > bestV) {
      bestV = v;
      best = k;
    }
  }
  const bx = best % n;
  const by = Math.floor(best / n);
  const at = (x: number, y: number) => votes[y * n + x];
  const sub = (l: number, m: number, u: number) => {
    const d = l - 2 * m + u;
    return d < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (l - u)) / d)) : 0;
  };
  const fx = bx > 0 && bx < n - 1 ? sub(at(bx - 1, by), at(bx, by), at(bx + 1, by)) : 0;
  const fy = by > 0 && by < n - 1 ? sub(at(bx, by - 1), at(bx, by), at(bx, by + 1)) : 0;
  return { x: cx + bx - r + fx, y: cy + by - r + fy, agree: votes[best] / tiles };
}
