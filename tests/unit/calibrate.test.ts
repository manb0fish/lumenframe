import { describe, expect, it } from "vitest";
import { atBlack, atPeak, blackAt, type Found, OVER, peakAt, picture, primaryIn, type Step, STEPS, whiteOfWindows, windowsOfWhite } from "../../src/calibrate/patterns.ts";
import { isHdrScreen, PRIMARIES, rgb2xyz, SCREEN_GAMUTS, screenPrimaries, type Vec8 } from "../../src/color/params.ts";

const F: Found = { white: 240, peak: 460, black: 0.06, gamut: "p3-90" };
describe("HDR calibration guide", () => {
  it("Windows' brightness and the light it makes", () => {
    expect([0, 31, 40, 100].map(whiteOfWindows)).toEqual([80, 204, 240, 480]);
    for (let v = 0; v <= 100; v++) expect(windowsOfWhite(whiteOfWindows(v))).toBe(v);
  });
  it("whatever the sliders say can be used, and leads back to the same place", () => {
    for (let w = 0; w <= 100; w += 10) for (let p = 0; p <= 1; p += 0.05) for (const gamut of SCREEN_GAMUTS) {
      const white = whiteOfWindows(w), v = { white, peak: peakAt(p, white), black: blackAt(p), gamut };
      expect(isHdrScreen(v), JSON.stringify(v)).toBe(true);
    }
    for (const v of [250, 460, 1000, 4000]) expect(peakAt(atPeak(v), 80)).toBe(v);
    for (const v of [0, 0.005, 0.06, 0.5]) expect(blackAt(atBlack(v))).toBeCloseTo(v, 6);
    expect([peakAt(0, 80), peakAt(1, 80), blackAt(0), blackAt(1)]).toEqual([250, 4000, 0, 0.5]);
    expect(peakAt(0, 480)).toBe(490); // never at or under the page's white
  });
  it("light in multiples of the page's white", () => {
    const [field, mark] = picture("peak", F, 1920, 1080);
    expect(field.c).toEqual([OVER / 240, OVER / 240, OVER / 240]); expect(mark.c[0]).toBeCloseTo(460 / 240, 9); expect(mark.mark && !field.mark).toBe(true);
    expect(field.w * field.h / (1920 * 1080)).toBeCloseTo(0.1, 3);
    expect(picture("black", F, 1920, 1080)).toMatchObject([{ c: [0.06 / 240, 0.06 / 240, 0.06 / 240], mark: true }]); // on black: the canvas is cleared to it
    const steps = picture("check", F, 1920, 1080).map(p => p.c[0] * 240), up = (l: number[]) => l.every((v, k) => !k || v > l[k - 1]);
    expect(steps[0]).toBeCloseTo(240, 6); expect(steps[7]).toBeCloseTo(460, 6); expect(steps[8]).toBeGreaterThan(0.06); expect(up(steps.slice(0, 8)) && up(steps.slice(8))).toBe(true);
  });
  it("a preset's red and green differ from P3's in strength only, and P3's not at all", () => {
    const y = rgb2xyz(PRIMARIES["display-p3"])[1], light = (c: number[]) => c.reduce((s, v, k) => s + v * y[k], 0);
    for (const k of [0, 1]) {
      for (const g of SCREEN_GAMUTS) expect(light(primaryIn(g, k))).toBeCloseTo(y[k], 9);
      const off = SCREEN_GAMUTS.map(g => Math.hypot(...primaryIn(g, k).map((v, i) => v - (i === k ? 1 : 0))));
      expect(off[0] > off[1] && off[1] > off[2] && off[2] > off[3] && off[3] < 1e-9).toBe(true); // closer and closer: one place where it disappears
    }
    const own = [0.66, 0.33, 0.27, 0.65, 0.15, 0.06, 0.3127, 0.329] as Vec8, c = primaryIn(own, 0), m = rgb2xyz(PRIMARIES["display-p3"]), xyz = m.map(r => r.reduce((s, v, k) => s + v * c[k], 0)), sum = xyz[0] + xyz[1] + xyz[2];
    expect([xyz[0] / sum, xyz[1] / sum].map(v => +v.toFixed(4))).toEqual([0.66, 0.33]); expect(screenPrimaries(own)).toBe(own);
  });
  it("everything is on the canvas, above the text, on a wide, a small and an upright one", () => {
    for (const [W, H] of [[1920, 1080], [1280, 640], [3840, 2160], [1080, 1920], [420, 800]]) for (const s of STEPS as Step[]) for (const p of picture(s, F, W, H))
      expect(p.x >= 0 && p.y >= 0 && p.x + p.w <= W + 1e-6 && p.y + p.h <= 0.64 * H, `${W}x${H} ${s} ${JSON.stringify(p)}`).toBe(true);
  });
});
