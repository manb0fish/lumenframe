// Shaders. All colors are 32-bit float. Linear light is in units of 203 cd/m2.
// Everything that can change per frame is in buffers, so no pipeline is compiled during playback.

const COMMON = /* wgsl */ `
const M1: f32 = 0.1593017578125; const M2: f32 = 78.84375; const C1: f32 = 0.8359375; const C2: f32 = 18.8515625; const C3: f32 = 18.6875;
const W203: f32 = 0.0203; // 203 / 10000
fn pq_eotf(v: vec3f) -> vec3f { let x = pow(clamp(v, vec3f(0), vec3f(1)), vec3f(1/M2)); return pow(max(x - C1, vec3f(0)) / (C2 - C3*x), vec3f(1/M1)); }
fn pq_oetf(v: vec3f) -> vec3f { let x = pow(max(v, vec3f(0)), vec3f(M1)); return pow((C1 + C2*x)/(1 + C3*x), vec3f(M2)); }
`;

// --- planes to RGB ---
export const DECODE_STRUCT = /* wgsl */ `
struct Decode {
  size: vec2u, chroma: vec2u,      // luma and chroma size
  shift: vec2f,                    // chroma position, in luma pixels
  flags: u32,                      // 1 Dolby Vision, 2 emulate 16-bit float truncation (validation only)
  depth_max: f32,                  // 2^depth - 1
  mat: mat3x3f, off: vec3f,        // RGB = mat * (code - off)
  dv_nonlinear: mat3x3f, dv_offset: vec3f, dv_linear: mat3x3f,
};`;

function chromaWeights() {
  // 6-tap Lanczos-3, as mpv's default chroma upscaler; two phases, computed from the chroma shift
  return /* wgsl */ `
fn lz(x: f32) -> f32 { if (abs(x) < 1e-6) { return 1.0; } if (abs(x) >= 3.0) { return 0.0; } let p = 3.14159265358979*x; return 3.0*sin(p)*sin(p/3.0)/(p*p); }
struct Taps { base: i32, w: array<f32, 6> };
fn taps(n: u32, shift: f32) -> Taps {
  let u = (f32(n) - 0.5 - shift)/2.0; let b = floor(u); var t: Taps; t.base = i32(b) - 2; var s = 0.0;
  for (var k = 0; k < 6; k++) { let v = lz(u - (b + f32(k - 2))); t.w[k] = v; s += v; }
  for (var k = 0; k < 6; k++) { t.w[k] /= s; }
  return t; }`;
}

/** Vertical chroma upsampling, two planes into one rg32float texture. */
export const chromaVert = (interleaved: boolean) => /* wgsl */ `${COMMON}${DECODE_STRUCT}${chromaWeights()}
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) var cb: texture_2d<u32>; @group(0) @binding(2) var cr: texture_2d<u32>;
@group(0) @binding(3) var dst: texture_storage_2d<rg32float, write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= D.chroma.x || id.y >= D.size.y) { return; }
  let t = taps(id.y & 1u, D.shift.y); let b = i32(id.y >> 1u) + t.base; let hi = i32(D.chroma.y) - 1; var o = vec2f(0);
  for (var k = 0; k < 6; k++) { let p = vec2i(i32(id.x), clamp(b + k, 0, hi));
    o += t.w[k]*${interleaved ? "vec2f(textureLoad(cb, p, 0).rg)" : "vec2f(f32(textureLoad(cb, p, 0).r), f32(textureLoad(cr, p, 0).r))"}; }
  if ((D.flags & 2u) != 0u) { o = bitcast<vec2f>(bitcast<vec2u>(o/65535.0) & vec2u(0xffffe000u))*65535.0; }
  textureStore(dst, id.xy, vec4f(o, 0, 0)); }`;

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

