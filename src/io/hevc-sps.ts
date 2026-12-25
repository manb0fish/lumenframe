// Rewrites the color description in HEVC sequence parameter sets (VUI: full range flag, primaries, transfer, matrix).
// Used for Dolby Vision profile 5 on the hardware path: Chrome converts decoded frames to RGB with the matrix the stream
// names, and clips. With YCgCo, which the planes of profile 5 almost never leave, the original planes can be recovered.
import { BitReader, BitWriter, escapeRbsp, unescapeRbsp } from "./bits.ts";
import { nalUnits } from "./nal.ts";

/** fullRange null and matrix -1: kept as the stream has them (written: what the SPS said; matrix 2 and limited range if nothing). */
export interface VuiColor { fullRange: boolean | null; primaries: number; transfer: number; matrix: number }
/** YCgCo, full range, BT.709 primaries and transfer: Chrome then converts nothing but the matrix. */
export const YCGCO_FULL: VuiColor = { fullRange: true, primaries: 1, transfer: 1, matrix: 8 };
/** The stream's own matrix (matrix -1: kept), full range, BT.709 primaries and transfer. */
export const SAME_FULL: VuiColor = { fullRange: true, primaries: 1, transfer: 1, matrix: -1 };
/** The stream's own matrix and range, BT.709 primaries and transfer. */
export const SAME_RANGE: VuiColor = { fullRange: null, primaries: 1, transfer: 1, matrix: -1 };

export function profileTierLevel(r: BitReader, maxSubLayersMinus1: number) {
  r.bits(2 + 1 + 5); r.bits(32); r.bits(4); r.bits(43); r.bits(1); // general profile, compatibility, constraint flags
  r.bits(8); // general_level_idc
  const profile: number[] = [], level: number[] = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) { profile.push(r.bit()); level.push(r.bit()); }
  if (maxSubLayersMinus1 > 0) for (let i = maxSubLayersMinus1; i < 8; i++) r.bits(2);
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (profile[i]) { r.bits(2 + 1 + 5); r.bits(32); r.bits(4); r.bits(43); r.bits(1); }
    if (level[i]) r.bits(8);
  }
}
export function scalingListData(r: BitReader) {
  for (let size = 0; size < 4; size++) for (let m = 0; m < 6; m += size === 3 ? 3 : 1) {
    if (!r.bit()) { r.ue(); continue; } // scaling_list_pred_matrix_id_delta
    const n = Math.min(64, 1 << (4 + (size << 1)));
    if (size > 1) r.se(); // scaling_list_dc_coef_minus8
    for (let i = 0; i < n; i++) r.se();
  }
}
/** st_ref_pic_set(i) of the SPS; returns NumDeltaPocs[i]. */
function shortTermRps(r: BitReader, i: number, deltaPocs: number[]): number {
  if (i > 0 && r.bit()) { // inter_ref_pic_set_prediction_flag
    r.bit(); r.ue(); // delta_rps_sign, abs_delta_rps_minus1
    let n = 0;
    for (let j = 0; j <= deltaPocs[i - 1]; j++) {
      const used = r.bit();
      if (used || r.bit()) n++; // use_delta_flag
    }
    return n;
  }
  const neg = r.ue(), pos = r.ue();
  for (let j = 0; j < neg + pos; j++) { r.ue(); r.bit(); }
  return neg + pos;
}

/** Called with an SPS's own color description (null: none) and chroma position: 0 left, 1 center, 2 top left, 3 top, 4 bottom left, 5 bottom, null: not said. */
export type Seen = (old: VuiColor | null, place: number | null) => void;
/** Returns the SPS NAL unit (with header, escaped) with the given color description, or null if it cannot be parsed.
 * seen: gets the color description the SPS had (null: none). */
