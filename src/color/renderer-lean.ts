// WebGPU renderer: frame slots -> RGB -> peak measurement -> scaling -> color map -> canvas.
import {
  chromaDeconv, chromaDeconvStrip, colorMap, copyExt, DECODE_STRUCT, fillArgs, fillDown, fillList, fillUp, jointPixel, jointStep, mergePlanesFused, mergeScaleCols, mergeScaleX,
  MID, peakDetect, rgbSplit, rgbSplitStrip, scalePass, STAGED_COMPACT, tileNear,
} from "./wgsl-lean.ts";
import { originOf, type Placed, shapeOf, type Turn } from "../core/view.ts";
import { importExternal } from "./external.ts";
import { type Deband, debandChroma, putDeband } from "./deband.ts";
import {
  type ColorMap, type ColorSpace, LMS2RGB_DV, type Lut, type Mat3, type PeakMeasurement, PeakState, type PeakValues, PRIMARIES, colorSpace, computeColorMap, fromPq, inferMap, masteringSpace, outGamma, rgb2xyz, toPq, transferParams,
} from "./params.ts";

/** What the decoder knows about a frame's colors. */
export interface FrameColor {
  color: ColorSpace;
  system: "bt.709" | "bt.601" | "bt.2020-ncl" | "dolbyvision" | "rgb";
  full: boolean;
  depth: number;
  chromaX: number; chromaY: number; // chroma sample position in luma pixels, 0 = center (mpv: shift)
  dovi?: Float32Array; // raw hevc_dovi layout
  rgbFrom?: { matrix: string | null; full: boolean; depth?: number }; // a hardware frame the browser converted to RGB: how (matrix null: YCgCo), from what bit depth
  recovery?: number; // tests only: recovery of pixels the browser clipped, 0 none, 1 per pixel, 2 per pixel and joint, 3 (default) also the fill of areas clipped high
}
export interface PlaneData { data: Uint8Array; stride: number }
export interface LutModule extends Lut {
  tone(t: ColorMap["tone"]): Float32Array;
  gamut(g: ColorMap["gamut"]): Float32Array; // 256 x 32 x 48, rgb
}
/** Encoding of a staged texture: raw (rgba16float/rgba8unorm), pq (YCoCg-PQ-10A2 linear->PQ), or native (YCoCg-10A2 in stream transfer). */
export type StagePack = "raw" | "pq" | "native";
export interface Slot {
  planes: GPUTexture[]; interleaved: boolean; rgb?: GPUTexture;
  kind: "rgb" | "planes";
  width: number; height: number; bytes: number;
  color: FrameColor; pts: number; duration: number; peak: PeakMeasurement | null; measured: boolean; serial: number;
  /** The scene state once this frame advanced it: redraws (paused, blended) use it, not the state of frames drawn ahead. */
  scene: PeakValues | null;
  /** The frame staged by measure(): RGB at the output size (linear light when downscaled), for this serial and size. */
  staged?: { tex: GPUTexture; key: string; linear: boolean; pack: StagePack; x: number; y: number; turn?: Turn; zoomed: boolean };
  /** Numbers measured frames, for debanding's grain (color/deband.ts). */
  seed?: number;
}
export type PrepareKind = "planes" | "planes-interleaved" | "rgb" | "rgb-ext" | "rgb-planes" | "rgb-planes-ext";
const U = () => GPUTextureUsage, B = () => GPUBufferUsage;
const KR: Record<string, [number, number]> = { "bt.2020-ncl": [0.2627, 0.0593], "bt.709": [0.2126, 0.0722], "bt.601": [0.299, 0.114] };
const GAMUT = [48, 32, 256] as const, GAMUT_KEEP = 3;
/** Bands a frame is processed in, each through the same scratch textures of a band's height. */
const BANDS = 8;

function putMat(f: Float32Array, at: number, m: Mat3) { // column major, columns padded to vec4
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) f[at + 4 * c + r] = m[r][c];
}
/** Lanczos-3 weights of the 6 chroma samples around a pixel of phase n (0 even, 1 odd) for a chroma shift, and the first
 * sample's offset from the pixel's chroma position: per frame here rather than with 12 sines per pixel on the GPU. */
export function chromaTaps(n: number, shift: number): { base: number; w: number[] } {
  const lz = (x: number) => { if (Math.abs(x) < 1e-6) return 1; if (Math.abs(x) >= 3) return 0; const p = Math.PI * x; return 3 * Math.sin(p) * Math.sin(p / 3) / (p * p); };
  const u = (n - 0.5 - Math.fround(shift)) / 2, b = Math.floor(u), w = [0, 1, 2, 3, 4, 5].map(k => lz(u - (b + k - 2))), s = w.reduce((a, v) => a + v, 0);
  return { base: b - 2, w: w.map(v => v / s) };
}
export function decodeUniform(w: number, h: number, c: FrameColor, emulate: boolean, deband: Deband | null = null): ArrayBuffer {
  const buf = new ArrayBuffer(384), u = new Uint32Array(buf), f = new Float32Array(buf), k = 2 ** (c.depth - 8), m = 2 ** c.depth - 1;
  u.set([w, h, (w + 1) >> 1, (h + 1) >> 1]);
  f[4] = c.chromaX; f[5] = c.chromaY;
  u[6] = (c.system === "dolbyvision" ? 1 : 0) | (emulate ? 2 : 0);
  f[7] = m;
  const [Kr, Kb] = KR[c.system] ?? KR["bt.709"], sy = c.full ? m : 219 * k, sc = c.full ? (m - 128 * k) * 2 : 224 * k;
  const R = 2 * (1 - Kr), Bb = 2 * (1 - Kb), Kg = 1 - Kr - Kb;
  putMat(f, 8, [[1 / sy, 0, R / sc], [1 / sy, (-Kb * Bb) / Kg / sc, (-Kr * R) / Kg / sc], [1 / sy, Bb / sc, 0]]);
  f.set([c.full ? 0 : 16 * k, 128 * k, 128 * k], 20);
  if (c.dovi) {
    const d = c.dovi, mat = (o: number): Mat3 => [0, 1, 2].map(r => [0, 1, 2].map(q => d[o + 3 * r + q]));
    putMat(f, 24, mat(3));
    f.set(d.subarray(0, 3), 36);
    const lin = mat(12);
    putMat(f, 40, LMS2RGB_DV.map(r => [0, 1, 2].map(q => r.reduce((s, v, n) => s + v * lin[n][q], 0))));
  }
  [c.chromaX, c.chromaY].forEach((shift, axis) => { for (let n = 0; n < 2; n++) { const t = chromaTaps(n, shift), o = 52 + 8 * (2 * axis + n); f.set(t.w, o); f[o + 6] = t.base; } });
  putDeband(buf, c.depth, c.full, deband);
  return buf;
}

/**
 * Chrome's conversion of a frame the stream calls YCgCo, full range (Dolby Vision 5 on the hardware path, see io/hevc-sps.ts),
 * undone: 10-bit codes from the 8-bit RGB it gives. Measured against FFmpeg's planes of the same frame (tools/web-lab: dvhw):
 * luma code = 1024.23 * (r + 2g + b)/4, chroma codes = 1025.7 * (-r + 2g - b)/4 + 512.50 and 1025.6 * (r - b)/2 + 512.47.
 */
export const YCGCO_CHROME = { y: 1024.23, u: 1025.7, v: 1025.6, u0: 512.5, v0: 512.47 };
/**
 * Chrome's conversion with a named matrix: the textbook matrix, but its own scales and offsets (10-bit codes; luma code =
 * y * (Kr R + Kg G + Kb B) + y0, chroma codes = c * Cb or Cr + c0). Measured on calibration clips of random codes, every
 * fit within 8-bit rounding (tools/web-lab: dvhw.mjs, affit.py). They depend on the stream's bit depth and, at 10 bits, on
 * the matrix; not on the codec (HEVC and VP9 alike).
 */
export function chromeScale(matrix: string, full: boolean, depth: number): { y: number; y0: number; c: number; c0: number } {
  if (depth <= 8) return full ? { y: 1023, y0: 0, c: 1023, c0: 512 } : { y: 876.25, y0: 64.02, c: 896.25, c0: 512 }; // full range at 8 bits: not measured
  const c0 = matrix === "bt2020-ncl" ? 512.49 : 514.0;
  if (full) return { y: 1024.28, y0: 0.03, c: 1024.27, c0 };
  return matrix === "bt2020-ncl" ? { y: 877.09, y0: 64.08, c: 897.12, c0 } : { y: 879.67, y0: 64.27, c: 899.75, c0 };
}
const WC_KR: Record<string, [number, number]> = { bt709: KR["bt.709"], bt470bg: KR["bt.601"], smpte170m: KR["bt.601"], "bt2020-ncl": KR["bt.2020-ncl"] };
/** One component of Dolby Vision reshaping (WGSL reshape in color/wgsl.ts), signal normalized 0 to 1. */
export function reshapeComponent(d: Float32Array, k: number, s: number[]): number {
  const sig = s.map((x, j) => { const b = 32 + 168 * j, n = d[b]; return n >= 2 ? Math.min(Math.max(x, d[b + 1]), d[b + n]) : x; });
  const b = 32 + 168 * k, n = d[b];
  if (n < 2) return sig[k];
  let seg = 0;
  for (let i = 1; i + 1 < n; i++) if (sig[k] >= d[b + 1 + i]) seg = i;
  const g = b + 12 + 4 * seg, order = d[g + 3];
  let v: number;
  if (order === 0) v = (d[g + 2] * sig[k] + d[g + 1]) * sig[k] + d[g];
  else {
    v = d[g];
    const m = b + 44 + 21 * d[g + 1], q = [sig[0] * sig[1], sig[0] * sig[2], sig[1] * sig[2], sig[0] * sig[1] * sig[2]];
    let a = [...sig], c = [...q];
    for (let j = 0; j < order; j++) {
      const w = m + 7 * j;
      v += a[0] * d[w] + a[1] * d[w + 1] + a[2] * d[w + 2] + c[0] * d[w + 3] + c[1] * d[w + 4] + c[2] * d[w + 5] + c[3] * d[w + 6];
      a = a.map((x, i) => x * sig[i]); c = c.map((x, i) => x * q[i]);
    }
  }
  return Math.min(Math.max(v, 0), 1);
}

/**
 * The chroma codes that Dolby Vision reshaping turns into gray: reshaped chroma equal to the RPU's offset (the matrix to LMS
 * weighs I the same in every row, so I alone is gray). For polynomial chroma reshaping this does not depend on luma; for MMR
 * (not seen in a film yet) it is solved at a dark luma, where clipping happens.
 * Returns codes (0 to 1024) and, per component, whether reshaping depends on it at all (constant reshaping: any code is gray).
 */
export function doviNeutral(d: Float32Array, y = 0.05): { n: [number, number]; w: [number, number] } {
  const n: [number, number] = [0.5, 0.5], w: [number, number] = [1, 1], h = 1e-3;
  for (let it = 0; it < 12; it++) for (const k of [1, 2] as const) {
    const at = (x: number) => reshapeComponent(d, k, k === 1 ? [y, x, n[1]] : [y, n[0], x]) - d[k];
    const x = n[k - 1], f = at(x), df = (at(Math.min(x + h, 1)) - at(Math.max(x - h, 0))) / (Math.min(x + h, 1) - Math.max(x - h, 0));
    if (Math.abs(df) < 1e-4) { w[k - 1] = 0; continue; }
    w[k - 1] = 1; n[k - 1] = Math.min(Math.max(x - f / df, 0), 1);
  }
  return { n: [n[0] * 1024, n[1] * 1024], w };
}
/**
 * Joint refinement steps for a hardware frame's planes: only YCgCo (Dolby Vision 5) has any, the joint passes model nothing else.
 * 4 are 3% better than 2, but lose 1% of frames at 4K.
 */
