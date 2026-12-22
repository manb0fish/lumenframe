// Packets as the player wants them, whatever the container: time from 0, H.264 and HEVC with length prefixes and their
// parameter sets in the configuration. Only MPEG-TS (recordings) needs anything done: its time stamps start anywhere, hours
// in on a broadcast, and its video has start codes and no configuration.
import { EncodedPacketSink, type EncodedPacket, type Input, type InputTrack, type InputVideoTrack } from "mediabunny";
import { BitReader, unescapeRbsp } from "./bits.ts";

/** origin: the file's first time stamp, taken off all others; annexB: video with start codes, of this codec. */
export interface Shape { origin: number; annexB: "hevc" | "avc" | null }
const PLAIN: Shape = { origin: 0, annexB: null };

export async function shapeOf(input: Input): Promise<Shape> {
  if (!/mp2t/i.test((await input.getFormat()).mimeType)) return PLAIN;
  const v = await input.getPrimaryVideoTrack(), a = await input.getPrimaryAudioTrack(), codec = await v?.getCodec();
  const starts = await Promise.all([v, a].filter(t => t !== null).map(t => t.getFirstTimestamp()));
  const bare = (codec === "hevc" || codec === "avc") && !(await v!.getDecoderConfig())?.description;
  return { origin: starts.length ? Math.min(...starts) : 0, annexB: bare ? codec : null };
}

/** The NAL units between start codes (00 00 01), without the zeros that may stand before the next one. */
export function* startCodeUnits(d: Uint8Array): Generator<Uint8Array> {
  let from = -1, k = 0;
  const cut = (to: number) => { while (to > from && d[to - 1] === 0) to--; return d.subarray(from, to); };
  while (k + 2 < d.length) {
    if (d[k + 2] > 1) k += 3;
    else if (d[k + 2] === 1 && d[k] === 0 && d[k + 1] === 0) { if (from >= 0) { const u = cut(k); if (u.length) yield u; } from = k += 3; }
    else k++;
  }
  if (from >= 0) { const u = cut(d.length); if (u.length) yield u; }
}
/** Start codes to 4-byte lengths. */
export function lengthPrefixed(d: Uint8Array): Uint8Array {
  const units = [...startCodeUnits(d)], out = new Uint8Array(units.reduce((n, u) => n + 4 + u.length, 0));
  let p = 0;
  for (const u of units) { new DataView(out.buffer).setUint32(p, u.length); out.set(u, p + 4); p += 4 + u.length; }
  return out;
}
/** The configuration record (hvcC, avcC) from the parameter sets in a key frame with start codes; null without them. */
export function configurationOf(codec: "hevc" | "avc", d: Uint8Array): Uint8Array | null {
  const units = [...startCodeUnits(d)], of = (t: number) => units.filter(u => (codec === "hevc" ? (u[0] >> 1) & 63 : u[0] & 31) === t);
  const array = (l: Uint8Array[]) => l.flatMap(u => [u.length >> 8, u.length & 255, ...u]);
  if (codec === "avc") {
    const sps = of(7), pps = of(8);
    return sps.length && pps.length ? Uint8Array.from([1, sps[0][1], sps[0][2], sps[0][3], 0xff, 0xe0 | sps.length, ...array(sps), pps.length, ...array(pps)]) : null;
  }
  const vps = of(32), sps = of(33), pps = of(34);
  if (!sps.length || !pps.length) return null;
  try {
    const s = unescapeRbsp(sps[0].subarray(2)), r = new BitReader(s);
    r.bits(4);
    const layers = r.bits(3) + 1, nested = r.bit();
    r.bits(96); // general profile, tier, compatibility, constraints and level: copied below
    const has: [number, number][] = [];
    for (let i = 1; i < layers; i++) has.push([r.bit(), r.bit()]);
    if (layers > 1) for (let i = layers - 1; i < 8; i++) r.bits(2);
    for (const [profile, level] of has) { if (profile) r.bits(88); if (level) r.bits(8); }
    r.ue();
    const chroma = r.ue();
    if (chroma === 3) r.bit();
    r.ue(); r.ue();
    if (r.bit()) for (let k = 0; k < 4; k++) r.ue();
    const luma = r.ue(), depthC = r.ue(), sets = ([[32, vps], [33, sps], [34, pps]] as const).filter(([, l]) => l.length);
    return Uint8Array.from([1, ...s.subarray(1, 13), 0xf0, 0, 0xfc, 0xfc | chroma, 0xf8 | luma, 0xf8 | depthC, 0, 0, (layers << 3) | (nested << 2) | 3, sets.length,
      ...sets.flatMap(([t, l]) => [0x80 | t, l.length >> 8, l.length & 255, ...array([...l])])]);
  } catch { return null; }
}

type Options = Parameters<EncodedPacketSink["getPacket"]>[1];
/** The file's own packet of each one made here: reading goes on from that. */
const madeFrom = new WeakMap<EncodedPacket, EncodedPacket>();
/** EncodedPacketSink with times from the origin and length prefixes. */
export class Packets {
  private sink: EncodedPacketSink;
  private plain: boolean;
  constructor(track: InputTrack, private shape: Shape) { this.sink = new EncodedPacketSink(track); this.plain = !shape.origin && !shape.annexB; }
  private async made(p: Promise<EncodedPacket | null>): Promise<EncodedPacket | null> {
    const q = await p;
    if (!q || this.plain) return q;
    const out = q.clone({ timestamp: q.timestamp - this.shape.origin, ...(this.shape.annexB ? { data: lengthPrefixed(q.data) } : {}) });
    madeFrom.set(out, q);
    return out;
  }
  private original(p: EncodedPacket) { return madeFrom.get(p) ?? p; }
  getFirstPacket(o?: Options) { return this.made(this.sink.getFirstPacket(o)); }
  getFirstKeyPacket(o?: Options) { return this.made(this.sink.getFirstKeyPacket(o)); }
  getPacket(t: number, o?: Options) { return this.made(this.sink.getPacket(t + this.shape.origin, o)); }
  getKeyPacket(t: number, o?: Options) { return this.made(this.sink.getKeyPacket(t + this.shape.origin, o)); }
  getNextPacket(p: EncodedPacket, o?: Options) { return this.made(this.sink.getNextPacket(this.original(p), o)); }
  getNextKeyPacket(p: EncodedPacket, o?: Options) { return this.made(this.sink.getNextKeyPacket(this.original(p), o)); }
}
/** The decoder configuration, with the record that packets with lengths need. */
export async function configOf(track: InputVideoTrack, shape: Shape): Promise<VideoDecoderConfig | null> {
  const c = await track.getDecoderConfig();
  if (!c || !shape.annexB) return c;
  const key = await new EncodedPacketSink(track).getFirstKeyPacket({ verifyKeyPackets: true }), description = key && configurationOf(shape.annexB, key.data);
  return description ? { ...c, description } : c;
}
