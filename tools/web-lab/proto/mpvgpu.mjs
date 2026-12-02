// WebGPU re-implementation of mpv/libplacebo's default color pipeline (prototype).
// planes (r16uint) -> chroma Lanczos -> matrix or Dolby Vision reshape -> color map -> target encoding
export const STAGES = ["rgb", "linear", "tone-input", "tone-mapped", "linear-out", "mapped"];
const f = x => { const s = Number(x).toString(); return /[.eE]/.test(s) ? s : s + ".0"; };
const mat = m => `mat3x3f(${[0, 1, 2].map(c => `vec3f(${[0, 1, 2].map(r => f(m[r][c])).join(",")})`).join(",")})`;
export const mul = (a, b) => a.map(r => b[0].map((_, j) => r.reduce((s, v, k) => s + v * b[k][j], 0)));
export function inv(m) {
  const [[a, b, c], [d, e, g], [h, i, k]] = m, A = e * k - g * i, B = g * h - d * k, C = d * i - e * h, D = a * A + b * B + c * C;
  return [[A, c * h - b * k, b * g - c * e], [B, a * k - c * h, c * d - a * g], [C, b * h - a * i, a * e - b * d]].map((r, q) => r.map(v => v / D));
}
export function inv3(m) { // Gauss-Jordan, unambiguous
  const a = m.map((r, i) => [...r, ...[0, 1, 2].map(j => +(i === j))]);
  for (let i = 0; i < 3; i++) { let p = i; for (let r = i + 1; r < 3; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r; [a[i], a[p]] = [a[p], a[i]]; const v = a[i][i]; a[i] = a[i].map(x => x / v); for (let r = 0; r < 3; r++) if (r !== i) { const q = a[r][i]; a[r] = a[r].map((x, j) => x - q * a[i][j]); } }
  return a.map(r => r.slice(3));
}
const LMS2IPT = [[.4, .4, .2], [4.455, -4.851, .396], [.8056, .3572, -1.1628]];
const DOVI_LMS2RGB = [[3.064396767855625, -2.165961226711146, .1015574148869036], [-.65613130540261551, 1.7855694129834121, -.12943951030147041], [.017360633500538487, -.047244531564539943, 1.0298894699757705]];
const KR = { "bt.2020-ncl": [.2627, .0593], "bt.709": [.2126, .0722], "bt.601": [.299, .114] };
const bits = x => { const a = new Float32Array([x]); return new Uint32Array(a.buffer)[0].toString(16).padStart(8, "0"); };
const COMMON = `
const M1: f32 = 0.1593017578125; const M2: f32 = 78.84375; const C1: f32 = 0.8359375; const C2: f32 = 18.8515625; const C3: f32 = 18.6875;
fn pq_eotf(v: vec3f) -> vec3f { let x = pow(clamp(v, vec3f(0), vec3f(1)), vec3f(1/M2)); return pow(max(x - C1, vec3f(0)) / (C2 - C3*x), vec3f(1/M1)); }
fn pq_oetf(v: vec3f) -> vec3f { let x = pow(max(v, vec3f(0)), vec3f(M1)); return pow((C1 + C2*x)/(1 + C3*x), vec3f(M2)); }
fn trunc16(v: vec3f) -> vec3f { return bitcast<vec3f>(bitcast<vec3u>(v) & vec3u(0xffffe000u)); }
fn lz(x: f32) -> f32 { if (abs(x) < 1e-6) { return 1.0; } if (abs(x) >= 3.0) { return 0.0; } let p = 3.14159265358979*x; return 3.0*sin(p)*sin(p/3.0)/(p*p); }
`;
function doviWGSL(d) {
  let s = `fn reshape(sig0: vec3f) -> vec3f { var sig = sig0; var o: vec3f;\n`;
  d.components.forEach((c, k) => { const p = c.pivots; s += `sig[${k}] = clamp(sig[${k}], bitcast<f32>(0x${bits(p[0])}u), bitcast<f32>(0x${bits(p.at(-1))}u));\n`; });
  d.components.forEach((c, k) => {
    s += `{ let x = sig[${k}]; var v = 0.0;\n`;
    c.segments.forEach((g, i) => {
      const cond = i + 1 < c.segments.length ? `if (x < bitcast<f32>(0x${bits(c.pivots[i + 1])}u))` : "";
      const body = g.method === "poly" ? `v = (${f(g.coeffs[2])}*x + ${f(g.coeffs[1])})*x + ${f(g.coeffs[0])};`
        : `let q = vec4f(sig.x*sig.y, sig.x*sig.z, sig.y*sig.z, sig.x*sig.y*sig.z); v = ${f(g.constant)};` + g.coeffs.map((co, n) => `v += dot(pow(sig, vec3f(${n + 1}.0)), vec3f(${co.slice(0, 3).map(f)})) + dot(pow(q, vec4f(${n + 1}.0)), vec4f(${co.slice(3).map(f)}));`).join("");
      s += `${i ? "else " : ""}${cond} { ${body} }\n`;
    });
    s += `o[${k}] = clamp(v, 0.0, 1.0); }\n`;
  });
  return s + "return o; }\n";
}
// Chroma weights as a table: 2x upscaling has only two phases per shift.
function weights(shift) {
  const sinc = x => x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x), out = [];
  for (const n of [0, 1]) { const u = (n - .5 - shift) / 2, b = Math.floor(u), w = []; for (let k = -2; k < 4; k++) { const d = u - (b + k); w.push(Math.abs(d) < 3 ? sinc(d) * sinc(d / 3) : 0); } const t = w.reduce((a, v) => a + v); out.push({ b, w: w.map(v => v / t) }); }
  return `const WB = array<i32, 2>(${out.map(o => o.b)}); const WW = array<array<f32, 6>, 2>(${out.map(o => `array<f32, 6>(${o.w.map(f)})`)});`;
}
export function buildDecode(rec, { emu = false, format = "rgba32float", chroma = "rg32float" } = {}) {
  const s = rec.source, rep = s.repr, bd = rep.color_depth, full = rep.levels === "full";
  const texmax = full ? 2 ** bd - 1 : 65535, sh = rec.image.planes[1];
  const ycc = rep.system === "dolbyvision" ? null : KR[rep.system], k = 2 ** (bd - 8), m = 2 ** bd - 1;
  const vert = `${COMMON}${weights(sh.shift_y)}
@group(0) @binding(0) var cb: texture_2d<u32>; @group(0) @binding(1) var cr: texture_2d<u32>; @group(0) @binding(2) var dst: texture_storage_2d<${chroma}, write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let sz = vec2i(textureDimensions(cb)); let ph = id.y & 1u; let b = i32(id.y >> 1u) + WB[ph]; var w = WW[ph]; var o = vec2f(0);
  for (var k = 0; k < 6; k++) { let p = vec2i(i32(id.x), clamp(b + k - 2, 0, sz.y - 1)); o += w[k]*vec2f(f32(textureLoad(cb, p, 0).r), f32(textureLoad(cr, p, 0).r)); }
  o /= ${f(texmax)}; ${emu ? "o = trunc16(vec3f(o, 0)).xy;" : ""}
  textureStore(dst, id.xy, vec4f(o, 0, 0)); }`;
  let conv;
  if (ycc) {
    const [Kr, Kb] = ycc;
    conv = (full ? `let y = c.x/${f(m)}; let cb = (c.y - ${f(128 * k)})/${f((m - 128 * k) * 2)}; let cr = (c.z - ${f(128 * k)})/${f((m - 128 * k) * 2)};` : `let y = (c.x - ${f(16 * k)})/${f(219 * k)}; let cb = (c.y - ${f(128 * k)})/${f(224 * k)}; let cr = (c.z - ${f(128 * k)})/${f(224 * k)};`) +
      `let R = y + ${f(2 * (1 - Kr))}*cr; let B = y + ${f(2 * (1 - Kb))}*cb; return vec3f(R, (y - ${f(Kr)}*R - ${f(Kb)}*B)/${f(1 - Kr - Kb)}, B);`;
  } else { const d = s.dovi; conv = `let sig = ${mat(d.nonlinear)}*(reshape(c/${f(2 ** bd)}) - vec3f(${d.nonlinear_offset.map(f)})); return pq_oetf(${mat(mul(DOVI_LMS2RGB, d.linear))}*pq_eotf(sig));`; }
  const merge = `${COMMON}${ycc ? "" : doviWGSL(s.dovi)}${weights(sh.shift_x)}
@group(0) @binding(0) var luma: texture_2d<u32>; @group(0) @binding(1) var chroma: texture_2d<f32>; @group(0) @binding(2) var dst: texture_storage_2d<${format}, write>;
fn conv(c: vec3f) -> vec3f { ${conv} }
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let sz = vec2i(textureDimensions(chroma)); let ph = id.x & 1u; let b = i32(id.x >> 1u) + WB[ph]; var w = WW[ph]; var o = vec2f(0);
  for (var k = 0; k < 6; k++) { o += w[k]*textureLoad(chroma, vec2i(clamp(b + k - 2, 0, sz.x - 1), i32(id.y)), 0).rg; }
  textureStore(dst, id.xy, vec4f(conv(vec3f(f32(textureLoad(luma, id.xy, 0).r), o*${f(texmax)})), 1)); }`;
  return { vert, merge };
}
// The color map, reading an encoded RGB texture. "stage" selects which intermediate value is written.
export function buildMap(rec, { stage = "mapped", emu = false, format = "rgba32float", lut = "hw" } = {}) {
  const m = rec.color_map, dst = m.dst, W = 203, i = STAGES.indexOf(stage), T = m.tone;
  let body = `var c = textureLoad(src, id.xy, 0).rgb; ${emu ? "c = trunc16(c);" : ""}\n`;
  if (i >= 1) body += (m.src.transfer === "pq" ? `c = pq_eotf(c)*${f(1e4 / W)};` : `c = pow(max(c, vec3f(0)), vec3f(2.4));`) + "\n";
  if (i >= 2) body += `c = ${mat(m.space_mat)}*c;\n` + (m.mastering_clip > 1e-3 ? `{ let x = c/P.mpeak; let t = max(x - .95, vec3f(0))/.05; c = mix(c, P.mpeak*(min(x, vec3f(.95)) + .05*t/(1 + t)), P.mclip); }\n` : "");
  if (i >= 3 && m.need_tone_map) body += `{ let rgb = c; let lms = R2L*rgb; let o = pq_eotf(tm3(pq_oetf(lms*${f(W / 1e4)})));
    let x = clamp(max(rgb.r, max(rgb.g, rgb.b))*${f(W / 1e4)}, 0.0, 1.0); let g = max(pq_eotf(vec3f(tm1(pq_oetf(vec3f(x)).x))).x - P.flare, 0.0)/max(x, 1e-9);
    var u = 0.0; if (x > P.knee_in) { u = clamp(1 - g/P.knee_gain, 0.0, 1.0); } u = u*u;
    let s = clamp(lms/max(max(lms.r, max(lms.g, lms.b)), 1e-9), vec3f(0), vec3f(1)); let w = P.film*(s*(1 - u) + u);
    let r = lms*g*${f(W / 1e4)}*(1 - w) + (o - P.flare)*w; c = P.exposure*${f(1e4 / W)}*(L2R_SRC*(P.flare + r)); }\n`;
  if (i >= 4 && m.need_gamut_map) body += `{ let ipt = I2*pq_oetf(R2L*c*${f(W / 1e4)}); let idx = vec3f((ipt.x - P.gmin)/(P.gmax - P.gmin), 2*length(ipt.yz), 0.5/3.14159265358979*atan2(ipt.z, ipt.y) + 0.5);
    c = L2R_DST*pq_eotf(I2INV*lut3(idx))*${f(1e4 / W)}; }\n`;
  const wo = dst.max_luma / W, lo = dst.min_luma <= 1e-6 ? 0 : dst.min_luma / W;
  if (i >= 5) body += dst.transfer === "bt.1886" ? `{ let lb = ${f(lo ** (1 / 2.4))}; let lw = ${f(wo ** (1 / 2.4))}; c = (pow(max(c, vec3f(${f(lo)})), vec3f(${f(1 / 2.4)})) - lb)/(lw - lb); }` : dst.transfer === "pq" ? `c = pq_oetf(max(c, vec3f(${f(lo)}))*${f(W / 1e4)});` : "";
  const code = `${COMMON}
struct Params { flare: f32, knee_in: f32, knee_gain: f32, film: f32, exposure: f32, gmin: f32, gmax: f32, imin: f32, imax: f32, mclip: f32, mpeak: f32, pad: f32 };
@group(0) @binding(0) var src: texture_2d<f32>; @group(0) @binding(1) var dst: texture_storage_2d<${format}, write>;
@group(0) @binding(2) var<uniform> P: Params; @group(0) @binding(3) var<storage, read> tone: array<f32>; @group(0) @binding(4) var lut: texture_3d<f32>; @group(0) @binding(5) var smp: sampler;
const R2L = ${mat(m.rgb2lms)}; const L2R_SRC = ${mat(inv3(m.rgb2lms))}; const L2R_DST = ${mat(m.lms2rgb)}; const I2 = ${mat(LMS2IPT)}; const I2INV = ${mat(inv3(LMS2IPT))};
fn tm1(v: f32) -> f32 { let p = clamp((v - P.imin)/(P.imax - P.imin), 0.0, 1.0)*255.0; let b = min(u32(p), 254u); return mix(tone[b], tone[b + 1], p - f32(b)); }
fn tm3(v: vec3f) -> vec3f { return vec3f(tm1(v.x), tm1(v.y), tm1(v.z)); }
fn lut3(i: vec3f) -> vec3f { let n = vec3f(textureDimensions(lut)); let p = clamp(i, vec3f(0), vec3f(1))*(n - 1);
  ${lut === "hw" ? "return textureSampleLevel(lut, smp, (p + 0.5)/n, 0).rgb;" : `let b = min(floor(p), n - 2); let w = p - b; var o = vec3f(0); for (var k = 0u; k < 8u; k++) { let d = vec3u(k & 1u, (k >> 1u) & 1u, k >> 2u); let q = select(1 - w, w, d == vec3u(1)); o += q.x*q.y*q.z*textureLoad(lut, vec3u(b) + d, 0).rgb; } return o;`} }
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) { ${body}
  textureStore(dst, id.xy, vec4f(c, 1)); }`;
  const P = new Float32Array([m.flare, m.knee_in, m.knee_gain, m.film_strength, m.exposure, m.gamut?.min_luma ?? 0, m.gamut?.max_luma ?? 1, T?.input_min ?? 0, T?.input_max ?? 1, m.mastering_clip, (m.mastering_peak ?? 203) / W, 0]);
  return { code, P, tone: new Float32Array(T?.lut ?? 256) };
}
export function npy(buf) {
  const dv = new DataView(buf), n = dv.getUint16(8, true), h = new TextDecoder().decode(new Uint8Array(buf, 10, n));
  const d = /descr': '[<|]([a-z])(\d)'/.exec(h), shape = /shape': \(([^)]*)\)/.exec(h)[1].split(",").filter(x => x.trim()).map(Number);
  const C = { f4: Float32Array, u2: Uint16Array, f2: Uint16Array, u1: Uint8Array }[d[1] + d[2]];
  return { shape, data: new C(buf.slice(10 + n)) };
}
