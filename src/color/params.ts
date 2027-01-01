// CPU side of mpv's (libplacebo's) color mapping: metadata in, shader parameters out.
// A port of pl_shader_color_map_ex and update_peak_buf at libplacebo 01097db3, default options.
// docs/mpv-hdr-tone-mapping.md explains the steps; tests/unit/params.test.ts compares with mpv recordings.

export type Vec8 = [number, number, number, number, number, number, number, number]; // r g b white, x y each
export type Mat3 = number[][];
export type Transfer = "bt.1886" | "srgb" | "pq" | "hlg" | "linear" | "gamma1.8" | "gamma2.0" | "gamma2.2" | "gamma2.4" | "gamma2.6" | "gamma2.8";
export type PrimName = "bt.709" | "bt.2020" | "display-p3" | "bt.601-525" | "bt.601-625";

export const PRIMARIES: Record<PrimName, Vec8> = {
  "bt.709": [0.64, 0.33, 0.3, 0.6, 0.15, 0.06, 0.3127, 0.329],
  "bt.2020": [0.708, 0.292, 0.17, 0.797, 0.131, 0.046, 0.3127, 0.329],
  "display-p3": [0.68, 0.32, 0.265, 0.69, 0.15, 0.06, 0.3127, 0.329],
  "bt.601-525": [0.63, 0.34, 0.31, 0.595, 0.155, 0.07, 0.3127, 0.329],
  "bt.601-625": [0.64, 0.33, 0.29, 0.6, 0.15, 0.06, 0.3127, 0.329],
};

export interface ColorSpace {
  primaries: PrimName;
  transfer: Transfer;
  minLuma: number; maxLuma: number; maxCll: number; maxFall: number; // nits, 0 = unknown
  hdrPrim: Vec8 | null;
  sceneMax: [number, number, number]; sceneAvg: number; // HDR10+, nits
  maxPqY: number; avgPqY: number; // Dolby Vision level 1 or measured, PQ
  white?: number; // a linear output: the light of its value 1, nits (HdrScreen)
}
export const colorSpace = (primaries: PrimName, transfer: Transfer, extra: Partial<ColorSpace> = {}): ColorSpace =>
  ({ primaries, transfer, minLuma: 0, maxLuma: 0, maxCll: 0, maxFall: 0, hdrPrim: null, sceneMax: [0, 0, 0], sceneAvg: 0, maxPqY: 0, avgPqY: 0, ...extra });

const SDR_WHITE = 203, HDR_BLACK = 1e-6, SDR_CONTRAST = 1000, HLG_PEAK = 1000;
const M1 = 2610 / 16384, M2 = 2523 / 4096 * 128, C1 = 3424 / 4096, C2 = 2413 / 4096 * 32, C3 = 2392 / 4096 * 32;
/** nits to PQ. Like pl_hdr_rescale, zero maps to zero. */
/** Dolby Vision's LMS to BT.2020 RGB, applied after the RPU's RGB to LMS matrix (libplacebo dovi_lms2rgb). */
export const LMS2RGB_DV: Mat3 = [[3.064396767855625, -2.165961226711146, 0.1015574148869036], [-0.65613130540261551, 1.7855694129834121, -0.12943951030147041], [0.017360633500538487, -0.047244531564539943, 1.0298894699757705]];
export const toPq = (nits: number) => { if (nits <= 0) return 0; const x = (nits / 10000) ** M1; return ((C1 + C2 * x) / (1 + C3 * x)) ** M2; };
export const fromPq = (pq: number) => { if (pq <= 0) return 0; const x = pq ** (1 / M2); return 10000 * (Math.max(x - C1, 0) / (C2 - C3 * x)) ** (1 / M1); };
const clamp = (x: number, a: number, b: number) => Math.min(Math.max(x, a), b);
const smoothstep = (a: number, b: number, x: number) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