const jointSteps = (c: FrameColor) => !c.rgbFrom?.matrix && (c.recovery ?? 3) >= 2 ? 2 : 0;
/** How rgbSplit and the joint passes recover pixels Chrome clipped (struct Clip in color/wgsl.ts). */
export function clipUniform(c: FrameColor, k = YCGCO_CHROME): ArrayBuffer {
  const buf = new ArrayBuffer(64), f = new Float32Array(buf), u = new Uint32Array(buf);
  const { n, w } = c.dovi ? doviNeutral(c.dovi) : { n: [512, 512], w: [1, 1] }; // YCbCr: gray is the middle code
  const mode = c.recovery ?? 3, ycgco = !c.rgbFrom?.matrix, d = c.dovi;
  f.set([n[0], n[1], w[0], w[1]], 0);
  u[4] = mode >= 1 ? 1 : 0; u[5] = jointSteps(c);
  u[7] = ycgco && mode >= 3 ? 1 : 0; // chroma of areas clipped high from their surroundings (FILL in color/wgsl.ts)
  // luma floor (the first luma pivot) and gate, in chroma codes: 16 fixed red but cost blue and near-neutral pixels, 32 was best
  // on 10 frames, then on 32. Tuned on the YCgCo path only: a browser that ignored YCgCo clips far more, and both made it worse.
  f[14] = !ycgco ? -1e9 : d && d[32] >= 2 ? d[33] * 1024 : 0;
  f[15] = ycgco ? 32 : 1e9;
  f[6] = !ycgco ? 1e9 : d && d[32] >= 2 ? d[32 + d[32]] * 1024 : 1023; // luma ceiling (the last luma pivot): a highlight clipped in red and blue was pulled to gray above it
  f.set([k.y, k.u, k.v, 0.5, k.u0, k.v0], 8);
  return buf;
}
/** RGB (0 to 1) to 10-bit codes, undoing the browser's conversion. A browser that ignored YCgCo used a matrix it names: then more is clipped. */
export function rgbSplitUniform(w: number, h: number, c: FrameColor, k = YCGCO_CHROME): ArrayBuffer {
  const buf = decodeUniform(w, h, c, false), f = new Float32Array(buf), m = c.rgbFrom?.matrix ?? null, kr = m ? WC_KR[m] : undefined;
  if (kr) {
    const [Kr, Kb] = kr, Kg = 1 - Kr - Kb, full = c.rgbFrom!.full;
    const q = chromeScale(m!, full, c.rgbFrom!.depth ?? 10);
    putMat(f, 8, [[Kr * q.y, Kg * q.y, Kb * q.y], [-Kr / (2 * (1 - Kb)) * q.c, -Kg / (2 * (1 - Kb)) * q.c, 0.5 * q.c], [0.5 * q.c, -Kg / (2 * (1 - Kr)) * q.c, -Kb / (2 * (1 - Kr)) * q.c]]);
    f.set([q.y0, q.c0, q.c0], 20);
  } else {
    putMat(f, 8, [[k.y / 4, k.y / 2, k.y / 4], [-k.u / 4, k.u / 2, -k.u / 4], [k.v / 2, 0, -k.v / 2]]);
    f.set([0, k.u0, k.v0], 20);
  }
  return buf;
}

// --- scaler weights ---
const sinc = (x: number) => x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
const lanczos3 = (x: number) => Math.abs(x) < 3 ? sinc(x) * sinc(x / 3) : 0;
const hermite = (x: number) => { x = Math.abs(x); return x < 1 ? (2 * x - 3) * x * x + 1 : 0; };
/**
 * Polyphase weights for one axis: Lanczos-3 up, Hermite down (mpv's defaults). down: either axis is reduced, which takes Hermite on
 * both and linear light (libplacebo's sample_src_info): Lanczos there undershoots to black beside edges (1440x1080 shown 1600x900).
 */
export function scalerWeights(nIn: number, nOut: number, down = nIn > nOut, from = 0, count = nOut): { taps: number; data: Float32Array } {
  const ratio = nIn / nOut, kernel = down ? hermite : lanczos3, radius = (down ? 1 : 3) * Math.max(ratio, 1);
  const taps = 2 * Math.ceil(radius), data = new Float32Array(count * (taps + 1));
  for (let o = 0; o < count; o++) {
    const c = (from + o + 0.5) * ratio - 0.5, first = Math.floor(c) - taps / 2 + 1, row = o * (taps + 1);
    data[row] = first;
    let sum = 0;
    for (let k = 0; k < taps; k++) sum += data[row + 1 + k] = kernel((first + k - c) / Math.max(ratio, 1));
    for (let k = 0; k < taps; k++) data[row + 1 + k] /= sum;
  }
  return { taps, data };
}

/** 64x64 blue noise by void and cluster (simplified: rank by repeatedly filling the largest void). */
export function blueNoise(n = 64): Float32Array {
  const N = n * n, e = new Float32Array(N), used = new Uint8Array(N), out = new Float32Array(N), R = 7;
  const g = new Float32Array((2 * R + 1) ** 2);
  for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) g[(y + R) * (2 * R + 1) + x + R] = Math.exp(-(x * x + y * y) / (2 * 1.9 * 1.9));
  let seed = 1;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < N; k++) e[k] = rnd() * 1e-3;
  for (let r = 0; r < N; r++) {
    let best = -1, v = Infinity;
    for (let k = 0; k < N; k++) if (!used[k] && e[k] < v) { v = e[k]; best = k; }
    used[best] = 1;
    out[best] = (r + 0.5) / N;
    const bx = best % n, by = (best / n) | 0;
    for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) e[((by + y + n) % n) * n + ((bx + x + n) % n)] += g[(y + R) * (2 * R + 1) + x + R];
  }
  return out;
}

export const SDR_TARGET = colorSpace("bt.709", "bt.1886", { minLuma: 0.203, maxLuma: 203 });

/**
 * Work that needs no GPU, done ahead while the GPU adapter is requested (0.25 to 0.37 s on the test VM, the worker idle
 * meanwhile): the blue noise (30 ms) and the gamut table the first frames will most likely need (about 180 ms, else
 * computed when the first frame arrives, before it can be shown). Only two tables occur in practice for an SDR display:
 * P3 mastering in a BT.2020 container, and BT.2020.
 */
let noiseAhead: Float32Array | null = null;
const gamutAhead = new Map<string, Float32Array>();
export function workAhead(lut: LutModule, guess: ColorSpace | null, target = SDR_TARGET) {
  noiseAhead ??= blueNoise();
  if (!guess) return;
  const m = computeColorMap(guess, target, null, lut), key = JSON.stringify(m.gamut);
  if (m.needGamut && !gamutAhead.has(key)) gamutAhead.set(key, gamutTable(lut, m.gamut));
}
/** The gamut LUT as rgba32float texels. */
function gamutTable(lut: LutModule, g: ColorMap["gamut"]) {
  const [I, C, H] = GAMUT, rgb = lut.gamut(g), n = I * C * H, f = new Float32Array(n * 4);
  // mpv stores this LUT as 16-bit; P and T are centered on 32768/65535
  for (let k = 0; k < n; k++) { f[4 * k] = rgb[3 * k]; f[4 * k + 1] = rgb[3 * k + 1]; f[4 * k + 2] = rgb[3 * k + 2]; f[4 * k + 3] = 1; }
  return f;
}

/** Scratch textures of the whole picture, measured apart while zoomed. */
const WHOLE_PART = "-whole";
export const requestAdapter = () => navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }) ?? Promise.resolve(null);
export interface RendererOptions { adapter?: Promise<GPUAdapter | null>; profile?: boolean; emulate?: boolean; compact?: boolean; debandSeed?: number; onError?: (message: string) => void; onLost?: (reason: string) => void; target?: ColorSpace; hdrTarget?: ColorSpace; canvasFormat?: GPUTextureFormat }

export class Renderer {
  readonly device: GPUDevice;
  readonly peaks = new PeakState();
  readonly compactStaged: boolean;
  readonly stagedFmt: GPUTextureFormat;
  readonly stagedBpp: number;
  lastMap: ColorMap | null = null;
  destroyed = false;
  private chromaFmt: "rg16float" | "rg32float";
  private chromaBias: number;
  private lumaFmt: "r16float" | "r32float";
  private pipes = new Map<string, { layout: GPUBindGroupLayout; pipe: GPUComputePipeline }>();
  private drawPipes = new Map<string, { layout: GPUBindGroupLayout; pipe: GPURenderPipeline }>();
  private scratch = new Map<string, GPUTexture>();
  private rawPool = new Map<string, { planes: GPUTexture[]; rgb?: GPUTexture }[]>();
  private stagedPool: { w: number; h: number; tex: GPUTexture }[] = [];
  private buffers = new Map<string, GPUBuffer>();
  private weights = new Map<string, { taps: number; buf: GPUBuffer }>();
  private filterable: boolean;
  private gamutTex: GPUTexture | null = null;
  private gamutKey = "";
  /** Gamut tables kept on the GPU, most recent last (6.3 MB each): going back to an output used a moment ago needs no new one. */
  private gamutTexs = new Map<string, GPUTexture>();
  private noise: GPUTexture;
  /** GPU time per pass (tests and diagnosis only): timestamp queries around every pass, read back after each submit. */
  private prof: { qs: GPUQuerySet; resolve: GPUBuffer; free: GPUBuffer[]; keys: string[]; acc: Map<string, { n: number; ms: number; max: number }>; ema: Map<string, number> } | null = null;
  private smp: GPUSampler;
  private emulate: boolean;
  /** The output for SDR video, and for HDR video (hdrOutput presets, params.ts). */
  private target: ColorSpace;
  private hdrTarget: ColorSpace;
  /** Debanding (color/deband.ts): as drawn, and as last asked for (setDeband). */
  deband = false;
  private debandAsked = false;
  /** The kinds of frames prepared so far (prepare). */
  private kinds = new Set<string>();
  /** The last measured frame's number, 8 bits as mpv's; debandSeed: the same one for every frame (tests). */
  private frameNo = 0;
  private debandSeed?: number;

  static async create(lut: LutModule, o: RendererOptions = {}) {
    const adapter = await (o.adapter ?? requestAdapter());
    if (!adapter) throw new Error("WebGPU is not available");
    const want = (["float32-filterable", "timestamp-query", "texture-formats-tier1", "texture-formats-tier2"] as GPUFeatureName[]).filter(f => adapter.features.has(f));
    const L = adapter.limits;
    const device = await adapter.requestDevice({ requiredFeatures: want, requiredLimits: { maxTextureDimension2D: Math.min(L.maxTextureDimension2D, 16384), maxBufferSize: L.maxBufferSize, maxStorageBufferBindingSize: L.maxStorageBufferBindingSize } });
    const r = new Renderer(device, lut, o), i = adapter.info as GPUAdapterInfo & { powerPreference?: string };
    r.adapterInfo = { vendor: i.vendor, architecture: i.architecture, description: i.description, powerPreference: i.powerPreference ?? null };
    return r;
  }
  /** Which GPU WebGPU got (Chrome uses one adapter for everything on Windows; powerPreference only with its developer flag). */
  adapterInfo: { vendor: string; architecture: string; description: string; powerPreference: string | null } | null = null;
  private constructor(device: GPUDevice, private lut: LutModule, o: RendererOptions) {
    this.device = device;
    this.emulate = !!o.emulate;
    this.target = o.target ?? SDR_TARGET;
    this.hdrTarget = o.hdrTarget ?? this.target;
    this.debandSeed = o.debandSeed;
    this.filterable = device.features.has("float32-filterable");
    const tier1 = device.features.has("texture-formats-tier1"), tier2 = device.features.has("texture-formats-tier2");
    this.compactStaged = tier1 && !!o.compact;
    this.stagedFmt = this.compactStaged ? STAGED_COMPACT : MID;
    this.stagedBpp = this.compactStaged ? 4 : 8;
    this.chromaFmt = this.compactStaged ? "rg16float" : "rg32float";
    this.chromaBias = this.compactStaged ? 512 : 0;
    this.lumaFmt = tier2 && !!o.compact ? "r16float" : "r32float";
    device.onuncapturederror = e => o.onError?.((e as GPUUncapturedErrorEvent).error.message);
    device.lost.then(i => { if (!this.destroyed) o.onLost?.(i.message || i.reason); });
    this.smp = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.noise = device.createTexture({ size: [64, 64], format: "r32float", usage: U().TEXTURE_BINDING | U().COPY_DST });
    if (o.profile && device.features.has("timestamp-query"))
      this.prof = { qs: device.createQuerySet({ type: "timestamp", count: 128 }), resolve: device.createBuffer({ size: 1024, usage: B().QUERY_RESOLVE | B().COPY_SRC }), free: [], keys: [], acc: new Map(), ema: new Map() };
    device.queue.writeTexture({ texture: this.noise }, (noiseAhead ?? blueNoise()) as Float32Array<ArrayBuffer>, { bytesPerRow: 256 }, [64, 64]);
  }
  destroy() {
    this.destroyed = true;
    for (const list of this.rawPool.values()) for (const r of list) { for (const t of r.planes) t.destroy(); r.rgb?.destroy(); }
    this.rawPool.clear();
    for (const st of this.stagedPool) st.tex.destroy();
    this.stagedPool.length = 0;
    for (const t of this.scratch.values()) t.destroy();
    this.scratch.clear();
    this.device.destroy();
  }

