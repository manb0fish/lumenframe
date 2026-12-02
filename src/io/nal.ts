// Just enough HEVC parsing to find HDR metadata and Dolby Vision in the first packets.
export interface HevcSideInfo {
  mastering?: { prim: number[]; min: number; max: number }; // r g b white xy, nits
  cll?: [number, number];
  dolbyVision: boolean; // an RPU is present
  hdr10plus: boolean;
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
function unescape(d: Uint8Array): Uint8Array {
  const out = new Uint8Array(d.length);
  let n = 0, zeros = 0;
  for (const b of d) {
    if (zeros >= 2 && b === 3) { zeros = 0; continue; }
    zeros = b === 0 ? zeros + 1 : 0;
    out[n++] = b;
  }
  return out.subarray(0, n);
}
export function hevcSideInfo(packets: Uint8Array[], lengthSize = 4): HevcSideInfo {
  const info: HevcSideInfo = { dolbyVision: false, hdr10plus: false };
  for (const pkt of packets) for (const nal of nalUnits(pkt, lengthSize)) {
    const type = (nal[0] >> 1) & 63;
    if (type === 62) info.dolbyVision = true;
    if (type !== 39 || nal.length < 4) continue;
    const s = unescape(nal.subarray(2));
    let p = 0;
    while (p + 2 < s.length) {
      let t = 0, n = 0;
      while (s[p] === 0xff) { t += 255; p++; }
      t += s[p++];
      while (s[p] === 0xff) { n += 255; p++; }
      n += s[p++];
      if (p + n > s.length) break;
      const v = new DataView(s.buffer, s.byteOffset + p, n);
      if (t === 137 && n >= 24) {
        const xy = (k: number) => [v.getUint16(4 * k) / 50000, v.getUint16(4 * k + 2) / 50000]; // order: G, B, R
        info.mastering = { prim: [...xy(2), ...xy(0), ...xy(1), v.getUint16(12) / 50000, v.getUint16(14) / 50000], max: v.getUint32(16) / 10000, min: v.getUint32(20) / 10000 };
      } else if (t === 144 && n >= 4) info.cll = [v.getUint16(0), v.getUint16(2)];
      else if (t === 4 && n > 5 && v.getUint8(0) === 0xb5 && v.getUint16(1) === 0x3c && v.getUint16(3) === 1) info.hdr10plus = true;
      p += n;
    }
  }
  return info;
}
