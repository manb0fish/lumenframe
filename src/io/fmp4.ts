// Minimal fragmented MP4 writer for Media Source Extensions: one track per stream, any start time.
export const TIMESCALE = 1_000_000;

export interface VideoTrackInit {
  kind: "video";
  codec: "avc" | "hevc" | "vp9" | "av1" | "vp8";
  codecString: string;
  width: number;
  height: number;
  /** As shown: after pixel aspect and rotation (degrees clockwise). Without them: as stored. */
  displayWidth?: number;
  displayHeight?: number;
  rotation?: number;
  description?: Uint8Array;
  colorSpace?: VideoColorSpaceInit;
  mastering?: { prim: number[]; min: number; max: number };
  cll?: [number, number];
}
export interface AudioTrackInit { kind: "audio"; codec: "aac" | "opus" | "flac"; channels: number; sampleRate: number; description?: Uint8Array }
export type TrackInit = VideoTrackInit | AudioTrackInit;
export interface Sample { data: Uint8Array; dts: number; pts: number; duration: number; key: boolean } // seconds

type Part = Uint8Array | number[] | string;
const u8 = (n: number) => [n & 255];
const u16 = (n: number) => [(n >> 8) & 255, n & 255];
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u64 = (n: number) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n % 2 ** 32)];
const zeros = (n: number) => new Array<number>(n).fill(0);

