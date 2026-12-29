import { expect, test } from "vitest";
import { blendOf, blendShare, DisplaySync } from "../../src/canvas/cadence.ts";

/** The render worker's tick, frames only: what each refresh shows, and what was foreseen for it one refresh before. */
function play(fps: number, hz: number, rate = 1, n = 400) {
  const dur = 1 / fps, step = rate / hz, frames = Array.from({ length: 2000 }, (_, k) => ({ t: k * dur, dur, k }));
  let now: (typeof frames)[number] | null = frames[0], next = frames.slice(1, 5), k = 5, blends = 0, foreseen: ReturnType<typeof blendOf<(typeof frames)[number]>> = null;
  for (let i = 1; i < n; i++) {
    const m = i * step + 0.21 * step;
    while (next.length && blendShare(next[0].t, next[0].dur, m, step) === 1) { now = next.shift()!; next.push(frames[k++]); }
    const w = blendShare(next[0].t, next[0].dur, m, step), shows = w > 0 && w < 1 ? [now!.k, next[0].k, w] : null;
    if (i > 1) {
      expect(foreseen && [foreseen.a.k, foreseen.b.k]).toEqual(shows && shows.slice(0, 2));
      if (shows) { blends++; expect(foreseen!.w).toBeCloseTo(shows[2], 6); }
    }
    foreseen = blendOf(now, next, m + step, step);
  }
  return blends;
}
test("a blend is foreseen a refresh early, as the refresh itself then decides", () => {
  expect(play(24, 120, 2)).toBeGreaterThan(100);
  expect(play(24, 60)).toBeGreaterThan(100);
  expect(play(50, 120)).toBeGreaterThan(100);
  expect(play(50, 60)).toBeGreaterThan(100);
  expect(play(24, 120, 3)).toBeGreaterThan(100);
  expect(play(120, 60)).toBe(0); // shorter than a refresh: never blended
});
test("no blend without a frame on screen or a next one", () => {
  const f = { t: 0, dur: 1 / 24 };
  expect(blendOf(null, [f], -0.5, 1 / 60)).toBeNull();
  expect(blendOf(f, [], 0.04, 1 / 60)).toBeNull();
});

test("with display sync and a noisy audio clock the foreseen share is the same within 0.05", () => {
  let seed = 3; const noise = () => (seed = seed * 16807 % 2147483647) / 2147483647 - 0.5;
  for (const [fps, hz, rate] of [[24000 / 1001, 59.94, 1], [24000 / 1001, 119.98, 2], [50, 119.98, 1], [25, 60, 1]]) {
    const dur = 1 / fps, vs = 1000 / hz, sync = new DisplaySync({ edge: "pattern" }), frames = Array.from({ length: 4000 }, (_, k) => ({ t: k * dur, dur, k }));
    let now = frames[0], next = frames.slice(1, 5), k = 5, seen: ReturnType<typeof blendOf<(typeof frames)[number]>> = null, blends = 0, hits = 0, worst = 0;
    for (let i = 0; i < 1200; i++) {
      const at = 1000 + i * vs, audio = i * vs * rate / 1000 + noise() * 0.002, m = sync.at(at, audio, rate, 1, vs, dur, now.t, vs / 1000), step = vs * rate * (sync.on ? sync.speed : 1) / 1000;
      let due = false;
      while (blendShare(next[0].t, next[0].dur, m, step) === 1) { now = next.shift()!; next.push(frames[k++]); due = true; }
      const plan = sync.on ? sync.video(at + vs) : m + step, w = blendShare(next[0].t, next[0].dur, m, step); // as the worker's tick
      if (due) sync.shown(now.t, m);
      if (w > 0 && w < 1 && i > 60) { blends++; if (seen && seen.a === now && seen.b === next[0]) { const d = Math.abs(seen.w - w); worst = Math.max(worst, d); if (d <= 0.05) hits++; } }
      seen = blendOf(now, next, plan, step);
    }
    expect(blends).toBeGreaterThan(200);
    expect(hits / blends).toBeGreaterThan(0.995);
    expect(worst).toBeLessThan(0.05);
  }
});
