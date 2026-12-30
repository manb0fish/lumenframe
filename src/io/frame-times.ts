// The times of the frames around a moment, from the file: the <video> element can go to a time but knows no next or previous frame.
import type { EncodedPacket } from "mediabunny";
import { Packets, shapeOf } from "./packets.ts";
import { type MediaSrc, openInput } from "./probe.ts";

/** Packets come in decode order: no codec here holds a picture back for more than 16 others. */
const REORDER = 16;
/** Two times closer than this are one frame (Matroska rounds to 1 ms). */
const SAME = 0.0015;

/** The frame shown before (-1) or after (1) the one at time t, in packets as they are stored from a key frame on; null if there is none among them. */
export async function neighbour(packets: AsyncIterable<number>, t: number, dir: 1 | -1): Promise<number | null> {
  let best: number | null = null, past = 0;
  for await (const p of packets) {
    if (dir > 0 ? p > t + SAME && (best === null || p < best) : p < t - SAME && (best === null || p > best)) { best = p; past = 0; }
    else if (p > t - SAME && ++past > REORDER && (dir < 0 || best !== null)) break;
  }
  return best;
}

export class FrameTimes {
  private packets: Promise<Packets | null>;
  private input;
  constructor(src: MediaSrc) {
    const input = this.input = openInput(src, 16);
    this.packets = (async () => { const v = await input.getPrimaryVideoTrack(); return v && new Packets(v, await shapeOf(input)); })();
    this.packets.catch(() => {});
  }
  /** null: there is none (t is the first or the last frame's). */
  async next(t: number, dir: 1 | -1): Promise<number | null> {
    const s = await this.packets, o = { metadataOnly: true };
    if (!s) return null;
    // back: from the key frame before the one wanted, or a frame that is one itself would be all there is
    const from = await s.getKeyPacket(dir < 0 ? t - 2 * SAME : t + SAME, o) ?? await s.getFirstKeyPacket(o);
    const read = async function* (p: EncodedPacket | null) { for (; p; p = await s.getNextPacket(p, o)) yield p.timestamp; };
    return neighbour(read(from), t, dir);
  }
  /** The time of the frame that is shown at t. */
  async at(t: number): Promise<number> { return await this.next(t + 2 * SAME, -1) ?? t; }
  close() { this.input.dispose(); }
}