export function rewriteSps(nal: Uint8Array, c: VuiColor, seen?: Seen): Uint8Array | null {
  try {
    const rbsp = unescapeRbsp(nal.subarray(2));
    let last = rbsp.length - 1;
    while (last >= 0 && !rbsp[last]) last--;
    if (last < 0) return null;
    const stop = last * 8 + 7 - Math.log2(rbsp[last] & -rbsp[last]); // position of rbsp_stop_one_bit
    const r = new BitReader(rbsp, stop), w = new BitWriter();
    r.bits(4); // sps_video_parameter_set_id
    const maxSubLayersMinus1 = r.bits(3);
    r.bit(); // sps_temporal_id_nesting_flag
    profileTierLevel(r, maxSubLayersMinus1);
    r.ue(); // sps_seq_parameter_set_id
    if (r.ue() === 3) r.bit(); // chroma_format_idc, separate_colour_plane_flag
    r.ue(); r.ue(); // width, height
    if (r.bit()) { r.ue(); r.ue(); r.ue(); r.ue(); } // conformance window
    r.ue(); r.ue(); // bit depths
    const log2MaxPocLsb = r.ue() + 4;
    const allLayers = r.bit();
    for (let i = allLayers ? 0 : maxSubLayersMinus1; i <= maxSubLayersMinus1; i++) { r.ue(); r.ue(); r.ue(); }
    for (let k = 0; k < 6; k++) r.ue(); // block sizes, transform hierarchy depths
    if (r.bit() && r.bit()) scalingListData(r); // scaling_list_enabled_flag, sps_scaling_list_data_present_flag
    r.bit(); r.bit(); // amp, sao
    if (r.bit()) { r.bits(8); r.ue(); r.ue(); r.bit(); } // pcm
    const nRps = r.ue(), deltaPocs: number[] = [];
    if (nRps > 64) return null;
    for (let i = 0; i < nRps; i++) deltaPocs.push(shortTermRps(r, i, deltaPocs));
    if (r.bit()) { const n = r.ue(); for (let i = 0; i < n; i++) { r.bits(log2MaxPocLsb); r.bit(); } } // long-term reference pictures
    r.bit(); r.bit(); // temporal mvp, strong intra smoothing
    const writeSignal = (old: VuiColor | null) => { w.bit(1); w.bits(5, 3); w.bit((c.fullRange ?? old?.fullRange) ? 1 : 0); w.bit(1); w.bits(c.primaries, 8); w.bits(c.transfer, 8); w.bits(c.matrix < 0 ? old?.matrix ?? 2 : c.matrix, 8); };
    const at = r.pos;
    if (!r.bit()) { // no VUI: write one with only the signal type
      seen?.(null, null);
      w.copy(r, 0, at);
      w.bit(1);
      w.bit(0); w.bit(0); writeSignal(null); w.bit(0); // aspect ratio, overscan, signal type, chroma location
      w.bit(0); w.bit(0); w.bit(0); w.bit(0); w.bit(0); w.bit(0); // neutral chroma, field seq, frame field info, display window, timing, restriction
    } else {
      if (r.bit() && r.bits(8) === 255) r.bits(32); // aspect ratio
      if (r.bit()) r.bit(); // overscan
      w.copy(r, 0, r.pos);
      let old: VuiColor | null = null;
      if (r.bit()) { // the old video signal type, replaced
        r.bits(3); const fullRange = !!r.bit();
        old = r.bit() ? { fullRange, primaries: r.bits(8), transfer: r.bits(8), matrix: r.bits(8) } : { fullRange, primaries: 2, transfer: 2, matrix: 2 };
      }
      const rest = r.pos, place = r.bit() ? r.ue() : null; // chroma_sample_loc_type_top_field
      r.pos = rest;
      seen?.(old, place);
      writeSignal(old);
    }
    w.copy(r, r.pos, stop);
    w.trailing();
    const body = escapeRbsp(w.bytes()), out = new Uint8Array(2 + body.length);
    out.set(nal.subarray(0, 2));
    out.set(body, 2);
    return out;
  } catch { return null; }
}

const nalType = (n: Uint8Array) => (n[0] >> 1) & 63;

/** hvcC with every SPS rewritten. */
export function rewriteHvcc(d: Uint8Array, c: VuiColor, seen?: Seen): Uint8Array {
  if (d.length < 23) return d;
  const out: number[] = Array.from(d.subarray(0, 23));
  let p = 23;
  for (let a = 0; a < d[22]; a++) {
    const type = d[p] & 63, n = (d[p + 1] << 8) | d[p + 2];
    out.push(d[p], d[p + 1], d[p + 2]);
    p += 3;
    for (let k = 0; k < n; k++) {
      const len = (d[p] << 8) | d[p + 1];
      let nal: Uint8Array = d.subarray(p + 2, p + 2 + len);
      if (type === 33) nal = rewriteSps(nal, c, seen) ?? nal;
      out.push(nal.length >> 8, nal.length & 255, ...nal);
      p += 2 + len;
    }
  }
  out.push(...d.subarray(p));
  return Uint8Array.from(out);
}

/** The color description of the first SPS in length-prefixed packets (hev1 may carry its parameter sets there only):
 * undefined without a readable SPS, null if the SPS has none. */
export function packetSpsColor(packets: Uint8Array[], lengthSize: number): VuiColor | null | undefined {
  for (const pkt of packets) for (const n of nalUnits(pkt, lengthSize)) {
    if (nalType(n) !== 33) continue;
    let v: VuiColor | null | undefined;
    rewriteSps(n, SAME_FULL, old => { v = old; }); // only to read it
    if (v !== undefined) return v;
  }
  return undefined;
}
/** WebCodecs' names for an SPS color description (the DOM types lack the newer ones); null where it has none. */
export function colorSpaceOf(v: VuiColor): VideoColorSpaceInit {
  const P: Record<number, string> = { 1: "bt709", 5: "bt470bg", 6: "smpte170m", 9: "bt2020", 12: "smpte432" };
  const T: Record<number, string> = { 1: "bt709", 6: "smpte170m", 8: "linear", 13: "iec61966-2-1", 14: "bt709", 15: "bt709", 16: "pq", 18: "hlg" };
  const M: Record<number, string> = { 1: "bt709", 5: "bt470bg", 6: "smpte170m", 9: "bt2020-ncl" };
  return { primaries: P[v.primaries] ?? null, transfer: T[v.transfer] ?? null, matrix: M[v.matrix] ?? null, fullRange: v.fullRange } as VideoColorSpaceInit;
}

/** A length-prefixed packet with every SPS rewritten; the same array if it has none. */
export function rewritePacket(data: Uint8Array, lengthSize: number, c: VuiColor, seen?: Seen): Uint8Array {
  const nals = [...nalUnits(data, lengthSize)];
  if (!nals.some(n => nalType(n) === 33)) return data;
  const parts = nals.map(n => nalType(n) === 33 ? rewriteSps(n, c, seen) ?? n : n);
  const out = new Uint8Array(parts.reduce((s, n) => s + lengthSize + n.length, 0));
  let p = 0;
  for (const n of parts) {
    for (let k = 0; k < lengthSize; k++) out[p + k] = (n.length >>> (8 * (lengthSize - 1 - k))) & 255;
    out.set(n, p + lengthSize);
    p += lengthSize + n.length;
  }
  return out;
}
