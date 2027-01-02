// Shaders. All arithmetic is 32-bit float; images between passes are 16-bit float (MID), as in mpv. Linear light is in units of 203 cd/m2.
import { DEBAND_FIELDS, debandLuma, halfCodes } from "./deband.ts";
/** Format of RGB images between passes: half the memory traffic of 32-bit float; mpv's own intermediate format. */
export const MID = "rgba16float";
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

/** Vertical chroma upsampling, two planes into one rg32float texture. float: chroma codes in one rg32float texture (hardware Dolby Vision). */
export const chromaVert = (interleaved: boolean, float = false) => /* wgsl */ `${COMMON}${DECODE_STRUCT}${chromaWeights()}
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) var cb: texture_2d<${float ? "f32" : "u32"}>; @group(0) @binding(2) var cr: texture_2d<${float ? "f32" : "u32"}>;
@group(0) @binding(3) var dst: texture_storage_2d<rg32float, write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= D.chroma.x || id.y >= D.size.y) { return; }
  let t = taps(id.y & 1u, 1u); let b = i32(id.y >> 1u) + t.base; let hi = i32(D.chroma.y) - 1; var o = vec2f(0);
  for (var k = 0; k < 6; k++) { let p = vec2i(i32(id.x), clamp(b + k, 0, hi));
    o += t.w[k]*${interleaved || float ? "vec2f(textureLoad(cb, p, 0).rg)" : "vec2f(f32(textureLoad(cb, p, 0).r), f32(textureLoad(cr, p, 0).r))"}; }
  if ((D.flags & 2u) != 0u) { o = ${halfCodes("o")}; }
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

/** Horizontal chroma upsampling, matrix or Dolby Vision, into nonlinear RGB. float: luma codes in an r32float texture.
 *  deband: luma debanded here (color/deband.ts), as mpv merges it into this pass. */
export const mergePlanes = (float = false, deband = false) => /* wgsl */ `${COMMON}${DECODE_STRUCT}${chromaWeights()}
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) var luma: texture_2d<${float ? "f32" : "u32"}>; @group(0) @binding(2) var chroma: texture_2d<f32>;
@group(0) @binding(3) var dst: texture_storage_2d<${MID}, write>; @group(0) @binding(4) var<storage, read> dv: array<f32>;
${DOVI}
${deband ? debandLuma(float) : ""}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= D.size.x || id.y >= D.size.y) { return; }
  let t = taps(id.x & 1u, 0u); let b = i32(id.x >> 1u) + t.base; let hi = i32(D.chroma.x) - 1; var o = vec2f(0);
  for (var k = 0; k < 6; k++) { o += t.w[k]*textureLoad(chroma, vec2i(clamp(b + k, 0, hi), i32(id.y)), 0).rg; }
  let c = vec3f(${deband ? "deband(vec2i(id.xy), vec2i(D.size))" : "f32(textureLoad(luma, id.xy, 0).r)"}, o); var rgb: vec3f;
  if ((D.flags & 1u) != 0u) { let sig = D.dv_nonlinear*(reshape(c/(D.depth_max + 1.0)) - D.dv_offset); rgb = pq_oetf(D.dv_linear*pq_eotf(sig)); }
  else { rgb = D.mat*(c - D.off); }
  textureStore(dst, id.xy, vec4f(rgb, 1)); }`;

// --- Planes from a hardware frame ---
// Chrome converts the planes to 8-bit RGB with the matrix the stream names (Dolby Vision 5 is declared YCgCo, see
// io/hevc-sps.ts), upsampling chroma bilinearly as if it were centered. rgbSplit undoes the matrix (codes = mat*rgb + off): luma per pixel, chroma averaged over each 2x2 block, which
// is Chrome's bilinear filter averaged, [1/8 3/4 1/8] both ways. chromaDeconv takes one step back from that filter
// (more steps amplify the 8-bit noise). Then the planes go through the same passes as decoded planes, mpv's chroma filter included.
const CLIP_STRUCT = /* wgsl */ `
// gray: chroma codes that are gray (Dolby Vision: after reshaping; YCbCr: 512), w: 0 where reshaping ignores that chroma; mode: 0 plain inverse, 1 recover clipped pixels;
// iters: joint refinement steps; k: Chrome's YCgCo scales (luma, Cg, Co) and the step size; k0: its Cg, Co offsets;
// ymin, ymax: the lowest and highest luma codes reshaping knows (its first and last pivots); gate: how far from gray a pixel may stay before the pull fades;
// fill: 1 to carry chroma from unclipped surroundings into areas clipped high (see FILL)
struct Clip { gray: vec2f, w: vec2f, mode: u32, iters: u32, ymax: f32, fill: u32, k: vec4f, k0: vec2f, ymin: f32, gate: f32 };`;
// --- Chroma of large areas clipped high ---
// Inside a large area where Chrome clipped a channel high (bokeh, lamps, signs), per-pixel recovery takes the least excess
// beyond the limit, but the true chroma is often far beyond it (Co 760 against 607), so the cores came out pale. Their own
// chroma is close to that of unclipped pixels around them, which the clipped pixels' other channels cannot rule out. FILL:
// the chroma of 2x2 blocks with no clipped pixel, pushed and pulled through a pyramid (2x2 means down, nearest up blurred
// [1 2 1]/4 both ways, each level keeping what it knew), becomes the target of recovery for pixels clipped high instead of
// gray, without the gate (each clipped channel still stays on its side of the limit, so the result is never paler than
// before), by no more than FILL_CAP 8-bit steps of excess per pixel from where the channel is not clipped (fillSplitMain),
// and the joint steps pull toward it where a sample sees such a pixel. Pixels also clipped low keep the gray target (the
// credits: white letters on a black that is clipped everywhere). The pyramid holds codes - 512, from level 1 (half the
// chroma size) up; level 0 is computed where it is needed (fill_target).
// Measured with tools/web-lab/dvclip.py (fill) on the Dolby Vision 5 test film, delta E ITP of pixels clipped high on 9
// frames with large clipped lights: 28 -> 11, 26 -> 21, 31 -> 14, 24 -> 10, 16 -> 3, 13 -> 5, 26 -> 10, 19 -> 9, 26 -> 7;
// on the GPU (hardware against software, 40 frames) mean rms 0.0043 -> 0.0029, frames without such pixels unchanged, one
// frame of small spots slightly worse (0.0022 -> 0.0024). Without the cap, small spots got 2-3x worse; the rim's chroma beat
// extrapolating the hidden channel (biharmonic: 3x too high where a lamp levels off) and a fit of it to the other channels
// (far too low). Cost on an RX 6600 XT, 4K stream in a 1080p window: about 0.7 ms per frame with such pixels (lean renderer
// about 0.2 ms).
export const FILL_CAP = 3, FILL_RAD = 16;
export const FILL = /* wgsl */ `
fn fill_target(est: texture_2d<f32>, q: vec2i, n: vec2i) -> vec2f {
  let m = vec2i(textureDimensions(est)) - 1; var s = vec2f(0);
  for (var j = -1; j <= 1; j++) { for (var i = -1; i <= 1; i++) {
    let p = min(clamp(q + vec2i(i, j), vec2i(0), n - 1) >> vec2u(1u), m);
    s += f32((2 - abs(i))*(2 - abs(j)))/16.0*textureLoad(est, p, 0).xy; } }
  return s + 512.0; }`;
/** The first pass of rgbSplit (and of rgbSplit in color/wgsl-lean.ts): load(p) reads pixel p (vec2u), store(v) writes a block's
 *  mean chroma; lvl1: also level 1 of the fill pyramid. */
export const splitMain = (load: (p: string) => string, store: (v: string) => string, lvl1: boolean) => /* wgsl */ `
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u, @builtin(num_workgroups) nw: vec3u) {
  var mine = vec3f(0); // chroma - 512 and 1 for a block with no clipped pixel
  if (all(id.xy < D.chroma)) {
    var s = vec2f(0); var n = 0.0; var clipped = 0u;
    for (var k = 0u; k < 4u; k++) { let p = 2u*id.xy + vec2u(k & 1u, k >> 1u); if (any(p >= D.size)) { continue; }
      let o = ${load("p")}; clipped |= select(0u, 1u, any(o <= vec3f(0.0))) | select(0u, 3u, any(o >= vec3f(1.0)));
      let c = recover(o); textureStore(luma, p, vec4f(c.x, 0, 0, 0)); s += c.yz; n += 1.0; }
    ${store("s/n")}
    if (clipped != 0u) { atomicOr(&w_clip, clipped); } else { mine = vec3f(s/n - 512.0, 1.0); }
  }
  ${lvl1 ? "sh_blk[li] = mine;" : ""}
  workgroupBarrier();
  if (li == 0u) { tiles[wg.y*nw.x + wg.x] = atomicLoad(&w_clip); }
  ${lvl1 ? `if (all((lid.xy & vec2u(1u)) == vec2u(0u)) && all(id.xy/2u < textureDimensions(lvl1))) {
    let a = sh_blk[li] + sh_blk[li + 1u] + sh_blk[li + 8u] + sh_blk[li + 9u];
    textureStore(lvl1, id.xy/2u, vec4f(select(vec2f(0), a.xy/max(a.z, 1.0), a.z > 0.0), min(a.z, 1.0), 0)); }` : ""} }`;
/** The fill pass of rgbSplit (and of rgbSplit in color/wgsl-lean.ts): load(p) reads pixel p (vec2i), store(v) writes a block's
 *  mean chroma. Only pixels clipped high and not low move toward the fill, and each clipped channel's excess beyond the limit
 *  is capped at FILL_CAP 8-bit steps per pixel of chessboard distance to the nearest pixel where that channel is not clipped
 *  high: a small spot or a thin line has little excess, and its surroundings are often a different color. The distance is
 *  searched within FILL_RAD pixels around the workgroup's 16x16 pixels (one bit per channel in shared memory, then distances
 *  along rows, then across them). A pixel whose clipped channels gain no excess stays as it was: another solution at the same
 *  limit would only move its chroma. One workgroup per tile of fillList (list: count, then tile indices). */
export const fillSplitMain = (load: (p: string) => string, store: (v: string) => string) => /* wgsl */ `
const RAD = ${FILL_RAD}i; const SIDE = ${16 + 2 * FILL_RAD}i;
var<workgroup> sh_hi: array<u32, ${(16 + 2 * FILL_RAD) ** 2}>; var<workgroup> sh_hd: array<u32, ${(16 + 2 * FILL_RAD) * 16}>; var<workgroup> w_tile: u32;
fn rgb_of(c: vec3f) -> vec3f { // codes back to Chrome's RGB (YCgCo)
  return c.x/K.k.x + vec3f(-1.0, 1.0, -1.0)*(c.y - K.k0.x)/K.k.y + vec3f(1.0, 0.0, -1.0)*(c.z - K.k0.y)/K.k.z; }
