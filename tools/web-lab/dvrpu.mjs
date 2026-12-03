// node dvrpu.mjs FILE OUT.json TIME...   Dolby Vision RPU of the frame at each TIME (src/io/dovi-rpu.ts, parsed from the key frame
// on, as a decoder would), as {TIME: {ts, v: 544 floats}}: input for dvclip.py. FILE is in WP_FILM_DIR.
import fs from "node:fs";
import { ALL_FORMATS, EncodedPacketSink, FilePathSource, Input } from "mediabunny";
import { findRpu, RpuParser } from "../../src/io/dovi-rpu.ts";
import { FILMS_DIR } from "./where.mjs";

const [film, out, ...times] = process.argv.slice(2);
const input = new Input({ source: new FilePathSource(`${FILMS_DIR}/${film}`), formats: ALL_FORMATS });
const track = await input.getPrimaryVideoTrack(), config = await track.getDecoderConfig(), sink = new EncodedPacketSink(track);
const d = config.description, hvcc = new Uint8Array(d.buffer ?? d, d.byteOffset ?? 0, d.byteLength), lengthSize = (hvcc[21] & 3) + 1;
const res = {};
for (const t of times.map(Number)) {
  const parser = new RpuParser();
  let p = await sink.getKeyPacket(t);
  for (; p && p.timestamp <= t + 0.5; p = await sink.getNextPacket(p)) { // decode order; the frame's own packet carries its RPU
    const nal = findRpu(p.data, lengthSize);
    if (nal) parser.parse(nal);
    if (Math.abs(p.timestamp - t) < 0.02) res[t] = { ts: p.timestamp, v: Array.from(parser.values() ?? []) };
  }
  console.log(t, res[t] ? `frame ${res[t].ts}` : "no frame within 20 ms");
}
fs.writeFileSync(out, JSON.stringify(res));
process.exit(0);
