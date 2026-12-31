// An HDR frame as a PNG that says so: 16 bits a color, PQ, Display P3 primaries (cICP, PNG 3rd edition; Chrome shows it in HDR). A canvas
// saves 8 bits of SDR only.

/** Half floats of light (1 = white nits) to PQ values, each half's own; to 12 bits, as fine as PQ is ever used, which packs far better than 16. */
export function pqOfHalf(white: number): Uint16Array {
  const out = new Uint16Array(65536), m1 = 2610 / 16384, m2 = 2523 / 32, c1 = 3424 / 4096, c2 = 2413 / 128, c3 = 2392 / 128;
  for (let h = 1; h < 0x7c00; h++) { // positive and finite: below 0 is outside of the primaries, 0
    const e = h >> 10, f = h & 1023, y = Math.min(1, (e ? 2 ** (e - 15) * (1 + f / 1024) : f * 2 ** -24) * white / 10000) ** m1;
    out[h] = Math.round(Math.round(((c1 + c2 * y) / (1 + c3 * y)) ** m2 * 4095) * 65535 / 4095);
  }
  out[0x7c00] = 65535;
  return out;
}
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const o = new Uint8Array(12 + data.length), v = new DataView(o.buffer);
  v.setUint32(0, data.length);
  for (let k = 0; k < 4; k++) o[4 + k] = type.charCodeAt(k);
  o.set(data, 8);
  let c = 0xffffffff;
  for (let k = 4; k < 8 + data.length; k++) c = CRC[(c ^ o[k]) & 255] ^ (c >>> 8);
  v.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return o;
}
/** px: rgba16float, light in linear Display P3, 1 = white nits. */
export async function hdrPng(px: Uint16Array, w: number, h: number, white: number): Promise<Blob> {
  const pq = pqOfHalf(white), row = w * 6 + 1, raw = new Uint8Array(row * h);
  let most = 0, sum = 0;
  for (let y = 0; y < h; y++) {
    const o = y * row; raw[o] = 1; // each byte less the one of the pixel before
    let a = 0, b = 0, c = 0;
    for (let x = 0, i = y * w * 4, p = o + 1; x < w; x++, i += 4, p += 6) {
      const r = pq[px[i]], g = pq[px[i + 1]], q = pq[px[i + 2]], top = r > g ? r > q ? r : q : g > q ? g : q;
      raw[p] = (r >> 8) - (a >> 8); raw[p + 1] = r - a; raw[p + 2] = (g >> 8) - (b >> 8); raw[p + 3] = g - b; raw[p + 4] = (q >> 8) - (c >> 8); raw[p + 5] = q - c;
      a = r; b = g; c = q;
      if (top > most) most = top;
      sum += top;
    }
  }
  const nits = (v: number) => { const m1 = 2610 / 16384, m2 = 2523 / 32, c1 = 3424 / 4096, c2 = 2413 / 128, c3 = 2392 / 128, p = (v / 65535) ** (1 / m2); return 10000 * (Math.max(0, p - c1) / (c2 - c3 * p)) ** (1 / m1); };
  const head = new Uint8Array(13), hv = new DataView(head.buffer), light = new Uint8Array(8), lv = new DataView(light.buffer);
  hv.setUint32(0, w); hv.setUint32(4, h); head[8] = 16; head[9] = 2;
  lv.setUint32(0, Math.round(nits(most) * 10000)); lv.setUint32(4, Math.round(nits(sum / (w * h)) * 10000)); // the brightest color, and roughly the mean: for viewers that fit it to a display
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  return new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("cICP", new Uint8Array([12, 16, 0, 1])), chunk("cLLI", light), chunk("IDAT", z), chunk("IEND", new Uint8Array(0))], { type: "image/png" });
}
