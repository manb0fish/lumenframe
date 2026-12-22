// Shaders. All arithmetic is 32-bit float; intermediate scale strips are 16-bit float (MID) and staged textures default to
// YCoCg-PQ-10A2 in rgb10a2unorm (4 B/px, adaptive 2-bit chroma scale -> 12-13 bit chroma precision) when texture-formats-tier1 is available.
/** Format of linear intermediate scale strips (and the staged format unless compact staging is on and tier1 is available). */
export const MID = "rgba16float";
/** Compact 4-byte/pixel staged format (requires texture-formats-tier1 for STORAGE_BINDING). */
export const STAGED_COMPACT = "rgb10a2unorm";
// Everything that can change per frame is in buffers, so no pipeline is compiled during playback.
import { DEBAND_FIELDS, debandLuma, halfCodes } from "./deband.ts";

const COMMON = /* wgsl */ `
const M1: f32 = 0.1593017578125; const M2: f32 = 78.84375; const C1: f32 = 0.8359375; const C2: f32 = 18.8515625; const C3: f32 = 18.6875;
const W203: f32 = 0.0203; // 203 / 10000
fn pq_eotf(v: vec3f) -> vec3f { let x = pow(clamp(v, vec3f(0), vec3f(1)), vec3f(1/M2)); return pow(max(x - C1, vec3f(0)) / (C2 - C3*x), vec3f(1/M1)); }
fn pq_oetf(v: vec3f) -> vec3f { let x = pow(max(v, vec3f(0)), vec3f(M1)); return pow((C1 + C2*x)/(1 + C3*x), vec3f(M2)); }
`;

// YCoCg-PQ-10A2: encodes [0, 1] nonlinear RGB into rgb10a2unorm with the 2 alpha bits selecting a 2-bit adaptive chroma
// scale {1/16, 1/8, 1/4, 1/2} and exact-zero neutral center 512/1023 -> 12-13 bit chroma precision, zero neutral tint.
const YCOCG_HELPER = /* wgsl */ `
const YCOCG_C0: f32 = 512.0 / 1023.0;
const YCOCG_K: f32 = 1022.0 / 1023.0;
fn pack_ycocg10a2(rgb: vec3f) -> vec4f {
  let p = clamp(rgb, vec3f(0.0), vec3f(1.0));
  let co = (p.r - p.b) * 0.5; let t = p.b + co; let cg = (p.g - t) * 0.5; let y = t + cg;
  let cm = max(abs(co), abs(cg));
  let e = select(select(select(3.0, 2.0, cm <= 0.25), 1.0, cm <= 0.125), 0.0, cm <= 0.0625);
  let inv2s = exp2(3.0 - e) * YCOCG_K;
  return vec4f(y, co * inv2s + YCOCG_C0, cg * inv2s + YCOCG_C0, e / 3.0);
}
fn unpack_ycocg10a2(v: vec4f) -> vec3f {
  let s2 = exp2(round(v.a * 3.0) - 3.0) / YCOCG_K;
  let co = (v.g - YCOCG_C0) * s2; let cg = (v.b - YCOCG_C0) * s2; let t = v.r - cg;
  return clamp(vec3f(t + co, v.r + cg, t - co), vec3f(0.0), vec3f(1.0));
}`;

const F16_HELPER = /* wgsl */ `
fn f16_3(v: vec3f) -> vec3f {
  let a = unpack2x16float(pack2x16float(v.xy));
  let b = unpack2x16float(pack2x16float(vec2f(v.z, 0.0)));
  return vec3f(a.x, a.y, b.x);
}`;

// --- planes to RGB ---
export const DECODE_STRUCT = /* wgsl */ `
struct Decode {
  size: vec2u, chroma: vec2u,      // luma and chroma size
  shift: vec2f,                    // chroma position, in luma pixels
  flags: u32,                      // 1 Dolby Vision, 2 emulate 16-bit float truncation (validation only)
  depth_max: f32,                  // 2^depth - 1
  mat: mat3x3f, off: vec3f,        // RGB = mat * (code - off)
  dv_nonlinear: mat3x3f, dv_offset: vec3f, dv_linear: mat3x3f,
  taps: array<vec4f, 8>,           // chroma filter weights per axis (x, y) and phase (even, odd): w0-w3, then w4, w5, base${DEBAND_FIELDS}
};`;

function chromaWeights() {
  // 6-tap Lanczos-3, as mpv's default chroma upscaler; two phases per axis, computed from the chroma shift (chromaTaps)
  return /* wgsl */ `
struct Taps { base: i32, w: array<f32, 6> };
fn taps(n: u32, axis: u32) -> Taps {
  let a = D.taps[4u*axis + 2u*n]; let c = D.taps[4u*axis + 2u*n + 1u]; var t: Taps;
  t.base = i32(c.z); t.w = array<f32, 6>(a.x, a.y, a.z, a.w, c.x, c.y); return t; }`;
}

function chromaLoadExpr(mode: "planes" | "planes-interleaved" | "float", chromaBias = 0) {
  if (mode === "planes") return "vec2f(f32(textureLoad(cb, p, 0).r), f32(textureLoad(cr, p, 0).r))";
  if (mode === "float" && chromaBias) return `(vec2f(textureLoad(cb, p, 0).rg) + vec2f(${chromaBias}.0))`;
  return "vec2f(textureLoad(cb, p, 0).rg)";
}

const srcVar = (name: string, ext: boolean) => ext ? `var ${name}: texture_external;` : `var ${name}: texture_2d<f32>;`;
const srcRgb = (name: string, coord: string, ext: boolean) => ext ? `textureLoad(${name}, ${coord}).rgb` : `textureLoad(${name}, ${coord}, 0).rgb`;
const stageFmt = (compact: boolean) => compact ? STAGED_COMPACT : MID;
const storeStage = (expr: string, compact: boolean) => compact ? `pack_ycocg10a2(${expr})` : `vec4f(${expr}, 1.0)`;

/** Direct copy from hardware texture_external into staged RGB (when hwPlanes === 0 / no rgbFrom recovery). */
export const copyExt = (compact: boolean) => /* wgsl */ `${compact ? YCOCG_HELPER : ""}
@group(0) @binding(0) var src: texture_external;
@group(0) @binding(1) var dst: texture_storage_2d<${stageFmt(compact)}, write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(dst); if (id.x >= size.x || id.y >= size.y) { return; }
  textureStore(dst, id.xy, ${storeStage("textureLoad(src, id.xy).rgb", compact)}); }`;

/** Fused vertical + horizontal chroma upsampling and matrix / Dolby Vision merge, eliminating the intermediate chroma texture.
 *  deband: luma debanded here (color/deband.ts), read from its plane (u32) or a luma texture (f32); chroma, debanded before, is
 *  then "float" whatever the mode of the frame. */