// --- matrices ---
export const mul = (a: Mat3, b: Mat3): Mat3 => a.map(r => b[0].map((_, j) => r.reduce((s, v, k) => s + v * b[k][j], 0)));
export function inv(m: Mat3): Mat3 {
  const a = m.map((r, i) => [...r, ...[0, 1, 2].map(j => +(i === j))]);
  for (let i = 0; i < 3; i++) {
    let p = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
    [a[i], a[p]] = [a[p], a[i]];
    const v = a[i][i];
    a[i] = a[i].map(x => x / v);
    for (let r = 0; r < 3; r++) if (r !== i) { const q = a[r][i]; a[r] = a[r].map((x, j) => x - q * a[i][j]); }
  }
  return a.map(r => r.slice(3));
}
const XYZ = (x: number, y: number) => [x / y, 1, (1 - x - y) / y];
export function rgb2xyz(p: Vec8): Mat3 {
  const cols = [XYZ(p[0], p[1]), XYZ(p[2], p[3]), XYZ(p[4], p[5])], m = [0, 1, 2].map(r => cols.map(c => c[r])), w = XYZ(p[6], p[7]);
  const k = inv(m).map(r => r.reduce((s, v, j) => s + v * w[j], 0));
  return m.map(r => r.map((v, j) => v * k[j]));
}
const CAT16: Mat3 = [[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]];
function adapt(src: [number, number], dst: [number, number], m: Mat3): Mat3 {
  if (Math.abs(src[0] - dst[0]) < 1e-6 && Math.abs(src[1] - dst[1]) < 1e-6) return m;
  const s = XYZ(...src), d = XYZ(...dst);
  const t = CAT16.map(r => r.reduce((a, v, j) => a + v * d[j], 0) / r.reduce((a, v, j) => a + v * s[j], 0));
  return mul(mul(m, inv(CAT16)), mul(t.map((v, i) => [0, 1, 2].map(j => i === j ? v : 0)), CAT16));
}
const white = (p: Vec8): [number, number] => [p[6], p[7]];
/** Relative colorimetric RGB to RGB. */
export function mappingMatrix(src: Vec8, dst: Vec8): Mat3 { return mul(adapt(white(src), white(dst), inv(rgb2xyz(dst))), rgb2xyz(src)); }
export function rgb2lms(p: Vec8): Mat3 {
  const c = 0.04, x = mul([[1 - 2 * c, c, c], [c, 1 - 2 * c, c], [c, c, 1 - 2 * c]], [[0.40024, 0.7076, -0.08081], [-0.2263, 1.16532, 0.0457], [0, 0, 0.91822]]);
  return mul(adapt(white(p), [0.3127, 0.329], x), rgb2xyz(p));
}
export const LMS2IPT: Mat3 = [[0.4, 0.4, 0.2], [4.455, -4.851, 0.396], [0.8056, 0.3572, -1.1628]];
export const IPT2LMS: Mat3 = [[1, 0.097568930514613919, 0.2052264331645916], [1, -0.11387648547314712, 0.13321715836999806], [1, 0.032615109917066409, -0.67688718306917931]];
const primEq = (a: Vec8, b: Vec8) => a.every((v, i) => Math.abs(v - b[i]) < 1e-3);
/** What mpv takes untagged video for (csputils.c: mp_csp_guess_colorspace, mp_csp_guess_primaries): a wide 1280x536 is HD too. */
export const guessSystem = (width: number, height: number): "bt.709" | "bt.601" => width >= 1280 || height > 576 ? "bt.709" : "bt.601";
export const guessPrimaries = (system: string, width: number, height: number): PrimName =>
  system === "bt.2020-ncl" ? "bt.2020" : system === "bt.709" || width >= 1280 ? "bt.709" : height === 576 ? "bt.601-625" : height === 480 || height === 486 ? "bt.601-525" : "bt.709";
/** pl_primaries_valid: the white point strictly inside the triangle, else the matrices are NaN (primaries all alike or on one line). */
export const primValid = (p: Vec8 | null): p is Vec8 => {
  if (!p || p.some(v => !Number.isFinite(v)) || Math.min(p[1], p[3], p[5], p[7]) <= 1e-4) return false;
  const s = (a: number, b: number) => (p[6] - p[b]) * (p[a + 1] - p[b + 1]) - (p[a] - p[b]) * (p[7] - p[b + 1]), d = [s(0, 2), s(2, 4), s(4, 0)];
  return d.every(v => v > 1e-6) || d.every(v => v < -1e-6);
};
function inTriangle(p: [number, number], t: Vec8) {
  const s = (ax: number, ay: number, bx: number, by: number) => (p[0] - bx) * (ay - by) - (ax - bx) * (p[1] - by), e = 1e-6;
  const d = [s(t[0], t[1], t[2], t[3]), s(t[2], t[3], t[4], t[5]), s(t[4], t[5], t[0], t[1])];
  return !(d.some(v => v < -e) && d.some(v => v > e));
}
const superset = (a: Vec8, b: Vec8) => [0, 2, 4].every(i => inTriangle([b[i], b[i + 1]], a));

