// The HDR calibration guide's test pictures and what its sliders stand for. Nothing of the page or the GPU here (tests/unit/calibrate.test.ts).
//
// A page can only draw multiples of the page's own white: light in cd/m2 is right once the first screen has said how bright that white is.
import { fromPq, mappingMatrix, PRIMARIES, type ScreenGamut, SCREEN_BLACKS, SCREEN_PEAKS, screenPrimaries, SCREEN_WHITES, toPq, type Vec8 } from "../color/params.ts";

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
/**
 * The mark is so much darker than what it lies on. Against light no display has (round 78: 10000 cd/m2) it was seen until the display had
 * given its very last, 600 for one whose range ends at 460; what counts is how far up two lights close to each other can still be told apart.
 */
export const APART = 1.04;

const P3 = PRIMARIES["display-p3"], WIDE = PRIMARIES["bt.2020"], times = (m: number[][], c: number[]) => m.map(r => r.reduce((s, v, k) => s + v * c[k], 0)) as [number, number, number];
/** Red (0) or green (1) stronger than nearly every display has, a little under the page's white. */
export const strong = (k: number): [number, number, number] => times(mappingMatrix(WIDE, P3), [0, 1, 2].map(i => i === k ? 0.8 : 0));
/**
 * What a display with these primaries makes of that: what lies under 0 in its own red, green and blue it cannot take away. So its own red is
 * all that is left, and brighter than the light asked for; a mark with the light asked for stayed to be seen by that alone (round 78).
 */
export function strongIn(own: Vec8, k: number): [number, number, number] {
  const c = times(mappingMatrix(P3, own), strong(k));
  return times(mappingMatrix(own, P3), c.map(v => Math.max(0, v)));
}
const SRGB = screenPrimaries("srgb"), DCI = screenPrimaries("p3");
/** Primaries on the way from sRGB's (0) to P3's (1). */
export const between = (s: number): Vec8 => SRGB.map((v, i) => v + (DCI[i] - v) * s) as Vec8;
/** The preset nearest to that; where the eye sees the mark all the way, none: a display beyond P3, or one that bends colors into its own. */
const SHARES = [["srgb", 0], ["p3-80", 0.2466], ["p3-90", 0.629], ["p3", 1]] as const;
export const presetAt = (s: number): ScreenGamut | null => s > 0.97 ? null : SHARES.reduce((a, b) => Math.abs(b[1] - s) < Math.abs(a[1] - s) ? b : a)[0];

/** Where a mark can come: beside, over or under the middle. */
export const PLACES = ["left", "up", "right", "down"] as const;
export type Place = typeof PLACES[number];
/** What is looked for with a mark at one of the places. */
export type Look = "peak" | "black" | "red" | "green";
/** The limit looked for, on a scale from 0 to 1 (eye.ts), in the values of Found. */
export const levelOf = { peak: peakAt, black: blackAt };

const box = (x: number, y: number, w: number, h: number, c: Patch["c"], mark: boolean): Patch => ({ x: x - w / 2, y: y - h / 2, w, h, c, mark });
/** The field the marks come on, and how far from its middle. The lower part of the canvas is left to the text. */
export function field(look: Look, W: number, H: number) {
  const cx = W / 2, cy = H * 0.31;
  // light: a tenth of the screen, what a display's peak is given for and what highlights take. Dark: as large as it goes
  const h = look === "black" ? Math.min(0.52 * H, 0.5 * W) : Math.min(Math.sqrt(0.1 * W * H * 9 / 16), 0.5 * W, 0.5 * H), w = h * 16 / 9;
  return { cx, cy, w, h, dx: w * 0.33, dy: h * 0.31, mw: h * 0.28 * 16 / 9, mh: h * 0.28 };
}
/** One question: a mark at a place, at this level of the scale; place null: the field alone, between two of them. */
export function question(look: Look, level: number, place: Place | null, white: number, W: number, H: number): Patch[] {
  const f = field(look, W, H), k = look === "green" ? 1 : 0, nits = look === "peak" ? peakAt(level, white) : 0;
  const ground = look === "peak" ? grey(nits * APART, white) : look === "black" ? null : strong(k);
  const c = look === "peak" ? grey(nits, white) : look === "black" ? grey(blackAt(level), white) : strongIn(between(level), k);
  const out = ground ? [box(f.cx, f.cy, f.w, f.h, ground, false)] : [];
  if (place) out.push(box(f.cx + (place === "left" ? -f.dx : place === "right" ? f.dx : 0), f.cy + (place === "up" ? -f.dy : place === "down" ? f.dy : 0), f.mw, f.mh, c, true));
  return out;
}
/** The place a point of the canvas belongs to, for a click. */
export function placeAt(look: Look, x: number, y: number, W: number, H: number): Place | null {
  const f = field(look, W, H), dx = (x - f.cx) / f.w, dy = (y - f.cy) / f.h;
  return Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5 || Math.hypot(dx, dy) < 0.08 ? null : Math.abs(dx) > Math.abs(dy) ? dx < 0 ? "left" : "right" : dy < 0 ? "up" : "down";
}
/** The sign alone, for the screens without a question. */
export function sign(W: number, H: number): Patch[] { const w = Math.min(0.26 * W, 0.38 * H * 16 / 9); return [box(W / 2, H * 0.28, w, w * 9 / 16, [1, 1, 1], true)]; }

/**
 * The last look at all of it, four rows: the first steps out of black, far from the brightest; red and green from pale to the display's own;
 * light from the page's white up to the peak. With the right values every step differs from the one beside it, and about as much as the
 * others of its row (ITU-R BT.2124: 14 dark, 11 bright, 10 or more in color): steps smaller than that ran together with the right values too (round 79).
 */
export function rows(f: Found, W: number, H: number): Patch[] {
  const n = 8, w = Math.min(0.095 * W, 0.11 * H), a = toPq(f.white), b = toPq(f.peak), d = toPq(f.black), up = Math.max(toPq(1), d + 0.16), own = screenPrimaries(f.gamut), m = mappingMatrix(own, P3);
  const row = (k: number, c: (t: number) => Patch["c"]) => Array.from({ length: n }, (_, i) => box(W / 2 + (i - (n - 1) / 2) * w, H * 0.09 + k * w * 1.1, w, w, c(i / (n - 1)), false));
  const color = (k: number) => (t: number) => { const pale = 0.6 * (1 - t); return times(m, [0, 1, 2].map(i => 0.8 * (i === k ? 1 : pale ** 1.35))); };
  return [...row(0, t => grey(fromPq(d + (up - d) * (t * (n - 1) + 1) / n), f.white)), ...row(1, color(0)), ...row(2, color(1)), ...row(3, t => grey(fromPq(a + (b - a) * t), f.white))];
}
