/**
 * Like browser-eval.mjs, but feeds exactly decoded frames (JPEGs) instead of playing a video, so
 * every run gives the same result and H.264 videos need no conversion. Several videos in parallel.
 *
 *   ffmpeg -i videos/video-01.mp4 -vsync 0 -q:v 3 frames/01/%05d.jpg     (one folder per video)
 *   npx vite build
 *   node scripts/frames-eval.mjs <framesDir> <outDir> [names...]
 *
 * OPTS='{"pose":{"fps":10}}' passes options to the analysis, JOBS=4 sets the number of browsers,
 * SECONDS_MAX=20 stops after the first 20 s of every video.
 */
import { createServer } from "node:http";
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";

const [framesDir, outDir, ...only] = process.argv.slice(2);
if (!framesDir || !outDir) {
  console.error("usage: node scripts/frames-eval.mjs <framesDir> <outDir> [names...]");
  process.exit(1);
}
const dist = resolve(process.env.DIST ?? "dist");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
mkdirSync(outDir, { recursive: true });
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".jpg": "image/jpeg" };
const server = createServer((req, res) => {
  const url = decodeURIComponent(req.url.split("?")[0]);
  const file = url.startsWith("/frames/") ? join(resolve(framesDir), url.slice(8)) : join(dist, url === "/" ? "index.html" : url);
  if (!existsSync(file) || statSync(file).isDirectory()) return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}).listen(0);
const port = server.address().port;

const count = (n) => readdirSync(join(framesDir, n)).filter((f) => f.endsWith(".jpg")).length;
// Longest first, so the parallel browsers finish at about the same time
const names = readdirSync(framesDir).filter((n) => /^\d+$/.test(n) && (!only.length || only.includes(n))).sort((a, b) => count(b) - count(a));
const options = JSON.parse(process.env.OPTS ?? "{}");
options.pose = options.pose === false ? false : { delegate: "CPU", ...options.pose };

async function worker() {
  const browser = await chromium.launch();
  for (let name; (name = names.shift()); ) {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error(name, "pageerror:", e.message));
    page.on("console", (m) => m.text().startsWith("DBG") && console.log(name, m.text()));
    await page.goto(`http://localhost:${port}/`);
    await page.waitForFunction(() => window.bdcBench);
    const started = Date.now();
    const n = Math.min(count(name), Number(process.env.SECONDS_MAX ?? Infinity) * 30);
    const result = await page.evaluate(
      async ([name, n, options]) => {
        const feed = await window.bdcBench.imageFeed((i) => `/frames/${name}/${String(i + 1).padStart(5, "0")}.jpg`, n, 30);
        return window.bdcBench.analyzeFeed(feed, options);
      },
      [name, n, options],
    );
    writeFileSync(join(outDir, `video-${name}.auto.json`), JSON.stringify(result));
    const t = result.pose?.track;
    console.log(`video-${name}: ${result.cutPoints.length} BDCs, ${t ? `pose ${t.frames.length}/${t.sampled}` : "no pose"}, ${((Date.now() - started) / 1000).toFixed(1)} s`);
    await page.close();
  }
  await browser.close();
}
await Promise.all(Array.from({ length: Number(process.env.JOBS ?? 4) }, worker));
server.close();