export const mergePlanesFused = (mode: "planes" | "planes-interleaved" | "float", compact = false, chromaBias = 0, deband?: "u32" | "f32") => /* wgsl */ `${COMMON}${compact ? YCOCG_HELPER : ""}${DECODE_STRUCT}${chromaWeights()}
@group(0) @binding(0) var<uniform> D: Decode;
@group(0) @binding(1) var luma: texture_2d<${deband ?? (mode === "float" ? "f32" : "u32")}>;
@group(0) @binding(2) var cb: texture_2d<${mode === "float" ? "f32" : "u32"}>;
@group(0) @binding(3) var cr: texture_2d<${mode === "float" ? "f32" : "u32"}>;
@group(0) @binding(4) var dst: texture_storage_2d<${stageFmt(compact)}, write>;
@group(0) @binding(5) var<storage, read> dv: array<f32>;
${DOVI}
${deband ? debandLuma(deband === "f32") : ""}
var<workgroup> sh_ch: array<vec2f, 112>;
@compute @workgroup_size(16,8) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u) {
  let c_min = min(taps(0u, 0u).base, taps(1u, 0u).base);
  let cx0 = i32(wg.x * 8u) + c_min;
  if (li < 112u) {
    let sy = li / 14u; let sx = li % 14u; let ly = wg.y * 8u + sy;
    if (ly < D.size.y) {
      let cx = clamp(cx0 + i32(sx), 0, i32(D.chroma.x) - 1);
      let tv = taps(ly & 1u, 1u); let bv = i32(ly >> 1u) + tv.base; let hi_y = i32(D.chroma.y) - 1;
      var ov = vec2f(0);
      for (var k = 0; k < 6; k++) { let p = vec2i(cx, clamp(bv + k, 0, hi_y)); ov += tv.w[k] * ${chromaLoadExpr(mode, chromaBias)}; }
      if ((D.flags & 2u) != 0u) { ov = ${halfCodes("ov")}; }
      sh_ch[li] = ov;
    }
  }
  workgroupBarrier();
  if (id.x >= D.size.x || id.y >= D.size.y) { return; }
  let th = taps(id.x & 1u, 0u); let bh = i32(id.x >> 1u) + th.base; let row = lid.y * 14u;
  var o = vec2f(0);
  for (var k = 0; k < 6; k++) { o += th.w[k] * sh_ch[row + u32(bh + k - cx0)]; }
  let c = vec3f(${deband ? "deband(vec2i(id.xy), vec2i(D.size))" : "f32(textureLoad(luma, id.xy, 0).r)"}, o); var rgb: vec3f;
  if ((D.flags & 1u) != 0u) { let sig = D.dv_nonlinear * (reshape(c / (D.depth_max + 1.0)) - D.dv_offset); rgb = pq_oetf(D.dv_linear * pq_eotf(sig)); }
  else { rgb = D.mat * (c - D.off); }
  textureStore(dst, id.xy, ${storeStage("rgb", compact)}); }`;

/** Fused chromaVert + mergePlanes + horizontal linear downscale (ratio <= 4), eliminating both chroma and full-res rgb textures.
 *  deband: as in mergePlanesFused. */
export const mergeScaleX = (mode: "planes" | "planes-interleaved" | "float", transfer: string, emulateMid16 = false, chromaBias = 0, deband?: "u32" | "f32") => /* wgsl */ `${COMMON}${DECODE_STRUCT}${chromaWeights()}${emulateMid16 ? F16_HELPER : ""}
struct ScaleP { lin: vec4f, luma: vec4f, taps: u32, n_in: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var<uniform> D: Decode;
@group(0) @binding(1) var luma: texture_2d<${deband ?? (mode === "float" ? "f32" : "u32")}>;
@group(0) @binding(2) var cb: texture_2d<${mode === "float" ? "f32" : "u32"}>;
@group(0) @binding(3) var cr: texture_2d<${mode === "float" ? "f32" : "u32"}>;
@group(0) @binding(4) var dst: texture_storage_2d<${MID}, write>;
@group(0) @binding(5) var<storage, read> dv: array<f32>;
@group(0) @binding(6) var<uniform> U: ScaleP;
@group(0) @binding(7) var<storage, read> w: array<f32>;
${DOVI}
${linearize(transfer, "U.lin", "U.luma.xyz")}
${deband ? debandLuma(deband === "f32") : ""}
var<workgroup> sh_ch: array<vec2f, 176>;
var<workgroup> sh_rgb: array<vec4f, 288>;
var<workgroup> w_lx: vec2i;
@compute @workgroup_size(16,4) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u) {
  let out_size = textureDimensions(dst);
  if (li == 0u) {
    let ox0 = wg.x * 16u; let ox1 = min(ox0 + 15u, out_size.x - 1u);
    let f0 = i32(w[ox0 * (U.taps + 1u)]);
    let f1 = i32(w[ox1 * (U.taps + 1u)]) + i32(U.taps) - 1;
    w_lx = vec2i(clamp(f0, 0, i32(D.size.x) - 1), clamp(f1, 0, i32(D.size.x) - 1));
  }
  let lx_bounds = workgroupUniformLoad(&w_lx);
  let lx_min = lx_bounds.x; let lx_max = lx_bounds.y;
  let luma_span = u32(lx_max - lx_min + 1);
  let c_min = min(taps(0u, 0u).base, taps(1u, 0u).base);
  let c_max = max(taps(0u, 0u).base, taps(1u, 0u).base);
  let cx0 = (lx_min >> 1u) + c_min;
  let cx_span = u32(((lx_max >> 1u) + c_max + 5) - cx0 + 1);
  let total_ch = cx_span * 4u;
  let y_base = U.pad0 + wg.y * 4u;
  let max_y = select(out_size.y, U.pad1, U.pad1 > 0u);
  for (var idx = li; idx < total_ch; idx += 64u) {
    let sy = idx / cx_span; let sx = idx % cx_span; let ly = y_base + sy;
    if (ly < D.size.y) {
      let cx = clamp(cx0 + i32(sx), 0, i32(D.chroma.x) - 1);
      let tv = taps(ly & 1u, 1u); let bv = i32(ly >> 1u) + tv.base; let hi_y = i32(D.chroma.y) - 1;
      var ov = vec2f(0);
      for (var k = 0; k < 6; k++) { let p = vec2i(cx, clamp(bv + k, 0, hi_y)); ov += tv.w[k] * ${chromaLoadExpr(mode, chromaBias)}; }
      if ((D.flags & 2u) != 0u) { ov = ${halfCodes("ov")}; }
      sh_ch[sy * 44u + sx] = ov;
    }
  }
  workgroupBarrier();
  let total_px = luma_span * 4u;
  for (var idx = li; idx < total_px; idx += 64u) {
    let sy = idx / luma_span; let sx = idx % luma_span; let ly = y_base + sy; let lx = u32(lx_min) + sx;
    if (ly < D.size.y) {
      let th = taps(lx & 1u, 0u); let bh = i32(lx >> 1u) + th.base; let row = sy * 44u;
      var o = vec2f(0);
      for (var k = 0; k < 6; k++) { o += th.w[k] * sh_ch[row + u32(bh + k - cx0)]; }
      let c = vec3f(${deband ? "deband(vec2i(i32(lx), i32(ly)), vec2i(D.size))" : "f32(textureLoad(luma, vec2u(lx, ly), 0).r)"}, o); var rgb: vec3f;
      if ((D.flags & 1u) != 0u) { let sig = D.dv_nonlinear * (reshape(c / (D.depth_max + 1.0)) - D.dv_offset); rgb = pq_oetf(D.dv_linear * pq_eotf(sig)); }
      else { rgb = D.mat * (c - D.off); }
      sh_rgb[sy * 72u + sx] = vec4f(linearize(${emulateMid16 ? "f16_3(rgb)" : "rgb"}), 0.0);
    }
  }
  workgroupBarrier();
  if (id.x >= out_size.x || id.y >= max_y) { return; }
  let row = id.x * (U.taps + 1u); let first = i32(w[row]); let srow = lid.y * 72u; var c = vec3f(0);
  for (var k = 0u; k < U.taps; k++) {
    let q = clamp(first + i32(k), 0, i32(U.n_in) - 1);
    c += w[row + 1u + k] * sh_rgb[srow + u32(q - lx_min)].rgb;
  }
  textureStore(dst, id.xy, vec4f(c, 1)); }`;

