// The HDR calibration guide's test pictures and what its sliders stand for. Nothing of the page or the GPU here (tests/unit/calibrate.test.ts).
//
// A page can only draw multiples of the page's own white: light in cd/m2 is right once the first screen has said how bright that white is.
import { fromPq, mappingMatrix, PRIMARIES, rgb2xyz, type ScreenGamut, SCREEN_BLACKS, SCREEN_PEAKS, screenPrimaries, SCREEN_WHITES, toPq } from "../color/params.ts";

export type Step = "white" | "peak" | "black" | "gamut" | "check";
export const STEPS: readonly Step[] = ["white", "peak", "black", "gamut", "check"];
/** cd/m2, as params.ts HdrScreen. */
export interface Found { white: number; peak: number; black: number; gamut: ScreenGamut }

const first = (l: readonly number[]) => l[0], last = (l: readonly number[]) => l[l.length - 1], within = (v: number, l: readonly number[]) => Math.min(last(l), Math.max(first(l), v));
/** Windows' "SDR content brightness", 0 to 100, and the light of the page's white it makes. */
export const whiteOfWindows = (v: number) => within(Math.round(80 + 4 * v), SCREEN_WHITES);
export const windowsOfWhite = (w: number) => Math.round((w - 80) / 4);
const LOW = toPq(first(SCREEN_PEAKS)), HIGH = toPq(last(SCREEN_PEAKS));
/** Sliders from 0 to 1. The peak goes by what the eye takes for even steps (PQ), and is always above the page's white. */
export const peakAt = (p: number, white: number) => within(Math.max(Math.round(fromPq(LOW + p * (HIGH - LOW)) / 10) * 10, Math.floor(white / 10) * 10 + 10), SCREEN_PEAKS);
export const atPeak = (v: number) => (toPq(v) - LOW) / (HIGH - LOW);
/** Finest close to nothing, where an OLED and a good LCD differ. */
export const blackAt = (p: number) => within((v => Math.round(v * (v < 0.1 ? 1000 : 100)) / (v < 0.1 ? 1000 : 100))(last(SCREEN_BLACKS) * p ** 2.5), SCREEN_BLACKS);
export const atBlack = (v: number) => (v / last(SCREEN_BLACKS)) ** 0.4;

/** A flat part of the picture. c: linear Display P3, in multiples of the page's white. mark: the guide's sign, a frame with a light in it, else all of the rectangle. */
export interface Patch { x: number; y: number; w: number; h: number; c: [number, number, number]; mark: boolean }
const grey = (nits: number, white: number): [number, number, number] => { const v = nits / white; return [v, v, v]; };
/** More than any display can show. */
export const OVER = 10000;

/** A display's own red, green or blue (k: 0 to 2) with the light of Display P3's: only how strong the color is differs. */
export function primaryIn(gamut: ScreenGamut, k: number): [number, number, number] {
  const m = mappingMatrix(screenPrimaries(gamut), PRIMARIES["display-p3"]), y = rgb2xyz(PRIMARIES["display-p3"])[1], c = [0, 1, 2].map(r => m[r][k]), l = c.reduce((s, v, i) => s + v * y[i], 0);
  return c.map(v => v * y[k] / l) as [number, number, number];
}

/** The picture of a step on a canvas of W x H pixels; its lower part is left to the text. */
export function picture(step: Step, f: Found, W: number, H: number): Patch[] {
  const cx = W / 2, cy = H * 0.33, box = (w: number, h: number, c: Patch["c"], mark: boolean, x = cx, y = cy): Patch => ({ x: x - w / 2, y: y - h / 2, w, h, c, mark });
  const wide = (share: number) => Math.min(share * W, 0.44 * H * 16 / 9);
  if (step === "white") { const w = wide(0.3); return [box(w, w * 9 / 16, [1, 1, 1], true)]; }
  if (step === "peak") { // a tenth of the screen: what a display's peak is given for, and what highlights take
    const h = Math.min(Math.sqrt(0.1 * W * H * 9 / 16), 0.5 * W), w = h * 16 / 9;
    return [box(w, h, grey(OVER, f.white), false), box(w * 0.62, h * 0.62, grey(f.peak, f.white), true)];
  }
  if (step === "black") { const w = wide(0.45); return [box(w, w * 9 / 16, grey(f.black, f.white), true)]; } // on nothing at all
  if (step === "gamut") { // red and green: sRGB's blue is P3's
    const w = Math.min(0.36 * W, 0.44 * H), h = w * 0.8, gap = w * 0.12;
    return [0, 1].flatMap(k => { const x = cx + (k - 0.5) * (w + gap), full = [0, 0, 0].map((_, i) => i === k ? 1 : 0) as Patch["c"]; return [box(w, h, full, false, x), box(w * 0.7, w * 0.7 * 9 / 16, primaryIn(f.gamut, k), true, x)]; });
  }
  // light from the page's white up to the peak, and the first steps out of black
  const n = 8, w = Math.min(0.09 * W, 0.14 * H), row = (y: number, light: (k: number) => number) => Array.from({ length: n }, (_, k) => box(w, w * 1.3, grey(light(k), f.white), false, cx + (k - (n - 1) / 2) * w, y));
  const a = toPq(f.white), b = toPq(f.peak), d = toPq(f.black), up = Math.max(toPq(1), d + 0.12);
  return [...row(cy - w * 0.85, k => fromPq(a + (b - a) * k / (n - 1))), ...row(cy + w * 0.85, k => fromPq(d + (up - d) * (k + 1) / n))];
}