@compute @workgroup_size(8,8) fn main(@builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u, @builtin(num_workgroups) nw: vec3u) {
  if (li == 0u) { let j = wg.y*nw.x + wg.x; w_tile = select(0xffffffffu, list[j + 1u], j < list[0]); }
  let tile = workgroupUniformLoad(&w_tile); if (tile == 0xffffffffu) { return; }
  let t = vec2u(tile % ((D.chroma.x + 7u)/8u), tile / ((D.chroma.x + 7u)/8u)); let id = t*8u + lid.xy; // chroma sample
  let size = vec2i(D.size); let p0 = vec2i(t*16u) - RAD;
  for (var i = i32(li); i < SIDE*SIDE; i += 64) {
    let p = p0 + vec2i(i % SIDE, i / SIDE); var b = 0u;
    if (all(p >= vec2i(0)) && all(p < size)) { let o = ${load("p")}; b = select(0u, 1u, o.x >= 1.0) | select(0u, 2u, o.y >= 1.0) | select(0u, 4u, o.z >= 1.0); }
    sh_hi[i] = b; }
  workgroupBarrier();
  for (var i = i32(li); i < SIDE*16; i += 64) { // per row and column of the tile: distance along the row, 8 bits per channel
    let r = i/16; let x = i % 16 + RAD; var d = vec3u(u32(RAD + 1)); var left = 7u;
    for (var k = 0; k <= RAD && left != 0u; k++) {
      let m = ~(sh_hi[r*SIDE + x - k] & sh_hi[r*SIDE + x + k]) & left;
      d = select(d, vec3u(u32(k)), (vec3u(m) & vec3u(1u, 2u, 4u)) != vec3u(0u)); left &= ~m; }
    sh_hd[i] = d.x | (d.y << 8u) | (d.z << 16u); }
  workgroupBarrier();
  if (any(id >= D.chroma)) { return; }
  let tgt = fill_target(est, vec2i(id), vec2i(D.chroma)); var s = vec2f(0); var n = 0.0;
  for (var k = 0u; k < 4u; k++) { let p = 2u*id + vec2u(k & 1u, k >> 1u); if (any(p >= D.size)) { continue; }
    let o = ${load("vec2i(p)")}; var c = recover(o); let hi = o >= vec3f(1.0);
    if (any(hi) && !any(o <= vec3f(0.0))) {
      let lp = vec2i(p) - p0; var d = vec3u(u32(RAD + 1));
      for (var dy = -RAD; dy <= RAD; dy++) { let h = sh_hd[(lp.y + dy)*16 + lp.x - RAD];
        d = min(d, max(vec3u(u32(abs(dy))), vec3u(h & 255u, (h >> 8u) & 255u, h >> 16u))); }
      let cf = recover_to(o, tgt, 1e9); let pr = rgb_of(c); let pf = rgb_of(cf); var a = 2.0;
      for (var ch = 0u; ch < 3u; ch++) {
        let er = max(pr[ch] - 1.0, 0.0); let ef = pf[ch] - 1.0;
        if (hi[ch] && ef - er > 1e-6) { a = min(a, clamp((${FILL_CAP.toFixed(1)}*f32(d[ch])/255.0 - er)/(ef - er), 0.0, 1.0)); } }
      if (a <= 1.0) { c += a*(cf - c); } } // no clipped channel gains excess: as before
    textureStore(luma, p, vec4f(c.x, 0, 0, 0)); s += c.yz; n += 1.0; }
  ${store("s/n")} }`;
/** Tiles of rgbSplit with a pixel clipped high, listed for the fill passes (list[0]: count, cleared before; then tile indices). */
export const fillList = /* wgsl */ `
@group(0) @binding(0) var<storage, read> tiles: array<u32>; @group(0) @binding(1) var<storage, read_write> list: array<atomic<u32>>; @group(0) @binding(2) var<uniform> n: vec4u;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= n.xy)) { return; }
  let i = id.y*n.x + id.x;
  if ((tiles[i] & 2u) != 0u) { atomicStore(&list[atomicAdd(&list[0], 1u) + 1u], i); } }`;
/** Indirect dispatch arguments of the fill passes (3 per pass): their sizes in dims if a tile is listed, else nothing at all;
 *  0xffffffff in dims: one workgroup per listed tile (rows of 65535). */
export const fillArgs = /* wgsl */ `
@group(0) @binding(0) var<storage, read> list: array<u32>; @group(0) @binding(1) var<storage, read> dims: array<u32>; @group(0) @binding(2) var<storage, read_write> args: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let k = id.x; if (3u*k + 2u >= arrayLength(&dims)) { return; }
  let c = list[0]; var a = vec3u(dims[3u*k], dims[3u*k + 1u], dims[3u*k + 2u]);
  if (a.x == 0xffffffffu) { a = vec3u(min(c, 65535u), (c + 65534u)/65535u, 1u); }
  if (c == 0u) { a = vec3u(0u); }
  args[3u*k] = a.x; args[3u*k + 1u] = a.y; args[3u*k + 2u] = a.z; }`;
/** The next level of the fill pyramid: weighted mean of 2x2 texels. */
export const fillDown = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dst))) { return; }
  let n0 = textureDimensions(src); var s = vec2f(0); var n = 0.0;
  for (var k = 0u; k < 4u; k++) { let q = 2u*id.xy + vec2u(k & 1u, k >> 1u); if (any(q >= n0)) { continue; }
    let t = textureLoad(src, q, 0); s += t.z*t.xy; n += t.z; }
  textureStore(dst, id.xy, vec4f(select(vec2f(0), s/max(n, 1.0), n > 0.0), min(n, 1.0), 0)); }`;
