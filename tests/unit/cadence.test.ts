import { describe, expect, it } from "vitest";
import { autoBlend, bestSpeed, blendShare, CadenceLock, DisplaySync, FrameGrid, isDue, showWhole } from "../../src/canvas/cadence.ts";

/** Seeded Gaussian noise (Box-Muller on a Park-Miller generator). */
function gauss(seed: number) {
  let s = seed;
  const u = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

/**
 * Plays 23.976 fps with Matroska's 1 ms time stamps on a display at hz for secs seconds, as the render worker chooses
 * frames, and counts cadence breaks: frames shown for a different number of refreshes than the frame before.
 * Audio clock: 10 ppm off the display's, 0.23 ms of noise (both measured).
 */
function play(o: { hz: number; secs: number; phase: number; lock: boolean; grid: boolean; round?: boolean; seed?: number }) {
  const vsync = 1000 / o.hz, T = 1001 / 24000, noise = gauss(o.seed ?? 7), lock = new CadenceLock(), grid = new FrameGrid();
  const frames: { pts: number; at: number }[] = [];
  for (let n = 0; n < (o.secs + 2) / T; n++) {
    const exact = 10 + n * T, pts = o.round === false ? exact : Math.round(exact * 1000) / 1000;
    frames.push({ pts, at: o.grid ? grid.next(pts, Math.round(T * 1000) / 1000) : pts });
  }
  const shown: number[] = [];
  let next = 0;
  for (let k = 0; k < o.secs * o.hz; k++) {
    const at = o.phase + k * vsync + vsync; // absolute ms the vsync's frame appears
    let m = 10 + (at * (1 + 10e-6)) / 1000 + (noise() * 0.23) / 1000;
    if (o.lock) m = lock.at(at, m, 1, 0, vsync);
    while (next < frames.length && isDue(frames[next].at, T, m, vsync, true)) next++;
    shown.push(next - 1);
  }
  const counts: number[] = [];
  for (let i = 1, run = 1; i < shown.length; i++) {
    if (shown[i] === shown[i - 1]) run++;
    else { if (shown[i - 1] >= 0) counts.push(run); run = 1; }
  }
  const c = counts.slice(1); // the first frame is cut by the start of the window
  return { breaks: c.slice(1).filter((x, i) => x !== c[i]).length, hist: c.reduce<Record<number, number>>((h, x) => ({ ...h, [x]: (h[x] ?? 0) + 1 }), {}) };
}

describe("frame grid", () => {
  it("removes 1 ms rounding of 23.976 fps", () => {
    const g = new FrameGrid(), T = 1001 / 24000;
    let worst = 0;
    for (let n = 0; n < 400; n++) {
      const exact = 3 + n * T, t = g.next(Math.round(exact * 1000) / 1000, 0.042);
      if (n >= 20) worst = Math.max(worst, Math.abs(t - exact));
    }
    expect(worst).toBeLessThan(0.15e-3);
  });
  it("starts again after a jump and follows a changed frame rate", () => {
    const g = new FrameGrid();
    for (let n = 0; n < 50; n++) g.next(n / 24, 1 / 24);
    expect(g.next(100, 1 / 24)).toBe(100); // a cut or a seek: the frame's own time
    let t = 0;
    for (let n = 1; n < 60; n++) t = g.next(100 + n / 30, 1 / 24);
    expect(Math.abs(t - (100 + 59 / 30))).toBeLessThan(1e-6);
  });
  it("says how long refreshes have stayed on the line (display sync waits for a second of it)", () => {
    const g = new FrameGrid(1), v = 1000 / 120;
    for (let k = 0; k < 240; k++) g.next(5000 + k * v + (k % 3) * 0.05, v);
    expect(g.held * g.interval).toBeGreaterThan(1000);
    g.next(5000 + 260 * v + 40, v); // a jump: starts again
    expect(g.held).toBe(0);
  });
  it("follows a display that slows down (120 to 60 Hz, 144 to 72 Hz) and keeps a steady one", () => {
    /** Refresh times as the render worker sees them (0.2 ms jitter, some refreshes missed), its median interval and grid. */
    const run = (a: number, b: number, miss: number, follow: boolean) => {
      const g = new FrameGrid(1), noise = gauss(3), deltas: number[] = [];
      let t = 1000, last = 0, vsync = a, resets = 0, k = 0;
      while (t < 9000) {
        const v = t < 4000 ? a : b;
        t += v * (k++ % miss === miss - 1 ? 2 : 1) + noise() * 0.07;
        if (last) { deltas.push(t - last); if (deltas.length > 61) deltas.shift(); if (deltas.length > 10 && k % 8 === 0) { vsync = [...deltas].sort((x, y) => x - y)[deltas.length >> 1]; if (follow) { const h = g.held; g.follow(vsync); if (h && !g.held) resets++; } } }
        last = t;
        g.next(t, vsync);
      }
      return { interval: g.interval, held: g.held * g.interval, resets };
    };
    expect(run(1000 / 120, 1000 / 60, 40, false).interval).toBeCloseTo(1000 / 60, 1); // by itself too, once ten steps in a row were double
    for (const [a, b] of [[1000 / 120, 1000 / 60], [1000 / 144, 1000 / 72], [1000 / 60, 1000 / 120]]) {
      const r = run(a, b, 40, true);
      expect(r.interval).toBeCloseTo(b, 1);
      expect(r.held).toBeGreaterThan(3000); // display sync back long before the end
    }
    for (const v of [1000 / 60, 1000 / 120, 1000 / 165]) expect(run(v, v, 25, true).resets).toBe(0); // missed refreshes (4%) never start it again
  });
  it("leaves exact times alone", () => {
    const g = new FrameGrid();
    for (let n = 0; n < 100; n++) expect(Math.abs(g.next(5 + n * 1001 / 30000, 1001 / 30000) - (5 + n * 1001 / 30000))).toBeLessThan(1e-9);
  });
});

describe("cadence at 120 Hz, 23.976 fps, Matroska time stamps", () => {
  // 23.976 fps on 120 Hz must repeat one frame for a 6th refresh every 8.3 s: 2 breaks each, about 8 in 30 s
  const phases = [0, 1.3, 2.9, 4.4, 6.1, 7.7];
  it("lock and grid: only the forced 6-refresh frames", () => {
    for (const phase of phases) {
      const r = play({ hz: 120, secs: 30, phase, lock: true, grid: true });
      expect(r.breaks, `phase ${phase}: ${JSON.stringify(r.hist)}`).toBeLessThanOrEqual(8);
      expect(r.hist[4] ?? 0).toBe(0);
    }
  });
  it("lock without the grid breaks often (what the laptop showed)", () => {
    const worst = Math.max(...phases.map(phase => play({ hz: 120, secs: 30, phase, lock: true, grid: false }).breaks));
    expect(worst).toBeGreaterThan(20);
  });
  it("60 Hz: 3:2 pulldown stays regular", () => {
    for (const phase of phases) {
      const r = play({ hz: 60, secs: 30, phase, lock: true, grid: true });
      expect(Object.keys(r.hist).sort()).toEqual(["2", "3"]);
    }
  });
});

/**
 * Display sync: audio follows video. The audio clock advances at the speed display sync asks for, 10 ppm off the display,
 * with 0.23 ms of noise; refreshes come from the fitted display grid.
 */
function playSync(o: { hz: number; secs: number; fps?: number; phase?: number; drift?: number; period?: number; tickJitter?: number; audioStart?: number; noLoop?: boolean }) {
  // as the render worker: refresh times through a display grid (with the laptop's 0.03 ms jitter), the refresh interval and
  // frame duration as fitted, the current frame's grid time as the phase reference
  const vsync = 1000 / o.hz, T = { 23.976: 1001 / 24000, 29.97: 1001 / 30000 }[o.fps ?? 23.976] ?? 1 / o.fps!, noise = gauss(11), jit = gauss(5), ds = new DisplaySync(), grid = new FrameGrid(), dgrid = new FrameGrid(1);
  const frames: number[] = [];
  for (let n = 0; n < (o.secs * 1.02 + 2) / T; n++) frames.push(grid.next(Math.round((10 + n * T) * 1000) / 1000, Math.round(T * 1000) / 1000));
  let audio = 10 + (o.phase ?? 0) / 1000, next = frames.findIndex(t => t > audio), worst = 0; // a frame is on screen when playback starts
  const shown: number[] = [], avs: number[] = [];
  for (let k = 0; k < o.secs * o.hz; k++) {
    const t = 1000 + k * vsync + jit() * (o.tickJitter ?? 0.03), ts = dgrid.next(t, vsync), at = ts + vsync, vs = dgrid.interval || vsync;
    // the audio clock stands still for audioStart ms after the start (output latency after play)
    const m = k * vsync < (o.audioStart ?? 0) ? 10 : audio + (noise() * 0.23) / 1000; // standing still: exactly the run start
    const v = ds.at(at, m, 1, 0, vs, grid.interval || T, next > 0 ? frames[next - 1] : NaN, vsync / 1000);
    const before = next;
    while (next < frames.length && isDue(frames[next], T, v, vs, true)) next++;
    if (next !== before && !o.noLoop) ds.shown(frames[next - 1], v);
    shown.push(next - 1);
    if (k > o.hz * 20) worst = Math.max(worst, Math.abs(v - audio) * 1000);
    avs.push((v - (k * vsync < (o.audioStart ?? 0) ? 10 : audio)) * 1000);
    if (k * vsync >= (o.audioStart ?? 0)) audio += (vsync / 1000) * (1 + (o.drift ?? 10e-6)) * ds.audio;
  }
  const counts: number[] = [];
  for (let i = 1, run = 1; i < shown.length; i++) { if (shown[i] === shown[i - 1]) run++; else { counts.push(run); run = 1; } }
  const c = counts.slice(2);
  const p = o.period ?? 1;
  return { breaks: c.slice(p).filter((x, i) => x !== c[i]).length, hist: c.reduce<Record<number, number>>((h, x) => ({ ...h, [x]: (h[x] ?? 0) + 1 }), {}), worstMs: worst, avs, resyncs: ds.resyncs, speed: ds.speed };
}

describe("display sync", () => {
  it("waits for the audio clock to move before starting (after play: the output latency)", () => {
    const r = playSync({ hz: 120, secs: 30, audioStart: 24 });
    expect(Math.max(...r.avs.slice(120).map(Math.abs))).toBeLessThan(2);
  });
  it("picks mpv's speeds", () => {
    expect(bestSpeed(1001 / 24000, 1 / 120)).toBeCloseTo(1.001, 6); // 5 refreshes
    expect(bestSpeed(1001 / 24000, 1 / 60)).toBeCloseTo(1.001, 6); // 5 per 2 frames
    expect(bestSpeed(1 / 25, 1 / 60)).toBeCloseTo(1, 9); // 12 per 5 frames
    expect(bestSpeed(1 / 24, 1 / 50)).toBe(0); // 4 % off: not without audible change
  });
  for (const [hz, fps] of [[120, 23.976], [119.88, 23.976], [144, 23.976], [144, 29.97], [60, 23.976], [60, 29.97], [60, 25], [120, 25]] as const)
    it(`${fps} fps at ${hz} Hz: every frame the same length, audio within 5 ms`, () => {
      // a repeating pattern (5, or 3:2, or 5:5:5:5:4): every frame as long as the one a pattern length before
      const period = ({ "120,23.976": 1, "119.88,23.976": 1, "144,23.976": 1, "144,29.97": 5, "60,23.976": 2, "60,29.97": 1, "60,25": 5, "120,25": 5 } as Record<string, number>)[`${hz},${fps}`];
      for (const phase of [0, 3.1, 6.7]) {
        const r = playSync({ hz, fps, secs: 180, phase, period, tickJitter: 0.1 }); // the laptop's p99 jitter; the phase wanders over minutes without the loop
        expect(r.resyncs, JSON.stringify(r)).toBe(0);
        expect(r.worstMs, JSON.stringify(r)).toBeLessThan(5);
        expect(r.breaks, JSON.stringify(r.hist)).toBeLessThanOrEqual(1); // 25 fps at 120 Hz: one at the start
      }
    });
});

describe("streams that are not steady", () => {
  const ms = (t: number) => Math.round(t * 1000) / 1000;
  it("a rate that halves goes on on its own grid; single frames left out do not", () => {
    const g = new FrameGrid();
    for (let k = 0; k < 60; k++) g.next(ms(k / 60), 1 / 60);
    expect(g.interval).toBeCloseTo(1 / 60, 5);
    for (let k = 0; k < 40; k++) g.next(ms(1 + k / 30), 1 / 30);
    expect(g.interval).toBeCloseTo(1 / 30, 5);
    const d = new FrameGrid();
    for (let k = 0; k < 300; k++) if (k % 5) d.next(ms(k / 60), 1 / 60);
    expect(d.interval).toBeCloseTo(1 / 60, 5);
  });
  it("durations of half a frame do not make half a grid", () => {
    const g = new FrameGrid();
    for (let k = 0; k < 60; k++) g.next(ms(k / 24), 1 / 48);
    expect(g.interval).toBeCloseTo(1 / 24, 5);
  });
  it("uneven time stamps: whole frames where they last whole refreshes on average, else blended", () => {
    const noise = gauss(5), at = (fps: number, hz: number, jitter: number) => { const g = new FrameGrid(); for (let k = 0; k < 200; k++) g.next(ms(k / fps + Math.max(-2, Math.min(2, noise())) * jitter), 1 / fps); return [g.interval > 0, showWhole(g.mean, 1 / hz)]; };
    expect(at(60, 60, 0.004)).toEqual([false, true]);
    expect(at(30, 60, 0.005)).toEqual([false, true]);
    expect(at(30, 144, 0.005)).toEqual([false, false]);
    expect(at(24, 60, 0.005)).toEqual([false, false]);
    expect(showWhole(new FrameGrid().mean, 1 / 60)).toBe(false);
  });
});

/** The first second of play, before display sync, as the render workers choose frames; time stamps of 1 ms as in Matroska, from every phase. */
function firstSecond(fps: number, rate: number, hz: number) {
  const drops: number[] = [], blends: number[] = [], vs = 1000 / hz, step = vs * rate / 1000;
  for (let phase = 0; phase < 60; phase++) {
    const noise = gauss(phase + 1), pts = Array.from({ length: 4 * Math.ceil(fps * rate) + 60 }, (_, i) => Math.round(i * 1000 / fps) / 1000), dur = (i: number) => pts[i + 1] - pts[i];
    const grid = new FrameGrid(), lock = new CadenceLock(), at: number[] = [], feed = (n: number) => { while (at.length < n) at.push(grid.next(pts[at.length], dur(at.length))); };
    let cur = 0, d = 0, b = 0;
    feed(20);
    for (let k = 1; k < hz; k++) {
      const t = (k + phase / 60) * vs, m = lock.at(t, t * rate / 1000 + noise() * 0.0002 * rate, rate, 1, vs), blend = autoBlend(grid, step, { on: false, pattern: 1 }), len = () => grid.length(dur(cur + 1));
      let n = 0;
      while (blend ? blendShare(at[cur + 1], len(), m, step) === 1 : isDue(at[cur + 1], len(), m, vs, true)) { cur++; n++; feed(cur + 20); }
      d += Math.max(0, n - 1);
      const w = blend ? blendShare(at[cur + 1], len(), m, step) : 0;
      if (w > 0 && w < 1) b++;
    }
    drops.push(d); blends.push(b);
  }
  drops.sort((x, y) => x - y); blends.sort((x, y) => x - y);
  return { median: drops[30], most: drops[59], blends: blends[30] };
}
describe("the first second of play, before display sync runs", () => {
  it("frames as long as a refresh are shown one by one, though their lengths are rounded to 16 and 17 ms", () => {
    // each frame's own length and blending always: 18 frames dropped, 37 at 2x on 120 Hz
    for (const [fps, rate, hz] of [[60000 / 1001, 1, 60], [60000 / 1001, 2, 120], [50, 2, 100], [60000 / 1001, 4, 240], [60, 1, 59]]) {
      const r = firstSecond(fps, rate, hz), name = `${fps.toFixed(2)} fps x${rate} at ${hz} Hz: ${JSON.stringify(r)}`;
      expect(r.median, name).toBeLessThanOrEqual(hz === 59 ? 2 : 0);
      expect(r.most, name).toBeLessThanOrEqual(hz / 16);
      expect(r.blends, name).toBe(0);
    }
  });
  it("blends where display sync will, and where it can never run", () => {
    for (const [fps, hz] of [[50, 60], [24000 / 1001, 60], [25, 120], [60000 / 1001, 144], [30, 61], [25, 51]]) expect(firstSecond(fps, 1, hz).blends, `${fps} fps at ${hz} Hz`).toBeGreaterThan(15);
    for (const [fps, hz] of [[24000 / 1001, 120], [30000 / 1001, 60], [60000 / 1001, 120]]) expect(firstSecond(fps, 1, hz).blends, `${fps} fps at ${hz} Hz`).toBe(0);
  });
});
