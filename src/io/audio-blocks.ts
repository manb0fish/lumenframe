// Decoded audio of a track for the two workers that read it (canvas/io.worker.ts, native/remux.worker.ts): planar, at the
// rate asked for, going on after packets the decoder refuses.
import { AudioSampleSink, type AudioSample, type InputAudioTrack } from "mediabunny";
import { Resampler } from "../core/resample.ts";
import { track as job } from "../core/shutdown.ts";
import { Packets, type Shape } from "./packets.ts";

/** pcm: one array a channel; time: seconds of its first frame, not always the end of the block before. */
export interface AudioBlock { time: number; pcm: Float32Array[] }

function planar(s: AudioSample): Float32Array[] {
  return Array.from({ length: s.numberOfChannels }, (_, planeIndex) => {
    const a = new Float32Array(s.numberOfFrames);
    s.copyTo(a, { planeIndex, format: "f32-planar" });
    return a;
  });
}
/** Failures in a row without a new sample before giving up, and the key packets left out after each: 0, 1, 2 ... 7, 8, 16 ... 256. */
const TRIES = 14;
export const leaveOut = (failure: number) => failure <= 8 ? failure - 1 : 8 * 2 ** (failure - 9);
const isReadError = (e: unknown) => e instanceof TypeError || /\b(HTTP|fetch|network|disposed)\b/i.test(String((e as Error)?.message ?? e));

/**
 * A packet the decoder refuses (a damaged file, a recording) ends mediabunny's iterator, and with it once ended playback.
 * Here reading starts again at the end of the last sample, then behind one more packet each time that fails; whoever plays
 * the blocks fills the hole with silence, as any other. Errors of reading the file are passed on.
 */
export async function* audioBlocks(track: InputAudioTrack, from: number, rate: number, shape: Shape): AsyncGenerator<AudioBlock> {
  let at = from, end = from, failures = 0, rs: Resampler | null = null;
  for (;;) {
    const it = new AudioSampleSink(track).samples(at + shape.origin); // starts decoding at once: return() it in every case
    try {
      for await (const s of it) {
        const pcm = planar(s), time = s.timestamp - shape.origin, sr = s.sampleRate, stop = time + s.numberOfFrames / sr;
        s.close();
        if (stop > end) { end = stop; failures = 0; }
        if (sr === rate) { yield { time, pcm }; continue; }
        // The context's rate is capped, and a decoder may not give the rate the file says
        if (!rs?.takes(time, sr, pcm.length)) { const x = rs?.flush(); rs = new Resampler(time, sr, rate, pcm.length); if (x) yield x; }
        const y = rs.push(pcm);
        if (y) yield y;
      }
      const x = rs?.flush();
      if (x) yield x;
      return;
    } catch (e) {
      if (isReadError(e) || ++failures > TRIES) throw e;
      const sink = new Packets(track, shape), opt = { verifyKeyPackets: true };
      const n = leaveOut(failures);
      let p = (await sink.getPacket(end, opt)) ?? (n ? await sink.getFirstKeyPacket(opt) : null); // none there: before the first
      for (let k = 0; p && k < n; k++) p = await sink.getNextKeyPacket(p, opt);
      if (!p && n) return; // nothing after the damage
      at = n ? p!.timestamp : end;
    } finally {
      void job(it.return!());
    }
  }
}