/** Back down the pyramid: what a level knew, the rest from the level above (nearest, blurred [1 2 1]/4). The top level binds itself as the level above. */
export const fillUp = /* wgsl */ `
@group(0) @binding(0) var lvl: texture_2d<f32>; @group(0) @binding(1) var coarse: texture_2d<f32>; @group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2i(textureDimensions(dst)); let q = vec2i(id.xy); if (any(q >= n)) { return; }
  let m = vec2i(textureDimensions(coarse)) - 1; var up = vec2f(0);
  for (var j = -1; j <= 1; j++) { for (var i = -1; i <= 1; i++) {
    up += f32((2 - abs(i))*(2 - abs(j)))/16.0*textureLoad(coarse, min(clamp(q + vec2i(i, j), vec2i(0), n - 1) >> vec2u(1u), m), 0).xy; } }
  let t = textureLoad(lvl, q, 0);
  textureStore(dst, q, vec4f(t.z*t.xy + (1.0 - t.z)*up, 0, 0)); }`;
/** fill 1: also level 1 of the fill pyramid (FILL): per texel, the mean chroma (codes - 512) of the 2x2 blocks with no clipped
 *  pixel, and min(their count, 1). fill 2: the second pass, after the fill pyramid: only the tiles fillList lists, whose pixels
 *  clipped high (and not low) move toward the fill (fillSplitMain; the others as before); luma and blocks are rewritten in
 *  place there. */