// --- luminance ranges ---
const isHdr = (c: ColorSpace) => c.transfer === "pq" || c.transfer === "hlg";
/**
 * pl_color_space_is_hdr: an HDR curve, or any space brighter than SDR white (a 300 cd/m2 BT.1886 target is HDR to infer_map).
 * The margin: infer() takes the peak through PQ and back (203 comes back as 203.000000000002); libplacebo stays in nits.
 */
const isHdrSpace = (c: ColorSpace) => c.maxLuma > SDR_WHITE + 1e-6 || isHdr(c);
const signalBlack = (pq: number) => pq <= toPq(HDR_BLACK) ? 0 : pq;
/** pl_color_space_nominal_luma_ex, in PQ. */
export function nominalLuma(c: ColorSpace, dynamic: boolean) {
  let min = toPq(c.minLuma), max = toPq(c.maxLuma), avg = 0;
  if (!max && c.maxCll) max = toPq(c.maxCll);
  if (dynamic) {
    const top = Math.max(...c.sceneMax);
    if (c.sceneAvg && top) {
      const y = rgb2xyz(c.hdrPrim ?? PRIMARIES[c.primaries])[1], l = y[0] * c.sceneMax[0] + y[1] * c.sceneMax[1] + y[2] * c.sceneMax[2];
      max = toPq(l);
      avg = toPq((l / top) * c.sceneAvg);
    }
    if (c.maxPqY && c.avgPqY) { max = c.maxPqY; avg = c.avgPqY; }
  }
  const lo = toPq(HDR_BLACK), hi = 1;
  max = max ? clamp(max, lo, hi) : 0;
  min = min ? clamp(min, lo, hi) : 0;
  if ((max && min >= max) || min >= hi) min = max = 0;
  if (!max) max = c.transfer === "hlg" ? toPq(HLG_PEAK) : c.transfer === "pq" ? 1 : toPq(SDR_WHITE);
  if (!min) min = isHdr(c) ? lo : toPq(fromPq(max) / SDR_CONTRAST);
  if (avg) avg = clamp(avg, min, max);
  return { min, max, avg };
}
function infer(c: ColorSpace): ColorSpace {
  const n = nominalLuma(c, false);
  return { ...c, maxLuma: fromPq(n.max), minLuma: c.minLuma || fromPq(n.min), hdrPrim: primValid(c.hdrPrim) ? c.hdrPrim : PRIMARIES[c.primaries] };
}
/** pl_color_space_infer_map */
export function inferMap(src0: ColorSpace, dst0: ColorSpace): [ColorSpace, ColorSpace] {
  const noMin = !src0.minLuma, noDstMin = !dst0.minLuma, noMax = !src0.maxLuma;
  const src = { ...src0 }, dst = infer(dst0);
  Object.assign(src, infer(src0));
  if (noMin && src.transfer !== "pq") src.minLuma = dst.minLuma;
  const s = !isHdrSpace(src), d = !isHdrSpace(dst);
  if (noDstMin && s && d) dst.minLuma = src.minLuma;
  if (noMax && s && d) src.maxLuma = dst.maxLuma;
  if (!noMax && s && d) dst.maxLuma = src.maxLuma;
  if (src.transfer === "hlg" && isHdrSpace(dst)) src.maxLuma = dst.maxLuma; // the HLG system gamma follows the output's peak
  return [src, dst];
}

// --- peak detection state ---
export interface PeakMeasurement { workgroups: number; active: number; avgPq: number; maxPq: number; sceneAvgPq: number; sceneMaxPq: number; maxYPq: number }
export type PeakValues = Pick<PeakMeasurement, "avgPq" | "maxPq" | "sceneAvgPq" | "sceneMaxPq" | "maxYPq">;
const KEYS = ["avgPq", "maxPq", "sceneAvgPq", "sceneMaxPq", "maxYPq"] as const;

