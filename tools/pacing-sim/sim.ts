// Frame pacing simulator: the render worker's frame choice (src/canvas/cadence.ts) on an ideal display, scored alike for
// every approach. node --experimental-transform-types tools/pacing-sim/sim.ts [out.json]
import { writeFileSync } from "node:fs";
import { autoBlend, blendShare, CadenceLock, DisplaySync, FrameGrid, Hysteresis, isDue } from "../../src/canvas/cadence.ts";

export interface Approach { name: string; sync: "audio" | "lock" | "resample" | "vdrop"; blend?: boolean | "auto"; maxChange?: number; snap?: boolean }
export const APPROACHES: Approach[] = [
  { name: "mpv video-sync=audio (frames by the audio clock)", sync: "audio" },
  { name: "Chrome cadence lock + grids (default)", sync: "lock" },
  { name: "ExoPlayer vsync hysteresis (on the lock)", sync: "lock", snap: true },
  { name: "mpv display-resample", sync: "resample" },
  { name: "mpv display-resample-vdrop", sync: "vdrop" },
  { name: "mpv display-resample, up to 2 %", sync: "resample", maxChange: 0.02 },
  { name: "mpv interpolation, tscale=oversample (lock)", sync: "lock", blend: true },
  { name: "oversample on display-resample", sync: "resample", blend: true },
  { name: "auto: display-resample, oversample where no whole cadence", sync: "resample", blend: "auto" },
];