export const rgbSplit = (fill: 0 | 1 | 2 = 0) => /* wgsl */ `${DECODE_STRUCT}${CLIP_STRUCT}
@group(0) @binding(0) var<uniform> D: Decode; @group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var luma: texture_storage_2d<r32float, write>; @group(0) @binding(3) var blocks: texture_storage_2d<rg32float, write>;
@group(0) @binding(4) var<uniform> K: Clip; @group(0) @binding(5) var<storage, ${fill === 2 ? "read> list" : "read_write> tiles"}: array<u32>;
${fill === 2 ? `@group(0) @binding(6) var est: texture_2d<f32>;${FILL}` : "var<workgroup> w_clip: atomic<u32>;"}
${fill === 1 ? `@group(0) @binding(6) var lvl1: texture_storage_2d<rgba16float, write>; var<workgroup> sh_blk: array<vec3f, 64>;` : ""}
fn solve3(a: mat3x3f, b: vec3f) -> vec3f { // Cramer's rule
  let d = determinant(a); if (abs(d) < 1e-30) { return vec3f(0); }
  return vec3f(determinant(mat3x3f(b, a[1], a[2])), determinant(mat3x3f(a[0], b, a[2])), determinant(mat3x3f(a[0], a[1], b)))/d; }
// A clipped channel could have been anything beyond its limit. Of the codes that give the same RGB, take the one whose chroma
// is nearest to what reshaping turns into gray (least squares over the clipped channels, the others fixed), keeping each
// clipped channel on its side of the limit: of the subsets of clipped channels allowed to move, the one with the lowest cost
// whose solution respects the limits. Unbounded, saturated pixels are pulled toward gray (Dolby Vision's own intro: worse
// than no recovery at all).
// Then limits on that move, for colors that are not gray (a dark red with green clipped: the pull took luma below black
// and crushed it): luma never below the first luma pivot (lower codes do not exist for reshaping), and the move fades with
// the chroma distance it could not remove, exp(-q/2 gate^2). Measured on 32 frames of 3 films against mpv: tools/web-lab dvclip.
// Likewise luma never above the last pivot: a warm highlight clipped in red and blue was pulled to gray at code 1031, a step
// of 45 Co codes from its neighbors clipped in red alone.
// recover_to: toward chroma tgt instead of gray, the move faded by gate (FILL: no fading).
fn recover(rgb: vec3f) -> vec3f { return recover_to(rgb, K.gray, K.gate); }
fn recover_to(rgb: vec3f, tgt: vec2f, gate: f32) -> vec3f {
  let c0 = D.mat*rgb + D.off; let lo = rgb <= vec3f(0.0); let hi = rgb >= vec3f(1.0);
  let mask = select(0u, 1u, lo.x || hi.x) | select(0u, 2u, lo.y || hi.y) | select(0u, 4u, lo.z || hi.z);
  if (K.mode == 0u || mask == 0u) { return c0; }
  let r = K.w*(tgt - c0.yz); var best = c0; var cost = dot(r, r);
  for (var s = 1u; s < 8u; s++) {
    if ((s & ~mask) != 0u) { continue; }
    var a: mat3x3f; var rhs = vec3f(0); // normal equations over the channels in s
    var cols: array<vec2f, 3>;
    for (var k = 0u; k < 3u; k++) { cols[k] = select(vec2f(0), K.w*D.mat[k].yz, (s & (1u << k)) != 0u); }
    for (var i = 0u; i < 3u; i++) { for (var j = 0u; j < 3u; j++) { a[j][i] = dot(cols[i], cols[j]) + select(0.0, 1e-3, i == j); } rhs[i] = dot(cols[i], r); }
    let t = solve3(a, rhs);
    if (any(lo & (t > vec3f(0.5/255.0))) || any(hi & (t < vec3f(-0.5/255.0)))) { continue; } // within half an 8-bit step
    let c = c0 + D.mat*t; let e = K.w*(tgt - c.yz); let q = dot(e, e);
    if (q < cost - 1e-6) { cost = q; best = c; }
  }
  if (best.x < K.ymin && c0.x >= K.ymin && c0.x - best.x > 1e-6) { best = c0 + (c0.x - K.ymin)/(c0.x - best.x)*(best - c0); }
  if (best.x > K.ymax && c0.x <= K.ymax && best.x - c0.x > 1e-6) { best = c0 + (K.ymax - c0.x)/(best.x - c0.x)*(best - c0); }
  let e = K.w*(tgt - best.yz);
  return c0 + exp(-dot(e, e)/(2.0*gate*gate))*(best - c0); }
// tiles: per workgroup (8x8 chroma samples, 16x16 pixels), 1 if a pixel in it is clipped, | 2 if one is clipped high; the joint passes skip the rest.
${fill === 2 ? fillSplitMain(p => `textureLoad(src, ${p}, 0).rgb`, v => `textureStore(blocks, id.xy, vec4f(${v}, 0, 0));`) : splitMain(p => `textureLoad(src, ${p}, 0).rgb`, v => `textureStore(blocks, id.xy, vec4f(${v}, 0, 0));`, fill === 1)}`;
// Joint refinement (hardware Dolby Vision, YCgCo): every pixel's RGB is luma plus a bilinear mix of four chroma samples, so a
// sample is seen by 16 pixels. Least squares over the channels that were not clipped (and clipped ones the model puts on the
// wrong side of the limit) refines the samples; a pixel's luma is what its unclipped channels say, given the chroma.
// jointPixel: luma, and per pixel the gradient and weight for Cg and Co. jointChroma: one Jacobi step per sample.
// The step divides by the diagonal of the normal equations (squared weights), but by no less than 0.390625 times the plain
// weights' sum (0.390625 = 1.5625/4, squared over plain weights of the 16 pixels): a sample seen by a few pixels, one corner
// at 1/16 say, moved 8 times that pixel's error and diverged (a highlight speckled dark violet, and its false peak darkened
// the frame). Where all 16 pixels count the two are equal, so the step there is unchanged.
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
/** last: the last pass, which rewrites luma in place near clipped pixels (elsewhere the chroma is unchanged and rgbSplit's luma
 *  stays: skipping those tiles saves the pass most of its reads and writes, and a second luma texture); the others only write
 *  gradients, where they are read. A pixel reads and writes only its own luma, so in place is safe. */
