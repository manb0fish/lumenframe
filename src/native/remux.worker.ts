// Turns any readable file into fragmented MP4 for Media Source Extensions, on demand.
// Video is never re-encoded. Audio the browser cannot decode (E-AC-3, DTS, TrueHD, ...) is decoded here and carried as
// FLAC, so that the media element still plays, synchronizes and time-stretches it natively.
import { type EncodedPacket, type Input, type InputAudioTrack, type InputVideoTrack } from "mediabunny";
import { mapChannels } from "../core/audio.ts";
import { closeWhenIdle, track } from "../core/shutdown.ts";
import { DtsGenerator } from "../io/dts.ts";
import { encodeFrame, FLAC_BLOCK, streamInfo } from "../io/flac.ts";
import { initSegment, mediaSegment, type AudioTrackInit, type Sample, type TrackInit } from "../io/fmp4.ts";
import { audioBlocks } from "../io/audio-blocks.ts";
import { Packets, type Shape, shapeOf } from "../io/packets.ts";
import { openInput, registerDecoder, type MediaSrc } from "../io/probe.ts";

export type TrackKind = "video" | "audio";
export type RemuxIn =
  | { type: "open"; src: MediaSrc; duration: number; video: TrackInit | null; audio: TrackInit | null; audioId: number; transcode: boolean; flacChannels: number }
  | { type: "start"; track: TrackKind; gen: number; time: number } // begin producing at a time (video: at the key frame before it; sound that comes later: below 0, down to -SHIFT)
  | { type: "pull"; track: TrackKind; gen: number; seconds: number }
  | { type: "close" };
export type RemuxOut =
  | { type: "init"; track: TrackKind; data: ArrayBuffer; mime?: string } // mime: the track goes on as another type
  | { type: "segment"; track: TrackKind; gen: number; data: ArrayBuffer; start: number; end: number; keys: number[] }
  | { type: "end"; track: TrackKind; gen: number }
  | { type: "error"; message: string };

/** Timestamps are shifted by this much, so decode times stay positive. The source buffers shift them back. */
export const SHIFT = 10;

let shape: Shape;
let input: Input, video: InputVideoTrack | null = null, audio: InputAudioTrack | null = null, o: Extract<RemuxIn, { type: "open" }>;
const gens: Record<TrackKind, number> = { video: -1, audio: -1 };
const pulls: Record<TrackKind, { seconds: number; wake: (() => void) | null }> = { video: { seconds: 0, wake: null }, audio: { seconds: 0, wake: null } };
let seq = 1;
const post = (m: RemuxOut, t: Transferable[] = []) => (postMessage as any)(m, t);
const fail = (e: unknown) => post({ type: "error", message: String((e as Error)?.message ?? e) });

onmessage = ({ data: m }: MessageEvent<RemuxIn>) => {
  if (m.type === "open") track(open(m)).catch(fail);
  else if (m.type === "start") {
    gens[m.track] = m.gen;
    const p = pulls[m.track];
    p.seconds = 0;
    p.wake?.();
    (m.track === "video" ? runVideo(m.gen, m.time) : track(runAudio(m.gen, m.time))).catch(e => { if (gens[m.track] === m.gen) fail(e); });
  } else if (m.type === "pull") {
    if (gens[m.track] !== m.gen) return;
    pulls[m.track].seconds = m.seconds;
    pulls[m.track].wake?.();
  } else { gens.video = gens.audio = -2; pulls.video.wake?.(); pulls.audio.wake?.(); input?.dispose(); void closeWhenIdle(); }
};
let opened = Promise.withResolvers<void>();
async function open(m: Extract<RemuxIn, { type: "open" }>) {
  o = m;
  // 48 MiB of the file kept in memory: the video and audio feeds read the same stretch (both 24 s ahead, see native-engine.ts),
  // so more holds nothing that is read again: 96 MiB took 60 MB more of the tab's memory (4K HDR10 film, 1x) for the same
  // bytes read (75 s: 260 against 258 MB), seeks back, scrubbing and 3x over a slow link. 32 MiB: 7% more bytes; 16: twice.
  input = openInput(m.src, 48);
  shape = await shapeOf(input);
  if (m.video) { video = await input.getPrimaryVideoTrack(); const d = initSegment(m.video).buffer; post({ type: "init", track: "video", data: d }, [d]); }
  if (m.audio) {
    audio = (await input.getAudioTracks()).find(t => t.id === m.audioId) ?? null;
    if (audio && m.transcode) await registerDecoder(await audio.getCodec());
    if (m.audio.kind === "audio" && m.transcode) m.audio.description = streamInfo(m.audio.sampleRate, m.audio.channels);
    const d = initSegment(m.audio).buffer;
    post({ type: "init", track: "audio", data: d }, [d]);
  }
  opened.resolve();
}
/**
 * Media Source waits for ever for a track that has nothing at the position. A first sample this much later than wanted is
 * led up to: video by its first frame from 0 on, sound by silence, which only the FLAC route can make.
 */
