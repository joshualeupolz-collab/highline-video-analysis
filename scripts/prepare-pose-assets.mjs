// Copies the MediaPipe wasm files and downloads the pose and person models into public/mediapipe/,
// so dev server and build serve them next to the page (no CDN needed at runtime).
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = "public/mediapipe";
mkdirSync(out, { recursive: true });
const wasm = "node_modules/@mediapipe/tasks-vision/wasm";
for (const f of [
  "vision_wasm_internal.js",
  "vision_wasm_internal.wasm",
  "vision_wasm_nosimd_internal.js",
  "vision_wasm_nosimd_internal.wasm",
]) {
  copyFileSync(join(wasm, f), join(out, f));
}
const models = (process.env.POSE_MODELS ?? "lite,full").split(",").map((m) => [
  `pose_landmarker_${m}.task`,
  `pose_landmarker/pose_landmarker_${m}/float16/latest/pose_landmarker_${m}.task`,
]);
// Finds the people in the picture (who is tracked, and where they are when the pose is lost)
models.push(["efficientdet_lite0.tflite", "object_detector/efficientdet_lite0/float16/latest/efficientdet_lite0.tflite"]);
for (const [name, path] of models) {
  const file = join(out, name);
  if (existsSync(file)) continue;
  const url = `https://storage.googleapis.com/mediapipe-models/${path}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  console.log(`downloaded ${file}`);
}
