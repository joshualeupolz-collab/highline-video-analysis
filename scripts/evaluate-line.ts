/**
 * Compares the found person and line with the hand-marked single frames in videos/line-truth.json.
 *
 *   npx tsx scripts/evaluate-line.ts <dir with video-XX.auto.json> [--list]
 *
 * person: hip within one head-to-hip length of the marked hip.
 * body:   nose and hips both within 0.4 head-to-hip lengths of the marks.
 * line:   a marked half is right when the drawn half runs within 0.025 frame widths of it on average
 *         (over the first 0.3 frame widths). "claimed" = halves drawn as seen; "false" = of those,
 *         the ones that are not on a marked half.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { KEYPOINTS } from "../src/analysis/core";
import type { AnalysisResult } from "../src/analysis/core";

type P = [number, number];
interface Truth { frame: number; time: number; via: string; contact: P | null; halves: P[]; head: P | null; hip: P | null }

const args = process.argv.slice(2);
const list = args.includes("--list");
const dir = args.find((a) => !a.startsWith("--"))!;
const truth: Record<string, Truth[]> = JSON.parse(readFileSync("videos/line-truth.json", "utf8"));
const k = (n: string) => KEYPOINTS.indexOf(n as never) * 3;
const dist = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function toSegment(p: P, a: P, b: P): number {
  const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / l2)) : 0;
  return dist(p, [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
}
const along = (a: P, b: P, from: number, to: number, n = 10): P[] => {
  const l = dist(a, b) || 1;
  return Array.from({ length: n }, (_, i) => {
    const r = Math.min(l, from + ((to - from) * i) / (n - 1)) / l;
    return [a[0] + (b[0] - a[0]) * r, a[1] + (b[1] - a[1]) * r];
  });
};

const total = { person: 0, personOf: 0, body: 0, bodyOf: 0, halves: 0, halvesOf: 0, claimed: 0, wrong: 0, air: 0, airOf: 0 };
for (const [name, marks] of Object.entries(truth)) {
  const file = join(dir, `${name}.auto.json`);
  if (!existsSync(file)) continue;
  const track = (JSON.parse(readFileSync(file, "utf8")) as AnalysisResult).pose!.track;
  const s = { person: 0, personOf: 0, body: 0, bodyOf: 0, halves: 0, halvesOf: 0, claimed: 0, wrong: 0, air: 0, airOf: 0 };
  for (const m of marks) {
    const f = track.frames.reduce((a, b) => (Math.abs(b.time - m.time) < Math.abs(a.time - m.time) ? b : a), track.frames[0]);
    const near = f && Math.abs(f.time - m.time) < 0.12 ? f : null;
    let note = "";
    let ok = false;
    if (m.hip) {
      s.personOf++;
      if (near) {
        const p = near.points;
        const hip: P = [(p[k("leftHip")] + p[k("rightHip")]) / 2, (p[k("leftHip") + 1] + p[k("rightHip") + 1]) / 2];
        const size = m.head ? dist(m.head, m.hip) : 0.12;
        ok = dist(hip, m.hip) < Math.max(0.03, size);
        note += ok ? "person ok " : `PERSON WRONG (${hip.map((v) => (v * 100).toFixed(0))}) `;
      } else note += "NO POSE ";
      if (ok) s.person++;
      if (m.head) {
        s.bodyOf++;
        const p = near?.points;
        if (p) {
          const size = dist(m.head, m.hip);
          const hip: P = [(p[k("leftHip")] + p[k("rightHip")]) / 2, (p[k("leftHip") + 1] + p[k("rightHip") + 1]) / 2];
          const good = dist(hip, m.hip) < 0.4 * size + 0.01 && dist([p[k("nose")], p[k("nose") + 1]], m.head) < 0.4 * size + 0.01;
          if (good) s.body++;
          else note += "BODY OFF ";
        }
      }
    }
    const line = near?.line;
    const halves: { a: P; b: P; seen: boolean }[] = line
      ? line.angles.map((deg, i) => {
          const r = line.start + line.reach;
          return { a: line.contact, b: [line.contact[0] + r * Math.cos((deg * Math.PI) / 180), line.contact[1] + r * Math.sin((deg * Math.PI) / 180)] as P, seen: line.seen?.[i] ?? true };
        })
      : [];
    // Mean distance of the start of one half to the other
    const off = (a: P, b: P, h: { a: P; b: P }) => {
      const pts = along(a, b, 0.05, Math.min(0.3, dist(a, b), dist(h.a, h.b)));
      return pts.reduce((x, p) => x + toSegment(p, h.a, h.b), 0) / pts.length;
    };
    if (m.via === "none") {
      s.airOf++;
      if (!halves.some((h) => h.seen)) s.air++;
      note += `air: ${halves.filter((h) => h.seen).length} drawn`;
    } else if (m.contact) {
      for (const h of m.halves) {
        s.halvesOf++;
        const d = Math.min(Infinity, ...halves.map((e) => off(m.contact!, h, e)));
        if (d < 0.025) s.halves++;
        note += d < 0.025 ? "half ok " : `HALF OFF ${d.toFixed(3)} `;
      }
      // Only frames where both halves are marked can say that a drawn half is wrong
      if (m.halves.length === 2) {
        for (const e of halves.filter((h) => h.seen)) {
          s.claimed++;
          if (Math.min(...m.halves.map((h) => off(m.contact!, h, e))) >= 0.025) s.wrong++;
        }
      }
    }
    if (list) console.log(`  ${name} ${m.time.toFixed(1).padStart(5)} s f${m.frame} ${m.via.padEnd(5)} ${line ? line.via : "-"}: ${note}`);
  }
  print(name, s);
  for (const key of Object.keys(s) as (keyof typeof s)[]) total[key] += s[key];
}
print("total", total);

function print(name: string, s: typeof total) {
  const f = (a: number, b: number) => `${String(a).padStart(3)}/${String(b).padEnd(3)}`;
  console.log(`${name.padEnd(9)} person ${f(s.person, s.personOf)} body ${f(s.body, s.bodyOf)} line halves ${f(s.halves, s.halvesOf)} claimed but false ${f(s.wrong, s.claimed)} air ${f(s.air, s.airOf)}`);
}
