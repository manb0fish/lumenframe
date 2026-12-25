// Dolby Vision RPU parser, ported from FFmpeg's libavcodec/dovi_rpudec.c (the decoder mpv uses), for the hardware path.
// Output: the same 544-value layout as hevc_dovi in native/hevc.c, value for value, so both paths share the reshaping shader.
import { LMS2RGB_DV } from "../color/params.ts";
import { BitReader, unescapeRbsp } from "./bits.ts";
import { nalUnits } from "./nal.ts";

interface Curve { pivots: number[]; mapping: number[]; poly: number[][]; mmrOrder: number[]; mmrConst: number[]; mmr: number[][][] }
interface Mapping { curves: Curve[] }
interface Color { ycc: number[]; off: number[]; lms: number[]; minPq: number; maxPq: number }
export interface RpuHeader { profile: number; blBitDepth: number; coefLog2Denom: number; useNlq: boolean }

/** FFmpeg's ff_dovi_color_default, used when an RPU carries no display management data. */
const DEFAULT_COLOR: Color = {
  ycc: [9575, 0, 14742, 9575, 1754, 4383, 9575, 17372, 0].map(v => v / 8192),
  off: [1 / 4, 2, 2],
  lms: [5845, 9702, 837, 2568, 12256, 1561, 0, 679, 15705].map(v => v / 16384),
  minPq: 62, maxPq: 3696,
};

/** rpu_data_mapping_id and the display management ids: 0 to 15 (DOVI_MAX_DM_ID in FFmpeg). */
const MAX_ID = 15;
const F32 = new DataView(new ArrayBuffer(4));

export class RpuParser {
  private vdr: (Mapping | undefined)[] = [];
  private mapping: Mapping | null = null;
  private color: Color | null = null;
  private l1: [number, number] | null = null;
  header: RpuHeader | null = null;

  /** Forgets everything, as FFmpeg does when the decoder is flushed. */
  reset() { this.vdr = []; this.mapping = null; this.color = null; this.l1 = null; this.header = null; }

