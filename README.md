# highline-video-analysis

Prototype: find the **bottom dead center (BDC)** of every bounce in highline freestyle videos,
in the browser. Background and requirements: [CLAUDE.md](CLAUDE.md).

## Test page

Online: <https://joshualeupolz-collab.github.io/highline-video-analysis/> (built from `main` by
`.github/workflows/pages.yml`; needs Settings → Pages → Source: "GitHub Actions" once).


```sh
npm install
npm run dev        # open the printed URL (also works from a phone in the same Wi-Fi)
npm run build      # dist/ plus a single self-contained dist/bdc-test-bench.html
```

`npm run dev` / `npm run build` first run `npm run assets`, which copies the MediaPipe wasm files and
downloads the pose and person models (~22 MB) into `public/mediapipe/` (not in git). Without them the page
falls back to the jsDelivr and Google model CDNs.

1. **Open videos / JSON…** – pick one or more videos (and their `.bdc.json` files, if any).
   Nothing is uploaded; everything stays in the browser.
2. **Run automatic analysis** – orange triangles are the suggested BDCs, the blue curve is the
   estimated athlete height (lower on the chart = lower athlete), grey is foreground motion.
3. Mark the true BDCs yourself: step with ← / → (one frame) or Shift+← / → (0.5 s), press **M** at
   the lowest point. **C** marks a cut (change of shot), **Del** removes the nearest mark, drag green
   marks to move them. Tick **Hide automatic points** to mark without seeing the suggestions.
4. **Save my marks** downloads `video-XX.bdc.json`; put it into `videos/`.
   The table at the bottom shows found / missed / extra points (±0.3 s).

5. The body and line analysis follows **one person**. It first looks who is in the video. If it is not
   clear who is meant, it asks: tap the person in the picture. **Choose person…** lets you pick (or
   change) the person yourself; the analysis then starts again with them.
6. With **Body pose** (on by default) the analysis also runs MediaPipe Pose: the skeleton is drawn on
   the video, the chart under the timeline shows knee angle, body tilt and feet height, and the
   table **Body per bounce** sums up each bounce (knee at the BDC, tuck, pike, rotation, time upside
   down, arms up). Type the trick name for the current bounce into **Trick of this bounce**; names are
   saved with the marks.

Marks are also kept in the browser's local storage until you clear them. **Show my marks as text**
gives the same JSON for copying (e.g. into a chat).

## Command line

```sh
npm test                               # unit tests (Vitest)
npm run analyze -- videos/video-05.mp4 # writes videos/video-05.auto.json (needs ffmpeg)
npm run evaluate                       # compares all videos/*.bdc.json with the automatic result

# The same analysis as the test page (motion + pose) in headless Chromium, then evaluate it:
npm run build
node scripts/browser-eval.mjs webm/ out/ full   # needs Playwright; WebM input (see the script)
npm run evaluate -- --from out/

# Person, body and line against the hand-marked frames in videos/line-truth.json. Exact and
# repeatable: the page gets single JPEG frames (frames/01/00001.jpg …, 30 fps) instead of a video.
#   ffmpeg -i videos/video-01.mp4 -r 30 -q:v 3 frames/01/%05d.jpg
node scripts/frames-eval.mjs frames/ out/
npm run evaluate:line -- out/ --list
```

## Code

- `src/analysis/` – the analysis module (no UI). `analyze(file, { pose })` is the browser entry;
  `core.ts` exports the DOM-free parts. Only dependency: `@mediapipe/tasks-vision`, loaded lazily
  when the pose is asked for.
- `src/analysis/pose/` – who is followed (`person.ts`, `subject.ts`), pose tracking (`landmarker.ts`,
  crops in `roi.ts`, offline choice in `track.ts`), the tensioned line (`lineRays.ts` →
  `lineObserver.ts` → `line.ts`), body measures
  (`features.ts`), camera correction (`camera.ts`), BDC refinement (`refine.ts`) and per-bounce
  profiles (`profile.ts`).
- `src/testpage/` – the test page.
- `scripts/` – Node helpers (ffmpeg frame decoding, batch analysis, evaluation, single-file build).

MIT licence.