/** Seeded Gaussian noise. */
function gauss(seed: number) {
  let s = seed;
  const u = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

/**
 * Plays secs of video at fps (Matroska time stamps, 1 ms) on a display at hz, as the render worker does: refresh times with
 * tickJitter ms of noise through the refresh grid, frame times through the frame grid, an audio clock 10 ppm off the display
 * with 0.23 ms of noise that plays at the speed display sync asks for.
 */
export function play(a: Approach, hz: number, fps: number, secs: number, phase = 0, tickJitter = 0.03) {
  const vsync = 1000 / hz, T = fps === 23.976 ? 1001 / 24000 : fps === 29.97 ? 1001 / 30000 : fps === 59.94 ? 1001 / 60000 : 1 / fps;
  const noise = gauss(11), jit = gauss(5), grid = new FrameGrid(), dgrid = new FrameGrid(1), lock = new CadenceLock(), hyst = new Hysteresis();
  const ds = new DisplaySync({ edge: a.blend === "auto" ? "pattern" : !!a.blend, mode: a.sync === "vdrop" ? "vdrop" : "resample", ...(a.maxChange ? { maxChange: a.maxChange } : {}) });
  const frames: number[] = [];
  for (let n = 0; n < (secs * 1.06 + 2) / T; n++) frames.push(grid.next(Math.round((10 + n * T) * 1000) / 1000, Math.round(T * 1000) / 1000));
  let audio = 10 + phase / 1000, cur = frames.findIndex(t => t > audio) - 1, speedMax = 1, speedMin = 1;
  const show: { at: number; i: number; j: number; w: number }[] = []; // per refresh: frames i and j (blend) at weight w of j
  for (let k = 0; k < secs * hz; k++) {
    const t = 1000 + k * vsync + jit() * tickJitter, ts = dgrid.next(t, vsync), at = ts + vsync, vs = dgrid.interval || vsync;
    let m = audio + (noise() * 0.23) / 1000;
    const steady = dgrid.held * dgrid.interval > 1000 ? vs : 0;
    if ((a.sync === "resample" || a.sync === "vdrop") && steady) m = ds.at(at, m, 1, 0, steady, grid.interval, frames[cur], vsync / 1000);
    if (!ds.on && a.sync !== "audio") m = lock.at(at, m, 1, 0, vsync);
    const step = vs * (ds.on ? ds.speed : 1) / 1000, blend = a.blend === "auto" ? autoBlend({ interval: T, mean: T }, step, ds) : !!a.blend;
    let moved = false;
    while (cur + 1 < frames.length && (blend ? blendShare(frames[cur + 1], T, m, step) === 1 : a.snap ? hyst.due(frames[cur + 1], m, step) : isDue(frames[cur + 1], T, m, vs, true))) { cur++; moved = true; }
    if (moved && ds.on) ds.shown(frames[cur], m);
    const w = blend && cur + 1 < frames.length ? blendShare(frames[cur + 1], T, m, step) : 0;
    show.push({ at, i: cur, j: cur + 1, w: w > 0 && w < 1 ? w : 0 });
    speedMax = Math.max(speedMax, ds.audio); speedMin = Math.min(speedMin, ds.audio);
    audio += (vsync / 1000) * (1 + 10e-6) * ds.audio;
  }
  return score(show, a, hz, secs, speedMin, speedMax, ds);
}

function score(show: { at: number; i: number; j: number; w: number }[], a: Approach, hz: number, secs: number, sMin: number, sMax: number, ds: DisplaySync) {
  // when each frame appears: its first refresh, later by the share of that refresh it does not get (a half blend: half a
  // refresh later); judder is the spread of the intervals between appearances, which 3:2 pulldown has and blending evens out
  const onset = new Map<number, number>(), vs = show.length > 1 ? (show[show.length - 1].at - show[0].at) / (show.length - 1) : 1;
  let blended = 0;
  for (const r of show) {
    if (!onset.has(r.i)) onset.set(r.i, r.at);
    if (r.w) { blended++; if (!onset.has(r.j)) onset.set(r.j, r.at + (1 - r.w) * vs); }
  }
  const idx = [...onset.keys()].sort((x, y) => x - y).slice(2, -2), times = idx.map(i => onset.get(i)!);
  const d = times.slice(1).map((c, n) => c - times[n]), mean = d.reduce((s, x) => s + x, 0) / d.length;
  const judder = Math.sqrt(d.reduce((s, x) => s + (x - mean) ** 2, 0) / d.length), worst = Math.max(...d.map(x => Math.abs(x - mean)));
  // frames that never appear, and how often the run lengths change (refresh counts, unblended)
  const missing = idx.length ? idx[idx.length - 1] - idx[0] + 1 - idx.length : 0;
  const counts: number[] = [];
  for (let k = 1, run = 1; k < show.length; k++) { if (show[k].i === show[k - 1].i) run++; else { counts.push(run); run = 1; } }
  const advance = [...new Set(show.slice(Math.floor(show.length / 6)).map((r, k, x) => k ? r.i - x[k - 1].i : -1))].filter(x => x >= 0).sort().join("/"); // frames gone on per refresh, once settled
  const cents = (s: number) => Math.abs(1200 * Math.log2(s));
  return {
    approach: a.name, hz, judderMs: +judder.toFixed(2), worstMs: +worst.toFixed(1), blendedPct: +(100 * blended / show.length).toFixed(1),
    missingPerMin: +(missing / secs * 60).toFixed(1), pattern: [...new Set(counts.slice(2, -2))].sort().join("/"), advance,
    pitchCents: +Math.max(cents(sMin), cents(sMax)).toFixed(1), dsync: ds.on, dropsPerMin: +(ds.drops / secs * 60).toFixed(1), resyncs: ds.resyncs,
  };
}

if (process.argv[1]?.includes("sim")) {
  const rows = [];
  for (const fps of [23.976, 25, 29.97]) for (const hz of [60, 119.88, 120, 144, 165]) for (const a of APPROACHES) {
    const r = [0, 3.7].map(p => play(a, hz, fps, 120, p, 0.1)), w = r.reduce((x, y) => (y.judderMs > x.judderMs ? y : x));
    rows.push({ fps, ...w });
  }
  writeFileSync(process.argv[2] ?? "sim.json", JSON.stringify(rows, null, 1));
  console.log("wrote", rows.length, "rows");
}