  /** Parses one RPU NAL unit (with its two header bytes, escaped). Returns false if it was not understood; the previous state stays. */
  parse(nal: Uint8Array): boolean {
    let d = unescapeRbsp(nal.subarray(2));
    if (d.length < 5) return false;
    d = d.subarray(1); // prefix 0x19
    let n = d.length;
    while (n && !d[n - 1]) n--;
    const r = new BitReader(d.subarray(0, n));
    try {
      if (r.bits(6) !== 2) return false; // rpu_type
      const format = r.bits(11), profile = r.bits(4);
      r.bits(4); // level
      if (!r.bit()) return false; // vdr_seq_info_present
      r.bit(); // chroma_resampling_explicit_filter_flag
      // Ranges as FFmpeg checks them (VALIDATE in dovi_rpudec.c): outside them an RPU is broken, and would give garbage
      // or write one curve's values over the next.
      const coefType = r.bits(2);
      if (coefType > 1) return false;
      const denom = coefType === 0 ? r.ue() : 32;
      if (denom < 13 || denom > 32) return false;
      r.bits(2); r.bit(); // normalized idc, bl_video_full_range_flag
      if ((format & 0x700) !== 0) return false;
      const blDepth = r.ue() + 8, elDepth = (r.ue() & 0xff) + 8, vdrDepth = r.ue() + 8;
      if (blDepth > 16 || elDepth > 16 || vdrDepth > 16) return false;
      r.bit(); // spatial resampling
      const dmCompression = r.bits(3);
      r.bit(); // el spatial resampling
      const disableResidual = r.bit();
      const dmPresent = r.bit();
      if (dmCompression > 1 || (dmCompression && !dmPresent)) return false;
      const usePrev = r.bit(), useNlq = !disableResidual;
      if (profile === 5 && useNlq) return false;
      const float = () => { F32.setUint32(0, r.bits(32)); return Math.trunc(F32.getFloat32(0) * 2 ** denom); };
      const se = () => coefType === 0 ? r.se() * 2 ** denom + r.bits(denom) : float();
      const ueCoef = () => coefType === 0 ? r.ue() * 2 ** denom + r.bits(denom) : float();
      let mapping: Mapping;
      if (usePrev) {
        let id = r.ue();
        if (id > MAX_ID) return false;
        if (!this.vdr[id]) id = 0;
        if (!this.vdr[id]) return false;
        mapping = this.vdr[id]!;
      } else {
        const id = r.ue();
        if (id > MAX_ID) return false;
        r.ue(); r.ue(); // mapping color space, chroma format
        const curves: Curve[] = [];
        for (let c = 0; c < 3; c++) {
          const np = r.ue() + 2, pivots: number[] = [];
          if (np > 9) return false;
          let pivot = 0;
          for (let i = 0; i < np; i++) { pivot += r.bits(blDepth); pivots.push(Math.min(pivot, 65535)); }
          curves.push({ pivots, mapping: [], poly: [], mmrOrder: [], mmrConst: [], mmr: [] });
        }
        let nlqMethod = -1;
        if (useNlq) { nlqMethod = r.bits(3); if (nlqMethod !== 0) return false; r.bits(blDepth); r.bits(blDepth); }
        r.ue(); r.ue(); // x and y partitions
        for (const cv of curves) for (let i = 0; i < cv.pivots.length - 1; i++) {
          const idc = r.ue();
          if (idc > 1) return false;
          cv.mapping[i] = idc;
          if (idc === 0) {
            const order = r.ue() + 1;
            if (order > 2) return false;
            if (order === 1 && r.bit()) return false; // linear interpolation: unsupported, as in FFmpeg
            cv.poly[i] = [];
            for (let k = 0; k <= order; k++) cv.poly[i][k] = se();
          } else if (idc === 1) {
            const order = r.bits(2) + 1;
            if (order > 3) return false;
            cv.mmrOrder[i] = order;
            cv.mmrConst[i] = se();
            cv.mmr[i] = [];
            for (let j = 0; j < order; j++) { cv.mmr[i][j] = []; for (let k = 0; k < 7; k++) cv.mmr[i][j][k] = se(); }
          }
        }
        if (useNlq) for (let c = 0; c < 3; c++) { r.bits(elDepth); ueCoef(); if (nlqMethod === 0) { ueCoef(); ueCoef(); } }
        mapping = { curves };
        this.vdr[id] = mapping;
      }
      let color: Color, l1: [number, number] | null = null;
      if (dmPresent) {
        const affected = r.ue(), current = r.ue();
        if (affected > MAX_ID || affected !== current) return false;
        r.ue(); // scene_refresh_flag
        if (dmCompression) {
          if (!this.color) return false;
          color = this.color;
        } else {
          const ycc: number[] = [], off: number[] = [], lms: number[] = [];
          for (let i = 0; i < 9; i++) ycc.push(r.sbits(16) / 8192);
          for (let i = 0; i < 3; i++) off.push(r.bits(32) / (profile === 4 ? 2 ** 30 : 2 ** 28));
          for (let i = 0; i < 9; i++) lms.push(r.sbits(16) / 16384);
          r.bits(16); r.bits(16); r.bits(16); r.bits(32); // signal_eotf and its parameters
          const signalDepth = r.bits(5);
          if (signalDepth < 8 || signalDepth > 16) return false;
          r.bits(2); r.bits(2); r.bits(2); // signal color space, chroma format, full range
          const minPq = r.bits(12), maxPq = r.bits(12);
          r.bits(10); // source diagonal
          color = { ycc, off, lms, minPq, maxPq };
        }
        // Extension blocks, version 1 only carries level 1 (the version 2 blocks that follow have no level 1)
        const blocks = r.ue();
        r.align();
        for (let b = 0; b < blocks; b++) {
          const len = r.ue(), level = r.bits(8), start = r.pos;
          if (level === 1) { r.bits(12); const max = r.bits(12), avg = r.bits(12); l1 = [max, avg]; }
          r.pos = start + len * 8;
        }
      } else color = DEFAULT_COLOR;
      this.mapping = mapping; this.color = color; this.l1 = l1;
      this.header = { profile, blBitDepth: blDepth, coefLog2Denom: denom, useNlq };
      return true;
    } catch { return false; }
  }