export const jointPixel = (last: boolean) => /* wgsl */ `${JOINT_COMMON}
@group(0) @binding(2) var src: texture_2d<f32>; @group(0) @binding(3) var chroma: texture_2d<f32>;
${last ? `@group(0) @binding(4) var luma: texture_storage_2d<r32float, read_write>;
${NEAR_CLIP(5)}` : `@group(0) @binding(4) var luma0: texture_2d<f32>; @group(0) @binding(5) var grad: texture_storage_2d<rgba16float, write>;
${NEAR_CLIP(6)}`}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= D.size)) { return; }
  if (!near_clip(vec2i(id.xy >> vec2u(4u)))) { return; }
  let s1 = vec2i(id.xy >> vec2u(1u)); let s2 = other(s1, id.xy); // Chrome's bilinear chroma: 3/4 nearest sample, 1/4 next, per axis
  let c = 0.5625*textureLoad(chroma, s1, 0).rg + 0.1875*textureLoad(chroma, vec2i(s2.x, s1.y), 0).rg + 0.1875*textureLoad(chroma, vec2i(s1.x, s2.y), 0).rg + 0.0625*textureLoad(chroma, s2, 0).rg;
  let cg = (c.x - K.k0.x)/K.k.y; let co = (c.y - K.k0.y)/K.k.z; let pc = CA*cg + CB*co;
  let o = textureLoad(src, id.xy, 0).rgb; let lo = o <= vec3f(0.0); let hi = o >= vec3f(1.0); let free = !(lo | hi);
  let fw = select(vec3f(0), vec3f(1), free); let n = dot(fw, vec3f(1));
  var y = ${last ? "textureLoad(luma, id.xy)" : "textureLoad(luma0, id.xy, 0)"}.r/K.k.x;
  if (n > 0.0) { y = dot(fw, o - pc)/n; }
  else { y = clamp(y, max(max(select(-9.0, 1.0 - pc.x, hi.x), select(-9.0, 1.0 - pc.y, hi.y)), select(-9.0, 1.0 - pc.z, hi.z)),
                      min(min(select(9.0, -pc.x, lo.x), select(9.0, -pc.y, lo.y)), select(9.0, -pc.z, lo.z))); }
  let pred = y + pc; let act = free | (lo & (pred > vec3f(0.0))) | (hi & (pred < vec3f(1.0))); let aw = select(vec3f(0), vec3f(1), act);
  let r = aw*(o - pred);
  ${last ? "textureStore(luma, id.xy, vec4f(y*K.k.x, 0, 0, 0));" : "textureStore(grad, id.xy, vec4f(dot(r, CA), dot(r, CB), dot(aw, CA*CA), dot(aw, CB*CB)));"} }`;
