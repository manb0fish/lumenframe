// WebGPU renderer: frame slots -> RGB -> peak measurement -> scaling -> color map -> canvas.
import { colorMap, chromaVert, chromaDeconv, DECODE_STRUCT, fillArgs, fillDown, fillList, fillUp, jointChroma, jointPixel, MID, rgbSplit, tileNear, mergePlanes, peakDetect, scalePass, mixOutputs } from "./wgsl.ts";
import {
  type ColorMap, type ColorSpace, LMS2RGB_DV, type Lut, type Mat3, type PeakMeasurement, PeakState, type PeakValues, PRIMARIES, colorSpace, computeColorMap, fromPq, inferMap, masteringSpace, outGamma, rgb2xyz, toPq, transferParams,
} from "./params.ts";
import { originOf, type Placed, shapeOf } from "../core/view.ts";
import { importExternal } from "./external.ts";
import { type Deband, debandChroma, putDeband } from "./deband.ts";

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
export interface Slot {
  planes: GPUTexture[]; interleaved: boolean; rgb?: GPUTexture;
  width: number; height: number; bytes: number;
  color: FrameColor; pts: number; duration: number; peak: PeakMeasurement | null; measured: boolean; serial: number;
  /** The scene state once this frame advanced it: redraws (paused, blended) use it, not the state of frames drawn ahead. */
  scene: PeakValues | null;
  /** The frame staged by measure(): RGB at the output size (linear light when downscaled), for this serial and size. */
  staged?: { tex: GPUTexture; key: string; linear: boolean };
  /** Numbers measured frames, for debanding's grain (color/deband.ts). */
  seed?: number;
}
type PlaneKind = "planes" | "planes-interleaved" | "rgb-planes";
const U = () => GPUTextureUsage, B = () => GPUBufferUsage;
const KR: Record<string, [number, number]> = { "bt.2020-ncl": [0.2627, 0.0593], "bt.709": [0.2126, 0.0722], "bt.601": [0.299, 0.114] };
const GAMUT = [48, 32, 256] as const, GAMUT_KEEP = 3;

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
/** How rgbSplit and the joint passes recover pixels Chrome clipped (struct Clip in color/wgsl.ts). The joint passes model YCgCo only. */
export function clipUniform(c: FrameColor, k = YCGCO_CHROME): ArrayBuffer {
  const buf = new ArrayBuffer(64), f = new Float32Array(buf), u = new Uint32Array(buf);
  const { n, w } = c.dovi ? doviNeutral(c.dovi) : { n: [512, 512], w: [1, 1] }; // YCbCr: gray is the middle code
  const mode = c.recovery ?? 3, ycgco = !c.rgbFrom?.matrix, d = c.dovi;
  f.set([n[0], n[1], w[0], w[1]], 0);
  u[4] = mode >= 1 ? 1 : 0; u[5] = ycgco && mode >= 2 ? 2 : 0; // joint steps: 4 are 3% better, but lose 1% of frames at 4K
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
/** The gamut LUT as rgba32float texels (also made in canvas/gamut.worker.ts, for either renderer). */
export function gamutTable(lut: LutModule, g: ColorMap["gamut"]) {
  const [I, C, H] = GAMUT, rgb = lut.gamut(g), n = I * C * H, f = new Float32Array(n * 4);
  // mpv stores this LUT as 16-bit; P and T are centered on 32768/65535
  for (let k = 0; k < n; k++) { f[4 * k] = rgb[3 * k]; f[4 * k + 1] = rgb[3 * k + 1]; f[4 * k + 2] = rgb[3 * k + 2]; f[4 * k + 3] = 1; }
  return f;
}

export const requestAdapter = () => navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }) ?? Promise.resolve(null);
export interface RendererOptions { adapter?: Promise<GPUAdapter | null>; profile?: boolean; emulate?: boolean; debandSeed?: number; onError?: (message: string) => void; onLost?: (reason: string) => void; target?: ColorSpace; hdrTarget?: ColorSpace; canvasFormat?: GPUTextureFormat }

export class Renderer {
  readonly device: GPUDevice;
  readonly peaks = new PeakState();
  lastMap: ColorMap | null = null;
  destroyed = false;
  private pipes = new Map<string, { layout: GPUBindGroupLayout; pipe: GPUComputePipeline }>();
  private drawPipes = new Map<string, { layout: GPUBindGroupLayout; pipe: GPURenderPipeline }>();
  private scratch = new Map<string, GPUTexture>();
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
  private kinds = new Set<PlaneKind | "rgb">();
  /** The last measured frame's number, 8 bits as mpv's; debandSeed: the same one for every frame (tests). */
  private frameNo = 0;
  private debandSeed?: number;