const DOVI = /* wgsl */ `
// Dolby Vision reshaping. Layout of dv: see hevc_dovi in native/hevc.c. Pivots are compared as exact 32-bit floats.
fn reshape(s: vec3f) -> vec3f {
  var sig = s; var o: vec3f;
  for (var k = 0u; k < 3u; k++) { let b = 32u + 168u*k; let n = u32(dv[b]); if (n >= 2u) { sig[k] = clamp(sig[k], dv[b + 1u], dv[b + n]); } }
  for (var k = 0u; k < 3u; k++) {
    let b = 32u + 168u*k; let n = u32(dv[b]);
    if (n < 2u) { o[k] = sig[k]; continue; }
    var seg = 0u; for (var i = 1u; i + 1u < n; i++) { if (sig[k] >= dv[b + 1u + i]) { seg = i; } }
    let g = b + 12u + 4u*seg; let order = u32(dv[g + 3u]); var v: f32;
    if (order == 0u) { v = (dv[g + 2u]*sig[k] + dv[g + 1u])*sig[k] + dv[g]; }
    else {
      v = dv[g]; let m = b + 44u + 21u*u32(dv[g + 1u]); let q = vec4f(sig.x*sig.y, sig.x*sig.z, sig.y*sig.z, sig.x*sig.y*sig.z); var a = sig; var c = q;
      for (var j = 0u; j < order; j++) { let w = m + 7u*j;
        v += dot(a, vec3f(dv[w], dv[w + 1u], dv[w + 2u])) + dot(c, vec4f(dv[w + 3u], dv[w + 4u], dv[w + 5u], dv[w + 6u])); a *= sig; c *= q; }
    }
    o[k] = clamp(v, 0.0, 1.0);
  }
  return o; }`;

// --- Planes from a hardware frame ---
// Chrome converts the planes to 8-bit RGB with the matrix the stream names (Dolby Vision 5 is declared YCgCo, see
// io/hevc-sps.ts), upsampling chroma bilinearly as if it were centered. rgbSplit undoes the matrix (codes = mat*rgb + off): luma per pixel, chroma averaged over each 2x2 block, which
// is Chrome's bilinear filter averaged, [1/8 3/4 1/8] both ways. chromaDeconv takes one step back from that filter
// (more steps amplify the 8-bit noise). Then the planes go through the same passes as decoded planes, mpv's chroma filter included.
const CLIP_STRUCT = /* wgsl */ `
// gray: chroma codes that are gray (Dolby Vision: after reshaping; YCbCr: 512), w: 0 where reshaping ignores that chroma; mode: 0 plain inverse, 1 recover clipped pixels;
// iters: joint refinement steps; k: Chrome's YCgCo scales (luma, Cg, Co) and the step size; k0: its Cg, Co offsets;
// ymin, ymax: the lowest and highest luma codes reshaping knows (its first and last pivots); gate: how far from gray a pixel may stay before the pull fades;
// fill: 1 to carry chroma from unclipped surroundings into areas clipped high (FILL in color/wgsl.ts)
struct Clip { gray: vec2f, w: vec2f, mode: u32, iters: u32, ymax: f32, fill: u32, k: vec4f, k0: vec2f, ymin: f32, gate: f32 };`;
// Chroma of areas clipped high from their surroundings: as FILL in color/wgsl.ts, whose pyramid passes this renderer shares.
import { FILL, fillSplitMain, splitMain } from "./wgsl.ts";
export { fillArgs, fillDown, fillList, fillUp } from "./wgsl.ts";
const RECOVER_FN = (dec: string) => /* wgsl */ `
fn solve3(a: mat3x3f, b: vec3f) -> vec3f { // Cramer's rule
  let d = determinant(a); if (abs(d) < 1e-30) { return vec3f(0); }
  return vec3f(determinant(mat3x3f(b, a[1], a[2])), determinant(mat3x3f(a[0], b, a[2])), determinant(mat3x3f(a[0], a[1], b)))/d; }
fn recover(rgb: vec3f) -> vec3f { return recover_to(rgb, K.gray, K.gate); }
fn recover_to(rgb: vec3f, tgt: vec2f, gate: f32) -> vec3f { // toward chroma tgt, the move faded by gate (FILL: no fading)
  let c0 = ${dec}.mat*rgb + ${dec}.off; let lo = rgb <= vec3f(0.0); let hi = rgb >= vec3f(1.0);
  let mask = select(0u, 1u, lo.x || hi.x) | select(0u, 2u, lo.y || hi.y) | select(0u, 4u, lo.z || hi.z);
  if (K.mode == 0u || mask == 0u) { return c0; }
  let r = K.w*(tgt - c0.yz); var best = c0; var cost = dot(r, r);
  for (var s = 1u; s < 8u; s++) {
    if ((s & ~mask) != 0u) { continue; }
    var a: mat3x3f; var rhs = vec3f(0);
    var cols: array<vec2f, 3>;
    for (var k = 0u; k < 3u; k++) { cols[k] = select(vec2f(0), K.w*${dec}.mat[k].yz, (s & (1u << k)) != 0u); }
    for (var i = 0u; i < 3u; i++) { for (var j = 0u; j < 3u; j++) { a[j][i] = dot(cols[i], cols[j]) + select(0.0, 1e-3, i == j); } rhs[i] = dot(cols[i], r); }
    let t = solve3(a, rhs);
    if (any(lo & (t > vec3f(0.5/255.0))) || any(hi & (t < vec3f(-0.5/255.0)))) { continue; }
    let c = c0 + ${dec}.mat*t; let e = K.w*(tgt - c.yz); let q = dot(e, e);
    if (q < cost - 1e-6) { cost = q; best = c; }
  }
  if (best.x < K.ymin && c0.x >= K.ymin && c0.x - best.x > 1e-6) { best = c0 + (c0.x - K.ymin)/(c0.x - best.x)*(best - c0); }
  if (best.x > K.ymax && c0.x <= K.ymax && best.x - c0.x > 1e-6) { best = c0 + (K.ymax - c0.x)/(best.x - c0.x)*(best - c0); }
  let e = K.w*(tgt - best.yz);
  return c0 + exp(-dot(e, e)/(2.0*gate*gate))*(best - c0); }`;

/** fill 1: also level 1 of the fill pyramid; 2: the second pass after the fill pyramid (rgbSplit in color/wgsl.ts). */
export const rgbSplit = (ext = false, lumaFmt: "r16float" | "r32float" = "r32float", chromaFmt: "rg16float" | "rg32float" = "rg32float", chromaBias = 0, fill: 0 | 1 | 2 = 0) => /* wgsl */ `${DECODE_STRUCT}${CLIP_STRUCT}
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) ${srcVar("src", ext)}
@group(0) @binding(2) var luma: texture_storage_2d<${lumaFmt}, write>; @group(0) @binding(3) var blocks: texture_storage_2d<${chromaFmt}, write>;
@group(0) @binding(4) var<uniform> K: Clip; @group(0) @binding(5) var<storage, ${fill === 2 ? "read> list" : "read_write> tiles"}: array<u32>;
${fill === 2 ? `@group(0) @binding(6) var est: texture_2d<f32>;${FILL}` : "var<workgroup> w_clip: atomic<u32>;"}
${fill === 1 ? `@group(0) @binding(6) var lvl1: texture_storage_2d<rgba16float, write>; var<workgroup> sh_blk: array<vec3f, 64>;` : ""}
${RECOVER_FN("D")}
// tiles: per workgroup (8x8 chroma samples, 16x16 pixels), 1 if a pixel in it is clipped, | 2 if one is clipped high; the joint passes skip the rest.
${fill === 2 ? fillSplitMain(p => srcRgb("src", p, ext), v => `textureStore(blocks, id.xy, vec4f(${v}${chromaBias ? ` - vec2f(${chromaBias}.0)` : ""}, 0, 0));`) : splitMain(p => srcRgb("src", p, ext), v => `textureStore(blocks, id.xy, vec4f(${v}${chromaBias ? ` - vec2f(${chromaBias}.0)` : ""}, 0, 0));`, fill === 1)}`;