/** fill: pulled toward the fill (FILL) instead of gray where a sample sees a pixel clipped high and not low. */
export const jointChroma = (fill = false) => /* wgsl */ `${JOINT_COMMON}
@group(0) @binding(2) var src: texture_2d<f32>; @group(0) @binding(3) var grad: texture_2d<f32>; @group(0) @binding(4) var dst: texture_storage_2d<rg32float, write>;
@group(0) @binding(5) var rgb: texture_2d<f32>;
${NEAR_CLIP(6)}
${fill ? `@group(0) @binding(7) var est: texture_2d<f32>;${FILL}` : ""}
fn wt(px: i32, i: i32, n: i32) -> f32 { // weight of chroma sample i in pixel px (one axis)
  let s1 = px >> 1u; let s2 = clamp(select(s1 + 1, s1 - 1, (px & 1) == 0), 0, n - 1);
  return select(0.0, 0.75, s1 == i) + select(0.0, 0.25, s2 == i); }
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= D.chroma)) { return; }
  let q = vec2i(id.xy);
  if (!near_clip(q >> vec2u(3u))) { textureStore(dst, q, vec4f(textureLoad(src, q, 0).rg, 0, 0)); return; } // as below, without reading 16 pixels
  let n = vec2i(D.chroma); let size = vec2i(D.size); var g = vec4f(0); var d1 = vec2f(0); var touched = false; var high = false;
  for (var j = 2*q.y - 2; j <= 2*q.y + 3; j++) { if (j < 0 || j >= size.y) { continue; } let wy = wt(j, q.y, n.y); if (wy == 0.0) { continue; }
    for (var i = 2*q.x - 2; i <= 2*q.x + 3; i++) { if (i < 0 || i >= size.x) { continue; } let wx = wt(i, q.x, n.x); if (wx == 0.0) { continue; }
      let w = wx*wy; let t = textureLoad(grad, vec2i(i, j), 0); g += vec4f(w*t.xy, w*w*t.zw); d1 += w*t.zw;
      let o = textureLoad(rgb, vec2i(i, j), 0).rgb; touched = touched || any(o <= vec3f(0.0)) || any(o >= vec3f(1.0)); high = high || (any(o >= vec3f(1.0)) && !any(o <= vec3f(0.0))); } }
  let c = textureLoad(src, q, 0).rg;
  if (!touched) { textureStore(dst, q, vec4f(c, 0, 0)); return; } // nothing clipped around: more steps would only amplify noise
  let cn = vec2f((c.x - K.k0.x)/K.k.y, (c.y - K.k0.y)/K.k.z);
  var tg = K.gray; ${fill ? "if (high) { tg = fill_target(est, q, n); }" : ""}
  let lam = 16e-4; let pull = vec2f((tg.x - K.k0.x)/K.k.y, (tg.y - K.k0.y)/K.k.z); // gray, or the fill
  let u = cn + K.k.w*(g.xy + lam*(pull - cn))/(max(g.zw, 0.390625*d1) + lam);
  textureStore(dst, q, vec4f(u.x*K.k.y + K.k0.x, u.y*K.k.z + K.k0.y, 0, 0)); }`;