  // --- slots ---
  private texture(w: number, h: number, format: GPUTextureFormat, usage: number) { return this.device.createTexture({ size: [w, h], format, usage }); }
  private rawKey(width: number, height: number, kind: "rgb" | "planes", bytes: number, interleaved: boolean) {
    return `${kind}:${width}x${height}:${bytes}:${interleaved ? 1 : 0}`;
  }
  private allocRaw(width: number, height: number, kind: "rgb" | "planes", bytes: number, interleaved: boolean): { planes: GPUTexture[]; rgb?: GPUTexture } {
    const key = this.rawKey(width, height, kind, bytes, interleaved);
    const list = this.rawPool.get(key);
    if (list?.length) return list.pop()!;
    if (kind === "rgb") return { planes: [], rgb: this.texture(width, height, "rgba8unorm", U().TEXTURE_BINDING | U().COPY_DST | U().RENDER_ATTACHMENT) };
    const f: GPUTextureFormat = bytes === 2 ? "r16uint" : "r8uint", cw = (width + 1) >> 1, ch = (height + 1) >> 1, usage = U().TEXTURE_BINDING | U().COPY_DST;
    const planes = interleaved
      ? [this.texture(width, height, f, usage), this.texture(cw, ch, bytes === 2 ? "rg16uint" : "rg8uint", usage)]
      : [this.texture(width, height, f, usage), this.texture(cw, ch, f, usage), this.texture(cw, ch, f, usage)];
    return { planes };
  }
  hasRaw(s: Slot) { return s.kind === "rgb" ? !!s.rgb : s.planes.length > 0; }
  rawBytes(s: Slot) { return s.kind === "rgb" ? (s.rgb ? s.width * s.height * 4 : 0) : Math.round(s.width * s.height * s.bytes * 1.5); }
  /** Ensures a software slot has its raw plane textures attached, borrowing from the pool or allocating. */
  ensureRaw(s: Slot) {
    if (s.kind !== "planes" || s.planes.length) return;
    s.planes = this.allocRaw(s.width, s.height, "planes", s.bytes, s.interleaved).planes;
  }
  /** Ensures a hardware slot has an rgba8unorm copy texture (WebGL fallback or directExt: false only). */
  ensureRgb(s: Slot) {
    if (s.kind !== "rgb" || s.rgb) return;
    s.rgb = this.allocRaw(s.width, s.height, "rgb", 1, false).rgb;
  }
  /** Returns a slot's raw input textures to the pool, destroying excess beyond keepMax. */
  releaseRaw(s: Slot, keepMax: number) {
    if (s.kind === "rgb" ? !s.rgb : !s.planes.length) return;
    const key = this.rawKey(s.width, s.height, s.kind, s.bytes, s.interleaved);
    for (const [k, list] of this.rawPool) if (k !== key) { for (const r of list) { for (const t of r.planes) t.destroy(); r.rgb?.destroy(); } this.rawPool.delete(k); }
    const raw = { planes: s.planes, rgb: s.rgb };
    s.planes = []; s.rgb = undefined;
    let list = this.rawPool.get(key);
    if (!list) { list = []; this.rawPool.set(key, list); }
    list.push(raw);
    while (list.length > keepMax) { const drop = list.pop()!; for (const t of drop.planes) t.destroy(); drop.rgb?.destroy(); }
  }
  /**
   * Destroys pooled hardware RGB copies beyond keepMax. They are trimmed only when a slot holding one is released, which no
   * longer happens once frames are sampled directly again after fast playback (round 26, other AI's runs: 90 MB of GPU
   * memory kept back at 1x after 3x).
   */
  trimRawRgb(keepMax: number) {
    for (const [k, list] of this.rawPool) {
      if (!list.some(r => r.rgb)) continue;
      while (list.length > keepMax) { const d = list.pop()!; for (const t of d.planes) t.destroy(); d.rgb?.destroy(); }
      if (!list.length) this.rawPool.delete(k);
    }
  }
  private takeStaged(w: number, h: number): GPUTexture {
    for (let i = this.stagedPool.length - 1; i >= 0; i--) {
      if (this.stagedPool[i].w === w && this.stagedPool[i].h === h) return this.stagedPool.splice(i, 1)[0].tex;
      this.stagedPool[i].tex.destroy();
      this.stagedPool.splice(i, 1);
    }
    return this.texture(w, h, this.stagedFmt, U().TEXTURE_BINDING | U().STORAGE_BINDING | U().RENDER_ATTACHMENT); // renderable: see Renderer.texture in renderer.ts
  }
  /** Returns a slot's staged RGB texture to the pool, destroying excess beyond keepMax. */
  releaseStaged(s: Slot, keepMax = 2) {
    if (!s.staged) return;
    const tex = s.staged.tex;
    s.staged = undefined;
    for (let i = this.stagedPool.length - 1; i >= 0; i--) {
      if (this.stagedPool[i].w !== tex.width || this.stagedPool[i].h !== tex.height) { this.stagedPool[i].tex.destroy(); this.stagedPool.splice(i, 1); }
    }
    if (this.stagedPool.length < keepMax) this.stagedPool.push({ w: tex.width, h: tex.height, tex });
    else tex.destroy();
    while (this.stagedPool.length > keepMax) this.stagedPool.pop()!.tex.destroy();
  }
  /** Drops temporary scratch textures used only for one-off captures or resizes. */
  trimTransient(dropRgb = false) { this.dropScratch("scale-y"); if (dropRgb) this.dropScratch("rgb"); }
  private dropScratch(name: string) { const t = this.scratch.get(name); if (t) { t.destroy(); this.scratch.delete(name); } }
  freeSlot(s: Slot) { for (const t of s.planes) t.destroy(); s.planes = []; s.rgb?.destroy(); s.rgb = undefined; s.staged?.tex.destroy(); s.staged = undefined; }
  private newSlot(width: number, height: number, color: FrameColor, kind: "rgb" | "planes", planes: GPUTexture[], interleaved: boolean, rgb: GPUTexture | undefined, bytes: number): Slot {
    return { planes, interleaved, rgb, kind, width, height, bytes, color, pts: 0, duration: 0, peak: null, measured: false, serial: 0, scene: null };
  }
  /** True if a slot can take frames of this shape. */
  matches(s: Slot, width: number, height: number, kind: "rgb" | "planes", bytes: number, interleaved = false) {
    return s.width === width && s.height === height && s.kind === kind && s.bytes === bytes && s.interleaved === interleaved;
  }
  planeSlot(width: number, height: number, color: FrameColor, interleaved: boolean): Slot {
    const bytes = color.depth > 8 ? 2 : 1, raw = this.allocRaw(width, height, "planes", bytes, interleaved);
    return this.newSlot(width, height, color, "planes", raw.planes, interleaved, undefined, bytes);
  }
  /** Hardware slot: zero raw VRAM when directExt is used (allocRgb = false); lazy-allocates s.rgb only for WebGL/copy fallback. */
  rgbSlot(width: number, height: number, color: FrameColor, allocRgb = false): Slot {
    const rgb = allocRgb ? this.allocRaw(width, height, "rgb", 1, false).rgb : undefined;
    return this.newSlot(width, height, color, "rgb", [], false, rgb, 1);
  }
  /** Plane k from memory (rows of p.stride bytes). */
  uploadPlane(s: Slot, k: number, p: PlaneData) {
    const cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1;
    this.device.queue.writeTexture({ texture: s.planes[k] }, p.data as Uint8Array<ArrayBuffer>, { bytesPerRow: p.stride, rowsPerImage: k ? ch : s.height }, k ? [cw, ch] : [s.width, s.height]);
  }
  /** Rows [y0, y0 + rows) of plane k from memory (rows of p.stride bytes). */
  uploadPlaneSlice(s: Slot, k: number, y0: number, rows: number, p: PlaneData) {
    const cw = (s.width + 1) >> 1;
    this.device.queue.writeTexture({ texture: s.planes[k], origin: [0, y0] }, p.data as Uint8Array<ArrayBuffer>, { bytesPerRow: p.stride, rowsPerImage: rows }, [k ? cw : s.width, rows]);
  }
  private importPipe: GPURenderPipeline | null = null;
  /** Fallback (directExt: false): copies decoder's external texture into the slot's rgba8unorm RGB texture. */
  importFrame(s: Slot, frame: VideoFrame) {
    this.ensureRgb(s);
    const d = this.device;
    this.importPipe ??= (() => {
      const m = d.createShaderModule({ code: `@group(0) @binding(0) var t: texture_external;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0; return vec4f(p, 0.0, 1.0); }
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return vec4f(textureLoad(t, vec2u(p.xy)).rgb, 1.0); }` });
      return d.createRenderPipeline({ layout: "auto", vertex: { module: m, entryPoint: "vs" }, fragment: { module: m, entryPoint: "fs", targets: [{ format: "rgba8unorm" }] }, primitive: { topology: "triangle-list" } });
    })();
    const ext = importExternal(d, frame);
    const bg = d.createBindGroup({ layout: this.importPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: ext }] });
    const e = d.createCommandEncoder(), p = e.beginRenderPass({ colorAttachments: [{ view: this.view(s.rgb!), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }] });
    p.setPipeline(this.importPipe); p.setBindGroup(0, bg); p.draw(3); p.end();
    d.queue.submit([e.finish()]);
  }
  /** A frame's planes as one block (rows a multiple of 256 bytes), written here, then copied into a slot on the GPU. */
  private block: GPUBuffer | null = null;
  /** Bytes [at, at + data.length) of a block of size bytes. */
  writeBlock(size: number, at: number, data: Uint8Array) {
    const want = Math.ceil(size / 4) * 4;
    if (!this.block || this.block.size < want || (at === 0 && this.block.size > want * 2)) {
      this.block?.destroy(); // once the copies already queued are done
      this.block = this.device.createBuffer({ size: want, usage: B().COPY_DST | B().COPY_SRC });
    }
    this.device.queue.writeBuffer(this.block, at, data as Uint8Array<ArrayBuffer>);
  }
  /** The block into the slot's planes: plane k from byte offset[k] of the block, rows of stride[k] bytes. */
  copyBlock(s: Slot, planes: { offset: number; stride: number; plane?: number }[]) {
    const e = this.device.createCommandEncoder(), cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1;
    planes.forEach((p, idx) => {
      const k = p.plane ?? idx;
      e.copyBufferToTexture({ buffer: this.block!, offset: p.offset, bytesPerRow: p.stride, rowsPerImage: k ? ch : s.height }, { texture: s.planes[k] }, k ? [cw, ch] : [s.width, s.height]);
    });
    this.device.queue.submit([e.finish()]);
  }

  // --- pipelines ---
  private module(code: string) { return this.device.createShaderModule({ code }); }
  /** Pipelines being compiled, by key: a second request for one waits for the same compilation. */
  private compiling = new Map<string, Promise<void>>();
  private once(key: string, done: boolean, make: () => Promise<void>) {
    if (done) return Promise.resolve();
    let p = this.compiling.get(key);
    if (!p) { p = make().finally(() => this.compiling.delete(key)); this.compiling.set(key, p); }
    return p;
  }
  private compute(key: string, code: () => string, entries: (Partial<GPUBindGroupLayoutEntry>)[]) {
    return this.once("c:" + key, this.pipes.has(key), async () => {
      const layout = this.device.createBindGroupLayout({ entries: entries.map((e, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, ...e })) as GPUBindGroupLayoutEntry[] });
      const pipe = await this.device.createComputePipelineAsync({ layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module: this.module(code()) } });
      this.pipes.set(key, { layout, pipe });
    });
  }
  /** Compiles everything a stream needs, so playback never waits for a pipeline. The driver compiles them in parallel. */
  async prepare(kind: PrepareKind, transfer: string, hdr: boolean, format: GPUTextureFormat) {
    this.kinds.add(`${kind}|${transfer}`);
    const jobs: Promise<void>[] = [], job = (p: Promise<void>) => { jobs.push(p); };
    const uint = { texture: { sampleType: "uint" as const } }, unf = { texture: { sampleType: "unfilterable-float" as const } }, flt = { texture: { sampleType: "float" as const } }, extL = { externalTexture: {} };
    const uni = { buffer: { type: "uniform" as const } }, ro = { buffer: { type: "read-only-storage" as const } };
    const st = (f: GPUTextureFormat) => ({ storageTexture: { access: "write-only" as const, format: f } });
    const cFmt = this.chromaFmt, lFmt = this.lumaFmt, sFmt = this.stagedFmt, cmp = this.compactStaged, bias = this.chromaBias;
    if (kind === "rgb-planes" || kind === "rgb-planes-ext") {
      const ext = kind === "rgb-planes-ext", sfx = ext ? "-ext" : "", srcE = ext ? extL : flt;
      job(this.compute(`rgb-split${sfx}`, () => rgbSplit(ext, lFmt, cFmt, bias), [uni, srcE, st(lFmt), st(cFmt), uni, { buffer: { type: "storage" as const } }]));
      job(this.compute("chroma-deconv", () => chromaDeconv(cFmt), [unf, st(cFmt)]));
      job(this.compute(`joint-step${sfx}`, () => jointStep(ext, cFmt, bias), [uni, uni, srcE, unf, unf, st(cFmt), ro]));
      job(this.compute(`joint-step-fill${sfx}`, () => jointStep(ext, cFmt, bias, true), [uni, uni, srcE, unf, unf, st(cFmt), ro, unf]));
      job(this.compute(`rgb-split-first${sfx}`, () => rgbSplit(ext, lFmt, cFmt, bias, 1), [uni, srcE, st(lFmt), st(cFmt), uni, { buffer: { type: "storage" as const } }, st("rgba16float")]));
      job(this.compute(`rgb-split-fill${sfx}`, () => rgbSplit(ext, lFmt, cFmt, bias, 2), [uni, srcE, st(lFmt), st(cFmt), uni, ro, unf]));
      job(this.compute("fill-list", () => fillList, [ro, { buffer: { type: "storage" as const } }, uni]));
      job(this.compute("fill-args", () => fillArgs, [ro, ro, { buffer: { type: "storage" as const } }]));
      job(this.compute("fill-down", () => fillDown, [unf, st("rgba16float")]));
      job(this.compute("fill-up", () => fillUp, [unf, unf, st("rgba16float")]));
      job(this.compute(`joint-luma${sfx}`, () => jointPixel(true, ext, lFmt, bias), [uni, uni, srcE, unf, { storageTexture: { access: "read-write" as const, format: lFmt } }, ro]));
      job(this.compute("tile-near", () => tileNear, [ro, { buffer: { type: "storage" as const } }, uni]));
      job(this.compute("merge-float", () => mergePlanesFused("float", cmp, bias), [uni, unf, unf, unf, st(sFmt), ro]));
      job(this.compute(`merge-scale-x-float-${transfer}`, () => mergeScaleX("float", transfer, !cmp, bias), [uni, unf, unf, unf, st(MID), ro, uni, ro]));
      // without joint refinement or debanding (stripPrepass)
      job(this.compute(`rgb-split-strip${sfx}`, () => rgbSplitStrip(ext, cFmt, bias), [uni, srcE, st("r32float"), st(cFmt), uni, uni]));
      job(this.compute("chroma-deconv-strip", () => chromaDeconvStrip(cFmt), [unf, st(cFmt), uni]));
      job(this.compute("merge-strip", () => mergePlanesFused("float", cmp, bias, undefined, true), [uni, unf, unf, unf, st(sFmt), ro, uni]));
      job(this.compute(`merge-scale-x-strip-${transfer}`, () => mergeScaleX("float", transfer, !cmp, bias, undefined, true), [uni, unf, unf, unf, st(MID), ro, uni, ro]));
    }
    if (this.debandAsked) job(this.prepareDeband(`${kind}|${transfer}`));
    if (kind === "rgb-ext") {
      job(this.compute("copy-ext", () => copyExt(cmp), [extL, st(sFmt)]));
      for (const sigmoid of hdr ? [false] : [false, true]) for (const linear of [true, false]) if (linear || !sigmoid)
        job(this.compute(`scale-x-ext-${transfer}-${linear}-${sigmoid}`, () => scalePass("x", { transfer, sigmoid, linear, ext: true }), [extL, st(MID), uni, ro]));
    }
    if (kind === "planes" || kind === "planes-interleaved") {
      job(this.compute("merge-" + kind, () => mergePlanesFused(kind, cmp), [uni, uint, uint, uint, st(sFmt), ro]));
      job(this.compute(`merge-scale-x-${kind}-${transfer}`, () => mergeScaleX(kind, transfer, !cmp), [uni, uint, uint, uint, st(MID), ro, uni, ro]));
    }
    // peaks are measured after downscaling, in linear light (or YCoCg-PQ-10A2 when compact), as mpv does; otherwise before scaling
    if (hdr) {
      for (const t of new Set([transfer, "linear"])) job(this.compute("peak-" + t, () => peakDetect(t, false), [unf, { buffer: { type: "storage" } }, uni]));
      if (cmp) for (const t of new Set([transfer, "pq"])) job(this.compute(`peak-${t}-ycocg`, () => peakDetect(t, true), [unf, { buffer: { type: "storage" } }, uni]));
    }
    for (const sigmoid of hdr ? [false] : [false, true]) for (const linear of [true, false]) if (linear || !sigmoid) {
      job(this.compute(`scale-x-${transfer}-${linear}-${sigmoid}`, () => scalePass("x", { transfer, sigmoid, linear }), [unf, st(MID), uni, ro]));
      job(this.compute(`scale-y-${transfer}-${linear}-${sigmoid}`, () => scalePass("y", { transfer, sigmoid, linear, compact: cmp }), [unf, st(sFmt), uni, ro]));
    }
    job(this.drawPipe(transfer, format));
    await Promise.all(jobs);
  }
  private drawPipe(transfer: string, format: GPUTextureFormat) {
    const key = transfer + format;
    return this.once("d:" + key, this.drawPipes.has(key), async () => {
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: this.filterable ? "float" : "unfilterable-float", viewDimension: "3d" } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
      ];
      if (this.filterable) entries.push({ binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } });
      const layout = this.device.createBindGroupLayout({ entries }), module = this.module(colorMap(transfer, this.filterable));
      const pipe = await this.device.createRenderPipelineAsync({ layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }), vertex: { module }, fragment: { module, targets: [{ format }] } });
      this.drawPipes.set(key, { layout, pipe });
    });
  }
  private scratchTex(name: string, w: number, h: number, format: GPUTextureFormat) {
    let t = this.scratch.get(name);
    if (!t || t.width !== w || t.height !== h || t.format !== format) {
      t?.destroy();
      t = this.texture(w, h, format, U().TEXTURE_BINDING | U().STORAGE_BINDING | U().COPY_SRC | U().RENDER_ATTACHMENT); // renderable: see Renderer.texture in renderer.ts
      this.scratch.set(name, t);
    }
    return t;
  }
  private buffer(name: string, size: number, usage: number) {
    let b = this.buffers.get(name);
    if (!b || b.size < size) { b?.destroy(); b = this.device.createBuffer({ size, usage }); this.buffers.set(name, b); }
    return b;
  }
  /** Writes a named buffer, unless it already holds these bytes (most uniforms are the same frame after frame). */
  private write(name: string, data: ArrayBuffer | Float32Array, usage = B().UNIFORM) {
    const b = this.buffer(name, data.byteLength, usage | B().COPY_DST);
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const last = this.written.get(name);
    if (last?.buf === b && last.bytes.length === bytes.length && last.bytes.every((x, i) => x === bytes[i])) return b;
    this.device.queue.writeBuffer(b, 0, data as ArrayBuffer);
    this.written.set(name, { buf: b, bytes: bytes.slice() });
    return b;
  }
  // Views and bind groups made once and kept: made anew per pass, the banded passes came to ~470 bind groups and ~490 views a
  // second at 24 fps (standard renderer ~230 and ~610), and Chrome frees them only at garbage collection (round 25, other AI's
  // runs: renderer +200 MB at 1080p). Bind groups with an external texture (one frame only) are still made each time.
  private written = new Map<string, { buf: GPUBuffer; bytes: Uint8Array }>();
  private views = new WeakMap<GPUTexture, GPUTextureView>();
  private ids = new WeakMap<object, number>();
  private nextId = 1;
  private groups = new Map<string, GPUBindGroup>();
  private view(t: GPUTexture) { let v = this.views.get(t); if (!v) this.views.set(t, v = t.createView()); return v; }
  private idOf(o: object) { let i = this.ids.get(o); if (!i) this.ids.set(o, i = this.nextId++); return i; }
  private group(layout: GPUBindGroupLayout, entries: GPUBindGroupEntry[]) {
    let k = String(this.idOf(layout));
    for (const { binding, resource: x } of entries) {
      if (typeof GPUExternalTexture !== "undefined" && x instanceof GPUExternalTexture) return this.device.createBindGroup({ layout, entries });
      k += "|" + binding + ":" + ("buffer" in x ? `${this.idOf(x.buffer)}:${x.offset ?? 0}:${x.size ?? -1}` : this.idOf(x));
    }
    let g = this.groups.get(k);
    if (!g) {
      if (this.groups.size >= 256) this.groups.clear(); // entries of textures and buffers since replaced
      this.groups.set(k, g = this.device.createBindGroup({ layout, entries }));
    }
    return g;
  }
  private bind(layout: GPUBindGroupLayout, r: GPUBindingResource[]) { return this.group(layout, r.map((resource, binding) => ({ binding, resource }))); }
  private pass(e: GPUCommandEncoder, key: string, r: GPUBindingResource[], w: number, h: number, wgX: number, wgY = wgX) {
    const p = this.pipes.get(key);
    if (!p) throw new Error("pipeline not prepared: " + key);
    const c = e.beginComputePass(this.stamp(key));
    c.setPipeline(p.pipe);
    c.setBindGroup(0, this.bind(p.layout, r));
    c.dispatchWorkgroups(Math.ceil(w / wgX), Math.ceil(h / wgY));
    c.end();
  }
  private indirect(e: GPUCommandEncoder, key: string, r: GPUBindingResource[], args: GPUBuffer, entry: number) {
    const p = this.pipes.get(key);
    if (!p) throw new Error("pipeline not prepared: " + key);
    const c = e.beginComputePass(this.stamp(key));
    c.setPipeline(p.pipe);
    c.setBindGroup(0, this.bind(p.layout, r));
    c.dispatchWorkgroupsIndirect(args, 12 * entry);
    c.end();
  }
  /** Whether a hardware frame's planes are recovered in strips (stripPrepass): without joint refinement, whose steps read around each sample. */
  private inStrips(s: Slot, ext?: GPUExternalTexture) { return !!s.color.rgbFrom && (!!ext || !!s.rgb) && !jointSteps(s.color); }
  /**
   * Luma and chroma planes of a hardware frame without joint refinement (HDR10, SDR, HLG, Dolby Vision 8), a band of picture
   * rows at a time: call the result for each band before the pass that reads it. The planes go to textures as tall as the
   * tallest band, whose first rows are c0 (chroma) and 2*c0 (luma). Recovering the planes inside the merge kernels instead
   * deconvolves each chroma sample 12 times (4K in a 1280x800 window: 5.2 ms of GPU time a frame, in strips 3.1); textures of
   * the whole frame would be 66 MB at 4K, the strips are 9.
   */
  private stripPrepass(e: GPUCommandEncoder, s: Slot, bands: { iy0: number; hIn: number }[], ext?: GPUExternalTexture): (b: number) => { c0: number; luma: GPUTextureView; chroma: GPUTextureView; tu: GPUBuffer } {
    for (const n of ["rgb-luma", "rgb-chroma", "rgb-blocks"]) this.dropScratch(n); // debanding was on
    const cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1, srcRes: GPUBindingResource = ext ?? this.view(s.rgb!);
    const su = this.write("rgb-split", rgbSplitUniform(s.width, s.height, s.color)), ku = this.write("rgb-clip", clipUniform(s.color));
    const base = [0, 1].map(n => chromaTaps(n, s.color.chromaY).base), row = (y: number) => Math.max(0, Math.min(ch - 1, y));
    // chroma rows a band reads: its filter's 6 taps, and one more on each side for the deconvolution
    const rows = bands.map(({ iy0, hIn }) => { const c0 = row((iy0 >> 1) + Math.min(...base) - 1); return { c0, n: row(((iy0 + hIn - 1) >> 1) + Math.max(...base) + 6) - c0 + 1 }; });
    const h = Math.max(...rows.map(r => r.n));
    const luma = this.view(this.scratchTex("strip-luma", s.width, 2 * h, "r32float")), blocks = this.view(this.scratchTex("strip-blocks", cw, h, this.chromaFmt)), chroma = this.view(this.scratchTex("strip-chroma", cw, h, this.chromaFmt));
    return b => {
      const { c0, n } = rows[b], tu = this.write("strip-" + b, new Uint32Array([c0, n, ch, bands[b].iy0 | (bands[b].hIn << 16)]).buffer as ArrayBuffer);
      this.pass(e, `rgb-split-strip${ext ? "-ext" : ""}`, [{ buffer: su }, srcRes, luma, blocks, { buffer: ku }, { buffer: tu }], cw, n, 8);
      this.pass(e, "chroma-deconv-strip", [blocks, chroma, { buffer: tu }], cw, n, 8);
      return { c0, luma, chroma, tu };
    };
  }
  /** Luma and chroma planes of a whole hardware frame: with joint refinement, or (joint false) for debanding, chroma then as block means. */
  private rgbPrepass(e: GPUCommandEncoder, s: Slot, ext?: GPUExternalTexture): { joint: false; blocks: GPUTexture; luma: GPUTexture } | { joint: true; luma: GPUTexture; chroma: GPUTexture } {
    for (const n of ["strip-luma", "strip-blocks", "strip-chroma"]) this.dropScratch(n);
    const cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1, sfx = ext ? "-ext" : "";
    const srcRes: GPUBindingResource = ext ?? this.view(s.rgb!);
    const blocks = this.scratchTex("rgb-blocks", cw, ch, this.chromaFmt);
    const su = this.write("rgb-split", rgbSplitUniform(s.width, s.height, s.color)), clip = clipUniform(s.color), ku = this.write("rgb-clip", clip), iters = jointSteps(s.color);
    if (!iters) { // for debanding, which reads luma at 5 places a pixel (from the frame instead of a texture: 4x the GPU time)
      const luma = this.scratchTex("rgb-luma", s.width, s.height, this.lumaFmt), tiles = this.buffer("rgb-tiles", 4 * Math.ceil(cw / 8) * Math.ceil(ch / 8), B().STORAGE);
      this.pass(e, `rgb-split${sfx}`, [{ buffer: su }, srcRes, this.view(luma), this.view(blocks), { buffer: ku }, { buffer: tiles }], cw, ch, 8);
      return { joint: false, blocks, luma };
    }
    const luma = this.scratchTex("rgb-luma", s.width, s.height, this.lumaFmt);
    const planes = this.scratchTex("rgb-chroma", cw, ch, this.chromaFmt);
    const tw = Math.ceil(cw / 8), th = Math.ceil(ch / 8);
    const tiles = this.buffer("rgb-tiles", 4 * tw * th, B().STORAGE);
    const near = this.buffer("rgb-near", 4 * tw * th, B().STORAGE);
    const pyr: GPUTexture[] = [], est: GPUTexture[] = [], withFill = !!new Uint32Array(clip)[7];
    if (withFill) for (let w = cw, h = ch, l = 1; l === 1 || w > 1 || h > 1; l++) { // levels 1 (half the chroma size) to 1x1
      w = (w + 1) >> 1; h = (h + 1) >> 1;
      pyr.push(this.scratchTex(`fill-p${l}`, w, h, "rgba16float")); est.push(this.scratchTex(`fill-e${l}`, w, h, "rgba16float"));
    }
    this.pass(e, withFill ? `rgb-split-first${sfx}` : `rgb-split${sfx}`, [{ buffer: su }, srcRes, this.view(luma), this.view(blocks), { buffer: ku }, { buffer: tiles }, ...(withFill ? [this.view(pyr[0])] : [])], cw, ch, 8);
    // Chroma of areas clipped high from their surroundings (FILL in color/wgsl.ts): the rest of the fill pyramid, whose level 1
    // rgb-split-first wrote, then the second pass over tiles with a pixel clipped high, before the deconvolution; dispatched
    // indirectly as fillArgs decides (nothing in a frame without a pixel clipped high), as in color/renderer.ts
    let fill: GPUTexture | null = null;
    if (withFill) {
      const wg = (t: { width: number; height: number }) => [Math.ceil(t.width / 8), Math.ceil(t.height / 8), 1];
      const dims = new Uint32Array([...pyr.slice(1).flatMap(wg), ...est.flatMap(wg), 0xffffffff, 0, 0]);
      const L = pyr.length, list = this.buffer("fill-list", 4 * (1 + tw * th), B().STORAGE | B().COPY_DST), args = this.buffer("fill-args", dims.byteLength, B().STORAGE | B().INDIRECT);
      e.clearBuffer(list, 0, 4);
      this.pass(e, "fill-list", [{ buffer: tiles }, { buffer: list }, { buffer: this.write("fill-tiles", new Uint32Array([tw, th, 0, 0]).buffer as ArrayBuffer) }], tw, th, 8);
      this.pass(e, "fill-args", [{ buffer: list }, { buffer: this.write("fill-dims", dims.buffer as ArrayBuffer, B().STORAGE) }, { buffer: args }], dims.length / 3, 1, 64, 1);
      for (let l = 1; l < L; l++) this.indirect(e, "fill-down", [this.view(pyr[l - 1]), this.view(pyr[l])], args, l - 1);
      for (let l = L - 1; l >= 0; l--) this.indirect(e, "fill-up", [this.view(pyr[l]), this.view(est[l + 1] ?? pyr[l]), this.view(est[l])], args, L - 1 + l);
      this.indirect(e, `rgb-split-fill${sfx}`, [{ buffer: su }, srcRes, this.view(luma), this.view(blocks), { buffer: ku }, { buffer: list }, this.view(est[0])], args, 2 * L - 1);
      fill = est[0];
    }
    this.pass(e, "chroma-deconv", [this.view(blocks), this.view(planes)], cw, ch, 8);
    this.pass(e, "tile-near", [{ buffer: tiles }, { buffer: near }, { buffer: this.write("tile-size", new Uint32Array([tw, th, 0, 0]).buffer as ArrayBuffer) }], tw, th, 8);
    // Ping-pong between rgb-chroma and rgb-blocks (dead after chroma-deconv); gradients live in workgroup shared memory.
    let a = planes, b = blocks;
    for (let i = 0; i < iters; i++) {
      this.pass(e, fill ? `joint-step-fill${sfx}` : `joint-step${sfx}`, [{ buffer: su }, { buffer: ku }, srcRes, this.view(a), this.view(luma), this.view(b), { buffer: near }, ...(fill ? [this.view(fill)] : [])], cw, ch, 8);
      [a, b] = [b, a];
    }
    this.pass(e, `joint-luma${sfx}`, [{ buffer: su }, { buffer: ku }, srcRes, this.view(a), this.view(luma), { buffer: near }], s.width, s.height, 8);
    return { joint: true, luma, chroma: a };
  }
  /** Nonlinear RGB of a slot, as a texture (into dst if given). */
  private toRgb(e: GPUCommandEncoder, s: Slot, dst?: GPUTexture, ext?: GPUExternalTexture): { tex: GPUTexture; pack: StagePack } {
    const outPack: StagePack = this.compactStaged ? "native" : "raw";
    if (!s.color.rgbFrom) {
      if (ext) {
        const out = dst ?? this.scratchTex("rgb", s.width, s.height, this.stagedFmt);
        this.pass(e, "copy-ext", [ext, this.view(out)], s.width, s.height, 8);
        return { tex: out, pack: outPack };
      }
      if (s.rgb) return { tex: s.rgb, pack: "raw" };
    }
    const dv = this.write("dovi", s.color.dovi ?? new Float32Array(544), B().STORAGE);
    const du = this.write("decode", decodeUniform(s.width, s.height, s.color, this.emulate, this.debandArgs(s)));
    const rgb = dst ?? this.scratchTex("rgb", s.width, s.height, this.stagedFmt);
    if (this.deband) {
      const d = this.debandIn(e, s, du, ext);
      this.pass(e, `merge-deband-${d.type}`, [{ buffer: du }, d.luma, this.view(d.chroma), this.view(d.chroma), this.view(rgb), { buffer: dv }], s.width, s.height, 16, 8);
      return { tex: rgb, pack: outPack };
    }
    if (this.inStrips(s, ext)) {
      const step = Math.ceil(s.height / 8 / BANDS) * 8, bands: { iy0: number; hIn: number }[] = []; // whole workgroups (8 rows)
      for (let y = 0; y < s.height; y += step) bands.push({ iy0: y, hIn: Math.min(step, s.height - y) });
      const strip = this.stripPrepass(e, s, bands, ext);
      bands.forEach(({ hIn }, b) => {
        const { luma, chroma, tu } = strip(b);
        this.pass(e, "merge-strip", [{ buffer: du }, luma, chroma, chroma, this.view(rgb), { buffer: dv }, { buffer: tu }], s.width, hIn, 16, 8);
      });
      return { tex: rgb, pack: outPack };
    }
    if (ext || s.rgb) {
      const pre = this.rgbPrepass(e, s, ext);
      if (pre.joint) this.pass(e, "merge-float", [{ buffer: du }, this.view(pre.luma), this.view(pre.chroma), this.view(pre.chroma), this.view(rgb), { buffer: dv }], s.width, s.height, 16, 8);
      return { tex: rgb, pack: outPack };
    }
    const mode = s.interleaved ? "planes-interleaved" : "planes";
    this.pass(e, "merge-" + mode, [{ buffer: du }, this.view(s.planes[0]), this.view(s.planes[1]), this.view(s.planes[s.interleaved ? 1 : 2]), this.view(rgb), { buffer: dv }], s.width, s.height, 16, 8);
    return { tex: rgb, pack: outPack };
  }
  needsPeak(c: ColorSpace) { // mpv's conditions for running peak detection (hdr_update_peak)
    if (c.transfer !== "pq" && c.transfer !== "hlg") return false;
    if (c.sceneAvg && Math.max(...c.sceneMax) && c.maxPqY && c.avgPqY) return false; // the metadata is there
    // no adaptation needed: HLG's peak, tuned to an output above 203 cd/m2, is no brighter than it (PQ's is 10000 cd/m2)
    if (c.transfer === "hlg") { const [s, d] = inferMap(c, this.targetFor(c)); if (s.maxLuma <= d.maxLuma + 1e-6) return false; }
    return true;
  }
  private readbacks: GPUBuffer[] = [];
  /** Buffers that recorded commands may refer to are only replaced between submits. */
  private trimWeights() { if (this.weights.size > 16) { for (const v of this.weights.values()) v.buf.destroy(); this.weights.clear(); } }
  private stageKey(s: Slot, rect: Placed) {
    const c = s.color.color; // HLG's light is made for the output: its system gamma and peak follow one above 203 cd/m2
    return `${s.serial}:${rect.w}x${rect.h}${rect.crop ? `@${rect.crop.x},${rect.crop.y},${rect.crop.w},${rect.crop.h}` : ""}${this.deband ? ":deband" : ""}${c.transfer === "hlg" ? ":" + inferMap(c, this.targetFor(c))[0].maxLuma : ""}`;
  }
  /** Staged with other settings than now (debanding, HLG's output): its size may fit, its light does not. Or another part of it, zoomed. */
  stale(s: Slot, rect: Placed) { const t = s.staged; return !!t && t.key !== this.stageKey(s, t.zoomed || rect.crop ? rect : { x: 0, y: 0, w: t.tex.width, h: t.tex.height }); }
  private debandArgs(s: Slot): Deband | null {
    const c = s.color.color;
    return this.deband ? { seed: s.seed ?? 0, hdrPeak: c.transfer === "pq" || c.transfer === "hlg" ? inferMap(c, this.targetFor(c))[0].maxLuma : 0 } : null;
  }
  /**
   * Debanded chroma of a slot's frame (in a scratch texture of the chroma format) and where the fused pass reads luma: its
   * plane, or the luma texture recovered from a hardware frame (rgb-split, with or without joint refinement).
   */
  private debandIn(e: GPUCommandEncoder, s: Slot, du: GPUBuffer, ext?: GPUExternalTexture): { chroma: GPUTexture; luma: GPUBindingResource; type: "u32" | "f32" } {
    const cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1;
    const deband = (key: string, cb: GPUTexture, cr: GPUTexture, out: GPUTexture) => this.pass(e, key, [{ buffer: du }, this.view(cb), this.view(cr), this.view(out)], cw, ch, 8);
    if (!ext && !s.rgb) {
      const out = this.scratchTex("deband-chroma", cw, ch, this.chromaFmt);
      deband(s.interleaved ? "deband-planes-interleaved" : "deband-planes", s.planes[1], s.planes[s.interleaved ? 1 : 2], out);
      return { chroma: out, luma: this.view(s.planes[0]), type: "u32" };
    }
    const pre = this.rgbPrepass(e, s, ext);
    if (!pre.joint) { // deconvolved into rgb-chroma, debanded back into the blocks (free after the deconvolution)
      const planes = this.scratchTex("rgb-chroma", cw, ch, this.chromaFmt);
      this.pass(e, "chroma-deconv", [this.view(pre.blocks), this.view(planes)], cw, ch, 8);
      deband("deband-float", planes, planes, pre.blocks);
      return { chroma: pre.blocks, luma: this.view(pre.luma), type: "f32" };
    }
    const other = this.scratchTex(pre.chroma === this.scratch.get("rgb-blocks") ? "rgb-chroma" : "rgb-blocks", cw, ch, this.chromaFmt); // the free one of the two
    deband("deband-float", pre.chroma, pre.chroma, other);
    return { chroma: other, luma: this.view(pre.luma), type: "f32" };
  }
  /** Pipelines of debanding for a kind of frame. */
  private prepareDeband(kindTransfer: string) {
    const [kind, transfer] = kindTransfer.split("|"), float = kind.startsWith("rgb-planes"), type = float ? "f32" : "u32", cFmt = this.chromaFmt, cmp = this.compactStaged, bias = this.chromaBias;
    if (!float && !kind.startsWith("planes")) return Promise.resolve(); // Chrome's RGB as it is (tests): no planes
    const uni = { buffer: { type: "uniform" as const } }, ro = { buffer: { type: "read-only-storage" as const } }, unf = { texture: { sampleType: "unfilterable-float" as const } }, tex = float ? unf : { texture: { sampleType: "uint" as const } };
    const to = (format: GPUTextureFormat) => ({ storageTexture: { access: "write-only" as const, format } }), from = float ? "float" : kind as "planes" | "planes-interleaved";
    return Promise.all([
      this.compute("deband-" + from, () => debandChroma(DECODE_STRUCT, from, cFmt, bias), [uni, tex, tex, to(cFmt)]),
      this.compute(`merge-deband-${type}`, () => mergePlanesFused("float", cmp, bias, type), [uni, tex, unf, unf, to(this.stagedFmt), ro]),
      this.compute(`merge-scale-x-deband-${type}-${transfer}`, () => mergeScaleX("float", transfer, !cmp, bias, type), [uni, tex, unf, unf, to(MID), ro, uni, ro]),
    ]).then(() => {});
  }
  /**
   * Debanding on or off: true once frames are drawn that way (those staged before are staged again), false if a later call
   * overtook this one or nothing changed. Its pipelines are compiled first, for every kind of frame prepared so far, while
   * frames go on as they were; prepare() compiles them for kinds that come later. (Round 54: frames waited for them, and at
   * 72 frames a second 8 were dropped.)
   */
  async setDeband(on: boolean) {
    this.debandAsked = on;
    if (on) await Promise.all([...this.kinds].map(k => this.prepareDeband(k)));
    if (this.debandAsked !== on || this.deband === on) return false;
    this.deband = on;
    if (!on) this.dropScratch("deband-chroma"); // a hardware frame's textures go with the next one (stripPrepass)
    return true;
  }
  private scaleWeightBuf(nIn: number, nOut: number, down: boolean, from = 0, count = nOut) {
    const wk = `${nIn}>${nOut}${down ? "d" : ""}@${from}+${count}`;
    let wt = this.weights.get(wk);
    if (!wt) {
      const { taps, data } = scalerWeights(nIn, nOut, down, from, count);
      wt = { taps, buf: this.device.createBuffer({ size: data.byteLength, usage: B().STORAGE | B().COPY_DST }) };
      this.device.queue.writeBuffer(wt.buf, 0, data as Float32Array<ArrayBuffer>);
      this.weights.set(wk, wt);
    }
    return wt;
  }
  private scaleUniformBuf(name: string, src: ReturnType<typeof transferParams>, luma: number[], taps: number, nIn: number, pad0 = 0, pad1 = 0) {
    const ub = new ArrayBuffer(48), f = new Float32Array(ub);
    f.set([src.a, src.b, src.min, src.max]);
    f.set(luma, 4);
    new Uint32Array(ub).set([taps, nIn, pad0, pad1], 8);
    return this.write(name, ub);
  }
  private packCode(p: StagePack) { return p === "pq" ? 1 : p === "native" ? 2 : 0; }
  /**
   * A slot's RGB scaled to rect's size (linear light when downscaling), and the texture/linearity/pack for peak measurement.
   * keep: into the slot's own pooled texture, which draw() then uses as long as the frame and the size are the same.
   * Zoomed (rect.crop), only the part in the canvas is made, the same pixels as of the whole. x, y: where the texture goes in the canvas.
   * part: names other scratch textures, and leaves those of the pass after it alone. Made anew for every frame, they cost 60 fps two thirds
   * of its frames when zoomed (4K on the test VM: the decoded picture alone is 66 MB).
   */
  private stage(e: GPUCommandEncoder, s: Slot, rect: Placed, keep: boolean, ext?: GPUExternalTexture, part = ""): { tex: GPUTexture; peakTex: GPUTexture; peakLinear: boolean; linear: boolean; pack: StagePack; peakPack: StagePack; x: number; y: number; turn?: Turn } {
    const c = s.color.color, transfer = c.transfer, hdr = transfer === "pq" || transfer === "hlg";
    const v = (rect.w !== s.width || rect.h !== s.height) && rect.crop || { x: 0, y: 0, w: rect.w, h: rect.h }, [x, y] = originOf(rect, v.w, v.h);
    const own = () => {
      let t = s.staged?.tex;
      if (!t || t.width !== v.w || t.height !== v.h) { if (s.staged) this.releaseStaged(s, 0); t = this.takeStaged(v.w, v.h); }
      s.staged = { tex: t, key: this.stageKey(s, rect), linear: false, pack: this.compactStaged ? "native" : "raw", x, y, turn: rect.turn, zoomed: !!rect.crop };
      return t;
    };
    const src = transferParams(inferMap(c, this.targetFor(c))[0]), luma = rgb2xyz(PRIMARIES[c.primaries])[1];
    let reduced = rect.w < s.width || rect.h < s.height;
    const stepX = (key: string, from: GPUBindingResource, to: GPUTexture, nIn: number, nOut: number, pad0 = 0, isExt = false) => {
      const wt = this.scaleWeightBuf(nIn, nOut, reduced, v.x, v.w);
      this.pass(e, `scale-x${isExt ? "-ext" : ""}-${key}`, [from, this.view(to), { buffer: this.scaleUniformBuf("scale-x", src, luma, wt.taps, nIn, pad0) }, { buffer: wt.buf }], to.width, to.height, 8);
    };
    const stepY = (key: string, from: GPUTexture, to: GPUTexture, nIn: number, nOut: number) => {
      const wt = this.scaleWeightBuf(nIn, nOut, reduced, v.y, v.h);
      this.pass(e, `scale-y-${key}`, [this.view(from), this.view(to), { buffer: this.scaleUniformBuf("scale-y", src, luma, wt.taps, nIn) }, { buffer: wt.buf }], to.width, to.height, 8);
    };
    // Raw input was released after staging (downscale pooling or directExt): scale from the slot's staged RGB if size changed.
    if (!ext && !s.planes.length && !s.rgb) {
      const st = s.staged!;
      // zoomed, or not any more: what was staged is all there is. Shown where it was, until the next frames, or paused until it is decoded again
      if (st.zoomed || rect.crop || st.tex.width === rect.w && st.tex.height === rect.h) return { ...(st.zoomed || rect.crop ? { x: st.x, y: st.y, turn: st.turn ?? 0 } : { x, y }), tex: st.tex, peakTex: st.tex, peakLinear: st.linear, linear: st.linear, pack: st.pack, peakPack: st.pack };
      const down = reduced = rect.w < st.tex.width || rect.h < st.tex.height, sig = !st.linear && !down && !hdr, lin = st.linear || down || sig;
      const keyX = st.linear ? `${transfer}-false-false` : `${transfer}-${down || sig}-${sig}`;
      const keyY = `${transfer}-${lin}-${sig}`;
      const mid = this.scratchTex("scale-x" + part, rect.w, st.tex.height, MID), out = this.scratchTex("scale-y" + part, rect.w, rect.h, this.stagedFmt);
      stepX(keyX, this.view(st.tex), mid, st.tex.width, rect.w, this.packCode(st.pack));
      stepY(keyY, mid, out, st.tex.height, rect.h);
      const outPack: StagePack = this.compactStaged ? (lin ? "pq" : "native") : "raw";
      const peakDown = lin && rect.w <= st.tex.width && rect.h <= st.tex.height;
      return { x, y, tex: out, peakTex: peakDown ? out : st.tex, peakLinear: peakDown ? true : st.linear, linear: lin, pack: outPack, peakPack: peakDown ? outPack : st.pack };
    }
    const scale = rect.w !== s.width || rect.h !== s.height;
    if (!scale) {
      this.dropScratch("scale-x");
      if (!ext && s.rgb && !s.color.rgbFrom) return { x, y, tex: s.rgb, peakTex: s.rgb, peakLinear: false, linear: false, pack: "raw", peakPack: "raw" };
      const res = this.toRgb(e, s, keep ? own() : undefined, ext);
      if (keep) { s.staged!.linear = false; s.staged!.pack = res.pack; }
      return { x, y, tex: res.tex, peakTex: res.tex, peakLinear: false, linear: false, pack: res.pack, peakPack: res.pack };
    }
    const down = rect.w < s.width || rect.h < s.height, sig = !down && !hdr, lin = down || sig, key = `${transfer}-${lin}-${sig}`;
    const out = keep ? own() : this.scratchTex("scale-y" + part, v.w, v.h, this.stagedFmt);
    const outPack: StagePack = this.compactStaged ? (lin ? "pq" : "native") : "raw";
    const fuseScaleX = !((ext || s.rgb) && !s.color.rgbFrom) && down && !sig && rect.w < s.width && rect.h <= s.height && mergeScaleCols(this.scaleWeightBuf(s.width, rect.w, true).taps) > 0;
    if (fuseScaleX) {
      if (!part) this.dropScratch("rgb");
      const dv = this.write("dovi", s.color.dovi ?? new Float32Array(544), B().STORAGE);
      const du = this.write("decode", decodeUniform(s.width, s.height, s.color, this.emulate, this.debandArgs(s)));
      const wtX = this.scaleWeightBuf(s.width, rect.w, true, v.x, v.w), wtY = this.scaleWeightBuf(s.height, rect.h, true, v.y, v.h), cols = mergeScaleCols(wtX.taps);
      const dIn = this.deband ? this.debandIn(e, s, du, ext) : null;
      const inStrips = !dIn && this.inStrips(s, ext);
      const pre = !dIn && !inStrips && (ext || s.rgb) ? this.rgbPrepass(e, s, ext) : null;
      const bands: { iy0: number; hIn: number; oy0: number; oyEnd: number }[] = [];
      const bandOut = Math.ceil(v.h / BANDS), ratioY = s.height / rect.h, tapsY = wtY.taps;
      const firstY = (o: number) => Math.floor((v.y + o + 0.5) * ratioY - 0.5) - tapsY / 2 + 1;
      for (let oy0 = 0; oy0 < v.h; oy0 += bandOut) {
        const oyEnd = Math.min(v.h, oy0 + bandOut), oy1 = oyEnd - 1;
        const iy0 = Math.max(0, Math.min(s.height - 1, firstY(oy0))) & ~3;
        const iy1 = Math.max(0, Math.min(s.height - 1, firstY(oy1) + tapsY - 1));
        bands.push({ iy0, hIn: iy1 - iy0 + 1, oy0, oyEnd });
      }
      const stripH = Math.max(...bands.map(b => b.hIn));
      const mid = this.scratchTex("scale-x" + part, v.w, stripH, MID);
      const midView = this.view(mid), outView = this.view(out);
      const strip = inStrips ? this.stripPrepass(e, s, bands, ext) : null;
      for (let b = 0; b < bands.length; b++) {
        const band = bands[b], st = strip?.(b);
        const ux = this.scaleUniformBuf("scale-x-" + b, src, luma, wtX.taps, s.width, band.iy0, band.hIn | (st ? st.c0 << 16 : 0));
        if (dIn) {
          this.pass(e, `merge-scale-x-deband-${dIn.type}-${transfer}`, [{ buffer: du }, dIn.luma, this.view(dIn.chroma), this.view(dIn.chroma), midView, { buffer: dv }, { buffer: ux }, { buffer: wtX.buf }], v.w, band.hIn, cols, 4);
        } else if (st) {
          this.pass(e, `merge-scale-x-strip-${transfer}`, [{ buffer: du }, st.luma, st.chroma, st.chroma, midView, { buffer: dv }, { buffer: ux }, { buffer: wtX.buf }], v.w, band.hIn, cols, 4);
        } else if (pre?.joint) {
          this.pass(e, `merge-scale-x-float-${transfer}`, [{ buffer: du }, this.view(pre.luma), this.view(pre.chroma), this.view(pre.chroma), midView, { buffer: dv }, { buffer: ux }, { buffer: wtX.buf }], v.w, band.hIn, cols, 4);
        } else {
          const mode = s.interleaved ? "planes-interleaved" : "planes";
          this.pass(e, `merge-scale-x-${mode}-${transfer}`, [{ buffer: du }, this.view(s.planes[0]), this.view(s.planes[1]), this.view(s.planes[s.interleaved ? 1 : 2]), midView, { buffer: dv }, { buffer: ux }, { buffer: wtX.buf }], v.w, band.hIn, cols, 4);
        }
        const uy = this.scaleUniformBuf("scale-y-" + b, src, luma, wtY.taps, s.height, band.iy0, band.oy0 | (band.oyEnd << 16));
        this.pass(e, `scale-y-${key}`, [midView, outView, { buffer: uy }, { buffer: wtY.buf }], v.w, band.oyEnd - band.oy0, 8);
      }
      if (keep) { s.staged!.linear = true; s.staged!.pack = outPack; }
      return { x, y, tex: out, peakTex: out, peakLinear: true, linear: true, pack: outPack, peakPack: outPack };
    }
    const mid = this.scratchTex("scale-x" + part, v.w, s.height, MID);
    const peakDown = down; // HDR is measured once scaled where that is in linear light, as mpv does
    if (ext && !s.color.rgbFrom && (peakDown || !this.needsPeak(c))) {
      stepX(key, ext, mid, s.width, rect.w, 0, true);
      stepY(key, mid, out, s.height, rect.h);
      if (keep) { s.staged!.linear = lin; s.staged!.pack = outPack; }
      return { x, y, tex: out, peakTex: out, peakLinear: peakDown, linear: lin, pack: outPack, peakPack: outPack };
    }
    const res = this.toRgb(e, s, undefined, ext);
    stepX(key, this.view(res.tex), mid, s.width, rect.w, this.packCode(res.pack));
    stepY(key, mid, out, s.height, rect.h);
    if (keep) { s.staged!.linear = lin; s.staged!.pack = outPack; }
    return { x, y, tex: out, peakTex: peakDown ? out : res.tex, peakLinear: peakDown, linear: lin, pack: outPack, peakPack: peakDown ? outPack : res.pack };
  }
  /** Records peak detection of an image (nonlinear RGB of the frame's transfer, linear light, or YCoCg-10A2) and its readback. */
  private recordPeak(e: GPUCommandEncoder, c: ColorSpace, tex: GPUTexture, linear: boolean, pack: StagePack): GPUBuffer {
    const mat = masteringSpace(c), prim = mat ? c.hdrPrim! : PRIMARIES[c.primaries];
    // decoded as the map decodes it: the source as inferred for the output (HLG's peak follows an output above 203 cd/m2)
    const u = new Float32Array(28), t = transferParams(inferMap(c, this.targetFor(c))[0]);
    putMat(u, 0, mat ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
    u.set(rgb2xyz(prim)[1], 12);
    u.set([t.a, t.b, t.min, t.max], 16);
    u.set(rgb2xyz(PRIMARIES[c.primaries])[1], 20);
    const ub = this.write("peak-uniform", u.buffer as ArrayBuffer), sb = this.buffer("peak", 384, B().STORAGE | B().COPY_SRC | B().COPY_DST);
    e.clearBuffer(sb);
    const key = pack === "pq" ? "peak-pq-ycocg" : pack === "native" ? `peak-${c.transfer}-ycocg` : "peak-" + (linear ? "linear" : c.transfer);
    this.pass(e, key, [this.view(tex), { buffer: sb }, { buffer: ub }], tex.width, tex.height, 16);
    // Slots are reused while a readback may still be on its way, so readback buffers are separate
    const rb = this.readbacks.pop() ?? this.device.createBuffer({ size: 384, usage: B().COPY_DST | B().MAP_READ });
    e.copyBufferToBuffer(sb, 0, rb, 0, 384);
    return rb;
  }
  private readPeak(rb: GPUBuffer): Promise<PeakMeasurement> {
    return rb.mapAsync(GPUMapMode.READ).then(() => {
      const p = parsePeak(new Uint32Array(rb.getMappedRange()));
      rb.unmap();
      this.readbacks.push(rb);
      return p;
    });
  }
  /**
   * Starts preparing a frame: with rect (where it will be drawn), stages it, so that drawing it is only the color map; HDR
   * frames are measured. Resolves when slot.peak is set, or when the slot has been given another frame.
   */
  measure(s: Slot, rect?: Placed): Promise<void> {
    const c = s.color.color, serial = ++s.serial, peak = this.needsPeak(c);
    s.peak = null; s.scene = null;
    s.measured = false;
    s.seed = this.debandSeed ?? (this.frameNo = (this.frameNo + 1) & 255); // as mpv's frame index (8 bits)
    if (!peak && !rect) { s.measured = true; return Promise.resolve(); }
    this.trimWeights();
    this.dropScratch("scale-y"); // made for draws of frames staged at another size, right after a resize
    if (!rect?.whole) this.dropWhole();
    let e = this.device.createCommandEncoder();
    let img: { tex: GPUTexture; peakTex: GPUTexture; peakLinear: boolean; linear: boolean; pack: StagePack; peakPack: StagePack };
    const whole = peak && this.wholeFor(s, rect); // zoomed: see the standard renderer's
    if (whole) img = this.stage(e, s, whole, false, undefined, WHOLE_PART);
    else if (rect && !(peak && rect.whole)) img = this.stage(e, s, rect, true);
    else { const res = this.toRgb(e, s); img = { tex: res.tex, peakTex: res.tex, peakLinear: false, linear: false, pack: res.pack, peakPack: res.pack }; }
    // mpv measures after downscaling and before upscaling
    const rb = peak ? this.recordPeak(e, c, img.peakTex, img.peakLinear, img.peakPack) : null;
    const read = (rb: GPUBuffer) => this.readPeak(rb).then(p => { if (s.serial === serial) { s.peak = p; s.measured = true; } }, () => { if (s.serial === serial) s.measured = true; });
    this.submit(e, "measure");
    if (peak && rect?.whole) { e = this.device.createCommandEncoder(); this.stage(e, s, rect, true); this.submit(e, "measure"); }
    if (!rb) { s.measured = true; return Promise.resolve(); }
    return read(rb);
  }
  private dropWhole() { this.dropScratch("scale-x" + WHOLE_PART); this.dropScratch("scale-y" + WHOLE_PART); }
  /** Zoomed: the size the whole picture has without zoom, if that is a reduced one, at which HDR is measured. */
  private wholeFor(s: Slot, rect?: Placed) { const r = rect?.whole; return r && (r.w < s.width || r.h < s.height) ? r : undefined; }
  /**
   * Zero-copy hardware path: imports VideoFrame as texture_external, runs rgbPrepass -> merge/scale -> s.staged -> peakDetect
   * in ONE CommandEncoder submit with zero s.rgb texture allocation and zero copy render pass.
   */
  measureExternal(s: Slot, frame: VideoFrame, rect?: Placed): Promise<void> {
    const c = s.color.color, serial = ++s.serial, peak = this.needsPeak(c);
    s.peak = null; s.scene = null;
    s.measured = false;
    s.seed = this.debandSeed ?? (this.frameNo = (this.frameNo + 1) & 255); // as mpv's frame index (8 bits)
    this.trimWeights();
    this.dropScratch("scale-y");
    if (!rect?.whole) this.dropWhole();
    let e = this.device.createCommandEncoder();
    const ext = importExternal(this.device, frame);
    const target = rect ?? { x: 0, y: 0, w: s.width, h: s.height }, apart = peak && !!rect?.whole, whole = apart && this.wholeFor(s, rect);
    const first = () => { const res = this.toRgb(e, s, undefined, ext); return { peakTex: res.tex, peakLinear: false, peakPack: res.pack }; };
    const img = whole ? this.stage(e, s, whole, false, ext, WHOLE_PART) : apart ? first() : this.stage(e, s, target, true, ext);
    const rb = peak ? this.recordPeak(e, c, img.peakTex, img.peakLinear, img.peakPack) : null;
    const read = (rb: GPUBuffer) => this.readPeak(rb).then(p => { if (s.serial === serial) { s.peak = p; s.measured = true; } }, () => { if (s.serial === serial) s.measured = true; });
    this.submit(e, "measure");
    if (apart) { e = this.device.createCommandEncoder(); this.stage(e, s, target, true, ext); this.submit(e, "measure"); }
    if (!rb) { s.measured = true; return Promise.resolve(); }
    return read(rb);
  }
  /** The color map of a slot drawn at rect's size, its peak measured at that size, as if the frame came right after a seek (tests: captures at another size). */
  async mapAt(s: Slot, rect: Placed, extFrame?: VideoFrame): Promise<ColorMap> {
    const c = s.color.color;
    if (!this.needsPeak(c) || s.staged?.key === this.stageKey(s, rect)) return computeColorMap(c, this.targetFor(c), s.peak ? s.scene ?? this.peaks.value : null, this.lut);
    this.trimWeights();
    const e = this.device.createCommandEncoder();
    const ext = extFrame ? importExternal(this.device, extFrame) : undefined;
    const img = this.stage(e, s, rect, false, ext);
    const rb = this.recordPeak(e, c, img.peakTex, img.peakLinear, img.peakPack);
    this.device.queue.submit([e.finish()]);
    const st = new PeakState();
    st.update(await this.readPeak(rb));
    return computeColorMap(c, this.targetFor(c), st.value, this.lut);
  }
  /**
   * Scene state advances once per presented frame, and each frame keeps the state it advanced to. Frames are drawn up to 3
   * ahead: a paused frame redrawn 2 frames before a cut to a bright scene took that scene's state (a mid-grey patch from 185
   * to 140 of 255).
   */
  private mapFor(s: Slot, advance: boolean): ColorMap {
    if (advance && s.peak) s.scene = { ...this.peaks.update(s.peak) };
    const m = computeColorMap(s.color.color, this.targetFor(s.color.color), s.peak ? s.scene ?? this.peaks.value : null, this.lut);
    this.lastMap = m;
    return m;
  }
  /** Advances the scene state for a frame that is not drawn by itself (a blend covers its first refresh). */
  advanceScene(s: Slot) { this.mapFor(s, true); }
  /** Draws a slot into a texture view of size w x h, video placed in rect. advance = false when redrawing the same frame. */
  draw(s: Slot, view: GPUTextureView, format: GPUTextureFormat, w: number, h: number, rect: Placed, o: { advance?: boolean; dither?: number; map?: ColorMap; blend?: { s: Slot; w: number }; extFrame?: VideoFrame; keepStage?: boolean } = {}) {
    this.trimWeights();
    const d = this.device, e = d.createCommandEncoder(), c = s.color.color;
    // a blend takes the state of the frame with the larger share (one map for both)
    const m = o.map ?? (o.blend && o.blend.w >= 0.5 && o.blend.s.scene ? this.mapFor(o.blend.s, false) : this.mapFor(s, o.advance !== false));
    const transfer = c.transfer, src = transferParams(m.src);
    const kept = s.serial > 0 && s.staged?.key === this.stageKey(s, rect);
    const ext = !kept && o.extFrame ? importExternal(d, o.extFrame) : undefined;
    const from = kept ? s.staged! : this.stage(e, s, rect, !!o.keepStage, ext);
    const { tex, linear, pack } = from, [x, y] = kept ? originOf(rect, tex.width, tex.height) : [from.x, from.y], turn = (kept ? rect.turn : from.turn ?? rect.turn) ?? 0; // kept: not as staged, a capture is of the same size elsewhere
    // frame blending: the second frame must be staged at the same size, and drawn the same way
    const b = o.blend, b2 = b && b.s.serial > 0 && b.s.staged?.key === this.stageKey(b.s, rect) && b.s.staged.linear === linear && b.s.staged.pack === pack ? b.s.staged.tex : null;
    if (m.needGamut) this.updateGamut(m);
    const p = new ArrayBuffer(304), f = new Float32Array(p), dst = transferParams(m.dst);
    putMat(f, 0, m.spaceMat); putMat(f, 12, m.rgb2lms); putMat(f, 24, m.lms2rgbSrc); putMat(f, 36, m.lms2rgbDst);
    f.set([src.a, src.b, src.min, src.max], 48);
    f.set(rgb2xyz(PRIMARIES[c.primaries])[1], 52);
    f.set([m.flare, m.kneeIn, m.kneeGain, 0.3, m.exposure, m.gamut.minLuma, m.gamut.maxLuma, m.tone.inputMin, m.tone.inputMax, m.masteringClip, m.masteringPeak], 56);
    const dither = o.dither ?? 0;
    const packBit = pack === "pq" ? 128 : pack === "native" ? 256 : 0;
    new Uint32Array(p)[67] = (m.identity ? 1 : 0) | (m.needTone ? 2 : 0) | (m.needGamut ? 4 : 0) | (m.useSpaceMat ? 8 : 0) | (linear ? 16 : 0) | (this.emulate ? 32 : 0) | (dither ? 64 : 0) | (outGamma(m.dst.transfer) ? 512 : 0) | packBit | turn << 11;
    f.set([dst.a, dst.b, dst.min, dither], 68);
    f.set([x, y, b2 ? b!.w : 0, outGamma(m.dst.transfer)], 72);
    const tone = m.needTone ? this.lut.tone(m.tone) : new Float32Array(256);
    const dp = this.drawPipes.get(transfer + format);
    if (!dp) throw new Error("draw pipeline not prepared: " + transfer + format);
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: this.view(tex) }, { binding: 1, resource: { buffer: this.write("map", p) } }, { binding: 2, resource: { buffer: this.write("tone", tone) } },
      { binding: 3, resource: this.gamutView() }, { binding: 5, resource: this.view(this.noise) }, { binding: 6, resource: this.view(b2 ?? tex) },
    ];
    if (this.filterable) entries.push({ binding: 4, resource: this.smp });
    const r = e.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }], ...this.stamp(b2 ? "blend" : "output") });
    r.setPipeline(dp.pipe);
    r.setBindGroup(0, this.group(dp.layout, entries));
    const x0 = Math.max(0, x), y0 = Math.max(0, y), [tw, th] = shapeOf(tex.width, tex.height, turn);
    r.setScissorRect(x0, y0, Math.max(0, Math.min(w, x + tw) - x0), Math.max(0, Math.min(h, y + th) - y0));
    r.draw(3);
    r.end();
    this.submit(e, "draw");
    return m;
  }
  private stamp(key: string): { timestampWrites?: GPUComputePassTimestampWrites } {
    const p = this.prof;
    if (!p || p.keys.length >= 64) return {};
    p.keys.push(key);
    return { timestampWrites: { querySet: p.qs, beginningOfPassWriteIndex: 2 * p.keys.length - 2, endOfPassWriteIndex: 2 * p.keys.length - 1 } };
  }
  /** Submits, and with profiling on, adds the GPU time of each pass and of the whole submit (under its name). */
  private submit(e: GPUCommandEncoder, name: string) {
    const p = this.prof;
    if (!p || !p.keys.length) { this.device.queue.submit([e.finish()]); if (p) p.keys = []; return; }
    const keys = p.keys, n = keys.length * 2, rb = p.free.pop() ?? this.device.createBuffer({ size: 1024, usage: B().COPY_DST | B().MAP_READ });
    p.keys = [];
    e.resolveQuerySet(p.qs, 0, n, p.resolve, 0);
    e.copyBufferToBuffer(p.resolve, 0, rb, 0, n * 8);
    this.device.queue.submit([e.finish()]);
    rb.mapAsync(GPUMapMode.READ).then(() => {
      const t = new BigInt64Array(rb.getMappedRange(0, n * 8)), add = (k: string, ms: number) => {
        const a = p.acc.get(k) ?? { n: 0, ms: 0, max: 0 };
        a.n++; a.ms += ms; a.max = Math.max(a.max, ms); p.acc.set(k, a);
      };
      let total = 0;
      keys.forEach((k, i) => { const ms = Number(t[2 * i + 1] - t[2 * i]) / 1e6; if (ms >= 0 && ms < 1000) { add(k, ms); total += ms; } });
      add(name, total);
      p.ema.set(name, p.ema.has(name) ? p.ema.get(name)! * 0.9 + total * 0.1 : total);
      rb.unmap(); p.free.push(rb);
    }, () => {});
  }
  /** Recent GPU ms of a kind of submit ("draw", "measure"), if profiling is on and it has run. */
  cost(name: string) { return this.prof?.ema.get(name); }
  /** Average and maximum GPU ms per pass name since the last call. */
  takeProfile() {
    if (!this.prof) return null;
    const o: Record<string, { n: number; avg: number; max: number }> = {};
    for (const [k, a] of this.prof.acc) o[k] = { n: a.n, avg: +(a.ms / a.n).toFixed(3), max: +a.max.toFixed(2) };
    this.prof.acc.clear();
    return o;
  }
  private gamutView() {
    if (!this.gamutTex) this.gamutTex = this.device.createTexture({ size: [2, 2, 2], dimension: "3d", format: "rgba32float", usage: U().TEXTURE_BINDING | U().COPY_DST });
    return this.view(this.gamutTex);
  }
  private updateGamut(m: ColorMap) {
    const key = JSON.stringify(m.gamut);
    if (key === this.gamutKey) return;
    const t = this.gamutTexs.get(key) ?? this.addGamut(key, gamutAhead.get(key) ?? gamutTable(this.lut, m.gamut));
    gamutAhead.clear();
    this.gamutTexs.delete(key); this.gamutTexs.set(key, t); // the most recent last
    this.gamutTex = t;
    this.gamutKey = key;
  }
  /** A gamut table on the GPU, kept with the others; the oldest beyond GAMUT_KEEP go (never the one in use). */
  private addGamut(key: string, f: Float32Array) {
    const [I, C, H] = GAMUT, t = this.device.createTexture({ size: [I, C, H], dimension: "3d", format: "rgba32float", usage: U().TEXTURE_BINDING | U().COPY_DST });
    this.device.queue.writeTexture({ texture: t }, f as Float32Array<ArrayBuffer>, { bytesPerRow: I * 16, rowsPerImage: C }, [I, C, H]);
    this.gamutTexs.set(key, t);
    for (const [k, old] of this.gamutTexs) {
      if (this.gamutTexs.size <= GAMUT_KEEP) break;
      if (k !== this.gamutKey && k !== key) { old.destroy(); this.gamutTexs.delete(k); } // destroyed once the GPU work using it is done
    }
    return t;
  }
  /**
   * Readies the gamut table that target t needs for frames of color c, made by make (off the render thread), so that the draws
   * after setHdrTarget(t) do not wait for it: round 52, a switch held the render worker 150-167 ms and dropped 2-3 frames.
   */
  async prepareTarget(t: ColorSpace, c: ColorSpace, make: (g: ColorMap["gamut"]) => Promise<Float32Array>) {
    const m = computeColorMap(c, t, null, this.lut), key = JSON.stringify(m.gamut); // the peak does not change the gamut table
    if (!m.needGamut || this.gamutTexs.has(key)) return;
    const f = await make(m.gamut);
    if (!this.destroyed && !this.gamutTexs.has(key)) this.addGamut(key, f);
  }
  /** Computes the gamut LUT ahead of time (about 150 ms). */
  prime(c: ColorSpace) { const m = computeColorMap(c, this.targetFor(c), null, this.lut); if (m.needGamut) this.updateGamut(m); }
  /** The output for HDR video from now on (frames drawn before keep theirs: the caller draws again what it shows). */
  setHdrTarget(t: ColorSpace) { this.hdrTarget = t; }
  private targetFor(c: ColorSpace) { return c.transfer === "pq" || c.transfer === "hlg" ? this.hdrTarget : this.target; }
}

