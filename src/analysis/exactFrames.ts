/**
 * Reads a video file frame by frame, without playing it.
 *
 * Playing a <video> and grabbing what is on screen gives different frames on every device and every
 * run. Here the file itself is read and decoded (WebCodecs), always the same frames of a fixed time
 * grid are used, and the picture is shrunk by our own code. Decoders have to produce exactly the
 * same brightness values, so a phone and a laptop analyse the same numbers. It is also as fast as the
 * device can decode, and does not stop when no video may be played.
 *
 * Where a browser cannot do that, the video is stepped through on the same time grid instead.
 */
import type { GrayFrame } from "./types";
import { loadVideo, pageVisible } from "./videoFrames";

export interface ExactFrameOptions {
  /** Frames per second that are handed out. */
  fps: number;
  /** Shorter side of the gray pictures in pixels. */
  size: number;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /** For tests: use the slower way even if the browser can decode the file directly. */
  forceSeek?: boolean;
}

export interface ExactFrameInfo {
  duration: number;
  /** "decode" = every frame read from the file, "seek" = the browser's video player was stepped through. */
  method: "decode" | "seek";
  frames: number;
}

export async function readFrames(file: Blob, onFrame: (frame: GrayFrame) => void, o: ExactFrameOptions): Promise<ExactFrameInfo> {
  if (!o.forceSeek && "VideoDecoder" in globalThis) {
    const info = await decodeFrames(file, onFrame, o);
    if (info) return info;
  }
  return seekFrames(file, onFrame, o);
}

/** Size of the gray picture for a video of the given size as displayed. */
export function graySize(width: number, height: number, size: number): { width: number; height: number } {
  const k = size / Math.min(width, height);
  return { width: Math.max(2, 2 * Math.round((width * k) / 2)), height: Math.max(2, 2 * Math.round((height * k) / 2)) };
}

const aborted = () => new DOMException("Aborted", "AbortError");

/** Returns null (before any frame was handed out) if the browser cannot decode this file. */
async function decodeFrames(file: Blob, onFrame: (frame: GrayFrame) => void, o: ExactFrameOptions): Promise<ExactFrameInfo | null> {
  const { ALL_FORMATS, BlobSource, Input, VideoSampleSink } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    let track;
    let duration = 0;
    let start = 0;
    try {
      track = await input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode())) return null;
      start = Math.max(0, await track.getFirstTimestamp());
      duration = await track.computeDuration();
    } catch {
      return null;
    }
    const sink = new VideoSampleSink(track);
    let count = 0;
    /** Index of the next wanted frame on the time grid. */
    let next = 0;
    let retries = 0;
    let from = start;
    for (;;) {
      try {
        for await (const sample of sink.samples(from)) {
          try {
            if (o.signal?.aborted) throw aborted();
            const t = sample.timestamp;
            // The first frame at or (nearly) after each grid time
            if (t < start + next / o.fps - 0.002) continue;
            const frame = await grayOf(sample, o.size);
            onFrame({ ...frame, time: t });
            count++;
            retries = 0;
            next = Math.floor((t - start) * o.fps + 0.03) + 1;
            from = t;
            o.onProgress?.(Math.min(1, t / duration));
          } finally {
            sample.close();
          }
        }
        break;
      } catch (err) {
        if (o.signal?.aborted) throw aborted();
        if (!count && retries >= 1) return null;
        // A phone takes the decoder away while the screen is off: go on from the last frame
        if (++retries > 5) throw err;
        await pageVisible();
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    return count ? { duration, method: "decode", frames: count } : null;
  } finally {
    input.dispose();
  }
}

/** The parts of mediabunny's VideoSample that are used here. */
interface Sample {
  readonly format: string | null;
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly visibleRect: { left: number; top: number; width: number; height: number };
  readonly rotation: number;
  readonly flip: boolean;
  allocationSize(options?: object): number;
  copyTo(destination: Uint8Array, options?: object): Promise<{ offset: number; stride: number }[]>;
  draw(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, x: number, y: number, w: number, h: number): void;
}

let buffer = new Uint8Array(0);