export const chromaDeconv = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var dst: texture_storage_2d<rg32float, write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2i(textureDimensions(src)); let p = vec2i(id.xy); if (any(p >= size)) { return; }
  let w = vec3f(0.125, 0.75, 0.125); var k = vec2f(0);
  for (var j = -1; j <= 1; j++) { for (var i = -1; i <= 1; i++) { k += w[j + 1]*w[i + 1]*textureLoad(src, clamp(p + vec2i(i, j), vec2i(0), size - 1), 0).rg; } }
  let b = textureLoad(src, p, 0).rg; textureStore(dst, p, vec4f(2.0*b - k, 0, 0)); }`;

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
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var dst: texture_storage_2d<${MID}, write>;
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
         // 512 output encoded as a pure gamma, its exponent in pad.y (else BT.1886); 2048 and 4096: quarter turns clockwise (view.ts)
  out_a: f32, out_b: f32, out_min: f32, dither: f32,
  origin: vec2f, pad: vec2f, // pad.x: frame blending weight of the second source; pad.y: the output's gamma (flag 512)
};
struct Tone { v: array<vec4f, 64> };`;

/** Color mapping to the canvas (or to a float texture for validation). */
export const colorMap = (transfer: string, filterable: boolean) => /* wgsl */ `${COMMON}${MAP_STRUCT}
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var<uniform> P: Params; @group(0) @binding(2) var<uniform> T: Tone;
@group(0) @binding(3) var lut: texture_3d<f32>; ${filterable ? "@group(0) @binding(4) var smp: sampler;" : ""} @group(0) @binding(5) var noise: texture_2d<f32>;
@group(0) @binding(6) var src2: texture_2d<f32>; // frame blending: the next frame, mixed in by P.pad.x
const I2 = mat3x3f(0.4, 4.455, 0.8056, 0.4, -4.851, 0.3572, 0.2, 0.396, -1.1628);
const I2INV = mat3x3f(1.0, 1.0, 1.0, 0.097568930514613919, -0.11387648547314712, 0.032615109917066409, 0.2052264331645916, 0.13321715836999806, -0.67688718306917931);
${linearize(transfer, "P.lin", "P.luma.xyz")}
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
// 1024: a canvas in linear light (HdrScreen). As mpv, no clip at the peak: the map ends there, but for single colors past it
fn encode(l: vec3f) -> vec3f { if ((P.flags & 1024u) != 0u) { return l; } if ((P.flags & 512u) != 0u) { return pow(max(l - P.out_b/P.out_a, vec3f(0)), vec3f(1/P.pad.y)); } return bt1886(l); }
// the output's range in those units: frames are blended as shown, each clipped to black and white (as Renderer.mixOutputs
// mixes the finished outputs)
fn shown(l: vec3f) -> vec3f {
  if ((P.flags & 1024u) != 0u) { return l; }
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
  // an HDR display's canvas is in P3 and may hold less than 0: a panel's blue is often a little outside it, and Chrome shows it
  return select(max(c, vec3f(0)), c, (P.flags & 1024u) != 0u)/P.out_a;
}
fn map(v: vec3f) -> vec3f { let c = signal(v); if (identity()) { return c; } return encode(linear(c)); }
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i32(i & 1u)*4 - 1), f32(i32(i >> 1u)*4 - 1), 0, 1); }
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  var p = vec2i(floor(pos.xy - P.origin)); let size = vec2i(textureDimensions(src)); let turn = (P.flags >> 11u) & 3u;
  if (any(p < vec2i(0)) || any(p >= select(size, size.yx, (turn & 1u) != 0u))) { return vec4f(0, 0, 0, 1); }
  if (turn == 1u) { p = vec2i(p.y, size.y - 1 - p.x); } else if (turn == 2u) { p = size - 1 - p; } else if (turn == 3u) { p = vec2i(size.x - 1 - p.y, p.x); }
  var c: vec3f;
  if (P.pad.x > 0.0) { // frame blending, in linear light
    let a = signal(textureLoad(src, p, 0).rgb); let b = signal(textureLoad(src2, p, 0).rgb);
    if (identity()) { c = bt1886(mix(pow(max(a + P.out_b, vec3f(0)), vec3f(2.4)), pow(max(b + P.out_b, vec3f(0)), vec3f(2.4)), P.pad.x)); }
    else { c = encode(mix(shown(linear(a)), shown(linear(b)), P.pad.x)); }
  } else { c = map(textureLoad(src, p, 0).rgb); }
  if ((P.flags & 64u) != 0u) { c = clamp(c, vec3f(0), vec3f(1)) + (textureLoad(noise, vec2i(pos.xy) & vec2i(63), 0).r - 0.5)*P.dither; }
  return vec4f(c, 1); }`;