/** Temporal smoothing with scene change bypass (update_peak_buf). */
export class PeakState {
  value: PeakValues | null = null;
  reset() { this.value = null; }
  update(m: PeakMeasurement) {
    const x: PeakValues = { avgPq: m.avgPq, maxPq: m.maxPq, sceneAvgPq: m.sceneAvgPq, sceneMaxPq: m.sceneMaxPq, maxYPq: m.maxYPq };
    if (!this.value) this.value = { ...x };
    const s = this.value;
    for (const k of KEYS) if (Math.abs(x[k] - s[k]) < 1 / 16383) x[k] = s[k];
    const coeff = 1 - Math.exp(-1 / 20);
    for (const k of KEYS) s[k] += coeff * (x[k] - s[k]);
    const t = smoothstep(0.01, 0.03, (m.active / m.workgroups) * Math.abs(x.avgPq - s.avgPq));
    for (const k of KEYS) s[k] = mix(s[k], x[k], t);
    return s;
  }
}

// --- the color map ---
export interface ToneParams { inputMin: number; inputMax: number; inputAvg: number; outputMin: number; outputMax: number }
export interface GamutParams { input: Vec8; output: Vec8; minLuma: number; maxLuma: number }
export interface ColorMap {
  src: ColorSpace; dst: ColorSpace;
  identity: boolean;
  needTone: boolean; needGamut: boolean; useSpaceMat: boolean;
  tone: ToneParams; gamut: GamutParams;
  exposure: number; flare: number; kneeIn: number; kneeGain: number; masteringClip: number; masteringPeak: number;
  spaceMat: Mat3; rgb2lms: Mat3; lms2rgbSrc: Mat3; lms2rgbDst: Mat3; toneSpace: Vec8;
}
export interface Lut {
  toneAt(x: number, t: ToneParams): number;
  clipGamut(target: Vec8, source: Vec8): Vec8;
}

export function masteringSpace(c: ColorSpace): Mat3 | null {
  const cont = PRIMARIES[c.primaries], mast = c.hdrPrim;
  if (!primValid(mast) || primEq(mast, cont)) return null;
  if (mappingMatrix(mast, cont).some(r => r.some(v => v < -0.01))) return null;
  return mappingMatrix(cont, mast);
}

