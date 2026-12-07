// HDR10+ (SMPTE ST 2094-40) dynamic metadata: what tone mapping uses, from the SEI (hardware path: a port of FFmpeg's
// av_dynamic_hdr_plus_from_t35) or from FFmpeg (software path), mapped as libplacebo's pl_map_hdr_metadata does for mpv.
import { type ColorSpace, toPq } from "../color/params.ts";
import { BitReader } from "./bits.ts";
import { nalUnits, seiMessages } from "./nal.ts";

/** Window 0 of an HDR10+ message. Luminances as fractions of 10000 nits; dist: [percentage, percentile]. */
export interface Hdr10Plus { version: number; maxscl: [number, number, number]; avg: number; dist: [number, number][] }

const MAX_PAYLOAD = 907; // AV_HDR_PLUS_MAX_PAYLOAD_SIZE

/** av_dynamic_hdr_plus_from_t35: d starts at application_version. A message FFmpeg rejects gives null. */
export function parseHdr10Plus(d: Uint8Array): Hdr10Plus | null {
  if (d.length > MAX_PAYLOAD) return null;
  const b = new BitReader(d);
  const need = (n: number) => { if (b.left < n) throw new RangeError("short"); };
  try {
    need(10);
    const version = b.bits(8), windows = b.bits(2);
    if (windows < 1) return null;
    need(153 * (windows - 1));
    b.pos += 153 * (windows - 1); // the other windows' geometry
    need(28);
    b.bits(27); // targeted_system_display_maximum_luminance
    if (b.bit()) {
      need(10);
      const rows = b.bits(5), cols = b.bits(5);
      if (rows < 2 || rows > 25 || cols < 2 || cols > 25) return null;
      need(rows * cols * 4); b.pos += rows * cols * 4;
    }
    let first: Hdr10Plus | null = null;
    for (let w = 0; w < windows; w++) {
      need(3 * 17 + 17 + 4);
      const maxscl = [b.bits(17), b.bits(17), b.bits(17)].map(v => v / 100000) as [number, number, number];
      const avg = b.bits(17) / 100000, n = b.bits(4);
      need(n * 24);
      const dist: [number, number][] = [];
      for (let i = 0; i < n; i++) dist.push([b.bits(7), b.bits(17) / 100000]);
      need(10); b.bits(10); // fraction_bright_pixels
      first ??= { version, maxscl, avg, dist };
    }
    need(1);
    if (b.bit()) {
      need(10);
      const rows = b.bits(5), cols = b.bits(5);
      if (rows < 2 || rows > 25 || cols < 2 || cols > 25) return null;
      need(rows * cols * 4); b.pos += rows * cols * 4;
    }
    for (let w = 0; w < windows; w++) {
      need(1);
      if (b.bit()) { need(28); b.bits(24); const k = b.bits(4); need(k * 10); b.pos += k * 10; }
      need(1);
      if (b.bit()) { need(6); b.bits(6); }
    }
    return first;
  } catch { return null; }
}

/** The HDR10+ message of an access unit (prefix SEI, ITU-T T.35: United States, Samsung, oriented code 1, application 4). */
export function findHdr10Plus(data: Uint8Array, lengthSize: number): Hdr10Plus | null {
  let out: Hdr10Plus | null = null;
  for (const nal of nalUnits(data, lengthSize)) for (const { type, payload: p } of seiMessages(nal)) {
    if (type === 4 && p.length > 6 && p[0] === 0xb5 && p[1] === 0 && p[2] === 0x3c && p[3] === 0 && p[4] === 1 && p[5] === 4) out = parseHdr10Plus(p.subarray(6)) ?? out;
  }
  return out;
}

/** pl_map_hdr_metadata for HDR10+ (application version 0 or 1): scene max and average, and with the version 1 histogram the
 *  luminance at 99.99% (V1) as max PQ Y, the average scaled by it. Then mpv uses these instead of measuring the frame. */
export function applyHdr10Plus(c: ColorSpace, h: Hdr10Plus) {
  if (h.version >= 2) return;
  const n = h.dist.length, hist = n > 0 ? 10000 * h.dist[n - 1][1] : 0;
  c.sceneMax = h.maxscl.map(v => 10000 * v || hist) as [number, number, number];
  c.sceneAvg = 10000 * h.avg;
  if (h.version === 1 && n === 9 && h.dist[1][0] === 5 && h.dist[2][0] === 10) {
    const v1 = h.dist[1][1];
    if (v1 > 1e-6) {
      const y99 = 10000 * v1, max = Math.max(...c.sceneMax);
      c.maxPqY = toPq(y99);
      if (max > 0 && c.sceneAvg) c.avgPqY = toPq((y99 / max) * c.sceneAvg);
    }
  }
}