async function grayOf(sample: Sample, size: number): Promise<Omit<GrayFrame, "time">> {
  const target = graySize(sample.displayWidth, sample.displayHeight, size);
  // Formats with a separate brightness plane, which is all that is needed
  const format = sample.format ?? "";
  const wide = /P1[02]$/.test(format);
  if (/^(I4|NV12|P010)/.test(format)) {
    try {
      const bytes = sample.allocationSize();
      if (buffer.length < bytes) buffer = new Uint8Array(bytes);
      const [luma] = await sample.copyTo(buffer);
      const turned = sample.rotation % 180 !== 0;
      const w = turned ? target.height : target.width;
      const h = turned ? target.width : target.height;
      const { width, height } = sample.visibleRect;
      const small = shrink(buffer, luma.offset, luma.stride, width, height, w, h, wide ? (format.startsWith("I4") ? (format.endsWith("P10") ? 4 : 16) : 256) : 1);
      return { data: turn(small, w, h, sample.rotation, sample.flip), ...target };
    } catch {
      /* the browser does not hand out this format: draw it */
    }
  }
  const canvas = drawing(target.width * 4, target.height * 4);
  sample.draw(canvas.ctx, 0, 0, canvas.width, canvas.height);
  return { data: canvas.gray(target.width, target.height), ...target };
}

/** Averages a brightness plane down to w × h. `scale` > 1: two bytes per pixel, divided by it. */
export function shrink(src: Uint8Array, offset: number, stride: number, width: number, height: number, w: number, h: number, scale = 1): Float32Array {
  const out = new Float32Array(w * h);
  const x0 = Int32Array.from({ length: w + 1 }, (_, i) => Math.floor((i * width) / w));
  for (let y = 0; y < h; y++) {
    const a = Math.floor((y * height) / h);
    const b = Math.max(a + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const c = x0[x];
      const d = Math.max(c + 1, x0[x + 1]);
      let s = 0;
      for (let yy = a; yy < b; yy++) {
        const row = offset + yy * stride;
        if (scale === 1) for (let i = row + c; i < row + d; i++) s += src[i];
        else for (let i = row + 2 * c; i < row + 2 * d; i += 2) s += (src[i] | (src[i + 1] << 8)) / scale;
      }
      out[y * w + x] = s / ((b - a) * (d - c));
    }
  }
  return out;
}

/** Turns a picture clockwise by 0 / 90 / 180 / 270 degrees, then mirrors it if `flip`. */
export function turn(a: Float32Array, w: number, h: number, degrees: number, flip = false): Float32Array {
  const q = (((degrees / 90) % 4) + 4) % 4;
  if (!q && !flip) return a;
  const W = q % 2 ? h : w;
  const H = q % 2 ? w : h;
  const out = new Float32Array(a.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let X = q === 0 ? x : q === 1 ? h - 1 - y : q === 2 ? w - 1 - x : y;
      const Y = q === 0 ? y : q === 1 ? x : q === 2 ? h - 1 - y : w - 1 - x;
      if (flip) X = W - 1 - X;
      out[Y * W + X] = a[y * w + x];
    }
  }
  return H ? out : a;
}

function drawing(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  return {
    ctx,
    width,
    height,
    /** Brightness, averaged down to w × h by our own code (browsers shrink pictures differently). */
    gray(w: number, h: number): Float32Array {
      const rgba = ctx.getImageData(0, 0, width, height).data;
      const luma = new Uint8Array(width * height);
      // Same range as the brightness stored in videos (16..235)
      for (let i = 0, j = 0; i < luma.length; i++, j += 4) luma[i] = 16.5 + 0.859 * (0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2]);
      return shrink(luma, 0, width, width, height, w, h);
    },
  };
}

/** Steps a video element through the same time grid. */
async function seekFrames(file: Blob, onFrame: (frame: GrayFrame) => void, o: ExactFrameOptions): Promise<ExactFrameInfo> {
  const video = await loadVideo(file);
  try {
    if (video.readyState < 2) await new Promise<void>((r) => {
      video.addEventListener("loadeddata", () => r(), { once: true });
      setTimeout(r, 4000);
    });
    const duration = video.duration;
    const target = graySize(video.videoWidth, video.videoHeight, o.size);
    const canvas = drawing(target.width * 4, target.height * 4);
    const n = Math.max(1, Math.floor((duration - 0.02) * o.fps));
    for (let i = 0; i < n; i++) {
      await pageVisible();
      if (o.signal?.aborted) throw aborted();
      const time = i / o.fps;
      await new Promise<void>((resolve) => {
        // A lost "seeked" event must not hang the analysis
        const timer = setTimeout(resolve, 3000);
        video.addEventListener("seeked", () => (clearTimeout(timer), resolve()), { once: true });
        // A little after the frame's start, so rounding never shows the frame before
        video.currentTime = time + 0.004;
      });
      canvas.ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      onFrame({ data: canvas.gray(target.width, target.height), ...target, time });
      o.onProgress?.(i / n);
    }
    return { duration, method: "seek", frames: n };
  } finally {
    URL.revokeObjectURL(video.src);
    video.removeAttribute("src");
  }
}
