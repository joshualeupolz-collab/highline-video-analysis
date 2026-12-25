/**
 * Bounce detection on changed versions of all marked videos: started later, darker with noise,
 * cropped, and at a fifth of the size with strong compression. Few videos are marked, so a setting is only an
 * improvement if it helps over all versions together.
 *
 *   npm run evaluate:variants            # needs ffmpeg with libx264
 *   npm run evaluate:variants -- 05 09   # some videos only (e.g. several processes at once)
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateCutPoints } from "../src/analysis/core";
import { analyzeVideo } from "./frames-node";

const variants: { name: string; start?: number; args: string[] }[] = [
  { name: "original", args: [] },
  { name: "later start", start: 1.3, args: [] },
  { name: "dark + noise", args: ["-vf", "eq=brightness=-0.12:contrast=0.7,noise=alls=14:allf=t"] },
  { name: "cropped", args: ["-vf", "crop=trunc(iw*0.8/2)*2:trunc(ih*0.86/2)*2:iw*0.1:ih*0.08"] },
  { name: "low quality", args: ["-vf", "fps=24,scale=360:-2", "-b:v", "180k"] },
];
const only = process.argv.slice(2);
const tmp = mkdtempSync(join(tmpdir(), "bounces-"));
const total = { found: 0, marks: 0, extra: 0 };
try {
  for (const f of readdirSync("videos").filter((f) => f.endsWith(".bdc.json") && (!only.length || only.some((o) => f.includes(o)))).sort()) {
    const marks = JSON.parse(readFileSync(join("videos", f), "utf8"));
    const video = join("videos", f.replace(".bdc.json", ".mp4"));
    for (const { name, start = 0, args } of variants) {
      let file = video;
      if (start || args.length) {
        file = join(tmp, "variant.mp4");
        const quality = args.includes("-b:v") ? [] : ["-crf", "16"];
        execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(start), "-i", video, ...args, "-c:v", "libx264", "-preset", "veryfast", ...quality, "-an", file]);
      }
      const { cutPoints, signals } = await analyzeVideo(file);
      const end = signals.height.length / signals.rate;
      const inside = (marks.bdc as number[]).map((t) => t - start).filter((t) => t > 0.3 && t < end - 0.3);
      const allowed = [...(marks.optional ?? []), ...marks.bdc].map((t: number) => t - start);
      const ev = evaluateCutPoints(inside, cutPoints.map((c) => c.time));
      const extra = ev.extra.filter((t) => !allowed.some((x) => Math.abs(x - t) <= 0.3));
      total.found += ev.matches.length;
      total.marks += inside.length;
      total.extra += extra.length;
      const list = (a: number[]) => a.map((t) => (t + start).toFixed(1)).join(" ");
      console.log(`${f.slice(0, 8)}  ${name.padEnd(13)} ${ev.matches.length}/${inside.length}  missed [${list(ev.missed)}]  extra [${list(extra)}]`);
    }
  }
} finally {
  rmSync(tmp, { recursive: true });
}
console.log(`\nTotal: ${total.found}/${total.marks} found, ${total.extra} extra`);