/** Hardware frames without joint refinement (HDR10/SDR/HLG/DV8): writes only chroma 2x2 blocks, avoiding the 33 MB luma texture. */
export const rgbSplitBlocks = (ext = false, chromaFmt: "rg16float" | "rg32float" = "rg32float", chromaBias = 0) => /* wgsl */ `${DECODE_STRUCT}${CLIP_STRUCT}
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) ${srcVar("src", ext)}
@group(0) @binding(2) var blocks: texture_storage_2d<${chromaFmt}, write>; @group(0) @binding(3) var<uniform> K: Clip;
${RECOVER_FN("D")}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= D.chroma)) { return; }
  var s = vec2f(0); var n = 0.0;
  for (var k = 0u; k < 4u; k++) { let p = 2u*id.xy + vec2u(k & 1u, k >> 1u); if (any(p >= D.size)) { continue; }
    s += recover(${srcRgb("src", "p", ext)}).yz; n += 1.0; }
  textureStore(blocks, id.xy, vec4f(s/n${chromaBias ? ` - vec2f(${chromaBias}.0)` : ""}, 0, 0)); }`;

/** Fused chromaDeconv + chromaVert + inline luma recovery + mergePlanes for hardware frames without joint refinement. */
export const mergeRgbNoIters = (ext = false, compact = false, chromaBias = 0) => /* wgsl */ `${COMMON}${compact ? YCOCG_HELPER : ""}${DECODE_STRUCT}${CLIP_STRUCT}${chromaWeights()}
@group(0) @binding(0) var<uniform> D: Decode;
@group(0) @binding(1) ${srcVar("src_rgb", ext)}
@group(0) @binding(2) var blocks: texture_2d<f32>;
@group(0) @binding(3) var<uniform> S: Decode;
@group(0) @binding(4) var<uniform> K: Clip;
@group(0) @binding(5) var dst: texture_storage_2d<${stageFmt(compact)}, write>;
@group(0) @binding(6) var<storage, read> dv: array<f32>;
${DOVI}
${RECOVER_FN("S")}
var<workgroup> sh_blk: array<vec2f, 192>;
var<workgroup> sh_ch: array<vec2f, 112>;
@compute @workgroup_size(16,8) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u) {
  let c_min = min(taps(0u, 0u).base, taps(1u, 0u).base);
  let v_min = min(taps(0u, 1u).base, taps(1u, 1u).base);
  let cx0 = i32(wg.x * 8u) + c_min;
  let bx0 = cx0 - 1;
  let by0 = i32(wg.y * 4u) + v_min - 1;
  let cw = i32(D.chroma.x); let ch = i32(D.chroma.y);
  for (var idx = li; idx < 192u; idx += 128u) {
    let sy = i32(idx / 16u); let sx = i32(idx % 16u);
    sh_blk[idx] = textureLoad(blocks, vec2i(clamp(bx0 + sx, 0, cw - 1), clamp(by0 + sy, 0, ch - 1)), 0).rg${chromaBias ? ` + vec2f(${chromaBias}.0)` : ""};
  }
  workgroupBarrier();
  if (li < 112u) {
    let sy = li / 14u; let sx = li % 14u; let ly = wg.y * 8u + sy;
    if (ly < D.size.y) {
      let cx = clamp(cx0 + i32(sx), 0, cw - 1);
      let tv = taps(ly & 1u, 1u); let bv = i32(ly >> 1u) + tv.base;
      let w3 = vec3f(0.125, 0.75, 0.125); var ov = vec2f(0);
      for (var k = 0; k < 6; k++) {
        let cy = clamp(bv + k, 0, ch - 1);
        var avg = vec2f(0);
        for (var j = -1; j <= 1; j++) {
          let ry = u32(clamp(cy + j, 0, ch - 1) - by0) * 16u;
          for (var i = -1; i <= 1; i++) { avg += w3[j + 1] * w3[i + 1] * sh_blk[ry + u32(clamp(cx + i, 0, cw - 1) - bx0)]; }
        }
        let bval = sh_blk[u32(cy - by0) * 16u + u32(cx - bx0)];
        ov += tv.w[k] * (2.0 * bval - avg);
      }
      if ((D.flags & 2u) != 0u) { ov = ${halfCodes("ov")}; }
      sh_ch[li] = ov;
    }
  }
  workgroupBarrier();
  if (id.x >= D.size.x || id.y >= D.size.y) { return; }
  let th = taps(id.x & 1u, 0u); let bh = i32(id.x >> 1u) + th.base; let row = lid.y * 14u;
  var o = vec2f(0);
  for (var k = 0; k < 6; k++) { o += th.w[k] * sh_ch[row + u32(bh + k - cx0)]; }
  let y = recover(${srcRgb("src_rgb", "id.xy", ext)}).x;
  let c = vec3f(y, o); var rgb: vec3f;
  if ((D.flags & 1u) != 0u) { let sig = D.dv_nonlinear * (reshape(c / (D.depth_max + 1.0)) - D.dv_offset); rgb = pq_oetf(D.dv_linear * pq_eotf(sig)); }
  else { rgb = D.mat * (c - D.off); }
  textureStore(dst, id.xy, ${storeStage("rgb", compact)}); }`;