export function computeColorMap(source: ColorSpace, target: ColorSpace, peak: PeakValues | null, lut: Lut): ColorMap {
  const merged: ColorSpace = { ...source, sceneMax: [...source.sceneMax] };
  if (peak) {
    merged.maxPqY ||= Math.min(peak.maxYPq, peak.maxPq);
    merged.avgPqY ||= peak.avgPq;
    merged.sceneAvg ||= fromPq(peak.sceneAvgPq);
    merged.sceneMax = merged.sceneMax.map(v => v || fromPq(peak.sceneMaxPq)) as [number, number, number];
  }
  const [src, dst] = inferMap(merged, target);
  const i = nominalLuma(src, true), o = nominalLuma(dst, false);
  const tone: ToneParams = { inputMin: i.min, inputMax: i.max, inputAvg: i.avg, outputMin: o.min, outputMax: o.max };
  tone.inputMax = Math.max(tone.inputMax, Math.min(tone.outputMax, toPq(100))); // pl_tone_map_params_infer
  if (Math.abs(tone.inputMax - tone.outputMax) < 1e-6) tone.outputMax = tone.inputMax;
  if (Math.abs(tone.inputMin - tone.outputMin) < 1e-6) tone.outputMin = tone.inputMin;
  tone.inputMin = signalBlack(tone.inputMin);
  tone.outputMin = signalBlack(tone.outputMin);
  tone.inputMax = Math.max(tone.inputMax, tone.outputMax);
  const sceneMax = Math.max(...src.sceneMax);
  if (sceneMax > 0) tone.inputMax = Math.max(tone.inputMax, toPq(sceneMax));

  const outMinPhys = tone.outputMin;
  let exposure = 1;
  let sceneAvg = src.sceneAvg;
  if (!(sceneAvg > 0) && src.avgPqY > 0) sceneAvg = fromPq(src.avgPqY);
  if (sceneAvg > 0 && tone.inputMax > tone.outputMax + 1e-4) {
    const p = tone.outputMax, s = tone.inputMax, v = toPq(sceneAvg) - 0.09;
    const t = clamp(0.5 * (p + v) + Math.hypot(0.5 * (p - v), 0.04), p, s);
    if (t > p + 1e-4 && t < s - 1e-4) {
      exposure = fromPq(p) / fromPq(t);
      tone.outputMax = t;
      tone.outputMin = toPq(fromPq(outMinPhys) / exposure);
    }
  }

  const spaceMat = masteringSpace(src), toneSpace = spaceMat ? src.hdrPrim! : PRIMARIES[src.primaries];
  const g = nominalLuma(dst, false);
  // an HDR display's colors are first cut to BT.2020, what mpv sends it: P3's red is a hair outside, so a P3 film is mapped on a P3
  // display too, which keeps what such a film has beyond P3 from coming through as it is
  const shows = dst.transfer === "linear" ? lut.clipGamut(dst.hdrPrim!, PRIMARIES["bt.2020"]) : dst.hdrPrim!;
  const gamut: GamutParams = { input: toneSpace, output: lut.clipGamut(shows, toneSpace), minLuma: signalBlack(g.min), maxLuma: g.max };
  const needGamut = !superset(gamut.output, gamut.input) || !primEq(gamut.output, gamut.input);
  const noTone = Math.abs(fromPq(tone.inputMin) - fromPq(tone.outputMin)) < 1e-4 - 1e-9 /* 0.0001, many films' black, is not below it in mpv's floats */ && fromPq(tone.inputMax) < fromPq(tone.outputMax) + 1e-2 && fromPq(tone.outputMax) < fromPq(tone.inputMax) + 1e-2;
  const needTone = !noTone || exposure !== 1;

  let clip = 0;
  if (source.maxLuma > 0 && source.maxLuma < 9999 && peak && peak.maxYPq > 0) clip = 1 - smoothstep(1.1, 1.4, fromPq(peak.maxYPq) / source.maxLuma);

  const flare = fromPq(tone.outputMin) / 10000;
  const at = (k: number) => mix(tone.inputMin, tone.inputMax, k);
  const knee = clamp(tone.inputAvg || at(0.4), at(0.1), at(0.8));
  const kneeIn = fromPq(knee) / 10000, kneeOut = needTone ? fromPq(lut.toneAt(knee, tone)) / 10000 : kneeIn;
  // nothing to map (a dim film on a bright HDR display): straight from the file's primaries, not through the mastering display's
  const lms = rgb2lms(needTone || needGamut ? toneSpace : PRIMARIES[src.primaries]);
  const same = src.primaries === dst.primaries && src.transfer === dst.transfer && !needTone && !needGamut
    && Math.abs(src.minLuma - dst.minLuma) < 1e-6 && Math.abs(src.maxLuma - dst.maxLuma) < 1e-3;
  return {
    src, dst, identity: same, needTone, needGamut, useSpaceMat: !!spaceMat && (needTone || needGamut), tone, gamut, exposure, flare, kneeIn,
    kneeGain: Math.max(kneeOut - flare, 1e-9) / Math.max(kneeIn, 1e-9), masteringClip: clip > 1e-3 ? clip : 0, masteringPeak: source.maxLuma / SDR_WHITE,
    spaceMat: spaceMat ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]], rgb2lms: lms, lms2rgbSrc: inv(lms), lms2rgbDst: inv(rgb2lms(PRIMARIES[dst.primaries])), toneSpace,
  };
}

/**
 * Output targets for HDR video on an SDR display: a white level (cd/m2) and the output's gamma (SDR video keeps the reference
 * target, shown as it is). Presets: reference, 203 cd/m2 white (BT.2408's diffuse white) and BT.1886, libplacebo's target
 * when it knows nothing about the display; mpv, what stock mpv uses on Windows with HDR off, the system's SDR white level
 * (80 cd/m2) and the swapchain's sRGB as gamma 2.2; brighter, between the two. Custom: any white of HDR_WHITES' range with
 * any of HDR_GAMMAS (mpv's --target-peak and --target-trc). Black at 1000:1 in all, as libplacebo infers it.
 */
/**
 * The output gammas (mpv's names), from darker to brighter mid-tones on a usual display: a higher gamma is encoded lighter.
 * BT.1886 at 1000:1 sits between 2.2 and 2.4 at 18% and 50% grey, darker than both near black.
 */