/** Frame blending from two finished outputs (Renderer.mixOutputs): decoded to the light the output encodes, mixed by P.w,
 * encoded and dithered again. BT.1886: P.b its black, P.g 2.4; a pure gamma from its black: P.b 0, P.g its exponent (the
 * black, a constant term of the light, leaves a mix unchanged); linear light: g 1. P.top: the largest value. P.copy: the
 * first output as it is. */
export const mixOutputs = /* wgsl */ `
struct M { w: f32, b: f32, dither: f32, copy: f32, g: f32, top: f32 };
@group(0) @binding(0) var a: texture_2d<f32>; @group(0) @binding(1) var b: texture_2d<f32>; @group(0) @binding(2) var<uniform> P: M;
@group(0) @binding(3) var noise: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i32(i & 1u)*4 - 1), f32(i32(i >> 1u)*4 - 1), 0, 1); }
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = vec2i(pos.xy); let x = textureLoad(a, p, 0).rgb;
  if (P.copy > 0.0) { return vec4f(x, 1); }
  let y = textureLoad(b, p, 0).rgb;
  if (all(x == vec3f(0)) && all(y == vec3f(0))) { return vec4f(0, 0, 0, 1); } // bars stay black, as draw() leaves them
  if (P.g == 1.0) { return vec4f(mix(x, y, P.w), 1); } // linear light, also under 0
  let l = mix(pow(max(x + P.b, vec3f(0)), vec3f(P.g)), pow(max(y + P.b, vec3f(0)), vec3f(P.g)), P.w);
  let c = clamp(pow(l, vec3f(1/P.g)) - P.b, vec3f(0), vec3f(P.top)) + (textureLoad(noise, p & vec2i(63), 0).r - 0.5)*P.dither;
  return vec4f(c, 1); }`;