const LATE = 0.5;
async function toFlac() {
  const a = o.audio as AudioTrackInit;
  o.transcode = true;
  await registerDecoder(await audio!.getCodec());
  o.audio = { kind: "audio", codec: "flac", channels: o.flacChannels, sampleRate: a.sampleRate, description: streamInfo(a.sampleRate, o.flacChannels) };
  const d = initSegment(o.audio).buffer;
  post({ type: "init", track: "audio", data: d, mime: 'audio/mp4; codecs="flac"' }, [d]);
}
/** Waits until data is wanted. Returns the wanted amount, or 0 if this generation was replaced. */
async function wanted(track: TrackKind, gen: number): Promise<number> {
  const p = pulls[track];
  // Never clear p.wake here: a newer generation may already be waiting on it
  while (gens[track] === gen && p.seconds <= 0) await new Promise<void>(r => p.wake = r);
  if (gens[track] !== gen) return 0;
  const s = p.seconds;
  p.seconds = 0;
  return s;
}
function send(track: TrackKind, gen: number, samples: Sample[], end = Math.max(...samples.map(s => s.pts + s.duration)) - SHIFT) {
  const data = mediaSegment(seq++, samples).buffer, start = Math.min(...samples.map(s => s.pts)) - SHIFT;
  const keys = track === "video" ? samples.filter(s => s.key).map(s => s.pts - SHIFT) : [];
  post({ type: "segment", track, gen, data, start, end, keys }, [data]);
}

async function runVideo(gen: number, time: number) {
  await opened.promise;
  if (!video) return;
  const sink = new Packets(video, shape), opt = { verifyKeyPackets: true };
  let p: EncodedPacket | null = (await sink.getKeyPacket(time, opt)) ?? (await sink.getFirstKeyPacket(opt));
  const dts = new DtsGenerator<EncodedPacket>();
  let batch: Sample[] = [], first = true, shift = 0, keyPts = p ? p.timestamp : 0, probe: { dts: number; pts: number; item: EncodedPacket }[] = [];
  const dur = (q: EncodedPacket) => q.duration || 1 / 24;
  const add = (d: { dts: number; pts: number; item: EncodedPacket }) => {
    // Leading pictures of an open GOP refer to frames before the key frame, which are not there
    if (d.pts < keyPts - 1e-4) return;
    batch.push({ data: d.item.data, dts: d.dts - shift + SHIFT, pts: d.pts + SHIFT, duration: dur(d.item), key: d.item.type === "key" });
  };
  const span = () => batch.length ? batch[batch.length - 1].dts - batch[0].dts + batch[batch.length - 1].duration : 0;
  const latest = () => batch.reduce((m, s, k) => s.pts > batch[m].pts ? k : m, 0); // the frame shown last
  let want = await wanted("video", gen);
  while (gens.video === gen) {
    const out = p ? dts.push(p.timestamp, p) : dts.flush();
    if (first) {
      // Decode times must not be later than presentation times: learn the reorder delay from the first frames
      probe.push(...out);
      if (probe.length < 24 && p) { p = await sink.getNextPacket(p); continue; }
      shift = Math.max(0, ...probe.map(d => d.dts - d.pts));
      if (time < keyPts && keyPts > LATE && probe.length) { // see LATE. Once a second: Chrome takes gaps up to twice the longest frame it has seen for none
        const n = Math.min(30, Math.ceil(keyPts)), step = keyPts / n;
        for (let k = 0; k < n; k++) batch.push({ data: probe[0].item.data, dts: SHIFT - shift + k * step, pts: SHIFT + k * step, duration: step, key: true });
      }
      probe.forEach(add);
      probe = [];
      first = false;
    } else out.forEach(add);
    while (p && batch.length > 1 && span() >= want) {
      if (gens.video !== gen) return;
      // One frame is kept back: only the next tells how long the last lasts (a still in a recording, longer than the file says, left a hole).
      // But for the first short pieces, everything from the last frame shown on is: it may be the file's last (below)
      const n = want >= 1 ? latest() : batch.length - 1;
      if (!n || batch[n].dts - batch[0].dts < want * 0.8) break;
      const s = batch[n - 1];
      s.duration = Math.max(s.duration, batch[n].dts - s.dts);
      send("video", gen, batch.splice(0, n));
      want = await wanted("video", gen);
      if (!want) return;
    }
    if (!p) break;
    p = await sink.getNextPacket(p);
  }
  if (gens.video !== gen) return;
  if (batch.length) {
    // The last frame lasts to the end of the file, where the sound goes on (often by some ms): past the end of the video Chrome
    // completes seeks without a picture, the one from before stays. Chrome goes by the frame shown last, not the one decoded
    // last, and a fragment gives only its last sample a length of its own (32 bits, in us: an hour at most)
    const n = latest() + 1, s = batch[n - 1];
    s.duration = Math.max(s.duration, Math.min(3600, o.duration + SHIFT - s.pts));
    const end = s.pts + s.duration - SHIFT;
    send("video", gen, batch.splice(0, n));
    if (batch.length) send("video", gen, batch, end);
  }
  post({ type: "end", track: "video", gen });
}