/** Horizontal chroma upsampling, matrix or Dolby Vision, into nonlinear RGB. */
export const mergePlanes = /* wgsl */ `${COMMON}${DECODE_STRUCT}${chromaWeights()}
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) var luma: texture_2d<u32>; @group(0) @binding(2) var chroma: texture_2d<f32>;
@group(0) @binding(3) var dst: texture_storage_2d<rgba32float, write>; @group(0) @binding(4) var<storage, read> dv: array<f32>;
${DOVI}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= D.size.x || id.y >= D.size.y) { return; }
  let t = taps(id.x & 1u, D.shift.x); let b = i32(id.x >> 1u) + t.base; let hi = i32(D.chroma.x) - 1; var o = vec2f(0);
  for (var k = 0; k < 6; k++) { o += t.w[k]*textureLoad(chroma, vec2i(clamp(b + k, 0, hi), i32(id.y)), 0).rg; }
  let c = vec3f(f32(textureLoad(luma, id.xy, 0).r), o); var rgb: vec3f;
  if ((D.flags & 1u) != 0u) { let sig = D.dv_nonlinear*(reshape(c/(D.depth_max + 1.0)) - D.dv_offset); rgb = pq_oetf(D.dv_linear*pq_eotf(sig)); }
  else { rgb = D.mat*(c - D.off); }
  textureStore(dst, id.xy, vec4f(rgb, 1)); }`;