/** Fused chromaDeconv + chromaVert + inline luma + merge + horizontal linear downscale (ratio <= 4) for HW without joint refinement. */
export const mergeScaleXRgbNoIters = (transfer: string, ext = false, emulateMid16 = false, chromaBias = 0) => /* wgsl */ `${COMMON}${DECODE_STRUCT}${CLIP_STRUCT}${chromaWeights()}${emulateMid16 ? F16_HELPER : ""}
struct ScaleP { lin: vec4f, luma: vec4f, taps: u32, n_in: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var<uniform> D: Decode;
@group(0) @binding(1) ${srcVar("src_rgb", ext)}
@group(0) @binding(2) var blocks: texture_2d<f32>;
@group(0) @binding(3) var<uniform> S: Decode;
@group(0) @binding(4) var<uniform> K: Clip;
@group(0) @binding(5) var dst: texture_storage_2d<${MID}, write>;
@group(0) @binding(6) var<storage, read> dv: array<f32>;
@group(0) @binding(7) var<uniform> U: ScaleP;
@group(0) @binding(8) var<storage, read> w: array<f32>;
${DOVI}
${RECOVER_FN("S")}
${linearize(transfer, "U.lin", "U.luma.xyz")}
var<workgroup> sh_blk: array<vec2f, 460>;
var<workgroup> sh_ch: array<vec2f, 176>;
var<workgroup> sh_rgb: array<vec4f, 288>;
var<workgroup> w_lx: vec2i;
@compute @workgroup_size(16,4) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u) {
  let out_size = textureDimensions(dst);
  if (li == 0u) {
    let ox0 = wg.x * 16u; let ox1 = min(ox0 + 15u, out_size.x - 1u);
    let f0 = i32(w[ox0 * (U.taps + 1u)]);
    let f1 = i32(w[ox1 * (U.taps + 1u)]) + i32(U.taps) - 1;
    w_lx = vec2i(clamp(f0, 0, i32(D.size.x) - 1), clamp(f1, 0, i32(D.size.x) - 1));
  }
  let lx_bounds = workgroupUniformLoad(&w_lx);
  let lx_min = lx_bounds.x; let lx_max = lx_bounds.y;
  let luma_span = u32(lx_max - lx_min + 1);
  let c_min = min(taps(0u, 0u).base, taps(1u, 0u).base);
  let c_max = max(taps(0u, 0u).base, taps(1u, 0u).base);
  let v_min = min(taps(0u, 1u).base, taps(1u, 1u).base);
  let cx0 = (lx_min >> 1u) + c_min;
  let cx_span = u32(((lx_max >> 1u) + c_max + 5) - cx0 + 1);
  let bx0 = cx0 - 1;
  let bx_span = cx_span + 2u;
  let y_base = U.pad0 + wg.y * 4u;
  let max_y = select(out_size.y, U.pad1, U.pad1 > 0u);
  let by0 = i32((U.pad0 >> 1u) + wg.y * 2u) + v_min - 1;
  let cw = i32(D.chroma.x); let ch = i32(D.chroma.y);
  let total_blk = bx_span * 10u;
  for (var idx = li; idx < total_blk; idx += 64u) {
    let sy = i32(idx / bx_span); let sx = i32(idx % bx_span);
    sh_blk[u32(sy) * 46u + u32(sx)] = textureLoad(blocks, vec2i(clamp(bx0 + sx, 0, cw - 1), clamp(by0 + sy, 0, ch - 1)), 0).rg${chromaBias ? ` + vec2f(${chromaBias}.0)` : ""};
  }
  workgroupBarrier();
  let total_ch = cx_span * 4u;
  let w3 = vec3f(0.125, 0.75, 0.125);
  for (var idx = li; idx < total_ch; idx += 64u) {
    let sy = idx / cx_span; let sx = idx % cx_span; let ly = y_base + sy;
    if (ly < D.size.y) {
      let cx = clamp(cx0 + i32(sx), 0, cw - 1);
      let tv = taps(ly & 1u, 1u); let bv = i32(ly >> 1u) + tv.base;
      var ov = vec2f(0);
      for (var k = 0; k < 6; k++) {
        let cy = clamp(bv + k, 0, ch - 1);
        var avg = vec2f(0);
        for (var j = -1; j <= 1; j++) {
          let ry = u32(clamp(cy + j, 0, ch - 1) - by0) * 46u;
          for (var i = -1; i <= 1; i++) { avg += w3[j + 1] * w3[i + 1] * sh_blk[ry + u32(clamp(cx + i, 0, cw - 1) - bx0)]; }
        }
        let bval = sh_blk[u32(cy - by0) * 46u + u32(cx - bx0)];
        ov += tv.w[k] * (2.0 * bval - avg);
      }
      if ((D.flags & 2u) != 0u) { ov = ${halfCodes("ov")}; }
      sh_ch[sy * 44u + sx] = ov;
    }
  }
  workgroupBarrier();
  let total_px = luma_span * 4u;
  for (var idx = li; idx < total_px; idx += 64u) {
    let sy = idx / luma_span; let sx = idx % luma_span; let ly = y_base + sy; let lx = u32(lx_min) + sx;
    if (ly < D.size.y) {
      let th = taps(lx & 1u, 0u); let bh = i32(lx >> 1u) + th.base; let row = sy * 44u;
      var o = vec2f(0);
      for (var k = 0; k < 6; k++) { o += th.w[k] * sh_ch[row + u32(bh + k - cx0)]; }
      let y = recover(${srcRgb("src_rgb", "vec2u(lx, ly)", ext)}).x;
      let c = vec3f(y, o); var rgb: vec3f;
      if ((D.flags & 1u) != 0u) { let sig = D.dv_nonlinear * (reshape(c / (D.depth_max + 1.0)) - D.dv_offset); rgb = pq_oetf(D.dv_linear * pq_eotf(sig)); }
      else { rgb = D.mat * (c - D.off); }
      sh_rgb[sy * 72u + sx] = vec4f(linearize(${emulateMid16 ? "f16_3(rgb)" : "rgb"}), 0.0);
    }
  }
  workgroupBarrier();
  if (id.x >= out_size.x || id.y >= max_y) { return; }
  let row = id.x * (U.taps + 1u); let first = i32(w[row]); let srow = lid.y * 72u; var c = vec3f(0);
  for (var k = 0u; k < U.taps; k++) {
    let q = clamp(first + i32(k), 0, i32(U.n_in) - 1);
    c += w[row + 1u + k] * sh_rgb[srow + u32(q - lx_min)].rgb;
  }
  textureStore(dst, id.xy, vec4f(c, 1)); }`;

// Joint refinement (hardware Dolby Vision, YCgCo): every pixel's RGB is luma plus a bilinear mix of four chroma samples, so a
// sample is seen by 16 pixels. Least squares over the channels that were not clipped (and clipped ones the model puts on the
// wrong side of the limit) refines the samples; a pixel's luma is what its unclipped channels say, given the chroma.
const JOINT_COMMON = /* wgsl */ `${DECODE_STRUCT}${CLIP_STRUCT}
const CA = vec3f(-1.0, 1.0, -1.0); const CB = vec3f(1.0, 0.0, -1.0); // R, G, B = Y + CA*Cg + CB*Co (normalized)
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) var<uniform> K: Clip;
fn other(s: vec2i, p: vec2u) -> vec2i { return clamp(select(s + 1, s - 1, (p & vec2u(1u)) == vec2u(0u)), vec2i(0), vec2i(D.chroma) - 1); }`;
// near: 1 for a tile (8x8 chroma samples, see rgbSplit) with a clipped pixel in it or in a tile next to it. Chroma sample q
// reads pixels of samples q-1 to q+1, so a sample in another tile is untouched by refinement, and a pixel's gradient is never read.
export const tileNear = /* wgsl */ `
@group(0) @binding(0) var<storage, read> tiles: array<u32>; @group(0) @binding(1) var<storage, read_write> near: array<u32>; @group(0) @binding(2) var<uniform> n: vec4u;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= n.xy)) { return; }
  let t = vec2i(id.xy); let m = vec2i(n.xy); var v = 0u;
  for (var j = max(t.y - 1, 0); j <= min(t.y + 1, m.y - 1); j++) { for (var i = max(t.x - 1, 0); i <= min(t.x + 1, m.x - 1); i++) { v |= tiles[j*m.x + i]; } }
  near[id.y*n.x + id.x] = v; }`;
const NEAR_CLIP = (binding: number) => /* wgsl */ `@group(0) @binding(${binding}) var<storage, read> near: array<u32>;
fn near_clip(t: vec2i) -> bool { return near[u32(t.y)*((D.chroma.x + 7u)/8u) + u32(t.x)] != 0u; }`;

/** Rewrites luma in place near clipped pixels after joint refinement iterations complete. */
export const jointPixel = (last: boolean, ext = false, lumaFmt: "r16float" | "r32float" = "r32float", chromaBias = 0) => /* wgsl */ `${JOINT_COMMON}
@group(0) @binding(2) ${srcVar("src", ext)} @group(0) @binding(3) var chroma: texture_2d<f32>;
${last ? `@group(0) @binding(4) var luma: texture_storage_2d<${lumaFmt}, read_write>;
${NEAR_CLIP(5)}` : `@group(0) @binding(4) var luma0: texture_2d<f32>; @group(0) @binding(5) var grad: texture_storage_2d<rgba16float, write>;
${NEAR_CLIP(6)}`}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= D.size)) { return; }
  if (!near_clip(vec2i(id.xy >> vec2u(4u)))) { return; }
  let s1 = vec2i(id.xy >> vec2u(1u)); let s2 = other(s1, id.xy); // Chrome's bilinear chroma: 3/4 nearest sample, 1/4 next, per axis
  let c = 0.5625*textureLoad(chroma, s1, 0).rg + 0.1875*textureLoad(chroma, vec2i(s2.x, s1.y), 0).rg + 0.1875*textureLoad(chroma, vec2i(s1.x, s2.y), 0).rg + 0.0625*textureLoad(chroma, s2, 0).rg${chromaBias ? ` + vec2f(${chromaBias}.0)` : ""};
  let cg = (c.x - K.k0.x)/K.k.y; let co = (c.y - K.k0.y)/K.k.z; let pc = CA*cg + CB*co;
  let o = ${srcRgb("src", "id.xy", ext)}; let lo = o <= vec3f(0.0); let hi = o >= vec3f(1.0); let free = !(lo | hi);
  let fw = select(vec3f(0), vec3f(1), free); let n = dot(fw, vec3f(1));
  var y = ${last ? "textureLoad(luma, id.xy)" : "textureLoad(luma0, id.xy, 0)"}.r/K.k.x;
  if (n > 0.0) { y = dot(fw, o - pc)/n; }
  else { y = clamp(y, max(max(select(-9.0, 1.0 - pc.x, hi.x), select(-9.0, 1.0 - pc.y, hi.y)), select(-9.0, 1.0 - pc.z, hi.z)),
                      min(min(select(9.0, -pc.x, lo.x), select(9.0, -pc.y, lo.y)), select(9.0, -pc.z, lo.z))); }
  let pred = y + pc; let act = free | (lo & (pred > vec3f(0.0))) | (hi & (pred < vec3f(1.0))); let aw = select(vec3f(0), vec3f(1), act);
  let r = aw*(o - pred);
  ${last ? "textureStore(luma, id.xy, vec4f(y*K.k.x, 0, 0, 0));" : "textureStore(grad, id.xy, vec4f(dot(r, CA), dot(r, CB), dot(aw, CA*CA), dot(aw, CB*CB)));"} }`;

