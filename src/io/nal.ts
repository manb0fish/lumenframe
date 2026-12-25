import { unescapeRbsp } from "./bits.ts";

// Just enough HEVC parsing to find HDR metadata and Dolby Vision in the first packets.
export interface HevcSideInfo {
  mastering?: { prim: number[]; min: number; max: number }; // r g b white xy, nits
  cll?: [number, number];
  dolbyVision: boolean; // an RPU is present
  hdr10plus: boolean;
  preferredTransfer?: number; // the alternative transfer characteristics message: 18 for HLG sent as SDR
}
/** Iterates NAL units of a length-prefixed packet. */
export function* nalUnits(data: Uint8Array, lengthSize = 4): Generator<Uint8Array> {
  let p = 0;
  while (p + lengthSize <= data.length) {
    let n = 0;
    for (let k = 0; k < lengthSize; k++) n = n * 256 + data[p + k];
    p += lengthSize;
    if (n <= 0 || p + n > data.length) return;
    yield data.subarray(p, p + n);
    p += n;
  }
}
/**
 * Whether a length-prefixed packet holds only pictures that no other picture refers to, so a decoder on its way to a seek
 * target may leave it out. HEVC: sub-layer non-reference slices (TRAIL_N, TSA_N, STSA_N, RADL_N, RASL_N, reserved N) of the
 * top temporal layer (top: hvcC's numTemporalLayers - 1; a lower layer's may be referred to by a higher one; -1: unknown,
 * nothing is left out). H.264: slices with nal_ref_idc 0, and no parameter sets or end of sequence, which later pictures go by.
 */
export function nonReferencePacket(data: Uint8Array, lengthSize: number, codec: "hevc" | "avc", top = 0): boolean {
  let slices = 0;
  for (const nal of nalUnits(data, lengthSize)) {
    if (codec === "hevc") {
      const type = (nal[0] >> 1) & 63, tid = (nal[1] & 7) - 1;
      if (type >= 32) continue;
      if (type > 14 || type & 1 || tid !== top) return false;
    } else {
      const type = nal[0] & 31;
      if (type === 7 || type === 8 || type === 10) return false;
      if (type < 1 || type > 5) continue;
      if (nal[0] & 0x60) return false;
    }
    slices++;
  }
  return slices > 0;
}
/** An ITU-T T.35 message (SEI type 4) that holds HDR10+ metadata; closed captions travel in the same type. */
export const isHdr10Plus = (p: Uint8Array) => p.length > 5 && p[0] === 0xb5 && p[1] === 0 && p[2] === 0x3c && p[3] === 0 && p[4] === 1;
/** The messages of a prefix SEI NAL unit (type 39): payload type and payload (emulation prevention removed). */
export function* seiMessages(nal: Uint8Array): Generator<{ type: number; payload: Uint8Array }> {
  if (((nal[0] >> 1) & 63) !== 39 || nal.length < 4) return;
  const s = unescapeRbsp(nal.subarray(2));
  let p = 0;
  while (p + 2 < s.length) {
    let t = 0, n = 0;
    while (s[p] === 0xff) { t += 255; p++; }
    t += s[p++];
    while (s[p] === 0xff) { n += 255; p++; }
    n += s[p++];
    if (!(p + n <= s.length)) return; // also a payload cut off inside its type or size (NaN)
    yield { type: t, payload: s.subarray(p, p + n) };
    p += n;
  }
}
export function hevcSideInfo(packets: Uint8Array[], lengthSize = 4): HevcSideInfo {
  const info: HevcSideInfo = { dolbyVision: false, hdr10plus: false };
  for (const pkt of packets) for (const nal of nalUnits(pkt, lengthSize)) {
    if (((nal[0] >> 1) & 63) === 62) info.dolbyVision = true;
    for (const { type: t, payload } of seiMessages(nal)) {
      const n = payload.length, v = new DataView(payload.buffer, payload.byteOffset, n);
      if (t === 137 && n >= 24) {
        const xy = (k: number) => [v.getUint16(4 * k) / 50000, v.getUint16(4 * k + 2) / 50000]; // order: G, B, R
        info.mastering = { prim: [...xy(2), ...xy(0), ...xy(1), v.getUint16(12) / 50000, v.getUint16(14) / 50000], max: v.getUint32(16) / 10000, min: v.getUint32(20) / 10000 };
      } else if (t === 144 && n >= 4) info.cll = [v.getUint16(0), v.getUint16(2)];
      else if (t === 147 && n >= 1) info.preferredTransfer = payload[0];
      else if (t === 4 && isHdr10Plus(payload)) info.hdr10plus = true;
    }
  }
  return info;
}