export const HDR_GAMMAS = ["gamma1.8", "gamma2.0", "gamma2.2", "bt.1886", "gamma2.4", "gamma2.6"] as const;
export type HdrGamma = typeof HDR_GAMMAS[number];
/** White levels of a custom target (cd/m2): a lower white is a brighter picture. */
export const HDR_WHITES = [40, 50, 60, 70, 80, 90, 100, 120, 140, 160, 180, 203, 250, 300, 400] as const;
export interface HdrSpec { white: number; transfer: HdrGamma }
export type HdrPreset = "reference" | "brighter" | "mpv";
export type HdrOutput = HdrPreset | "custom";
export const HDR_OUTPUTS: Record<HdrPreset, HdrSpec> = {
  reference: { white: 203, transfer: "bt.1886" }, brighter: { white: 100, transfer: "gamma2.2" }, mpv: { white: 80, transfer: "gamma2.2" },
};
export const isHdrOutput = (v: unknown): v is HdrOutput => v === "custom" || typeof v === "string" && Object.hasOwn(HDR_OUTPUTS, v);
export const isHdrSpec = (v: unknown): v is HdrSpec => {
  const o = v as HdrSpec | null;
  return !!o && typeof o === "object" && (HDR_GAMMAS as readonly string[]).includes(o.transfer) && typeof o.white === "number" && o.white >= HDR_WHITES[0] && o.white <= HDR_WHITES[HDR_WHITES.length - 1];
};
/** A target's pure power law (gamma1.8 to gamma2.8), else 0 (BT.1886 and the rest). */
export const outGamma = (t: Transfer) => t.startsWith("gamma") ? Number(t.slice(5)) : 0;
/**
 * HDR video on an HDR display: its peak and the light of the page's white, which the canvas's values are multiples of (on
 * Windows the "SDR content brightness", 80 to 480 cd/m2), in cd/m2. A page can read neither, so the user sets them. White at 203
 * shows the video's diffuse white (BT.2408) as bright as the page's, whatever that is. black: the darkest the display shows, 0 if
 * not given; the shadows are lifted to it, as mpv does with what Windows says of the display (0.06 on an IPS one, round 61).
 * gamut: the colors it can show, which HDR video is mapped to as mpv maps it to what Windows says of the display. Presets by how
 * much of DCI-P3 a display covers, as data sheets give it (none given: all of it), or its own primaries, x y each (dxdiag prints them).
 */
export interface HdrScreen { white: number; peak: number; black?: number; gamut?: ScreenGamut }
export const SCREEN_GAMUTS = ["srgb", "p3-80", "p3-90", "p3"] as const;
export type ScreenGamut = typeof SCREEN_GAMUTS[number] | Vec8;
/** Where a preset's primaries lie between sRGB's (74% of P3's triangle) and P3's. All hold sRGB, so ASS and text subtitles need no mapping. */
const P3_SHARE = { srgb: 0, "p3-80": 0.2466, "p3-90": 0.629, p3: 1 };
const isScreenGamut = (v: unknown): v is ScreenGamut => (SCREEN_GAMUTS as readonly unknown[]).includes(v) || Array.isArray(v) && v.length === 8 && primValid(v as Vec8);
export const screenPrimaries = (g: ScreenGamut = "p3"): Vec8 =>
  typeof g === "string" ? PRIMARIES["bt.709"].map((v, i) => v * (1 - P3_SHARE[g]) + PRIMARIES["display-p3"][i] * P3_SHARE[g]) as Vec8 : g; // exactly P3 at 1
/** How many colors, against Display P3's: the area of the triangle. To put a display's own between the presets. */
export const gamutSize = (g: ScreenGamut) => { const a = (p: Vec8) => Math.abs((p[2] - p[0]) * (p[5] - p[1]) - (p[4] - p[0]) * (p[3] - p[1])); return a(screenPrimaries(g)) / a(PRIMARIES["display-p3"]); };
/**
 * A display's primaries from text: the line Windows' dxdiag saves ("Color Primaries: Red(0.649414,0.340820), Green(...), Blue(...),
 * White Point(...)", also with more around it, but not the lines of several displays), or just the numbers in that order; six leave white
 * at sRGB's. Null if they are none.
 */