/** Fused jointPixel + jointChroma step using 20x20 workgroup shared memory, eliminating the 66 MB rgba16float grad texture. The step's divisor is guarded as in color/wgsl.ts (jointChroma).
 *  fill: pulled toward the fill instead of gray where a sample sees a pixel clipped high and not low (jointChroma in color/wgsl.ts). */
export const jointStep = (ext = false, chromaFmt: "rg16float" | "rg32float" = "rg32float", chromaBias = 0, fill = false) => /* wgsl */ `${JOINT_COMMON}
@group(0) @binding(2) ${srcVar("rgb", ext)} @group(0) @binding(3) var chroma: texture_2d<f32>;
@group(0) @binding(4) var luma0: texture_2d<f32>; @group(0) @binding(5) var dst: texture_storage_2d<${chromaFmt}, write>;
${NEAR_CLIP(6)}
${fill ? `@group(0) @binding(7) var est: texture_2d<f32>;${FILL}` : ""}
fn wt(px: i32, i: i32, n: i32) -> f32 { // weight of chroma sample i in pixel px (one axis)
  let s1 = px >> 1u; let s2 = clamp(select(s1 + 1, s1 - 1, (px & 1) == 0), 0, n - 1);
  return select(0.0, 0.75, s1 == i) + select(0.0, 0.25, s2 == i); }
var<workgroup> sh_grad: array<vec4f, 400>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u) {
  if (!near_clip(vec2i(wg.xy))) {
    if (all(id.xy < D.chroma)) { textureStore(dst, vec2i(id.xy), vec4f(textureLoad(chroma, vec2i(id.xy), 0).rg, 0, 0)); }
    return;
  }
  let size = vec2i(D.size); let p0 = vec2i(wg.xy * 16u) - vec2i(2);
  for (var idx = li; idx < 400u; idx += 64u) {
    let pi = p0 + vec2i(i32(idx % 20u), i32(idx / 20u));
    if (all(pi >= vec2i(0)) && all(pi < size)) {
      let pu = vec2u(pi);
      let s1 = vec2i(pu >> vec2u(1u)); let s2 = other(s1, pu);
      let c = 0.5625*textureLoad(chroma, s1, 0).rg + 0.1875*textureLoad(chroma, vec2i(s2.x, s1.y), 0).rg + 0.1875*textureLoad(chroma, vec2i(s1.x, s2.y), 0).rg + 0.0625*textureLoad(chroma, s2, 0).rg${chromaBias ? ` + vec2f(${chromaBias}.0)` : ""};
      let cg = (c.x - K.k0.x)/K.k.y; let co = (c.y - K.k0.y)/K.k.z; let pc = CA*cg + CB*co;
      let o = ${srcRgb("rgb", "pu", ext)}; let lo = o <= vec3f(0.0); let hi = o >= vec3f(1.0); let free = !(lo | hi);
      let fw = select(vec3f(0), vec3f(1), free); let n = dot(fw, vec3f(1));
      var y = textureLoad(luma0, pu, 0).r/K.k.x;
      if (n > 0.0) { y = dot(fw, o - pc)/n; }
      else { y = clamp(y, max(max(select(-9.0, 1.0 - pc.x, hi.x), select(-9.0, 1.0 - pc.y, hi.y)), select(-9.0, 1.0 - pc.z, hi.z)),
                          min(min(select(9.0, -pc.x, lo.x), select(9.0, -pc.y, lo.y)), select(9.0, -pc.z, lo.z))); }
      let pred = y + pc; let act = free | (lo & (pred > vec3f(0.0))) | (hi & (pred < vec3f(1.0))); let aw = select(vec3f(0), vec3f(1), act);
      let r = aw*(o - pred);
      let g = vec4f(dot(r, CA), dot(r, CB), dot(aw, CA*CA), dot(aw, CB*CB));
      let gf = vec4f(unpack2x16float(pack2x16float(g.xy)), unpack2x16float(pack2x16float(g.zw)));
      // g.w is dot(aw, (1,0,1)) in {0, 1, 2}; pack clipped flag into +4.0 and clipped high, not low, into +8.0 (exact in f32) to save 1.6 KB LDS.
      sh_grad[idx] = vec4f(gf.xyz, gf.w + select(0.0, 4.0, any(lo | hi)) + select(0.0, 8.0, any(hi) && !any(lo)));
    }
  }
  workgroupBarrier();
  if (any(id.xy >= D.chroma)) { return; }
  let q = vec2i(id.xy); let n = vec2i(D.chroma); var g = vec4f(0); var d1 = vec2f(0); var touched = false; var high = false;
  for (var j = 2*q.y - 2; j <= 2*q.y + 3; j++) { if (j < 0 || j >= size.y) { continue; } let wy = wt(j, q.y, n.y); if (wy == 0.0) { continue; }
    let rbase = u32(j - p0.y) * 20u;
    for (var i = 2*q.x - 2; i <= 2*q.x + 3; i++) { if (i < 0 || i >= size.x) { continue; } let wx = wt(i, q.x, n.x); if (wx == 0.0) { continue; }
      let w = wx*wy; let t = sh_grad[rbase + u32(i - p0.x)];
      let hf = t.w >= 8.0; let t4 = select(t.w, t.w - 8.0, hf); let clipped = t4 >= 4.0; let tw = select(t4, t4 - 4.0, clipped);
      g += vec4f(w*t.xy, w*w*vec2f(t.z, tw)); d1 += w*vec2f(t.z, tw);
      touched = touched || clipped; high = high || hf; } }
  let c_raw = textureLoad(chroma, q, 0).rg;
  if (!touched) { textureStore(dst, q, vec4f(c_raw, 0, 0)); return; }
  let c = c_raw${chromaBias ? ` + vec2f(${chromaBias}.0)` : ""};
  let cn = vec2f((c.x - K.k0.x)/K.k.y, (c.y - K.k0.y)/K.k.z);
  var tg = K.gray; ${fill ? "if (high) { tg = fill_target(est, q, n); }" : ""}
  let lam = 16e-4; let pull = vec2f((tg.x - K.k0.x)/K.k.y, (tg.y - K.k0.y)/K.k.z); // gray, or the fill
  let u = cn + K.k.w*(g.xy + lam*(pull - cn))/(max(g.zw, 0.390625*d1) + lam);
  textureStore(dst, q, vec4f(u.x*K.k.y + K.k0.x${chromaBias ? ` - ${chromaBias}.0` : ""}, u.y*K.k.z + K.k0.y${chromaBias ? ` - ${chromaBias}.0` : ""}, 0, 0)); }`;