export function parsePeak(u: Uint32Array): PeakMeasurement {
  const sum = (k: number) => { let s = 0; for (let i = 0; i < 12; i++) s += u[8 * i + k]; return s; };
  const max = (k: number) => { let s = 0; for (let i = 0; i < 12; i++) s = Math.max(s, u[8 * i + k]); return s; };
  const workgroups = sum(0), active = sum(1), B0 = 1e-6;
  if (!active) return { workgroups, active, avgPq: B0, maxPq: B0, sceneAvgPq: B0, sceneMaxPq: B0, maxYPq: B0 };
  const maxPq = toPq(10000 * max(5) / 65535);
  return { workgroups, active, avgPq: sum(2) / (active * 16383), maxPq, sceneAvgPq: toPq(10000 * sum(3) / (active * 65535)), sceneMaxPq: maxPq, maxYPq: max(4) / 16383 };
}
export { fromPq };

/** Wraps public/wasm/lut.mjs. */
export function wrapLut(M: any): LutModule {
  const p8 = (v: number[]) => { const q = M._malloc(32); M.HEAPF32.set(v, q >> 2); return q; };
  const buf = M._malloc(1024), [I, C, H] = GAMUT;
  return {
    toneAt: (x, t) => M._lp_tone_at(x, t.inputMin, t.inputMax, t.inputAvg, t.outputMin, t.outputMax),
    tone: t => { M._lp_tone(buf, 256, t.inputMin, t.inputMax, t.inputAvg, t.outputMin, t.outputMax); return M.HEAPF32.slice(buf >> 2, (buf >> 2) + 256); },
    gamut: g => {
      const n = I * C * H * 3, o = M._malloc(n * 4), a = p8(g.input), b = p8(g.output);
      M._lp_gamut(o, a, b, g.minLuma, g.maxLuma, I, C, H, 3);
      const r = M.HEAPF32.slice(o >> 2, (o >> 2) + n);
      for (const q of [o, a, b]) M._free(q);
      return r;
    },
    clipGamut: (t, s) => {
      const o = M._malloc(32), a = p8(t), b = p8(s);
      M._lp_clip_gamut(o, a, b);
      const r = Array.from(M.HEAPF32.subarray(o >> 2, (o >> 2) + 8)) as any;
      for (const q of [o, a, b]) M._free(q);
      return r;
    },
  };
}
