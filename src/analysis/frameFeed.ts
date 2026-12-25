import { loadVideo, pageVisible, playFrames, type PlayOptions } from "./videoFrames";

/**
 * Where the analysis gets its pictures from. In the app this is a <video> element; tests feed
 * exactly decoded frames instead, so results are repeatable.
 */
export interface FrameFeed {
  width: number;
  height: number;
  duration: number;
  /** The current picture. */
  image: HTMLVideoElement | HTMLCanvasElement;
  /** Goes through the video from the start and calls `onFrame(time)` for the wanted samples. */
  play(onFrame: (time: number) => void, options: PlayOptions): Promise<number>;
  /** Shows the picture at `time` (seconds); resolves with the time of the picture shown. */
  seek(time: number): Promise<number>;
}

export function videoFeed(video: HTMLVideoElement): FrameFeed {
  return {
    width: video.videoWidth,
    height: video.videoHeight,
    duration: video.duration,
    image: video,
    play: (onFrame, options) => playFrames(video, onFrame, options),
    async seek(time) {
      await pageVisible();
      video.pause();
      const t = Math.max(0, Math.min(time, video.duration - 0.05));
      if (Math.abs(video.currentTime - t) < 1e-3 && video.readyState >= 2 && !video.seeking) return t;
      await new Promise<void>((resolve) => {
        // A lost "seeked" event must not hang the analysis
        const timer = setTimeout(() => void pageVisible().then(resolve), 4000);
        video.addEventListener("seeked", () => (clearTimeout(timer), resolve()), { once: true });
        video.currentTime = t;
      });
      return t;
    },
  };
}

/** Loads a video file and returns its feed and a function that releases it. */
export async function openVideo(src: Blob | HTMLVideoElement): Promise<{ feed: FrameFeed; close: () => void }> {
  if (src instanceof HTMLVideoElement) return { feed: videoFeed(src), close: () => undefined };
  const video = await loadVideo(src);
  return { feed: videoFeed(video), close: () => URL.revokeObjectURL(video.src) };
}

/** Feed of single pictures (e.g. JPEGs decoded with ffmpeg) at a fixed frame rate, for tests. */
export async function imageFeed(url: (index: number) => string, count: number, fps: number): Promise<FrameFeed> {
  const load = async (i: number) => createImageBitmap(await (await fetch(url(i))).blob());
  const canvas = document.createElement("canvas");
  const first = await load(0);
  canvas.width = first.width;
  canvas.height = first.height;
  const ctx = canvas.getContext("2d")!;
  const ahead = new Map<number, Promise<ImageBitmap>>();
  const show = async (i: number) => {
    const bitmap = await (ahead.get(i) ?? load(i));
    ahead.delete(i);
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
  };
  await show(0);
  return {
    width: first.width,
    height: first.height,
    duration: count / fps,
    image: canvas,
    async play(onFrame, o) {
      let step = 1 / o.fps;
      let last = -Infinity;
      for (let i = 0; i < count; i++) {
        if (i / fps - last < step * 0.9) continue;
        last = i / fps;
        await show(i);
        for (let k = 1; k <= 2; k++) {
          const j = i + k * Math.max(1, Math.round(step * fps));
          if (j < count && !ahead.has(j)) ahead.set(j, load(j));
        }
        for (const j of ahead.keys()) if (j <= i) ahead.delete(j);
        onFrame(last);
        o.onProgress?.(i / count);
        step = o.nextStep?.() ?? step;
      }
      return count / fps;
    },
    async seek(time) {
      const i = Math.max(0, Math.min(count - 1, Math.round(time * fps)));
      await show(i);
      return i / fps;
    },
  };
}
