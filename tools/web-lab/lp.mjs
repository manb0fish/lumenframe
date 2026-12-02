import fs from "node:fs"; import { npy } from "./proto/mpvgpu.mjs";
import { FILMS_DIR, TC } from "./where.mjs";
const M = await (await import("../wasm/lp/lp.mjs")).default();
const ab = p => { const b = fs.readFileSync(p); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
for (const dir of ["syn", "real/hdr10", "real/dv"]) {
  const R = TC + "/web/rec/" + dir + "/", rec = JSON.parse(fs.readFileSync(R + "frames.jsonl", "utf8").split("\n")[0]), cm = rec.color_map, t = cm.tone, g = cm.gamut;
  const P = M._malloc(4 * 256), f = Math.fround; let t0 = performance.now(); M._lp_tone(P, 256, t.input_min, t.input_max, t.input_avg, t.output_min, t.output_max); const tt = performance.now() - t0;
  const lut = M.HEAPF32.slice(P >> 2, (P >> 2) + 256); let e = 0; t.lut.forEach((v, i) => e = Math.max(e, Math.abs(v - lut[i])));
  const pr = p => { const q = M._malloc(32); M.HEAPF32.set([...p.red, ...p.green, ...p.blue, ...p.white], q >> 2); return q; };
  const L = npy(ab(R + g.lut)), [h, C, I, ch] = L.shape, o = M._malloc(h * C * I * 3 * 4); t0 = performance.now(); M._lp_gamut(o, pr(g.input), pr(g.output), g.min_luma, g.max_luma, I, C, h, 3); const tg = performance.now() - t0;
  const G = M.HEAPF32.subarray(o >> 2, (o >> 2) + h * C * I * 3); let mx = 0, s = 0; for (let k = 0; k < h * C * I; k++) for (let j = 0; j < 3; j++) { const d = Math.abs(G[3 * k + j] - L.data[ch * k + j]); mx = Math.max(mx, d); s += d; }
  console.log(dir, "tone LUT max diff", e.toExponential(2), tt.toFixed(2) + " ms; gamut LUT", L.shape.join("x"), "max diff", mx.toExponential(2), "mean", (s / G.length).toExponential(2), tg.toFixed(0) + " ms");
}