export const chromaDeconv = (chromaFmt: "rg16float" | "rg32float" = "rg32float") => /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var dst: texture_storage_2d<${chromaFmt}, write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2i(textureDimensions(src)); let p = vec2i(id.xy); if (any(p >= size)) { return; }
  let w = vec3f(0.125, 0.75, 0.125); var k = vec2f(0);
  for (var j = -1; j <= 1; j++) { for (var i = -1; i <= 1; i++) { k += w[j + 1]*w[i + 1]*textureLoad(src, clamp(p + vec2i(i, j), vec2i(0), size - 1), 0).rg; } }
  let b = textureLoad(src, p, 0).rg; textureStore(dst, p, vec4f(2.0*b - k, 0, 0)); }`;

/** HDR peak measurement (pl_shader_detect_peak). Input is nonlinear RGB (or YCoCg-10A2 when ycocg is true). */
export const peakDetect = (transfer: string, ycocg = false) => /* wgsl */ `${COMMON}${ycocg ? YCOCG_HELPER : ""}
struct S { count: atomic<u32>, active_: atomic<u32>, sum_pq: atomic<u32>, sum_lin: atomic<u32>, max_y: atomic<u32>, max_rgb: atomic<u32>, a: u32, b: u32 };
struct P { mat: mat3x3f, y: vec3f, lin: vec4f, luma: vec3f };
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var<storage, read_write> out: array<S, 12>; @group(0) @binding(2) var<uniform> U: P;
var<workgroup> w_pq: atomic<u32>; var<workgroup> w_my: atomic<u32>; var<workgroup> w_lin: atomic<u32>; var<workgroup> w_ml: atomic<u32>; var<workgroup> w_black: atomic<u32>;
${linearize(transfer, "U.lin", "U.luma")}
@compute @workgroup_size(16,16) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u, @builtin(num_workgroups) nw: vec3u) {
  let p = min(id.xy, textureDimensions(src) - 1); let px = ${ycocg ? "unpack_ycocg10a2(textureLoad(src, p, 0))" : "textureLoad(src, p, 0).rgb"};
  let c = U.mat*linearize(px)*W203;
  var y = dot(U.y, c); let m = clamp(max(c.r, max(c.g, c.b)), 0.0, 1.0); let ml = u32(65535.0*m);
  y = pq_oetf(vec3f(clamp(y, 0.0, 1.0))).x; y *= smoothstep(0.0, 0.01, y); let ypq = u32(16383.0*y);
  atomicAdd(&w_pq, ypq); atomicMax(&w_my, ypq); atomicAdd(&w_lin, ml); atomicMax(&w_ml, ml); if (ypq == 0u) { atomicAdd(&w_black, 1u); }
  workgroupBarrier();
  if (li == 0u) { let s = (wg.y*nw.x + wg.x) % 12u; let n = 256u - atomicLoad(&w_black); atomicAdd(&out[s].count, 1u); atomicAdd(&out[s].active_, min(n, 1u));
    if (n > 0u) { atomicAdd(&out[s].sum_pq, atomicLoad(&w_pq)/n); atomicAdd(&out[s].sum_lin, atomicLoad(&w_lin)/n); atomicMax(&out[s].max_y, atomicLoad(&w_my)); atomicMax(&out[s].max_rgb, atomicLoad(&w_ml)); } } }`;

function linearize(transfer: string, p: string, luma: string) {
  const body = transfer === "pq" ? `return pq_eotf(v)/W203;`
    : transfer === "bt.1886" ? `return ${p}.x*pow(max(v, vec3f(0)) + ${p}.y, vec3f(2.4));`
    : transfer === "hlg" ? `var e = (1 - ${p}.y)*max(v, vec3f(0)) + ${p}.y; e = select((exp((e - 0.55991073)/0.17883277) + 0.28466892), 4*e*e, e <= vec3f(0.5))/12.0;
        let l = dot(${luma}, e); if (l <= 0.0) { return vec3f(0); } return e*${p}.w*pow(l, ${p}.x - 1);`
    : transfer === "linear" ? `return v;`
    : transfer === "srgb" ? `let m = max(v, vec3f(0)); return select(pow((m + 0.055)/1.055, vec3f(2.4)), m/12.92, m <= vec3f(0.04045))*${p}.x + ${p}.y;`
    : `return pow(max(v, vec3f(0)), vec3f(${transfer === "gamma2.8" ? "2.8" : "2.2"}))*${p}.x + ${p}.y;`;
  return `fn linearize(v: vec3f) -> vec3f { ${body} }`;
}

/** Separable polyphase scaler, one axis per pass. Weights come from a storage buffer. */
export const scalePass = (axis: "x" | "y", opts: { transfer: string; sigmoid: boolean; linear: boolean; compact?: boolean; ext?: boolean }) => /* wgsl */ `${COMMON}${YCOCG_HELPER}
struct P { lin: vec4f, luma: vec4f, taps: u32, n_in: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) ${axis === "x" ? srcVar("src", !!opts.ext) : "var src: texture_2d<f32>;"}
@group(0) @binding(1) var dst: texture_storage_2d<${axis === "y" ? stageFmt(!!opts.compact) : MID}, write>;
@group(0) @binding(2) var<uniform> U: P; @group(0) @binding(3) var<storage, read> w: array<f32>; // per output: first index, then weights
${linearize(opts.transfer, "U.lin", "U.luma.xyz")}
const S_OFF: f32 = 1.0/(1.0 + exp(6.5*0.75)); const S_SC: f32 = 1.0/(1.0 + exp(6.5*(0.75 - 1.0))) - S_OFF;
fn enc(v: vec3f) -> vec3f { ${opts.linear ? "var c = linearize(v);" : "var c = v;"}
  ${opts.sigmoid ? "let s = clamp(c, vec3f(0), vec3f(1))*S_SC + S_OFF; c = (log(s/(1 - s)) - log(S_OFF/(1 - S_OFF)))/6.5;" : ""} return c; }
