import { describe, expect, it } from "vitest";
import { readDxdiag, thisDisplay, usable } from "../../src/calibrate/dxdiag.ts";
import { type Answer, Search } from "../../src/calibrate/eye.ts";
import { APART, atBlack, atPeak, between, blackAt, field, type Found, type Look, peakAt, placeAt, PLACES, presetAt, question, rows, sign, strong, strongIn, whiteOfWindows, windowsOfWhite } from "../../src/calibrate/patterns.ts";
import { gamutSize, isHdrScreen, LMS2IPT, mappingMatrix, PRIMARIES, rgb2lms, SCREEN_GAMUTS, screenPrimaries, toPq, type Vec8 } from "../../src/color/params.ts";

const F: Found = { white: 240, peak: 460, black: 0.06, gamut: "p3-90" }, P3 = PRIMARIES["display-p3"];
const times = (m: number[][], c: number[]) => m.map(r => r.reduce((s, v, k) => s + v * c[k], 0));
/** A repeatable chance. */
const chance = (n: number) => () => { n = n + 0x6d2b79f5 | 0; let t = Math.imul(n ^ n >>> 15, 1 | n); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 2 ** 32; };
/** Someone who sees the mark with this likelihood, and where not, guesses so often. */
function viewer(search: Search, sees: (level: number) => number, guesses: number, rnd: () => number) {
  while (!search.done) { const x = search.next, a: Answer = rnd() < sees(x) ? rnd() < 0.97 ? "right" : "wrong" : rnd() < guesses ? rnd() < 0.25 ? "right" : "wrong" : "none"; search.answer(x, a); }
  return search.found.at;
}
const middle = (l: number[]) => [...l].sort((a, b) => a - b)[l.length >> 1];