  static async create(lut: LutModule, o: RendererOptions = {}) {
    const adapter = await (o.adapter ?? requestAdapter());
    if (!adapter) throw new Error("WebGPU is not available");
    const want = (["float32-filterable", "timestamp-query"] as GPUFeatureName[]).filter(f => adapter.features.has(f));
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
    device.onuncapturederror = e => o.onError?.((e as GPUUncapturedErrorEvent).error.message);
    device.lost.then(i => { if (!this.destroyed) o.onLost?.(i.message || i.reason); });
    this.smp = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.noise = device.createTexture({ size: [64, 64], format: "r32float", usage: U().TEXTURE_BINDING | U().COPY_DST });
    if (o.profile && device.features.has("timestamp-query"))
      this.prof = { qs: device.createQuerySet({ type: "timestamp", count: 128 }), resolve: device.createBuffer({ size: 1024, usage: B().QUERY_RESOLVE | B().COPY_SRC }), free: [], keys: [], acc: new Map(), ema: new Map() };
    device.queue.writeTexture({ texture: this.noise }, (noiseAhead ?? blueNoise()) as Float32Array<ArrayBuffer>, { bytesPerRow: 256 }, [64, 64]);
  }
  destroy() { this.destroyed = true; this.device.destroy(); }

  // --- slots ---
  /**
   * Textures written by compute passes are made renderable too (RENDER_ATTACHMENT), never rendered to: WebGPU zeroes a new
   * texture before its first use, and Chrome (D3D12) zeroes one it cannot render to by uploading zeros from the CPU, inside
   * Queue::Submit on its GPU process main thread. Round 33: after a resize at 4K the slots' staged textures (64 MB each)
   * held that thread 100 to 310 ms (Chrome trace), the page's frames too, 6 to 8 dropped frames a resize (test VM).
   */
  private texture(w: number, h: number, format: GPUTextureFormat, usage: number) { return this.device.createTexture({ size: [w, h], format, usage }); }
  freeSlot(s: Slot) { for (const t of s.planes) t.destroy(); s.rgb?.destroy(); s.staged?.tex.destroy(); }
  private newSlot(width: number, height: number, color: FrameColor, planes: GPUTexture[], interleaved: boolean, rgb: GPUTexture | undefined, bytes: number): Slot {
    return { planes, interleaved, rgb, width, height, bytes, color, pts: 0, duration: 0, peak: null, measured: false, serial: 0, scene: null };
  }
  /** True if a slot can take frames of this shape. */
  matches(s: Slot, width: number, height: number, kind: "rgb" | "planes", bytes: number, interleaved = false) {
    return s.width === width && s.height === height && (kind === "rgb") === !!s.rgb && s.bytes === bytes && s.interleaved === interleaved;
  }
  planeSlot(width: number, height: number, color: FrameColor, interleaved: boolean): Slot {
    const bytes = color.depth > 8 ? 2 : 1, f: GPUTextureFormat = bytes === 2 ? "r16uint" : "r8uint", cw = (width + 1) >> 1, ch = (height + 1) >> 1, usage = U().TEXTURE_BINDING | U().COPY_DST;
    const planes = interleaved
      ? [this.texture(width, height, f, usage), this.texture(cw, ch, bytes === 2 ? "rg16uint" : "rg8uint", usage)]
      : [this.texture(width, height, f, usage), this.texture(cw, ch, f, usage), this.texture(cw, ch, f, usage)];
    return this.newSlot(width, height, color, planes, interleaved, undefined, bytes);
  }
  rgbSlot(width: number, height: number, color: FrameColor): Slot {
    return this.newSlot(width, height, color, [], false, this.texture(width, height, "rgba8unorm", U().TEXTURE_BINDING | U().COPY_DST | U().RENDER_ATTACHMENT), 1);
  }
  /** Plane k from memory (rows of p.stride bytes). */
  uploadPlane(s: Slot, k: number, p: PlaneData) {
    const cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1;
    this.device.queue.writeTexture({ texture: s.planes[k] }, p.data as Uint8Array<ArrayBuffer>, { bytesPerRow: p.stride, rowsPerImage: k ? ch : s.height }, k ? [cw, ch] : [s.width, s.height]);
  }
  private importPipe: GPURenderPipeline | null = null;
  /** A hardware frame sampled straight from the decoder's picture (WebGPU external texture) into the slot's RGB. */
  importFrame(s: Slot, frame: VideoFrame) {
    const d = this.device;
    this.importPipe ??= (() => {
      const m = d.createShaderModule({ code: `@group(0) @binding(0) var t: texture_external;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0; return vec4f(p, 0.0, 1.0); }
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return vec4f(textureLoad(t, vec2u(p.xy)).rgb, 1.0); }` });
      return d.createRenderPipeline({ layout: "auto", vertex: { module: m, entryPoint: "vs" }, fragment: { module: m, entryPoint: "fs", targets: [{ format: "rgba8unorm" }] }, primitive: { topology: "triangle-list" } });
    })();
    const ext = importExternal(d, frame);
    const bg = d.createBindGroup({ layout: this.importPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: ext }] });
    const e = d.createCommandEncoder(), p = e.beginRenderPass({ colorAttachments: [{ view: s.rgb!.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }] });
    p.setPipeline(this.importPipe); p.setBindGroup(0, bg); p.draw(3); p.end();
    d.queue.submit([e.finish()]);
  }
  /** A frame's planes as one block (rows a multiple of 256 bytes), written here, then copied into a slot on the GPU. */
  private block: GPUBuffer | null = null;
  /** Bytes [at, at + data.length) of a block of size bytes. */
  writeBlock(size: number, at: number, data: Uint8Array) {
    if (!this.block || this.block.size < size) {
      this.block?.destroy(); // once the copies already queued are done
      this.block = this.device.createBuffer({ size: Math.ceil(size / 4) * 4, usage: B().COPY_DST | B().COPY_SRC });
    }
    this.device.queue.writeBuffer(this.block, at, data as Uint8Array<ArrayBuffer>);
  }
  /** The block into the slot's planes: plane k from byte offset[k] of the block, rows of stride[k] bytes. */
  copyBlock(s: Slot, planes: { offset: number; stride: number }[]) {
    const e = this.device.createCommandEncoder(), cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1;
    planes.forEach((p, k) => e.copyBufferToTexture({ buffer: this.block!, offset: p.offset, bytesPerRow: p.stride, rowsPerImage: k ? ch : s.height }, { texture: s.planes[k] }, k ? [cw, ch] : [s.width, s.height]));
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
  async prepare(kind: PlaneKind | "rgb", transfer: string, hdr: boolean, format: GPUTextureFormat) {
    this.kinds.add(kind);
    const jobs: Promise<void>[] = [], job = (p: Promise<void>) => { jobs.push(p); };
    const uint = { texture: { sampleType: "uint" as const } }, unf = { texture: { sampleType: "unfilterable-float" as const } }, uni = { buffer: { type: "uniform" as const } };
    const st = (f: GPUTextureFormat) => ({ storageTexture: { access: "write-only" as const, format: f } });
    if (kind === "rgb-planes") {
      const ro = { buffer: { type: "read-only-storage" as const } };
      job(this.compute("rgb-split", () => rgbSplit(), [uni, { texture: { sampleType: "float" as const } }, st("r32float"), st("rg32float"), uni, { buffer: { type: "storage" as const } }]));
      job(this.compute("rgb-split-first", () => rgbSplit(1), [uni, { texture: { sampleType: "float" as const } }, st("r32float"), st("rg32float"), uni, { buffer: { type: "storage" as const } }, st("rgba16float")]));
      job(this.compute("rgb-split-fill", () => rgbSplit(2), [uni, { texture: { sampleType: "float" as const } }, st("r32float"), st("rg32float"), uni, ro, unf]));
      job(this.compute("fill-list", () => fillList, [ro, { buffer: { type: "storage" as const } }, uni]));
      job(this.compute("fill-args", () => fillArgs, [ro, ro, { buffer: { type: "storage" as const } }]));
      job(this.compute("fill-down", () => fillDown, [unf, st("rgba16float")]));
      job(this.compute("fill-up", () => fillUp, [unf, unf, st("rgba16float")]));
      job(this.compute("joint-chroma-fill", () => jointChroma(true), [uni, uni, unf, unf, st("rg32float"), unf, ro, unf]));
      job(this.compute("chroma-deconv", () => chromaDeconv, [unf, st("rg32float")]));
      job(this.compute("joint-pixel", () => jointPixel(false), [uni, uni, unf, unf, unf, st("rgba16float"), ro]));
      job(this.compute("joint-luma", () => jointPixel(true), [uni, uni, unf, unf, { storageTexture: { access: "read-write" as const, format: "r32float" as const } }, ro]));
      job(this.compute("tile-near", () => tileNear, [ro, { buffer: { type: "storage" as const } }, uni]));
      job(this.compute("joint-chroma", () => jointChroma(), [uni, uni, unf, unf, st("rg32float"), unf, ro]));
      job(this.compute("vert-float", () => chromaVert(true, true), [uni, unf, unf, st("rg32float")]));
      job(this.compute("merge-float", () => mergePlanes(true), [uni, unf, unf, st(MID), ro]));
    }
    if (kind === "planes" || kind === "planes-interleaved") {
      job(this.compute("vert-" + kind, () => chromaVert(kind === "planes-interleaved"), [uni, uint, uint, st("rg32float")]));
      job(this.compute("merge", () => mergePlanes(), [uni, uint, unf, st(MID), { buffer: { type: "read-only-storage" } }]));
    }
    if (this.debandAsked) job(this.prepareDeband(kind));
    // peaks are measured after downscaling, in linear light, as mpv does; otherwise before scaling
    if (hdr) for (const t of [transfer, "linear"]) job(this.compute("peak-" + t, () => peakDetect(t), [unf, { buffer: { type: "storage" } }, uni]));
    for (const sigmoid of hdr ? [false] : [false, true]) for (const linear of [true, false]) if (linear || !sigmoid) for (const axis of ["x", "y"] as const)
      job(this.compute(`scale-${axis}-${transfer}-${linear}-${sigmoid}`, () => scalePass(axis, { transfer, sigmoid, linear }), [unf, st(MID), uni, { buffer: { type: "read-only-storage" } }]));
    job(this.drawPipe(transfer, format));
    job(this.mixPipe(format));
    await Promise.all(jobs);
  }
  private mixPipes = new Map<GPUTextureFormat, GPURenderPipeline>();
  private mixPipe(format: GPUTextureFormat) {
    return this.once("m:" + format, this.mixPipes.has(format), async () => {
      const module = this.module(mixOutputs);
      this.mixPipes.set(format, await this.device.createRenderPipelineAsync({ layout: "auto", vertex: { module }, fragment: { module, targets: [{ format }] } }));
    });
  }
  /**
   * Frame blending from two finished outputs (round 32): a, the frame on screen, and b, the next, both drawn by draw() at
   * this size; mixed in the light the output encodes, as draw() mixes, and dithered again. A 4K blend through draw() runs the
   * whole color map twice (6.2 ms against 3.2 for a frame, RX 6600 XT); this reads two textures. w = 0: a copied as it is.
   * False if the pipeline is not ready (the caller blends through draw()).
   */
  mixOutputs(a: GPUTexture, b: GPUTexture | null, w: number, view: GPUTextureView, format: GPUTextureFormat, dither = 0) {
    const pipe = this.mixPipes.get(format);
    if (!pipe) return false;
    // the outputs' encoding: the last draw's target (outputs drawn for another target are not kept, render.worker.ts outKey)
    const d = this.device, e = d.createCommandEncoder(), out = this.lastMap?.dst ?? this.target, lin = out.transfer === "linear", g = lin ? 1 : outGamma(out.transfer);
    const bg = d.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: a.createView() }, { binding: 1, resource: (b ?? a).createView() },
      { binding: 2, resource: { buffer: this.write(b ? "mix" : "mix-copy", new Float32Array([b ? w : 0, g ? 0 : transferParams(out).b, dither, b ? 0 : 1, g || 2.4, 1, 0, 0])) } },
      { binding: 3, resource: this.noise.createView() },
    ] });
    const r = e.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }], ...this.stamp(b ? "blend-out" : "out-copy") });
    r.setPipeline(pipe); r.setBindGroup(0, bg); r.draw(3); r.end();
    this.submit(e, "mix");
    return true;
  }
  /** Advances the scene state for a frame that is not drawn by itself (a blend covers its first refresh). */
  advanceScene(s: Slot) { this.mapFor(s, true); }
  /** Whether the last draw() mixed two frames (its second frame was staged). */
  lastBlended = false;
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
      t = this.texture(w, h, format, U().TEXTURE_BINDING | U().STORAGE_BINDING | U().COPY_SRC | U().RENDER_ATTACHMENT);
      this.scratch.set(name, t);
    }
    return t;
  }
  private buffer(name: string, size: number, usage: number) {
    let b = this.buffers.get(name);
    if (!b || b.size < size) { b?.destroy(); b = this.device.createBuffer({ size, usage }); this.buffers.set(name, b); }
    return b;
  }
  private write(name: string, data: ArrayBuffer | Float32Array, usage = B().UNIFORM) {
    const b = this.buffer(name, data.byteLength, usage | B().COPY_DST);
    this.device.queue.writeBuffer(b, 0, data as ArrayBuffer);
    return b;
  }
  private bind(layout: GPUBindGroupLayout, r: GPUBindingResource[]) { return this.device.createBindGroup({ layout, entries: r.map((resource, binding) => ({ binding, resource })) }); }
  private pass(e: GPUCommandEncoder, key: string, r: GPUBindingResource[], w: number, h: number, wg: number) {
    const p = this.pipes.get(key);
    if (!p) throw new Error("pipeline not prepared: " + key);
    const c = e.beginComputePass(this.stamp(key));
    c.setPipeline(p.pipe);
    c.setBindGroup(0, this.bind(p.layout, r));
    c.dispatchWorkgroups(Math.ceil(w / wg), Math.ceil(h / wg));
    c.end();
  }
  /** The fill pyramid (FILL in color/wgsl.ts): levels 1 (half the chroma size) to 1x1, and the fill estimated at each. */
  private fillTextures(cw: number, ch: number) {
    const pyr: GPUTexture[] = [], est: GPUTexture[] = [];
    for (let w = cw, h = ch, l = 1; l === 1 || w > 1 || h > 1; l++) {
      w = (w + 1) >> 1; h = (h + 1) >> 1;
      pyr.push(this.scratchTex(`fill-p${l}`, w, h, "rgba16float")); est.push(this.scratchTex(`fill-e${l}`, w, h, "rgba16float"));
    }
    return { pyr, est };
  }
  /**
   * Chroma of areas clipped high from their surroundings (FILL in color/wgsl.ts): the rest of the fill pyramid, whose level 1
   * the first pass wrote, then the second pass over tiles with a pixel clipped high (before the deconvolution). Returns
   * level 1 of the fill, which the joint steps read. All of it is dispatched indirectly, as fillArgs decides: nothing at all in
   * a frame without a pixel clipped high, and the second pass only over the tiles fillList lists (its shared memory made
   * every workgroup cost).
   */
  private fill(e: GPUCommandEncoder, s: Slot, su: GPUBuffer, ku: GPUBuffer, tiles: GPUBuffer, luma: GPUTexture, blocks: GPUTexture, { pyr, est }: { pyr: GPUTexture[]; est: GPUTexture[] }) {
    const cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1, tw = Math.ceil(cw / 8), th = Math.ceil(ch / 8);
    const wg = (t: { width: number; height: number }) => [Math.ceil(t.width / 8), Math.ceil(t.height / 8), 1];
    const dims = new Uint32Array([...pyr.slice(1).flatMap(wg), ...est.flatMap(wg), 0xffffffff, 0, 0]);
    const L = pyr.length, list = this.buffer("fill-list", 4 * (1 + tw * th), B().STORAGE | B().COPY_DST), args = this.buffer("fill-args", dims.byteLength, B().STORAGE | B().INDIRECT);
    e.clearBuffer(list, 0, 4);
    this.pass(e, "fill-list", [{ buffer: tiles }, { buffer: list }, { buffer: this.write("fill-tiles", new Uint32Array([tw, th, 0, 0]).buffer as ArrayBuffer) }], tw, th, 8);
    this.pass(e, "fill-args", [{ buffer: list }, { buffer: this.write("fill-dims", dims.buffer as ArrayBuffer, B().STORAGE) }, { buffer: args }], dims.length / 3, 1, 64);
    for (let l = 1; l < L; l++) this.indirect(e, "fill-down", [pyr[l - 1].createView(), pyr[l].createView()], args, l - 1);
    for (let l = L - 1; l >= 0; l--) this.indirect(e, "fill-up", [pyr[l].createView(), (est[l + 1] ?? pyr[l]).createView(), est[l].createView()], args, L - 1 + l);
    this.indirect(e, "rgb-split-fill", [{ buffer: su }, s.rgb!.createView(), luma.createView(), blocks.createView(), { buffer: ku }, { buffer: list }, est[0].createView()], args, 2 * L - 1);
    return est[0];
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
  /** Nonlinear RGB of a slot, as a texture (into dst if given). */
  /** Whose picture the scratch texture "rgb" holds: a frame drawn again and again while the view moves is converted once. */
  private rgbOf: { s: Slot; serial: number; deband: boolean; tex: GPUTexture } | null = null;
  private toRgb(e: GPUCommandEncoder, s: Slot, dst?: GPUTexture): GPUTexture {
    if (s.rgb && !s.color.rgbFrom) return s.rgb;
    const o = this.rgbOf;
    if (!dst && o && o.s === s && o.serial === s.serial && s.serial > 0 && o.deband === this.deband && o.tex === this.scratch.get("rgb")) return o.tex;
    const made = this.makeRgb(e, s, dst);
    if (!dst) this.rgbOf = { s, serial: s.serial, deband: this.deband, tex: made };
    return made;
  }
  private makeRgb(e: GPUCommandEncoder, s: Slot, dst?: GPUTexture): GPUTexture {
    const dv = this.write("dovi", s.color.dovi ?? new Float32Array(544), B().STORAGE);
    const du = this.write("decode", decodeUniform(s.width, s.height, s.color, this.emulate, this.debandArgs(s)));
    const chroma = this.scratchTex("chroma", (s.width + 1) >> 1, s.height, "rg32float"), rgb = dst ?? this.scratchTex("rgb", s.width, s.height, MID);
    if (s.rgb) { // a hardware frame: back to planes first (never in place, a slot is drawn more than once)
      const cw = (s.width + 1) >> 1, ch = (s.height + 1) >> 1, luma = this.scratchTex("rgb-luma", s.width, s.height, "r32float");
      const blocks = this.scratchTex("rgb-blocks", cw, ch, "rg32float"), planes = this.scratchTex("rgb-chroma", cw, ch, "rg32float");
      const su = this.write("rgb-split", rgbSplitUniform(s.width, s.height, s.color)), clip = clipUniform(s.color), ku = this.write("rgb-clip", clip);
      const tiles = this.buffer("rgb-tiles", 4 * Math.ceil(cw / 8) * Math.ceil(ch / 8), B().STORAGE);
      const iters = new Uint32Array(clip)[5], ft = iters && new Uint32Array(clip)[7] ? this.fillTextures(cw, ch) : null;
      this.pass(e, ft ? "rgb-split-first" : "rgb-split", [{ buffer: su }, s.rgb.createView(), luma.createView(), blocks.createView(), { buffer: ku }, { buffer: tiles }, ...(ft ? [ft.pyr[0].createView()] : [])], cw, ch, 8);
      const fill = ft ? this.fill(e, s, su, ku, tiles, luma, blocks, ft) : null; // rewrites blocks of tiles clipped high
      this.pass(e, "chroma-deconv", [blocks.createView(), planes.createView()], cw, ch, 8);
      let outPlanes = planes;
      if (iters) { // joint refinement, ping-pong between two chroma textures; luma near clipped pixels rewritten from the final chroma
        const grad = this.scratchTex("rgb-grad", s.width, s.height, "rgba16float");
        const other = this.scratchTex("rgb-chroma2", cw, ch, "rg32float");
        const tw = Math.ceil(cw / 8), th = Math.ceil(ch / 8), near = this.buffer("rgb-near", 4 * tw * th, B().STORAGE);
        this.pass(e, "tile-near", [{ buffer: tiles }, { buffer: near }, { buffer: this.write("tile-size", new Uint32Array([tw, th, 0, 0]).buffer as ArrayBuffer) }], tw, th, 8);
        let a = planes, b = other;
        for (let i = 0; i < iters; i++) {
          this.pass(e, "joint-pixel", [{ buffer: su }, { buffer: ku }, s.rgb.createView(), a.createView(), luma.createView(), grad.createView(), { buffer: near }], s.width, s.height, 8);
          this.pass(e, fill ? "joint-chroma-fill" : "joint-chroma", [{ buffer: su }, { buffer: ku }, a.createView(), grad.createView(), b.createView(), s.rgb.createView(), { buffer: near }, ...(fill ? [fill.createView()] : [])], cw, ch, 8);
          [a, b] = [b, a];
        }
        this.pass(e, "joint-luma", [{ buffer: su }, { buffer: ku }, s.rgb.createView(), a.createView(), luma.createView(), { buffer: near }], s.width, s.height, 8);
        outPlanes = a;
      }
      const cin = this.deband ? this.debandChroma(e, "rgb-planes", du, outPlanes, outPlanes) : outPlanes;
      this.pass(e, "vert-float", [{ buffer: du }, cin.createView(), cin.createView(), chroma.createView()], chroma.width, chroma.height, 8);
      this.pass(e, this.deband ? "merge-float-deband" : "merge-float", [{ buffer: du }, luma.createView(), chroma.createView(), rgb.createView(), { buffer: dv }], s.width, s.height, 8);
      return rgb;
    }
    if (this.deband) {
      const cin = this.debandChroma(e, s.interleaved ? "planes-interleaved" : "planes", du, s.planes[1], s.planes[s.interleaved ? 1 : 2]);
      this.pass(e, "vert-float", [{ buffer: du }, cin.createView(), cin.createView(), chroma.createView()], chroma.width, chroma.height, 8);
      this.pass(e, "merge-deband", [{ buffer: du }, s.planes[0].createView(), chroma.createView(), rgb.createView(), { buffer: dv }], s.width, s.height, 8);
      return rgb;
    }
    this.pass(e, s.interleaved ? "vert-planes-interleaved" : "vert-planes", [{ buffer: du }, s.planes[1].createView(), s.planes[s.interleaved ? 1 : 2].createView(), chroma.createView()], chroma.width, chroma.height, 8);
    this.pass(e, "merge", [{ buffer: du }, s.planes[0].createView(), chroma.createView(), rgb.createView(), { buffer: dv }], s.width, s.height, 8);
    return rgb;
  }
  /** Chroma debanded (cb, cr: its planes, or one texture of both) into a texture at chroma size. */
  private debandChroma(e: GPUCommandEncoder, kind: PlaneKind, du: GPUBuffer, cb: GPUTexture, cr: GPUTexture) {
    const t = this.scratchTex("deband-chroma", cb.width, cb.height, "rg32float");
    this.pass(e, "deband-" + kind, [{ buffer: du }, cb.createView(), cr.createView(), t.createView()], t.width, t.height, 8);
    return t;
  }
  private debandArgs(s: Slot): Deband | null {
    const c = s.color.color;
    return this.deband ? { seed: s.seed ?? 0, hdrPeak: c.transfer === "pq" || c.transfer === "hlg" ? inferMap(c, this.targetFor(c))[0].maxLuma : 0 } : null;
  }
  /** Pipelines of debanding for a kind of frame. */
  private prepareDeband(kind: PlaneKind | "rgb") {
    if (kind === "rgb") return Promise.resolve(); // Chrome's RGB as it is (tests): no planes
    const float = kind === "rgb-planes", uni = { buffer: { type: "uniform" as const } }, unf = { texture: { sampleType: "unfilterable-float" as const } }, tex = float ? unf : { texture: { sampleType: "uint" as const } };
    const to = (format: GPUTextureFormat) => ({ storageTexture: { access: "write-only" as const, format } });
    return Promise.all([
      this.compute("deband-" + kind, () => debandChroma(DECODE_STRUCT, float ? "float" : kind, "rg32float"), [uni, tex, tex, to("rg32float")]),
      this.compute("vert-float", () => chromaVert(true, true), [uni, unf, unf, to("rg32float")]),
      this.compute(float ? "merge-float-deband" : "merge-deband", () => mergePlanes(float, true), [uni, tex, unf, to(MID), { buffer: { type: "read-only-storage" } }]),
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
    if (!on) { this.scratch.get("deband-chroma")?.destroy(); this.scratch.delete("deband-chroma"); }
    return true;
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
  /**
   * A slot's RGB scaled to rect's size (linear light when downscaling), and the unscaled RGB. keep: into the slot's own
   * texture, which draw() then uses as long as the frame and the size are the same. Zoomed (rect.crop), only the part in the canvas is
   * made, the same pixels as of the whole. part: names other scratch textures.
   */
  private stage(e: GPUCommandEncoder, s: Slot, rect: Placed, keep: boolean, part = ""): { tex: GPUTexture; rgb: GPUTexture; linear: boolean } {
    const d = this.device, c = s.color.color, transfer = c.transfer, hdr = transfer === "pq" || transfer === "hlg";
    const scale = rect.w !== s.width || rect.h !== s.height, v = scale && rect.crop || { x: 0, y: 0, w: rect.w, h: rect.h };
    const own = () => {
      let t = s.staged?.tex;
      if (!t || t.width !== v.w || t.height !== v.h) { t?.destroy(); t = this.texture(v.w, v.h, MID, U().TEXTURE_BINDING | U().STORAGE_BINDING | U().RENDER_ATTACHMENT); }
      s.staged = { tex: t, key: this.stageKey(s, rect), linear: false };
      return t;
    };
    if (!scale) {
      if (s.rgb && !s.color.rgbFrom) return { tex: s.rgb, rgb: s.rgb, linear: false }; // nothing to compute
      const rgb = this.toRgb(e, s, keep ? own() : undefined);
      return { tex: rgb, rgb, linear: false };
    }
    const rgb = this.toRgb(e, s);
    const down = rect.w < s.width || rect.h < s.height, sig = !down && !hdr, key = `${transfer}-${down || sig}-${sig}`;
    // the map's source space (draw: m.src) without the peak, which does not change these parameters
    const src = transferParams(inferMap(c, this.targetFor(c))[0]), luma = rgb2xyz(PRIMARIES[c.primaries])[1];
    const mid = this.scratchTex("scale-x" + part, v.w, s.height, MID), out = keep ? own() : this.scratchTex("scale-y" + part, v.w, v.h, MID);
    const step = (axis: "x" | "y", from: GPUTexture, to: GPUTexture, nIn: number, nOut: number, first: number, count: number) => {
      const wk = `${nIn}>${nOut}${down ? "d" : ""}@${first}+${count}`;
      let wt = this.weights.get(wk);
      if (!wt) {
        const { taps, data } = scalerWeights(nIn, nOut, down, first, count);
        wt = { taps, buf: d.createBuffer({ size: data.byteLength, usage: B().STORAGE | B().COPY_DST }) };
        d.queue.writeBuffer(wt.buf, 0, data as Float32Array<ArrayBuffer>);
        this.weights.set(wk, wt);
      }
      const ub = new ArrayBuffer(48), f = new Float32Array(ub);
      f.set([src.a, src.b, src.min, src.max]);
      f.set(luma, 4);
      new Uint32Array(ub).set([wt.taps, nIn], 8);
      this.pass(e, `scale-${axis}-${key}`, [from.createView(), to.createView(), { buffer: this.write("scale-" + axis, ub) }, { buffer: wt.buf }], to.width, to.height, 8);
    };
    step("x", rgb, mid, s.width, rect.w, v.x, v.w);
    step("y", mid, out, s.height, rect.h, v.y, v.h);
    if (keep) s.staged!.linear = down || sig;
    return { tex: out, rgb, linear: down || sig };
  }
  /** Records peak detection of an image (nonlinear RGB of the frame's transfer, or linear light) and its readback. */
  private recordPeak(e: GPUCommandEncoder, c: ColorSpace, tex: GPUTexture, linear: boolean): GPUBuffer {
    const mat = masteringSpace(c), prim = mat ? c.hdrPrim! : PRIMARIES[c.primaries];
    // decoded as the map decodes it: the source as inferred for the output (HLG's peak follows an output above 203 cd/m2)
    const u = new Float32Array(28), t = transferParams(inferMap(c, this.targetFor(c))[0]);
    putMat(u, 0, mat ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
    u.set(rgb2xyz(prim)[1], 12);
    u.set([t.a, t.b, t.min, t.max], 16);
    u.set(rgb2xyz(PRIMARIES[c.primaries])[1], 20);
    const ub = this.write("peak-uniform", u.buffer as ArrayBuffer), sb = this.buffer("peak", 384, B().STORAGE | B().COPY_SRC | B().COPY_DST);
    e.clearBuffer(sb);
    this.pass(e, "peak-" + (linear ? "linear" : c.transfer), [tex.createView(), { buffer: sb }, { buffer: ub }], tex.width, tex.height, 16);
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
    s.seed = this.debandSeed ?? (this.frameNo = (this.frameNo + 1) & 255); // as mpv's frame index (8 bits)
    s.measured = false;
    if (!peak && !rect) { s.measured = true; return Promise.resolve(); }
    this.trimWeights();
    let e = this.device.createCommandEncoder();
    let img: { tex: GPUTexture; rgb: GPUTexture; linear: boolean } = { tex: s.rgb!, rgb: s.rgb!, linear: false };
    // zoomed: the whole picture is measured, at the size it has without zoom, or its brightness would change with the part looked at
    const whole = peak && rect?.whole;
    if (whole && (whole.w < s.width || whole.h < s.height)) img = this.stage(e, s, whole, false, "-whole");
    else if (rect && !whole) img = this.stage(e, s, rect, true);
    else img.tex = img.rgb = this.toRgb(e, s);
    // mpv measures after downscaling and before upscaling
    const rb = peak ? (img.linear && img.tex !== img.rgb ? this.recordPeak(e, c, img.tex, true) : this.recordPeak(e, c, img.rgb, false)) : null;
    const read = (rb: GPUBuffer) => this.readPeak(rb).then(p => { if (s.serial === serial) { s.peak = p; s.measured = true; } }, () => { if (s.serial === serial) s.measured = true; });
    this.submit(e, "measure");
    if (whole) { e = this.device.createCommandEncoder(); this.stage(e, s, rect, true); this.submit(e, "measure"); }
    if (!rb) { s.measured = true; return Promise.resolve(); }
    return read(rb);
  }
  /** The color map of a slot drawn at rect's size, its peak measured at that size, as if the frame came right after a seek (tests: captures at another size). */
  async mapAt(s: Slot, rect: Placed, target?: ColorSpace): Promise<ColorMap> {
    const c = s.color.color, to = target ?? this.targetFor(c);
    if (!this.needsPeak(c) || s.staged?.key === this.stageKey(s, rect)) return computeColorMap(c, to, s.peak ? s.scene ?? this.peaks.value : null, this.lut);
    this.trimWeights();
    const e = this.device.createCommandEncoder(), img = this.stage(e, s, rect, false);
    const rb = img.linear && img.tex !== img.rgb ? this.recordPeak(e, c, img.tex, true) : this.recordPeak(e, c, img.rgb, false);
    this.device.queue.submit([e.finish()]);
    const st = new PeakState();
    st.update(await this.readPeak(rb));
    return computeColorMap(c, to, st.value, this.lut);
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
  /** Draws a slot into a texture view of size w x h, video placed in rect. advance = false when redrawing the same frame. */
  draw(s: Slot, view: GPUTextureView, format: GPUTextureFormat, w: number, h: number, rect: Placed, o: { advance?: boolean; dither?: number; map?: ColorMap; blend?: { s: Slot; w: number }; keepStage?: boolean } = {}) {
    this.trimWeights();
    const d = this.device, e = d.createCommandEncoder(), c = s.color.color;
    // a blend takes the state of the frame with the larger share (one map for both)
    const m = o.map ?? (o.blend && o.blend.w >= 0.5 && o.blend.s.scene ? this.mapFor(o.blend.s, false) : this.mapFor(s, o.advance !== false));
    const transfer = c.transfer, src = transferParams(m.src);
    const kept = s.serial > 0 && s.staged?.key === this.stageKey(s, rect);
    // Staged here (the frame was measured at another size: a resize): kept for the frame's next draws at this size (round 33;
    // before, every draw of it staged again, 4K: up to 20 ms a draw on the test VM). keepStage false: a one-off size (captures).
    const { tex, linear } = kept ? s.staged! : this.stage(e, s, rect, o.keepStage !== false && s.serial > 0);
    const turn = rect.turn ?? 0, [x, y] = originOf(rect, tex.width, tex.height); // not as staged: a capture is of the same size elsewhere
    // frame blending: the second frame must be staged at the same size, and drawn the same way
    const b = o.blend, b2 = b && b.s.serial > 0 && b.s.staged?.key === this.stageKey(b.s, rect) && b.s.staged.linear === linear ? b.s.staged.tex : null;
    this.lastBlended = !!b2;
    if (m.needGamut) this.updateGamut(m);
    const p = new ArrayBuffer(304), f = new Float32Array(p), dst = transferParams(m.dst);
    putMat(f, 0, m.spaceMat); putMat(f, 12, m.rgb2lms); putMat(f, 24, m.lms2rgbSrc); putMat(f, 36, m.lms2rgbDst);
    f.set([src.a, src.b, src.min, src.max], 48);
    f.set(rgb2xyz(PRIMARIES[c.primaries])[1], 52);
    f.set([m.flare, m.kneeIn, m.kneeGain, 0.3, m.exposure, m.gamut.minLuma, m.gamut.maxLuma, m.tone.inputMin, m.tone.inputMax, m.masteringClip, m.masteringPeak], 56);
    const dither = o.dither ?? 0;
    new Uint32Array(p)[67] = (m.identity ? 1 : 0) | (m.needTone ? 2 : 0) | (m.needGamut ? 4 : 0) | (m.useSpaceMat ? 8 : 0) | (linear ? 16 : 0) | (this.emulate ? 32 : 0) | (dither ? 64 : 0) | (outGamma(m.dst.transfer) ? 512 : 0) | (m.dst.transfer === "linear" ? 1024 : 0) | turn << 11;
    f.set([dst.a, dst.b, dst.min, dither], 68);
    f.set([x, y, b2 ? b!.w : 0, outGamma(m.dst.transfer)], 72);
    const tone = m.needTone ? this.lut.tone(m.tone) : new Float32Array(256);
    const dp = this.drawPipes.get(transfer + format);
    if (!dp) throw new Error("draw pipeline not prepared: " + transfer + format);
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: tex.createView() }, { binding: 1, resource: { buffer: this.write("map", p) } }, { binding: 2, resource: { buffer: this.write("tone", tone) } },
      { binding: 3, resource: this.gamutView() }, { binding: 5, resource: this.noise.createView() }, { binding: 6, resource: (b2 ?? tex).createView() },
    ];
    if (this.filterable) entries.push({ binding: 4, resource: this.smp });
    const r = e.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }], ...this.stamp(b2 ? "blend" : "output") });
    r.setPipeline(dp.pipe);
    r.setBindGroup(0, d.createBindGroup({ layout: dp.layout, entries }));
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
    return this.gamutTex.createView();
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
  private targetFor(c: ColorSpace) { return this.hdrTarget.transfer === "linear" /* its canvas, whatever comes */ || c.transfer === "pq" || c.transfer === "hlg" ? this.hdrTarget : this.target; }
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
