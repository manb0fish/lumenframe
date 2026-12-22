// Debanding as mpv does it (--deband at its default strength): libplacebo's pl_shader_deband (src/shaders/sampling.c;
// revisions in tools/mpv-probe/README.md). Per plane, before chroma upsampling: four samples at a random distance (up to
// RADIUS) and angle around the pixel, mirrored; their mean replaces the pixel where it differs by no more than the threshold;
// then grain, fading toward the plane's black (luma) or gray (chroma). The random numbers are pcg3d's, seeded with the pixel's
// position and a frame number, so the grain moves from frame to frame.
// As mpv does, luma is debanded in the pass that merges the planes (debandLuma) and chroma in a pass of its own, at chroma
// size (debandChroma). Checked against mpv-probe recordings of two banding clips (tools/mpv-probe/build/mkdeband.py) with
// mpv's frame seed (1 for the first frame it renders). Two roundings of mpv's are not copied: its 16-bit float texture for
// debanded chroma (emulated for validation only, halfCodes), and its choice for a pixel exactly 3 codes of 10-bit video from
// the mean of its samples, which float rounding makes there: its threshold is 3/65536, 3 codes are 3/65535. Here such a pixel
// is always kept.

// mpv's defaults as shares of the signal: --deband-range=16 (pixels), --deband-threshold=48 and --deband-grain=32, which are 3
// and 4 codes of 10-bit video, 0.75 and 1 of 8-bit. One step (--deband-iterations=1).
const RADIUS = 16, THRESHOLD = 48 / 16384, GRAIN = 32 / 8192;

/** Fields at the end of struct Decode (color/wgsl.ts, color/wgsl-lean.ts), after taps: float index 84 on. */
export const DEBAND_FIELDS = /* wgsl */ `
  db: vec4f,                       // debanding, in codes: threshold, grain, and the luma and chroma the grain fades toward
  unit: f32,                       // one code as libplacebo normalizes the plane (halfCodes)
  db_seed: u32,                    // the frame's seed`;

/**
 * The plane's normalized value of one code (pl_color_repr_normalize, for planes in 8-bit textures up to 8 bits and 16-bit
 * above, as mpv uploads them): limited range keeps the texture's scale, full range stretches to the bit depth.
 */
export function codeUnit(depth: number, full: boolean) {
  if (depth <= 8) return 1 / 255;
  return full ? 1 / (2 ** depth - 1) : 2 ** (16 - depth) / 65535;
}
/** A frame to deband: its seed, and for PQ and HLG the source's peak as the map infers it (cd/m2), else 0. */
export interface Deband { seed: number; hdrPeak: number }
/** Writes the fields into a Decode uniform; unit is needed without debanding too. */
export function putDeband(buf: ArrayBuffer, depth: number, full: boolean, d: Deband | null) {
  const f = new Float32Array(buf), unit = codeUnit(depth, full), black = full ? 0 : 2 ** (depth - 4), gray = 2 ** (depth - 1);
  f[88] = unit;
  if (!d) return;
  // libplacebo divides the grain by an HDR source's peak over 203 cd/m2 (renderer.c plane_deband)
  f.set([THRESHOLD / unit, GRAIN / unit / (d.hdrPeak ? d.hdrPeak / 203 : 1), black, gray], 84);
  new Uint32Array(buf)[89] = d.seed;
}

// pcg3d: sh_prng of libplacebo's shaders.c. tap: the nearest texel, from coordinates rounded to 1/256 as D3D11 samplers round them.
const COMMON = /* wgsl */ `
fn pcg3d(s: ptr<function, vec3u>) -> vec3f {
  var v = *s*1664525u + vec3u(1013904223u);
  v.x += v.y*v.z; v.y += v.z*v.x; v.z += v.x*v.y;
  v ^= v >> vec3u(16u);
  v.x += v.y*v.z; v.y += v.z*v.x; v.z += v.x*v.y;
  *s = v;
  return vec3f(v >> vec3u(8u))*(1.0/16777216.0); }
fn tap(c: vec2f, n: vec2i) -> vec2i { return clamp(vec2i(floor(round(c*256.0)/256.0)), vec2i(0), n - 1); }`;
/** deband(p, n): pixel p of a plane of size n, in codes. load(q): the plane at q (vec2i), in codes; chroma's two components
 *  share the sample positions (mpv debands U and V merged into one texture). */
const debandFn = (T: "f32" | "vec2f", load: (q: string) => string, neutral: string, rnd: string) => /* wgsl */ `${COMMON}
fn deband(p: vec2i, n: vec2i) -> ${T} {
  var st = vec3u(vec2u(p), D.db_seed); let c = vec2f(p) + 0.5; let v = ${load("p")};
  let r = pcg3d(&st); let a = r.y*6.283185307179586; let d = r.x*${RADIUS}.0*vec2f(cos(a), sin(a)); let e = vec2f(-d.x, d.y);
  let mean = (${load("tap(c + d, n)")} + ${load("tap(c + e, n)")} + ${load("tap(c - d, n)")} + ${load("tap(c - e, n)")})*0.25;
  let o = select(mean, v, abs(v - mean) > ${T}(D.db.x));
  return o + min(abs(o - ${neutral}), ${T}(D.db.y))*(pcg3d(&st).${rnd} - 0.5); }`;
/** WGSL: deband() for the luma texture of a merge pass (integer codes, or float ones). */
export const debandLuma = (float: boolean) => debandFn("f32", q => `${float ? "" : "f32"}(textureLoad(luma, ${q}, 0).r)`, "D.db.z", "x");
/**
 * The chroma pass: planes (two, or one of both components) or float codes into a float texture, codes less bias (as float
 * chroma is stored: color/wgsl-lean.ts). struct: the renderer's Decode.
 */
export const debandChroma = (struct: string, from: "planes" | "planes-interleaved" | "float", to: "rg16float" | "rg32float", bias = 0) => /* wgsl */ `${struct}
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) var cb: texture_2d<${from === "float" ? "f32" : "u32"}>; @group(0) @binding(2) var cr: texture_2d<${from === "float" ? "f32" : "u32"}>;
@group(0) @binding(3) var dst: texture_storage_2d<${to}, write>;
${debandFn("vec2f", q => from === "planes" ? `vec2f(f32(textureLoad(cb, ${q}, 0).r), f32(textureLoad(cr, ${q}, 0).r))` : `(vec2f(textureLoad(cb, ${q}, 0).rg)${from === "float" && bias ? ` + ${bias}.0` : ""})`, "D.db.w", "xy")}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= D.chroma)) { return; }
  var c = deband(vec2i(id.xy), vec2i(D.chroma));
  if ((D.flags & 2u) != 0u) { c = ${halfCodes("c")}; }
  textureStore(dst, id.xy, vec4f(c - ${bias}.0, 0, 0)); }`;
/** Two values in codes as mpv's 16-bit float textures hold them, truncated at the plane's normalized scale (validation only). */
export function halfCodes(v: string) { return `(bitcast<vec2f>(bitcast<vec2u>(${v}*D.unit) & vec2u(0xffffe000u))/D.unit)`; }