describe("HDR calibration guide: values", () => {
  it("Windows' brightness and the light it makes", () => {
    expect([0, 31, 40, 100].map(whiteOfWindows)).toEqual([80, 204, 240, 480]);
    for (let v = 0; v <= 100; v++) expect(windowsOfWhite(whiteOfWindows(v))).toBe(v);
  });
  it("whatever the sliders and tests say can be used, and leads back to the same place", () => {
    for (let w = 0; w <= 100; w += 10) for (let p = 0; p <= 1; p += 0.05) for (const gamut of SCREEN_GAMUTS) {
      const white = whiteOfWindows(w), v = { white, peak: peakAt(p, white), black: blackAt(p), gamut };
      expect(isHdrScreen(v), JSON.stringify(v)).toBe(true);
    }
    for (const v of [250, 460, 1000, 4000]) expect(peakAt(atPeak(v), 80)).toBe(v);
    for (const v of [0, 0.005, 0.06, 0.5]) expect(blackAt(atBlack(v))).toBeCloseTo(v, 6);
    expect(peakAt(0, 480)).toBe(490); // never at or under the page's white
    expect([0, 0.1, 0.3, 0.6, 0.9, 1].map(presetAt)).toEqual(["srgb", "srgb", "p3-80", "p3-90", "p3", null]);
  });
  it("a display's own colors have their place among the presets", () => {
    const own = [0.649412, 0.340816, 0.310548, 0.63086, 0.147463, 0.050787, 0.313476, 0.329101] as Vec8, l = [...SCREEN_GAMUTS, own].sort((a, b) => gamutSize(a) - gamutSize(b));
    expect(SCREEN_GAMUTS.map(g => Math.round(100 * gamutSize(g)))).toEqual([74, 80, 90, 100]); expect(l.indexOf(own)).toBeGreaterThan(0); expect(l.at(-1)).toBe("p3");
  });
});
describe("HDR calibration guide: pictures", () => {
  it("light in multiples of the page's white; the mark a little darker than its field", () => {
    const [ground, mark] = question("peak", atPeak(460), "left", 240, 1920, 1080);
    expect(ground.c[0]).toBeCloseTo(460 * APART / 240, 9); expect(mark.c[0]).toBeCloseTo(460 / 240, 9); expect(mark.mark && !ground.mark).toBe(true);
    expect(ground.w * ground.h / (1920 * 1080)).toBeCloseTo(0.1, 3);
    expect(question("black", atBlack(0.06), "up", 240, 1920, 1080)).toMatchObject([{ c: [0.06 / 240, 0.06 / 240, 0.06 / 240], mark: true }]); // on black: the canvas is cleared to it
    expect(question("black", 0.5, null, 240, 1920, 1080)).toEqual([]);
  });
  it("colors: on a display that cuts, the mark is gone from its own primaries on, and there before; by color, not by light", () => {
    for (const [name, at] of [["srgb", 0], ["p3-80", 0.2466], ["p3-90", 0.629], ["p3", 1]] as const) for (const k of [0, 1]) {
      const own = screenPrimaries(name), to = mappingMatrix(P3, own), shown = (c: number[]) => times(to, c).map(v => Math.max(0, v)); // what it does with a color
      const ipt = (c: number[]) => times(LMS2IPT, times(rgb2lms(own), c).map(v => toPq(Math.max(0, 160 * v)))); // ITU-R BT.2124: 1 is just visible
      const apart = (s: number) => { const a = ipt(shown(strong(k))), b = ipt(shown(strongIn(between(s), k))); return 720 * Math.hypot(a[0] - b[0], 0.5 * (a[1] - b[1]), a[2] - b[2]); };
      expect(apart(at)).toBeLessThan(1e-9);
      for (const s of [0, 0.2466, 0.629, 1]) if (s < at - 0.1) expect(apart(s), `${name} ${s}`).toBeGreaterThan(5); else if (s > at) expect(apart(s), `${name} ${s}`).toBeLessThan(1);
    }
  });
  it("the last look: every step differs, from the page's white to the peak, out of black, and to the display's own red and green, all but evenly for the eye", () => {
    const l = rows(F, 1920, 1080), r = (k: number) => l.slice(8 * [3, 0, 1, 2][k], 8 * [3, 0, 1, 2][k] + 8).map(p => p.c), up = (v: number[]) => v.every((x, i) => !i || x > v[i - 1]);
    expect(l.length).toBe(32); expect(up(r(0).map(c => c[0])) && up(r(1).map(c => c[0]))).toBe(true);
    expect(r(0)[0][0] * 240).toBeCloseTo(240, 6); expect(r(0)[7][0] * 240).toBeCloseTo(460, 6); expect(r(1)[0][0] * 240).toBeGreaterThan(0.06);
    for (const k of [0, 1]) { const own = r(2 + k).map(c => times(mappingMatrix(P3, screenPrimaries("p3-90")), c)); expect(up(own.map(c => -c[1 - k]))).toBe(true); expect(Math.abs(own[7][1 - k])).toBeLessThan(1e-9); }
    const own = [0.649412, 0.340816, 0.310548, 0.63086, 0.147463, 0.050787, 0.313476, 0.329101] as Vec8; // round 79: its strongest two greens were 4.7 apart (BT.2124), its darkest two 10.8
    for (const gamut of [...SCREEN_GAMUTS, own]) for (const white of [160, 240]) {
      const v = rows({ white, peak: 460, black: 0.0599, gamut }, 1920, 1080).map(p => times(LMS2IPT, times(rgb2lms(P3), p.c).map(x => toPq(Math.max(0, white * x))))), least = (k: number) => Math.min(...[1, 2, 3, 4, 5, 6, 7].map(i => { const a = v[8 * k + i - 1], b = v[8 * k + i]; return 720 * Math.hypot(a[0] - b[0], 0.5 * (a[1] - b[1]), a[2] - b[2]); }));
      expect([0, 1, 2].map(least).every((d, k) => d > [13, 9, 9][k]), JSON.stringify([gamut, white, [0, 1, 2].map(least)])).toBe(true);
    }
  });
  it("everything is on the canvas, above the text, and a click finds its mark", () => {
    for (const [W, H] of [[1920, 1080], [1280, 640], [3840, 2160], [1080, 1920], [420, 800]]) {
      const all = [...sign(W, H), ...rows(F, W, H)];
      for (const look of ["peak", "black", "red", "green"] as Look[]) for (const p of PLACES) {
        const q = question(look, 0.3, p, 240, W, H), m = q.at(-1)!, f = field(look, W, H); all.push(...q);
        expect(placeAt(look, m.x + m.w / 2, m.y + m.h / 2, W, H)).toBe(p); expect(placeAt(look, f.cx, f.cy, W, H)).toBe(null); expect(placeAt(look, 1, H - 1, W, H)).toBe(null);
        expect(m.x >= f.cx - f.w / 2 && m.x + m.w <= f.cx + f.w / 2 && m.y >= f.cy - f.h / 2 && m.y + m.h <= f.cy + f.h / 2).toBe(true);
      }
      for (const p of all) expect(p.x >= 0 && p.y >= 0 && p.x + p.w <= W + 1e-6 && p.y + p.h <= 0.64 * H, `${W}x${H} ${JSON.stringify(p)}`).toBe(true);
    }
  });
});
describe("HDR calibration guide: the eye test", () => {
  const see = (diff: number, least: number) => 1 / (1 + Math.exp(-(diff - least) / (0.25 * least)));
  it("finds where a display ends, for strong and weak eyes, guessers too, in at most 24 questions", () => {
    for (const least of [0.008, 0.012, 0.02]) for (const guesses of [0, 0.5]) {
      const got = Array.from({ length: 60 }, (_, n) => { const s = new Search(true), v = peakAt(viewer(s, x => { const a = peakAt(x, 160); return see(Math.abs(Math.min(460, a * APART) - Math.min(460, a)) / a, least); }, guesses, chance(n)), 160); expect(s.asked).toBeLessThanOrEqual(24); return v; });
      expect(middle(got), `${least} ${guesses}`).toBeGreaterThanOrEqual(430); expect(middle(got)).toBeLessThanOrEqual(480);
    }
  });
  it("finds the black of a display, from the other side", () => {
    const got = Array.from({ length: 60 }, (_, n) => blackAt(viewer(new Search(false), x => 1 / (1 + Math.exp(-(blackAt(x) - 0.06) / 0.004)), 0.3, chance(n))));
    expect(middle(got)).toBeGreaterThan(0.05); expect(middle(got)).toBeLessThan(0.07);
  });
  it("seen all the way, or never: it ends at the end of the scale", () => {
    expect(viewer(new Search(true), () => 1, 0, chance(1))).toBeGreaterThan(0.97); expect(viewer(new Search(true), () => 0, 0, chance(1))).toBeLessThan(0.05); expect(viewer(new Search(false), () => 1, 0, chance(2))).toBeLessThan(0.03);
  });
  it("starts with what is easy to see", () => { const s = new Search(true), b = new Search(false); expect(s.next).toBeLessThan(0.1); expect(b.next).toBeGreaterThan(0.9); });
});
describe("dxdiag's report", () => {
  const card = (o: Record<string, string>) => `           Card name: Some card\r\n${Object.entries(o).map(([k, v]) => `${k.padStart(21)}: ${v}`).join("\r\n")}\r\n\r\n`;
  const report = (...c: string[]) => `------------------\r\nSystem Information\r\n------------------\r\n      Machine name: X\r\n\r\n---------------\r\nDisplay Devices\r\n---------------\r\n${c.join("")}-------------\r\nSound Devices\r\n-------------\r\n            Description: Speakers\r\n`;
  const A = { "Current Mode": "1920 x 1080 (32 bit) (120Hz)", "Display Color Space": "DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020", "Color Primaries": "Red(0.649412,0.340816), Green(0.310548,0.630860), Blue(0.147463,0.050787), White Point(0.313476,0.329101)", "Display Luminance": "Min Luminance = 0.059900, Max Luminance = 460.000000, MaxFullFrameLuminance = 460.000000", "Monitor Name": "Generic PnP Monitor", "Monitor Model": "ABC 24", "Active Color Mode": "DISPLAYCONFIG_ADVANCED_COLOR_MODE_HDR" };
  const B = { ...A, "Current Mode": "1080 x 1920 (32 bit) (60Hz)", "Display Color Space": "DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709", "Display Luminance": "Min Luminance = 0.500000, Max Luminance = 270.000000, MaxFullFrameLuminance = 270.000000", "Monitor Model": "Upright", "Active Color Mode": "DISPLAYCONFIG_ADVANCED_COLOR_MODE_SDR" };
  it("the display the page is on, among others and cards without one", () => {
    const all = readDxdiag(report(card(B), card(A), card({ "Current Mode": "Unknown", "Color Primaries": "Unknown" })));
    expect(all.map(d => [d.name, d.hdr, d.peak, d.black])).toEqual([["Upright", false, 270, 0.5], ["ABC 24", true, 460, 0.0599]]);
    const d = thisDisplay(all, 1920, 1080)!; expect(d.name).toBe("ABC 24"); expect(d.colors).toEqual([0.649412, 0.340816, 0.310548, 0.63086, 0.147463, 0.050787, 0.313476, 0.329101]);
    expect(usable(d, 160, "srgb")).toEqual({ white: 160, peak: 460, black: 0.0599, gamut: d.colors });
  });
  it("two alike: asked, not guessed; none in HDR, another text, or cut short: nothing made up", () => {
    const two = readDxdiag(report(card(A), card({ ...A, "Monitor Model": "ABC 25" }))); expect(two.length).toBe(2); expect(thisDisplay(two, 1920, 1080)).toBe(null);
    expect(thisDisplay(readDxdiag(report(card(B))), 1080, 1920)).toBe(null); expect(readDxdiag("WEBVTT\n\nhello")).toEqual([]); expect(readDxdiag("")).toEqual([]);
    const t = report(card(A), card(B)); for (let k = 0; k < t.length; k += 7) expect(Array.isArray(readDxdiag(t.slice(0, k)))).toBe(true);
  });
  it("light out of range is brought into it; decimal commas; no colors: those there were", () => {
    const d = readDxdiag(report(card({ ...A, "Display Luminance": "Min Luminance = 0,750000, Max Luminance = 9000,000000", "Color Primaries": "Unknown" })))[0]; expect([d.peak, d.black, d.colors]).toEqual([4000, 0.5, null]); expect(usable(d, 200, "p3-80")?.gamut).toBe("p3-80");
  });
});
