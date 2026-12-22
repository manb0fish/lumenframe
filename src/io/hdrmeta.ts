// Static HDR metadata that mediabunny does not expose: Matroska Colour elements, MP4 mdcv/clli boxes, AV1 metadata OBUs.
import type { MediaSrc } from "./probe.ts";

export interface StaticHdr { mastering?: { prim: number[]; min: number; max: number }; cll?: [number, number]; crop?: [number, number] } // crop: Matroska's PixelCrop, columns and rows cut off in all
/** PixelCropBottom, Top, Left, Right. */
const CROP = [0x54aa, 0x54bb, 0x54cc, 0x54dd];

async function head(src: MediaSrc, bytes: number): Promise<Uint8Array> {
  if ("file" in src) return new Uint8Array(await src.file.slice(0, bytes).arrayBuffer());
  const r = await fetch(src.url, { headers: { Range: `bytes=0-${bytes - 1}` }, cache: "no-store" }); // as MEDIA_FETCH in probe.ts
  if (!r.ok || !r.body) return new Uint8Array(0);
  // A server without range support sends everything: stop reading early
  const reader = r.body.getReader(), out = new Uint8Array(bytes);
  let n = 0;
  while (n < bytes) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = value.subarray(0, bytes - n);
    out.set(take, n);
    n += take.length;
  }
  await reader.cancel().catch(() => {});
  return out.subarray(0, n);
}

/** Matroska: walks Segment > Tracks > TrackEntry > Video > Colour > MasteringMetadata. */
export function matroskaHdr(d: Uint8Array): StaticHdr {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength), out: StaticHdr = {};
  const m: Record<number, number> = {};
  const vint = (p: number, keep: boolean): [number, number] | null => {
    if (p >= d.length || !d[p]) return null;
    const n = Math.clz32(d[p]) - 23;
    if (p + n > d.length) return null;
    let x = keep ? d[p] : d[p] & (0xff >> n), unknown = !keep && x === 0xff >> n;
    for (let k = 1; k < n; k++) { x = x * 256 + d[p + k]; unknown &&= d[p + k] === 0xff; }
    return [unknown ? Infinity : x, n];
  };
  const MASTER = new Set([0x18538067, 0x1654ae6b, 0xae, 0xe0, 0x55b0, 0x55d0]);
  // The path to MasteringMetadata is 6 deep; a broken or crafted file could nest masters of unknown size without end.
  const walk = (a: number, b: number, depth: number) => {
    let p = a;
    while (p < b) {
      const id = vint(p, true);
      if (!id) return;
      const size = vint(p + id[1], false);
      if (!size) return;
      const s = p + id[1] + size[1], e = Math.min(s + size[0], b);
      if (MASTER.has(id[0])) { if (depth < 8) walk(s, e, depth + 1); }
      else if ((id[0] >= 0x55b7 && id[0] <= 0x55da || CROP.includes(id[0])) && e <= d.length) {
        const n = e - s;
        let x = 0;
        if (id[0] >= 0x55d1) x = n === 8 ? v.getFloat64(s) : n === 4 ? v.getFloat32(s) : 0;
        else for (let k = s; k < e; k++) x = x * 256 + d[k];
        m[id[0]] = x;
      } else if (id[0] === 0x1f43b675) return; // first cluster
      p = s + size[0];
    }
  };
  walk(0, d.length, 0);
  if (m[0x55d9] > 0) out.mastering = { prim: [0x55d1, 0x55d2, 0x55d3, 0x55d4, 0x55d5, 0x55d6, 0x55d7, 0x55d8].map(i => m[i] ?? 0), max: m[0x55d9], min: m[0x55da] ?? 0 };
  const [bottom, top, left, right] = CROP.map(i => m[i] ?? 0);
  if (bottom + top + left + right) out.crop = [left + right, top + bottom];
  if (m[0x55bc] || m[0x55bd]) out.cll = [m[0x55bc] ?? 0, m[0x55bd] ?? 0];
  return out;
}

/** MP4: finds mdcv and clli by name, checking the box size. */
export function mp4Hdr(d: Uint8Array): StaticHdr {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength), out: StaticHdr = {};
  for (let p = 4; p + 28 < d.length; p++) {
    if (d[p] === 0x6d && d[p + 1] === 0x64 && d[p + 2] === 0x63 && d[p + 3] === 0x76 && v.getUint32(p - 4) === 32 && !out.mastering) {
      const u = (k: number) => v.getUint16(p + 4 + 2 * k) / 50000; // G, B, R, white
      out.mastering = { prim: [u(4), u(5), u(0), u(1), u(2), u(3), u(6), u(7)], max: v.getUint32(p + 20) / 10000, min: v.getUint32(p + 24) / 10000 };
    } else if (d[p] === 0x63 && d[p + 1] === 0x6c && d[p + 2] === 0x6c && d[p + 3] === 0x69 && v.getUint32(p - 4) === 12 && !out.cll) out.cll = [v.getUint16(p + 4), v.getUint16(p + 6)];
  }
  return out;
}

/** AV1: metadata OBUs of a packet. */
export function av1Hdr(d: Uint8Array): StaticHdr {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength), out: StaticHdr = {};
  let p = 0;
  const leb = () => { let x = 0; for (let k = 0; k < 8 && p < d.length; k++) { const b = d[p++]; x += (b & 127) * 2 ** (7 * k); if (!(b & 128)) break; } return x; };
  while (p < d.length) {
    const h = d[p++], type = (h >> 3) & 15;
    if (h & 4) p++;
    const size = h & 2 ? leb() : d.length - p, end = p + size;
    if (end > d.length) break;
    if (type === 5) {
      const t = leb();
      if (t === 1 && end - p >= 4) out.cll = [v.getUint16(p), v.getUint16(p + 2)];
      else if (t === 2 && end - p >= 24) out.mastering = { prim: Array.from({ length: 8 }, (_, k) => v.getUint16(p + 2 * k) / 65536), max: v.getUint32(p + 16) / 256, min: v.getUint32(p + 20) / 16384 };
    }
    p = end;
  }
  return out;
}

export async function containerHdr(src: MediaSrc, mime: string): Promise<StaticHdr> {
  if (!/matroska|webm|mp4|quicktime/.test(mime)) return {};
  const d = await head(src, 1 << 20);
  return /matroska|webm/.test(mime) ? matroskaHdr(d) : mp4Hdr(d);
}
