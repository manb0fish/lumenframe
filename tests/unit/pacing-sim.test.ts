import { describe, expect, it } from "vitest";
import { APPROACHES, play } from "../../tools/pacing-sim/sim.ts";

const A = (s: string) => APPROACHES.find(a => a.name.startsWith(s))!;
describe("pacing simulator (tools/pacing-sim): the approaches do what they are for", () => {
  it("auto (display sync, blending where no whole cadence): even frames at 60, 120, 144 and 165 Hz", () => {
    for (const hz of [60, 120, 144, 165]) for (const fps of [23.976, 25]) {
      const r = play(A("auto"), hz, fps, 90, 1.3, 0.1);
      expect(r.judderMs, `${fps} fps at ${hz} Hz: ${JSON.stringify(r)}`).toBeLessThan(0.25);
    }
  });
  it("ExoPlayer's hysteresis removes the cadence lock's 4-refresh bounces at 120 Hz", () => {
    const lock = play(A("Chrome"), 120, 23.976, 120, 0, 0.1), exo = play(A("ExoPlayer"), 120, 23.976, 120, 0, 0.1);
    expect(lock.pattern).toContain("4");
    expect(exo.pattern).toBe("5/6");
  });
  it("two or three frames a refresh (60 fps at 2x on 60 Hz): the same number every refresh", () => {
    for (const [hz, fps, n] of [[60, 120, 2], [60, 180, 3], [30, 60, 2], [120, 240, 2], [50, 100, 2], [60, 60, 1]]) for (const phase of [0, 3.7, 8])
      expect(play(A("auto"), hz, fps, 40, phase, 0.1).advance, `${fps} frames a second at ${hz} Hz`).toBe(String(n));
  });
  it("blending evens out 3:2 at 60 Hz; display sync alone cannot", () => {
    expect(play(A("mpv display-resample"), 60, 23.976, 60).judderMs).toBeGreaterThan(8);
    expect(play(A("mpv interpolation"), 60, 23.976, 60).judderMs).toBeLessThan(0.5);
  });
});