fn dec(v: vec3f) -> vec3f { ${opts.sigmoid ? "return (1/(1 + exp(-(clamp(v, vec3f(0), vec3f(1))*6.5 + log(S_OFF/(1 - S_OFF))))) - S_OFF)/S_SC;" : "return v;"} }
${axis === "x" && !opts.ext ? `fn load_x(p: vec2i) -> vec3f {
  let raw = textureLoad(src, p, 0);
  if (U.pad0 == 1u) { return pq_eotf(unpack_ycocg10a2(raw)) / W203; }
  if (U.pad0 == 2u) { return unpack_ycocg10a2(raw); }
  return raw.rgb;
}` : ""}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(dst);
  ${axis === "y"
    ? `let oy0 = U.pad1 & 0xffffu; let oy_end = select(size.y, U.pad1 >> 16u, U.pad1 > 0u); let oy = oy0 + id.y; if (id.x >= size.x || oy >= oy_end) { return; }
  let row = oy*(U.taps + 1u); let first = i32(w[row]); var c = vec3f(0);
  for (var k = 0u; k < U.taps; k++) { let q = clamp(first + i32(k), 0, i32(U.n_in) - 1) - i32(U.pad0);
    c += w[row + 1u + k]*textureLoad(src, vec2i(i32(id.x), q), 0).rgb; }
  let out_c = dec(c);
  textureStore(dst, vec2u(id.x, oy), ${opts.compact ? (opts.linear ? "pack_ycocg10a2(pq_oetf(out_c * W203))" : "pack_ycocg10a2(out_c)") : "vec4f(out_c, 1.0)"});`
    : `if (id.x >= size.x || id.y >= size.y) { return; }
  let row = id.x*(U.taps + 1u); let first = i32(w[row]); var c = vec3f(0);
  for (var k = 0u; k < U.taps; k++) { let q = clamp(first + i32(k), 0, i32(U.n_in) - 1);
    c += w[row + 1u + k]*enc(${opts.ext ? "textureLoad(src, vec2i(q, i32(id.y))).rgb" : "load_x(vec2i(q, i32(id.y)))"}); }
  textureStore(dst, id.xy, vec4f(c, 1));`} }`;

export const MAP_STRUCT = /* wgsl */ `
struct Params {
  space: mat3x3f, rgb2lms: mat3x3f, lms2rgb_src: mat3x3f, lms2rgb_dst: mat3x3f,
  lin: vec4f, luma: vec4f,
  flare: f32, knee_in: f32, knee_gain: f32, film: f32, exposure: f32, gmin: f32, gmax: f32, imin: f32, imax: f32, mclip: f32, mpeak: f32,
  flags: u32, // 1 identity 2 tone 4 gamut 8 space matrix 16 input is already linear 32 emulate 16-bit float truncation 64 dither 128 YCoCg-PQ-10A2 (linear) 256 YCoCg-Native-10A2
         // 512 output encoded as a pure gamma, its exponent in pad.y (else BT.1886)
  out_a: f32, out_b: f32, out_min: f32, dither: f32,
  origin: vec2f, pad: vec2f, // pad.x: frame blending weight of the second source; pad.y: the output's gamma (flag 512)
};
struct Tone { v: array<vec4f, 64> };`;

/** Color mapping to the canvas (or to a float texture for validation). */
export const colorMap = (transfer: string, filterable: boolean) => /* wgsl */ `${COMMON}${YCOCG_HELPER}${MAP_STRUCT}
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var<uniform> P: Params; @group(0) @binding(2) var<uniform> T: Tone;
@group(0) @binding(3) var lut: texture_3d<f32>; ${filterable ? "@group(0) @binding(4) var smp: sampler;" : ""} @group(0) @binding(5) var noise: texture_2d<f32>;
@group(0) @binding(6) var src2: texture_2d<f32>; // frame blending: the next frame, mixed in by P.pad.x
const I2 = mat3x3f(0.4, 4.455, 0.8056, 0.4, -4.851, 0.3572, 0.2, 0.396, -1.1628);
const I2INV = mat3x3f(1.0, 1.0, 1.0, 0.097568930514613919, -0.11387648547314712, 0.032615109917066409, 0.2052264331645916, 0.13321715836999806, -0.67688718306917931);
${linearize(transfer, "P.lin", "P.luma.xyz")}
fn load_src(t: texture_2d<f32>, p: vec2i) -> vec3f {
  let raw = textureLoad(t, p, 0);
  if ((P.flags & 128u) != 0u) { return pq_eotf(unpack_ycocg10a2(raw)) / W203; }
  if ((P.flags & 256u) != 0u) { return unpack_ycocg10a2(raw); }
  return raw.rgb;
}
fn tone(i: u32) -> f32 { return T.v[i >> 2u][i & 3u]; }
fn tm1(v: f32) -> f32 { let p = clamp((v - P.imin)/(P.imax - P.imin), 0.0, 1.0)*255.0; let b = min(u32(p), 254u); return mix(tone(b), tone(b + 1u), p - f32(b)); }
fn tm3(v: vec3f) -> vec3f { return vec3f(tm1(v.x), tm1(v.y), tm1(v.z)); }
fn lut3(i: vec3f) -> vec3f { let n = vec3f(textureDimensions(lut)); let p = clamp(i, vec3f(0), vec3f(1))*(n - 1);
  ${filterable ? "return textureSampleLevel(lut, smp, (p + 0.5)/n, 0).rgb;" : `let b = min(floor(p), n - 2); let w = p - b; var o = vec3f(0);
  for (var k = 0u; k < 8u; k++) { let d = vec3u(k & 1u, (k >> 1u) & 1u, k >> 2u); let q = select(1 - w, w, d == vec3u(1)); o += q.x*q.y*q.z*textureLoad(lut, vec3u(b) + d, 0).rgb; } return o;`} }
// map: the signal as read (16-bit float truncation emulated if asked); identity: shown as it is; linear: the light that
// the output encodes, so that frame blending mixes light without encoding and decoding each frame first
fn signal(v: vec3f) -> vec3f { if ((P.flags & 32u) != 0u) { return bitcast<vec3f>(bitcast<vec3u>(v) & vec3u(0xffffe000u)); } return v; }
fn identity() -> bool { return (P.flags & 17u) == 1u; }
fn bt1886(l: vec3f) -> vec3f { return pow(l, vec3f(1/2.4)) - P.out_b; }
// the output's encoding (pl_shader_delinearize): BT.1886, or a pure gamma from its black (l: light/out_a, out_b the black)
fn encode(l: vec3f) -> vec3f { if ((P.flags & 512u) != 0u) { return pow(max(l - P.out_b/P.out_a, vec3f(0)), vec3f(1/P.pad.y)); } return bt1886(l); }
// the output's range in those units: frames are blended as shown, each clipped to black and white (as Renderer.mixOutputs
// mixes the finished outputs)
fn shown(l: vec3f) -> vec3f {
  if ((P.flags & 512u) != 0u) { let k = P.out_b/P.out_a; return clamp(l, vec3f(k), vec3f(1 + k)); }
  return clamp(l, vec3f(pow(P.out_b, 2.4)), vec3f(pow(1 + P.out_b, 2.4)));
}
fn linear(v: vec3f) -> vec3f {
  var c = v;
  if ((P.flags & 16u) == 0u) { c = linearize(c); }
  if ((P.flags & 1u) == 0u) {
    if ((P.flags & 6u) == 0u) { c = P.lms2rgb_dst*(P.rgb2lms*c); }
    else {
      if ((P.flags & 8u) != 0u) { c = P.space*c; }
      if (P.mclip > 0.0) { let x = c/P.mpeak; let t = max(x - .95, vec3f(0))/.05; c = mix(c, P.mpeak*(min(x, vec3f(.95)) + .05*t/(1 + t)), P.mclip); }
      if ((P.flags & 2u) != 0u) {
        let rgb = c; let lms = P.rgb2lms*rgb; let o = pq_eotf(tm3(pq_oetf(lms*W203)));
        let x = clamp(max(rgb.r, max(rgb.g, rgb.b))*W203, 0.0, 1.0); let g = max(pq_eotf(vec3f(tm1(pq_oetf(vec3f(x)).x))).x - P.flare, 0.0)/max(x, 1e-9);
        var u = 0.0; if (x > P.knee_in) { u = clamp(1 - g/P.knee_gain, 0.0, 1.0); } u = u*u;
        let s = clamp(lms/max(max(lms.r, max(lms.g, lms.b)), 1e-9), vec3f(0), vec3f(1)); let w = P.film*(s*(1 - u) + u);
        let r = lms*g*W203*(1 - w) + (o - P.flare)*w; c = P.exposure/W203*(P.lms2rgb_src*(P.flare + r));
      }
      if ((P.flags & 4u) != 0u) {
        let ipt = I2*pq_oetf(P.rgb2lms*c*W203); let idx = vec3f((ipt.x - P.gmin)/(P.gmax - P.gmin), 2*length(ipt.yz), 0.5/3.14159265358979*atan2(ipt.z, ipt.y) + 0.5);
        c = P.lms2rgb_dst*pq_eotf(I2INV*lut3(idx))/W203;
      } else { c = P.lms2rgb_dst*(P.rgb2lms*c); }
    }
  }
  return max(c, vec3f(0))/P.out_a;
}
fn map(v: vec3f) -> vec3f { let c = signal(v); if (identity()) { return c; } return encode(linear(c)); }
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i32(i & 1u)*4 - 1), f32(i32(i >> 1u)*4 - 1), 0, 1); }
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = vec2i(floor(pos.xy - P.origin)); let size = vec2i(textureDimensions(src));
  if (any(p < vec2i(0)) || any(p >= size)) { return vec4f(0, 0, 0, 1); }
  var c: vec3f;
  if (P.pad.x > 0.0) { // frame blending, in linear light
    let a = signal(load_src(src, p)); let b = signal(load_src(src2, p));
    if (identity()) { c = bt1886(mix(pow(max(a + P.out_b, vec3f(0)), vec3f(2.4)), pow(max(b + P.out_b, vec3f(0)), vec3f(2.4)), P.pad.x)); }
    else { c = encode(mix(shown(linear(a)), shown(linear(b)), P.pad.x)); }
  } else { c = map(load_src(src, p)); }
  if ((P.flags & 64u) != 0u) { c = clamp(c, vec3f(0), vec3f(1)) + (textureLoad(noise, vec2i(pos.xy) & vec2i(63), 0).r - 0.5)*P.dither; }
  return vec4f(c, 1); }`;
