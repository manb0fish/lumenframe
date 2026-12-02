// Lossless PCM carrier for Media Source Extensions: FLAC with verbatim subframes. No compression, trivial to encode,
// sample exact, and accepted by browsers that refuse E-AC-3, DTS or TrueHD.
const crc8t = new Uint8Array(256), crc16t = new Uint16Array(256);
for (let n = 0; n < 256; n++) {
  let a = n, b = n << 8;
  for (let k = 0; k < 8; k++) {
    a = a & 0x80 ? ((a << 1) ^ 0x07) & 0xff : (a << 1) & 0xff;
    b = b & 0x8000 ? ((b << 1) ^ 0x8005) & 0xffff : (b << 1) & 0xffff;
  }
  crc8t[n] = a;
  crc16t[n] = b;
}
export const FLAC_BLOCK = 4096;

/** The dfLa payload (a STREAMINFO metadata block). */
export function streamInfo(sampleRate: number, channels: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(4 + 34), v = new DataView(b.buffer);
  b[0] = 0x80; // last metadata block, type STREAMINFO
  b[3] = 34;
  v.setUint16(4, 16);
  v.setUint16(6, FLAC_BLOCK);
  v.setUint32(14, ((sampleRate << 12) | ((channels - 1) << 9) | (23 << 4)) >>> 0); // 24 bits per sample
  return b;
}

/** Encodes one block (16 to 4096 frames) of planar float PCM as a 24-bit FLAC frame. */
export function encodeFrame(pcm: Float32Array[], offset: number, n: number, startSample: number): Uint8Array<ArrayBuffer> {
  const ch = pcm.length, out = new Uint8Array(32 + ch * (1 + n * 3));
  let p = 0;
  out[p++] = 0xff;
  out[p++] = 0xf9; // variable block size
  out[p++] = 0x70; // block size as 16 bits at the end of the header, sample rate from STREAMINFO
  out[p++] = ((ch - 1) << 4) | (6 << 1); // independent channels, 24 bit
  p = utf8(out, p, startSample);
  out[p++] = (n - 1) >> 8;
  out[p++] = (n - 1) & 0xff;
  let c8 = 0;
  for (let k = 0; k < p; k++) c8 = crc8t[c8 ^ out[k]];
  out[p++] = c8;
  for (let c = 0; c < ch; c++) {
    out[p++] = 0x02; // verbatim
    const s = pcm[c];
    for (let k = 0; k < n; k++) {
      let v = Math.round(s[offset + k] * 8388608);
      v = v > 8388607 ? 8388607 : v < -8388608 ? -8388608 : v;
      out[p] = v >> 16;
      out[p + 1] = v >> 8;
      out[p + 2] = v;
      p += 3;
    }
  }
  let c16 = 0;
  for (let k = 0; k < p; k++) c16 = ((c16 << 8) ^ crc16t[(c16 >> 8) ^ out[k]]) & 0xffff;
  out[p++] = c16 >> 8;
  out[p++] = c16 & 0xff;
  return out.subarray(0, p);
}
function utf8(out: Uint8Array, p: number, v: number) { // FLAC's extended UTF-8, up to 36 bits
  if (v < 0x80) {
    out[p++] = v;
    return p;
  }
  let bytes = 2;
  while (bytes < 7 && v >= 2 ** (5 * bytes + 1)) bytes++;
  out[p++] = ((0xff << (8 - bytes)) & 0xff) | Math.floor(v / 2 ** (6 * (bytes - 1)));
  for (let k = bytes - 2; k >= 0; k--) out[p++] = 0x80 | (Math.floor(v / 2 ** (6 * k)) & 0x3f);
  return p;
}