  /** The current state in hevc_dovi's layout, or null before the first RPU. */
  values(): Float32Array | null {
    const m = this.mapping, col = this.color, h = this.header;
    if (!m || !col || !h) return null;
    const f = new Float32Array(544), cs = Math.fround(1 / 2 ** h.coefLog2Denom), ps = Math.fround(1 / 2 ** h.blBitDepth);
    const q = (v: number) => Math.fround(Math.fround(v) * cs); // float * (int64 converted to float), as in hevc.c
    for (let i = 0; i < 3; i++) f[i] = col.off[i];
    for (let i = 0; i < 9; i++) { f[3 + i] = col.ycc[i]; f[12 + i] = col.lms[i]; }
    f[21] = col.minPq / 4095; f[22] = col.maxPq / 4095;
    if (this.l1) { f[23] = 1; f[24] = this.l1[0] / 4095; f[25] = this.l1[1] / 4095; }
    for (let k = 0; k < 3; k++) {
      const c = m.curves[k], o = 32 + 168 * k;
      f[o] = c.pivots.length;
      c.pivots.forEach((p, i) => { f[o + 1 + i] = Math.fround(ps * p); });
      for (let i = 0; i < c.pivots.length - 1; i++) {
        const g = o + 12 + 4 * i;
        if (c.mapping[i] === 0) for (let j = 0; j < 3; j++) f[g + j] = j < c.poly[i].length ? q(c.poly[i][j]) : 0;
        else if (c.mapping[i] === 1) {
          if (i > 4) return null; // room for five MMR segments
          f[g] = q(c.mmrConst[i]); f[g + 1] = i; f[g + 3] = c.mmrOrder[i];
          for (let j = 0; j < c.mmrOrder[i]; j++) for (let t = 0; t < 7; t++) f[o + 44 + 21 * i + 7 * j + t] = q(c.mmr[i][j][t]);
        }
      }
    }
    return f;
  }
}

/** The RPU NAL unit of a length-prefixed packet (the last type 62 unit of layer 0, temporal id 0), as FFmpeg picks it. */
export function findRpu(data: Uint8Array, lengthSize: number): Uint8Array | null {
  let rpu: Uint8Array | null = null;
  for (const n of nalUnits(data, lengthSize)) if (n.length > 2 && ((n[0] >> 1) & 63) === 62 && !(((n[0] & 1) << 5) | (n[1] >> 3)) && (n[1] & 7) === 1) rpu = n;
  return rpu;
}

/** The mapping an RPU NAL unit defines (its id), if it needs nothing from earlier RPUs; null if it does, or cannot be read. */
export function rpuStandsAlone(nal: Uint8Array): number | null {
  try {
    const r = new BitReader(unescapeRbsp(nal.subarray(2, 64)));
    r.bits(8); r.bits(6); // prefix, type
    const format = r.bits(11);
    r.bits(8); // profile, level
    if (!r.bit()) return null; // vdr_seq_info_present
    r.bit();
    if (r.bits(2) === 0) r.ue(); // coefficient type, denominator
    r.bits(3);
    if (format & 0x700) return null;
    r.ue(); r.ue(); r.ue(); r.bit(); // bit depths, spatial resampling
    const compression = r.bits(3);
    r.bits(2);
    const dm = r.bit();
    if (r.bit() || compression || !dm) return null; // use_prev_vdr_rpu
    return r.ue();
  } catch { return null; }
}

/**
 * Whether the RPU values (RpuParser.values) change nothing but the tone mapping metadata: every reshaping curve the identity
 * (one polynomial segment, 0 + 1x + 0x^2), the YCbCr matrix BT.2020 limited range and the RGB to LMS matrix the inverse of
 * Dolby Vision's LMS to RGB. Then the frame is its HDR10 base layer (usual for profile 8.1), and on the hardware path Chrome's
 * own conversion is closer than going through the planes again (the extra steps only add rounding to the 8-bit RGB).
 */
export function doviIsHdr10(f: Float32Array): boolean {
  for (let k = 0; k < 3; k++) {
    const o = 32 + 168 * k, g = o + 12;
    if (f[o] !== 2 || f[o + 1] !== 0 || f[o + 2] < 0.99 || f[g] !== 0 || f[g + 1] !== 1 || f[g + 2] !== 0 || f[g + 3] !== 0) return false;
  }
  const Kr = 0.2627, Kb = 0.0593, Kg = 1 - Kr - Kb, y = 1024 / 876, c = 1024 / 896;
  const ycc = [y, 0, 2 * (1 - Kr) * c, y, -2 * Kb * (1 - Kb) / Kg * c, -2 * Kr * (1 - Kr) / Kg * c, y, 2 * (1 - Kb) * c, 0];
  if (ycc.some((v, i) => Math.abs(f[3 + i] - v) > 0.005 * Math.max(1, Math.abs(v)))) return false;
  if (Math.abs(f[0] - 64 / 1024) > 1e-3 || Math.abs(f[1] - 0.5) > 1e-3 || Math.abs(f[2] - 0.5) > 1e-3) return false;
  for (let r = 0; r < 3; r++) for (let q = 0; q < 3; q++) {
    const v = LMS2RGB_DV[r].reduce((s, x, n) => s + x * f[12 + 3 * n + q], 0);
    if (Math.abs(v - (r === q ? 1 : 0)) > 2e-3) return false;
  }
  return true;
}