/** HDR peak measurement (pl_shader_detect_peak). Input is nonlinear RGB. */
export const peakDetect = (transfer: string) => /* wgsl */ `${COMMON}
struct S { count: atomic<u32>, active_: atomic<u32>, sum_pq: atomic<u32>, sum_lin: atomic<u32>, max_y: atomic<u32>, max_rgb: atomic<u32>, a: u32, b: u32 };
struct P { mat: mat3x3f, y: vec3f, lin: vec4f, luma: vec3f };
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var<storage, read_write> out: array<S, 12>; @group(0) @binding(2) var<uniform> U: P;
var<workgroup> w_pq: atomic<u32>; var<workgroup> w_my: atomic<u32>; var<workgroup> w_lin: atomic<u32>; var<workgroup> w_ml: atomic<u32>; var<workgroup> w_black: atomic<u32>;
${linearize(transfer, "U.lin", "U.luma")}
@compute @workgroup_size(16,16) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u, @builtin(num_workgroups) nw: vec3u) {
  let p = min(id.xy, textureDimensions(src) - 1); let c = U.mat*linearize(textureLoad(src, p, 0).rgb)*W203;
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
export const scalePass = (axis: "x" | "y", opts: { transfer: string; sigmoid: boolean; linear: boolean }) => /* wgsl */ `${COMMON}
struct P { lin: vec4f, luma: vec4f, taps: u32, n_in: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var dst: texture_storage_2d<rgba32float, write>;
@group(0) @binding(2) var<uniform> U: P; @group(0) @binding(3) var<storage, read> w: array<f32>; // per output: first index, then weights
${linearize(opts.transfer, "U.lin", "U.luma.xyz")}
const S_OFF: f32 = 1.0/(1.0 + exp(6.5*0.75)); const S_SC: f32 = 1.0/(1.0 + exp(6.5*(0.75 - 1.0))) - S_OFF;
fn enc(v: vec3f) -> vec3f { ${opts.linear ? "var c = linearize(v);" : "var c = v;"}
  ${opts.sigmoid ? "let s = clamp(c, vec3f(0), vec3f(1))*S_SC + S_OFF; c = (log(s/(1 - s)) - log(S_OFF/(1 - S_OFF)))/6.5;" : ""} return c; }
fn dec(v: vec3f) -> vec3f { ${opts.sigmoid ? "return (1/(1 + exp(-(clamp(v, vec3f(0), vec3f(1))*6.5 + log(S_OFF/(1 - S_OFF))))) - S_OFF)/S_SC;" : "return v;"} }
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(dst); if (id.x >= size.x || id.y >= size.y) { return; }
  let row = id.${axis}*(U.taps + 1u); let first = i32(w[row]); var c = vec3f(0);
  for (var k = 0u; k < U.taps; k++) { let q = clamp(first + i32(k), 0, i32(U.n_in) - 1);
    c += w[row + 1u + k]*${axis === "x" ? "enc(textureLoad(src, vec2i(q, i32(id.y)), 0).rgb)" : "textureLoad(src, vec2i(i32(id.x), q), 0).rgb"}; }
  textureStore(dst, id.xy, vec4f(${axis === "x" ? "c" : "dec(c)"}, 1)); }`;

export const MAP_STRUCT = /* wgsl */ `
struct Params {
  space: mat3x3f, rgb2lms: mat3x3f, lms2rgb_src: mat3x3f, lms2rgb_dst: mat3x3f,
  lin: vec4f, luma: vec4f,
  flare: f32, knee_in: f32, knee_gain: f32, film: f32, exposure: f32, gmin: f32, gmax: f32, imin: f32, imax: f32, mclip: f32, mpeak: f32,
  flags: u32, // 1 identity 2 tone 4 gamut 8 space matrix 16 input is already linear 32 emulate 16-bit float truncation 64 dither
  out_a: f32, out_b: f32, out_min: f32, dither: f32,
  origin: vec2f, pad: vec2f,
};
struct Tone { v: array<vec4f, 64> };`;

/** Color mapping to the canvas (or to a float texture for validation). */
export const colorMap = (transfer: string, filterable: boolean) => /* wgsl */ `${COMMON}${MAP_STRUCT}
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var<uniform> P: Params; @group(0) @binding(2) var<uniform> T: Tone;
@group(0) @binding(3) var lut: texture_3d<f32>; ${filterable ? "@group(0) @binding(4) var smp: sampler;" : ""} @group(0) @binding(5) var noise: texture_2d<f32>;
const I2 = mat3x3f(0.4, 4.455, 0.8056, 0.4, -4.851, 0.3572, 0.2, 0.396, -1.1628);
const I2INV = mat3x3f(1.0, 1.0, 1.0, 0.097568930514613919, -0.11387648547314712, 0.032615109917066409, 0.2052264331645916, 0.13321715836999806, -0.67688718306917931);
${linearize(transfer, "P.lin", "P.luma.xyz")}
fn tone(i: u32) -> f32 { return T.v[i >> 2u][i & 3u]; }
fn tm1(v: f32) -> f32 { let p = clamp((v - P.imin)/(P.imax - P.imin), 0.0, 1.0)*255.0; let b = min(u32(p), 254u); return mix(tone(b), tone(b + 1u), p - f32(b)); }
fn tm3(v: vec3f) -> vec3f { return vec3f(tm1(v.x), tm1(v.y), tm1(v.z)); }
fn lut3(i: vec3f) -> vec3f { let n = vec3f(textureDimensions(lut)); let p = clamp(i, vec3f(0), vec3f(1))*(n - 1);
  ${filterable ? "return textureSampleLevel(lut, smp, (p + 0.5)/n, 0).rgb;" : `let b = min(floor(p), n - 2); let w = p - b; var o = vec3f(0);
  for (var k = 0u; k < 8u; k++) { let d = vec3u(k & 1u, (k >> 1u) & 1u, k >> 2u); let q = select(1 - w, w, d == vec3u(1)); o += q.x*q.y*q.z*textureLoad(lut, vec3u(b) + d, 0).rgb; } return o;`} }
fn map(v: vec3f) -> vec3f {
  var c = v;
  if ((P.flags & 32u) != 0u) { c = bitcast<vec3f>(bitcast<vec3u>(c) & vec3u(0xffffe000u)); }
  if ((P.flags & 17u) == 1u) { return c; }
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
  return pow(max(c, vec3f(0))/P.out_a, vec3f(1/2.4)) - P.out_b; // BT.1886
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i32(i & 1u)*4 - 1), f32(i32(i >> 1u)*4 - 1), 0, 1); }
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = vec2i(floor(pos.xy - P.origin)); let size = vec2i(textureDimensions(src));
  if (any(p < vec2i(0)) || any(p >= size)) { return vec4f(0, 0, 0, 1); }
  var c = map(textureLoad(src, p, 0).rgb);
  if ((P.flags & 64u) != 0u) { c = clamp(c, vec3f(0), vec3f(1)) + (textureLoad(noise, vec2i(pos.xy) & vec2i(63), 0).r - 0.5)*P.dither; }
  return vec4f(c, 1); }`;