export function parsePrimaries(text: string): Vec8 | null {
  if ((text.match(/Red\s*\(\s*\d/gi) ?? []).length > 1) return null; // the first is not always the right one
  let t = /Red\s*\(.*?White[^(]*\([^)]*\)/is.exec(text)?.[0] ?? text;
  if (/[^\d.,;:=()\sxy]/i.test(t.replace(/red|green|blue|white|point|color|primaries/gi, ""))) return null; // anything else in it: a slip, not to be guessed at
  if (!t.includes(".")) t = t.replace(/(\d),(\d)/g, "$1.$2"); // decimal commas
  const n = (t.match(/\d*\.\d+/g) ?? []).map(Number), p = (n.length === 6 ? [...n, 0.3127, 0.329] : n) as Vec8, P3 = PRIMARIES["display-p3"];
  if (p.length !== 8 || !primValid(p) || p.some(v => v >= 1)) return null;
  const near = [0, 2, 4].every(i => [0, 2, 4].every(k => k === i || Math.hypot(p[i] - P3[i], p[i + 1] - P3[i + 1]) < Math.hypot(p[i] - P3[k], p[i + 1] - P3[k + 1]))); // red is red, green green, blue blue
  return near ? p : null;
}
export type HdrOut = HdrSpec | HdrScreen;
export const isScreen = (o: HdrOut): o is HdrScreen => "peak" in o;
export const SCREEN_WHITES = [80, 100, 120, 140, 160, 180, 203, 220, 240, 260, 280, 300, 320, 340, 360, 400, 440, 480] as const;
export const SCREEN_PEAKS = [250, 300, 350, 400, 450, 500, 550, 600, 650, 700, 800, 900, 1000, 1200, 1400, 1600, 1800, 2000, 2500, 3000, 4000] as const;
export const SCREEN_BLACKS = [0, 0.005, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.1, 0.15, 0.2, 0.3, 0.5] as const;
export const isHdrScreen = (v: unknown): v is HdrScreen => {
  const o = v as HdrScreen | null, within = (x: unknown, l: readonly number[]) => typeof x === "number" && x >= l[0] && x <= l[l.length - 1];
  return !!o && typeof o === "object" && within(o.white, SCREEN_WHITES) && within(o.peak, SCREEN_PEAKS) && o.peak > o.white && (o.black === undefined || within(o.black, SCREEN_BLACKS)) && (o.gamut === undefined || isScreenGamut(o.gamut));
};
export const outName = (o: HdrOut) => isScreen(o) ? `screen ${o.white}/${o.peak}${o.black ? "/" + o.black : ""}${o.gamut && o.gamut !== "p3" ? " " + o.gamut : ""}` : `${o.white}/${o.transfer}`;
export const hdrTarget = (o: HdrPreset | HdrOut): ColorSpace => {
  // the canvas is in Display P3, the colors stay within the display's
  if (typeof o !== "string" && isScreen(o)) return colorSpace("display-p3", "linear", { minLuma: o.black || HDR_BLACK, maxLuma: o.peak, white: o.white, hdrPrim: screenPrimaries(o.gamut) });
  const { white, transfer } = typeof o === "string" ? HDR_OUTPUTS[o] : o;
  return colorSpace("bt.709", transfer, { minLuma: white / SDR_CONTRAST, maxLuma: white });
};

/** Coefficients of the transfer functions, in units of 203 cd/m2 (pl_shader_linearize and its inverse). */
export function transferParams(c: ColorSpace) {
  const n = nominalLuma(c, false), max = fromPq(n.max) / SDR_WHITE, min = signalBlack(n.min) ? fromPq(n.min) / SDR_WHITE : 0;
  if (c.transfer === "bt.1886") {
    const lb = min ** (1 / 2.4), lw = max ** (1 / 2.4);
    return { a: (lw - lb) ** 2.4, b: lb / (lw - lb), min, max };
  }
  if (c.transfer === "hlg") {
    const y = 1.2 * 1.111 ** Math.log2(max * SDR_WHITE / HLG_PEAK);
    return { a: y, b: Math.sqrt(3 * (min / max) ** (1 / y)), min, max };
  }
  if (c.transfer === "linear" && c.white) return { a: c.white / SDR_WHITE, b: 0, min, max };
  return { a: max - min, b: min, min, max };
}