function concat(parts: Part[]): Uint8Array<ArrayBuffer> {
  const b = parts.map(p => typeof p === "string" ? new TextEncoder().encode(p) : p instanceof Uint8Array ? p : Uint8Array.from(p));
  const out = new Uint8Array(b.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of b) { out.set(x, o); o += x.length; }
  return out;
}
const box = (type: string, ...parts: Part[]) => {
  const body = concat(parts);
  return concat([u32(body.length + 8), type, body]);
};
const full = (type: string, version: number, flags: number, ...parts: Part[]) =>
  box(type, u8(version), [(flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);

const MATRIX = [...u32(0x10000), ...zeros(12), ...u32(0x10000), ...zeros(12), ...u32(0x40000000)];
/** The size to show before rotation, and the track header's matrix: a, b, u, c, d, v, x, y, w (16.16; u, v, w 2.30). */
function shape(t: VideoTrackInit) {
  const r = (((t.rotation ?? 0) % 360) + 360) % 360, turned = r % 180 === 90, dw = t.displayWidth ?? (turned ? t.height : t.width), dh = t.displayHeight ?? (turned ? t.width : t.height);
  const w = turned ? dh : dw, h = turned ? dw : dh, one = 0x10000;
  const [a, b, c, d, x, y] = r === 90 ? [0, one, -one, 0, h, 0] : r === 180 ? [-one, 0, 0, -one, w, h] : r === 270 ? [0, -one, one, 0, 0, w] : [one, 0, 0, one, 0, 0];
  return { w, h, matrix: [a, b, 0, c, d, 0, x * one, y * one, 0x40000000].flatMap(v => u32(v)) };
}
const CP: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const CT: Record<string, number> = { bt709: 1, smpte170m: 6, "iec61966-2-1": 13, linear: 8, pq: 16, hlg: 18 };
const CM: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, "bt2020-ncl": 9 };

function videoEntry(t: VideoTrackInit) {
  const type = { avc: "avc1", hevc: "hvc1", vp9: "vp09", av1: "av01", vp8: "vp08" }[t.codec], extra: Part[] = [];
  if (t.codec === "avc") extra.push(box("avcC", t.description!));
  else if (t.codec === "hevc") extra.push(box("hvcC", t.description!));
  else if (t.codec === "vp9" || t.codec === "vp8") extra.push(full("vpcC", 1, 0, vpcC(t.codecString)));
  else extra.push(box("av1C", av1C(t.codecString)));
  const cs = t.colorSpace;
  if (cs?.primaries && cs.transfer && cs.matrix) extra.push(box("colr", "nclx", u16(CP[cs.primaries] ?? 2), u16(CT[cs.transfer] ?? 2), u16(CM[cs.matrix] ?? 2), u8(cs.fullRange ? 0x80 : 0)));
  if (t.mastering) { // order G, B, R, white in units of 0.00002; luminance in 0.0001
    const [rx, ry, gx, gy, bx, by, wx, wy] = t.mastering.prim.map(v => Math.round(v * 50000));
    extra.push(box("mdcv", ...[gx, gy, bx, by, rx, ry, wx, wy].map(u16), u32(Math.round(t.mastering.max * 10000)), u32(Math.round(t.mastering.min * 10000))));
  }
  const { w, h } = shape(t), gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a, par = [Math.round(w) * t.height, Math.round(h) * t.width], g = gcd(par[0], par[1]);
  if (Math.abs(par[0] / par[1] - 1) > 0.001) extra.push(box("pasp", u32(par[0] / g), u32(par[1] / g)));
  if (t.cll) extra.push(box("clli", u16(t.cll[0]), u16(t.cll[1])));
  return box(type, zeros(6), u16(1), zeros(16), u16(t.width), u16(t.height), u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(24), u16(0xffff), ...extra);
}
export function vpcC(codecString: string) {
  const [profile = 0, level = 10, depth = 8, sub = 1, prim = 1, trc = 1, mat = 1, range = 0] = codecString.split(".").slice(1).map(Number);
  return [profile, level, (depth << 4) | (sub << 1) | range, prim, trc, mat, 0, 0];
}
export function av1C(codec: string) {
  const [, profile, levelTier, depth, mono = "0", sub = "110"] = codec.split(".");
  const bd = Number(depth);
  return [0x81, (Number(profile) << 5) | parseInt(levelTier, 10),
    ((levelTier.endsWith("H") ? 1 : 0) << 7) | ((bd > 8 ? 1 : 0) << 6) | ((bd === 12 ? 1 : 0) << 5) | (Number(mono) << 4) | (Number(sub[0]) << 3) | (Number(sub[1]) << 2) | Number(sub[2]), 0];
}
function audioEntry(t: AudioTrackInit) {
  const head = [...zeros(6), ...u16(1), ...zeros(8), ...u16(t.channels), ...u16(t.codec === "flac" ? 24 : 16), ...zeros(4), ...u32(t.sampleRate < 65536 ? t.sampleRate * 65536 : 0)];
  if (t.codec === "flac") return box("fLaC", head, full("dfLa", 0, 0, t.description!));
  if (t.codec === "opus") { // OpusHead (little endian) to dOps (big endian)
    const d = t.description, v = d && new DataView(d.buffer, d.byteOffset, d.byteLength);
    return box("Opus", head, box("dOps", v
      ? concat([u8(0), u8(d[9]), u16(v.getUint16(10, true)), u32(v.getUint32(12, true)), u16(v.getUint16(16, true)), d.subarray(18)])
      : [0, t.channels, ...u16(0), ...u32(48000), 0, 0, 0]));
  }
  const asc = t.description ?? new Uint8Array(0);
  const dsi = [0x05, asc.length, ...asc];
  const dcd = [0x04, 13 + dsi.length, 0x40, 0x15, 0, 0, 0, ...u32(0), ...u32(0), ...dsi];
  const es = [0x03, 3 + dcd.length + 3, 0, 1, 0, ...dcd, 0x06, 1, 2];
  return box("mp4a", head, full("esds", 0, 0, es));
}

export function initSegment(t: TrackInit): Uint8Array<ArrayBuffer> {
  const video = t.kind === "video", show = video ? shape(t) : null;
  const stbl = box("stbl", full("stsd", 0, 0, u32(1), video ? videoEntry(t) : audioEntry(t)),
    full("stts", 0, 0, u32(0)), full("stsc", 0, 0, u32(0)), full("stsz", 0, 0, u32(0), u32(0)), full("stco", 0, 0, u32(0)));
  const minf = box("minf", video ? full("vmhd", 0, 1, zeros(8)) : full("smhd", 0, 0, zeros(4)), box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1))), stbl);
  const mdia = box("mdia", full("mdhd", 0, 0, zeros(8), u32(TIMESCALE), u32(0), u16(0x55c4), u16(0)), full("hdlr", 0, 0, u32(0), video ? "vide" : "soun", zeros(12), u8(0)), minf);
  const tkhd = full("tkhd", 0, 3, zeros(8), u32(1), zeros(4), u32(0), zeros(8), u16(0), u16(0), u16(video ? 0 : 0x100), u16(0), show?.matrix ?? MATRIX, u32(show ? Math.round(show.w) * 65536 : 0), u32(show ? Math.round(show.h) * 65536 : 0));
  const mvhd = full("mvhd", 0, 0, zeros(8), u32(TIMESCALE), u32(0), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(2));
  const moov = box("moov", mvhd, box("trak", tkhd, mdia), box("mvex", full("trex", 0, 0, u32(1), u32(1), zeros(12))));
  return concat([box("ftyp", "iso5", u32(512), "iso5iso6mp41"), moov]);
}

const ticks = (s: number) => Math.round(s * TIMESCALE);

/** One fragment. The last sample's duration comes from the sample itself, the others from decode time differences. */
export function mediaSegment(seq: number, samples: Sample[]): Uint8Array<ArrayBuffer> {
  const n = samples.length, base = ticks(samples[0].dts), run = new Uint8Array(n * 16), v = new DataView(run.buffer);
  let size = 0;
  samples.forEach((s, k) => {
    const dts = ticks(s.dts), next = k + 1 < n ? ticks(samples[k + 1].dts) : dts + ticks(s.duration);
    v.setUint32(16 * k, Math.max(next - dts, 0));
    v.setUint32(16 * k + 4, s.data.length);
    v.setUint32(16 * k + 8, s.key ? 0x02000000 : 0x01010000);
    v.setInt32(16 * k + 12, ticks(s.pts) - dts);
    size += s.data.length;
  });
  const build = (offset: number) => box("moof", full("mfhd", 0, 0, u32(seq)),
    box("traf", full("tfhd", 0, 0x20000, u32(1)), full("tfdt", 1, 0, u64(base)), full("trun", 1, 0xf01, u32(n), u32(offset), run)));
  const moof = build(build(0).length + 8);
  return concat([moof, u32(size + 8), "mdat", ...samples.map(s => s.data)]);
}