async function runAudio(gen: number, time: number) {
  await opened.promise;
  if (!audio || o.audio?.kind !== "audio") return;
  if (o.transcode) return transcode(gen, time, o.audio.channels, o.audio.sampleRate);
  const sink = new Packets(audio, shape);
  let p = (await sink.getPacket(time)) ?? (await sink.getFirstPacket());
  if (p && p.timestamp - time > LATE) { await toFlac(); if (gens.audio === gen) await runAudio(gen, time); return; }
  let want = await wanted("audio", gen), batch: Sample[] = [];
  while (p && gens.audio === gen) {
    const s: Sample = { data: p.data, dts: p.timestamp + SHIFT, pts: p.timestamp + SHIFT, duration: p.duration, key: true };
    batch.push(s);
    p = await sink.getNextPacket(p);
    if (!(s.duration > 0)) s.duration = p ? Math.max(p.timestamp + SHIFT - s.pts, 0.001) : 0.02; // Matroska without DefaultDuration: a cluster's last packet
    const end = s.pts + s.duration - SHIFT;
    if (p && p.timestamp - end > LATE) { // a hole in the sound (a joined or cut file): silence there, as at a late start
      if (gens.audio !== gen) return;
      send("audio", gen, batch);
      await toFlac();
      if (gens.audio === gen) await runAudio(gen, end);
      return;
    }
    if (!p || p.timestamp + SHIFT - batch[0].pts >= want) {
      if (gens.audio !== gen) return;
      send("audio", gen, batch);
      batch = [];
      if (p && !(want = await wanted("audio", gen))) return;
    }
  }
  if (gens.audio === gen) post({ type: "end", track: "audio", gen });
}

async function transcode(gen: number, time: number, channels: number, rate: number) {
  let want = await wanted("audio", gen);
  if (!want) return;
  const startSample = Math.round(time * rate);
  let at = startSample; // absolute sample position of the next output sample
  const buf = Array.from({ length: channels }, () => new Float32Array(FLAC_BLOCK));
  let fill = 0, batch: Sample[] = [];
  const flush = () => {
    if (!fill) return;
    const pos = at - fill, n = fill < 16 ? 16 : fill; // FLAC needs 16 samples
    for (const b of buf) b.fill(0, fill, n);
    batch.push({ data: encodeFrame(buf, 0, n, pos - startSample), dts: pos / rate + SHIFT, pts: pos / rate + SHIFT, duration: n / rate, key: true });
    fill = 0;
  };
  const add = async (x: Float32Array[]): Promise<boolean> => {
    const n = x[0].length;
    let k = 0;
    while (k < n) {
      const m = Math.min(FLAC_BLOCK - fill, n - k);
      for (let c = 0; c < channels; c++) buf[c].set(x[Math.min(c, x.length - 1)].subarray(k, k + m), fill);
      fill += m; at += m; k += m;
      if (fill < FLAC_BLOCK) break;
      flush();
      if (batch.length * FLAC_BLOCK >= want * rate) {
        if (gens.audio !== gen) return false;
        send("audio", gen, batch);
        batch = [];
        if (!(want = await wanted("audio", gen))) return false;
      }
    }
    return gens.audio === gen;
  };
  for await (const { time: t, pcm } of audioBlocks(audio!, Math.max(time, 0), rate, shape)) {
    if (gens.audio !== gen) return;
    let x = pcm;
    const begin = Math.round(t * rate);
    if (begin + x[0].length <= at) continue;
    if (begin < at && (at === startSample || at - begin > rate * 0.003)) x = x.map(c => c.subarray(at - begin));
    else if (begin - at > rate * 0.003) for (let gap = begin - at; gap > 0; gap -= FLAC_BLOCK) if (!(await add([new Float32Array(Math.min(gap, FLAC_BLOCK))]))) return;
    if (!(await add(mapChannels(x, channels)))) return;
  }
  flush();
  if (gens.audio !== gen) return;
  if (batch.length) send("audio", gen, batch);
  post({ type: "end", track: "audio", gen });
}
