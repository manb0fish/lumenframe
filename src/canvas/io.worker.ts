// Reads the file. Sends video packets to the decode worker and decoded audio straight into the shared ring.
// Never blocks: demuxing is asynchronous and audio decoding runs in mediabunny's own workers.
import { type EncodedPacket, type Input, type InputAudioTrack, type InputVideoTrack } from "mediabunny";
import { F, I, type RingBuffers } from "../core/shared.ts";
import { closeWhenIdle, track } from "../core/shutdown.ts";
import { mapChannels, TimeStretch } from "../core/audio.ts";
import { keyFrameLanding } from "../core/landing.ts";
import { audioBlocks } from "../io/audio-blocks.ts";
import { configOf, Packets, type Shape, shapeOf } from "../io/packets.ts";
import { openInput, registerDecoder, type MediaSrc } from "../io/probe.ts";

export type IoIn =
  | { type: "open"; src: MediaSrc; audioId: number; ring: RingBuffers; sampleRate: number; duration: number; delay: number; port: MessagePort; testAudioAtKey?: boolean }
  | { type: "seek"; epoch: number; time: number; rate: number; from: number; maxExact: number; soundOnly?: boolean } // maxExact: how far behind the target (s) a key frame may be for an exact landing; soundOnly: the video stays as it is (after frames were stepped)
  | { type: "delay"; seconds: number } // the sound later (negative: earlier) from the next seek on
  | { type: "hold"; epoch: number } // frames are stepped: no more sound until such a seek
  | { type: "resync"; vEpoch: number; time: number; refetch?: boolean; lead?: number } // restart video only (NaN: stop it), audio keeps playing; refetch: the paused frame again (render-lean); lead: a step back, with the frames of so many seconds before that one
  | { type: "close" };
export type IoOut =
  | { type: "opened" }
  | { type: "seek-start"; epoch: number; time: number } // the time playback will really start at
  | { type: "audio-ready"; epoch: number }
  | { type: "buffered"; epoch: number; end: number; full: boolean } // full: far enough ahead of the decoder, waiting for it and not for the source
  | { type: "error"; message: string };
export type PacketMsg =
  | { type: "reset"; epoch: number; target: number; config: VideoDecoderConfig; rate?: number; refetch?: boolean; upto?: number }
  | { type: "packet"; epoch: number; pts: number; dur: number; key: boolean; data: ArrayBuffer }
  | { type: "eos"; epoch: number };

const READ_AHEAD_S = 12, READ_AHEAD_BYTES = 64 << 20, AUDIO_AHEAD_S = 1.6, AUDIO_READY_S = 0.12;
const post = (m: IoOut) => postMessage(m);

let input: Input, video: InputVideoTrack | null, audio: InputAudioTrack | null, config: VideoDecoderConfig | null;
let shape: Shape;
let port: MessagePort, ring: RingBuffers, ci: Int32Array, cf: Float64Array, data: Float32Array;
let sampleRate = 48000, duration = 0, delay = 0, audioAtKey = true;
let epoch = 0, vEpoch = 0, credits = 0, wakeVideo: (() => void) | null = null;
const CREDITS = 12;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const fail = (e: unknown) => post({ type: "error", message: String((e as Error)?.message ?? e) });
// A disposed input or a superseded seek is not an error.
const guard = (ep: number, p: Promise<unknown>) => track(p).catch(e => { if (ep === epoch) fail(e); });

onmessage = ({ data: m }: MessageEvent<IoIn>) => {
  if (m.type === "open") track(open(m)).catch(fail);
  else if (m.type === "seek") seek(m);
  else if (m.type === "hold") epoch = m.epoch;
  else if (m.type === "delay") delay = m.seconds;
  else if (m.type === "resync") resync(m).catch(e => { if (m.vEpoch === vEpoch) fail(e); });
  else { epoch = vEpoch = -1; wakeVideo?.(); input?.dispose(); void closeWhenIdle(); }
};

async function open(m: Extract<IoIn, { type: "open" }>) {
  input = openInput(m.src);
  ring = m.ring; ci = new Int32Array(ring.ctrl); cf = new Float64Array(ring.ctrl); data = new Float32Array(ring.data);
  sampleRate = m.sampleRate; duration = m.duration; delay = m.delay; port = m.port; audioAtKey = m.testAudioAtKey ?? true;
  port.onmessage = ({ data: c }) => { if (c.type === "credit" && c.epoch === vEpoch) { credits += c.n; wakeVideo?.(); } };
  video = await input.getPrimaryVideoTrack();
  shape = await shapeOf(input);
  config = video ? await configOf(video, shape) : null;
  audio = m.audioId >= 0 ? (await input.getAudioTracks()).find(t => t.id === m.audioId) ?? null : null;
  if (audio) await registerDecoder(await audio.getCodec());
  post({ type: "opened" });
}

function seek(m: Extract<IoIn, { type: "seek" }>) {
  epoch = m.epoch;
  if (!m.soundOnly) { vEpoch = m.epoch; credits = CREDITS; wakeVideo?.(); }
  guard(m.epoch, start(m));
}

async function resync(m: Extract<IoIn, { type: "resync" }>) {
  if (!video || !config) return;
  vEpoch = m.vEpoch;
  credits = CREDITS;
  wakeVideo?.();
  if (Number.isNaN(m.time)) return; // only stop
  const opt = { verifyKeyPackets: true }, sink = new Packets(video, shape), key = (await sink.getKeyPacket(m.time, opt)) ?? (await sink.getFirstKeyPacket(opt));
  if (m.vEpoch !== vEpoch || !key) return;
  port.postMessage({ type: "reset", epoch: m.vEpoch, target: Math.max(m.time - (m.lead ?? 0), key.timestamp), config, rate: cf[F.Rate] || 1, refetch: m.refetch, ...(m.lead === undefined ? {} : { upto: m.time }) } satisfies PacketMsg);
  await pumpVideo(m.vEpoch, key);
}

async function start({ epoch: ep, time, rate, from, maxExact, soundOnly }: Extract<IoIn, { type: "seek" }>) {
  let key: EncodedPacket | null = null;
  if (video && !soundOnly) {
    const sink = new Packets(video, shape), opt = { verifyKeyPackets: true };
    key = (await sink.getKeyPacket(time, opt)) ?? (await sink.getFirstKeyPacket(opt));
    if (ep !== epoch) return;
    // A slow decoder would need seconds to reach a target far behind its key frame. Then land on a key frame instead,
    // on the same side of the current position as the target.
    if (key && time < duration - 0.5 && time - key.timestamp > maxExact) { // the very end is always the last picture: no key frame is there
      const next = await sink.getNextKeyPacket(key, opt), last = next ? null : await sink.getPacket(time); // where the sound goes on after the video, its last picture may be near
      if (ep !== epoch) return;
      const ahead = next && next.timestamp < duration - 0.5 ? next : null;
      const at = last && last.timestamp - key.timestamp <= maxExact ? null : keyFrameLanding(time, from, [key.timestamp, ...(ahead ? [ahead.timestamp] : [])]);
      if (at !== null) { key = at === key.timestamp ? key : ahead!; time = at; }
    }
    if (key && time < key.timestamp) time = key.timestamp; // before the first frame
    if (config) port.postMessage({ type: "reset", epoch: ep, target: time, config, rate } satisfies PacketMsg);
  }
  // The worklet must have left the old epoch before the ring is reused. A suspended context never answers.
  for (let k = 0; k < 8 && Atomics.load(ci, I.Ack) !== ep; k++) await sleep(4);
  if (ep !== epoch) return;
  Atomics.store(ci, I.Write, 0);
  Atomics.store(ci, I.Eos, 0);
  cf[F.Start] = time; cf[F.Rate] = rate; cf[F.AnchorMedia] = time; cf[F.RunStart] = time; cf[F.Hold] = time;
  Atomics.store(ci, I.WriteEpoch, ep);
  post({ type: "seek-start", epoch: ep, time });
  if (video && key) pumpVideo(ep, key).catch(e => { if (ep === vEpoch) fail(e); });
  guard(ep, pumpAudio(ep, time, rate, audioAtKey && !!key && time - key.timestamp < 0.05));
}

async function pumpVideo(ep: number, key: EncodedPacket) {
  const sink = new Packets(video!, shape), queue: EncodedPacket[] = [];
  let bytes = 0, done = false, wakeReader: (() => void) | null = null, end = NaN, told = NaN, parked = false, full = false, toldFull = false;
  // full: read as far ahead as it goes, and most of that still waits for the decoder, whatever the next read takes
  const tell = () => { full = parked || full && queue.length > 2 * CREDITS; if (ep === vEpoch && (end !== told || full !== toldFull)) post({ type: "buffered", epoch: ep, end: told = end, full: toldFull = full }); }, telling = setInterval(tell, 200); // packets come in bursts: the last of one counts
  const reader = (async () => {
    let p: EncodedPacket | null = key;
    while (p && ep === vEpoch) {
      queue.push(p);
      bytes += p.data.length;
      const first = Number.isNaN(end);
      end = p.timestamp + p.duration; // in decode order: up to a few frames back and forth
      if (first) tell();
      wakeVideo?.();
      while (ep === vEpoch && queue.length && (bytes > READ_AHEAD_BYTES || p.timestamp - queue[0].timestamp > READ_AHEAD_S)) { parked = full = true; await new Promise<void>(r => wakeReader = r); }
      parked = false;
      p = await sink.getNextPacket(p);
    }
    if (ep === vEpoch) { done = true; end = duration; tell(); }
    wakeVideo?.();
  })();
  reader.catch(() => { done = false; wakeVideo?.(); });
  let failed = false;
  reader.catch(() => { failed = true; });
  void reader.catch(() => {}).finally(() => clearInterval(telling));
  while (ep === vEpoch) {
    if (!queue.length && done) { port.postMessage({ type: "eos", epoch: ep } satisfies PacketMsg); break; }
    if (failed) break;
    if (!queue.length || credits <= 0) { await new Promise<void>(r => wakeVideo = r); continue; }
    const p = queue.shift()!, copy = p.data.slice().buffer as ArrayBuffer;
    bytes -= p.data.length;
    credits--;
    port.postMessage({ type: "packet", epoch: ep, pts: p.timestamp, dur: p.duration, key: p.type === "key", data: copy } satisfies PacketMsg, [copy]);
    (wakeReader as (() => void) | null)?.();
  }
  (wakeReader as (() => void) | null)?.();
  await reader;
}

/** Writes planar audio to the ring, waiting for room. Returns false if the epoch ended. */
async function write(ep: number, pcm: Float32Array[]): Promise<boolean> {
  const n = pcm[0].length, limit = Math.min(ring.capacity, Math.round(AUDIO_AHEAD_S * sampleRate));
  let done = 0;
  while (done < n) {
    if (ep !== epoch) return false;
    const w = Atomics.load(ci, I.Write), read = Atomics.load(ci, I.Ack) === ep ? Atomics.load(ci, I.Read) : 0, free = limit - (w - read); // until the worklet answers, Read is the old epoch's
    if (free < 256 && free < n - done) { await sleep(25); continue; }
    const m = Math.min(free, n - done);
    for (let c = 0; c < ring.channels; c++) {
      const src = pcm[Math.min(c, pcm.length - 1)], base = c * ring.capacity, at = w % ring.capacity, first = Math.min(m, ring.capacity - at);
      data.set(src.subarray(done, done + first), base + at); // up to the end of the ring, then the rest from its start
      if (first < m) data.set(src.subarray(done + first, done + m), base);
    }
    Atomics.store(ci, I.Write, w + m);
    done += m;
  }
  return true;
}

const FADE_IN = 128; // frames, as the worklet fades in at a start
const part = (x: Float32Array[], a: number, b?: number) => x.map(c => c.subarray(a, b));
const silence = (n: number) => [new Float32Array(n)];

/**
 * Where audio starts when the target is a video key frame. In a Matroska file that frame usually opens a cluster, and the
 * audio packet that covers it starts a few ms earlier, in the cluster before: mediabunny finds that one from the cue before
 * (cues index the video only), 5 to 10 s back, reading up to tens of MB for one packet (10 to 40 MB on the test films read
 * alone; a 50 Mbps remux, landing back on a key frame in the player: 82 MB and 1 s more). Unless the seek has read that
 * cluster already. Starting at the first audio key after the target, inside its cluster, reads nothing more: the gap
 * before it, under one audio frame (E-AC-3: 11 to 26 ms measured), under a TrueHD major-sync interval (up to 107 ms), is
 * played as silence, and the sound after it fades in like any start. Load test 15 (50 Mbps TrueHD remux, backward
 * landings): 46 to 61% fewer bytes, 0.04 to 0.34 s faster from disk, 3.3 to 6.3 s faster at 15 MB/s; others unchanged.
 * Test switch audioAtKey: false starts at the target as before.
 */
async function audioStart(track: InputAudioTrack, time: number): Promise<number> {
  const sink = new Packets(track, shape), opt = { verifyKeyPackets: true };
  let p = await sink.getPacket(time + 0.04, opt);
  // back to the first packet at or after the target, stopping before the one that would start ahead of it
  while (p && p.timestamp > time && p.timestamp - p.duration > time + 0.002) p = await sink.getPacket(p.timestamp - 1e-6, opt);
  if (!p || p.timestamp <= time) return time; // a packet in reach covers the target
  const k = p.type === "key" ? p : await sink.getNextKeyPacket(p, opt);
  return k ? k.timestamp : time;
}

async function pumpAudio(ep: number, time: number, rate: number, atKey: boolean) {
  let readySent = false, total = 0; // frames of media time produced so far
  const stretch = rate !== 1 ? new TimeStretch(ring.channels, sampleRate, rate) : null;
  const ready = () => { if (!readySent && ep === epoch) { readySent = true; post({ type: "audio-ready", epoch: ep }); } };
  const emit = async (x: Float32Array[]): Promise<boolean> => {
    total += x[0].length;
    let y = mapChannels(x, ring.channels);
    if (y.length < ring.channels) y = Array.from({ length: ring.channels }, (_, c) => y[Math.min(c, y.length - 1)]);
    if (stretch) y = stretch.push(y);
    if (y[0].length && !(await write(ep, y))) return false;
    if (Atomics.load(ci, I.Write) >= AUDIO_READY_S * sampleRate) ready();
    return ep === epoch;
  };
  const end = Math.ceil((duration - time) * sampleRate), later = delay;
  if (audio) {
    const from = later ? Math.max(0, time - later) : atKey ? await audioStart(audio, time) : time;
    if (ep !== epoch) return;
    for await (const { time: t, pcm } of audioBlocks(audio, from, sampleRate, shape)) {
      if (ep !== epoch) return;
      let x = pcm;
      const at = Math.round((t + later - time) * sampleRate);
      if (at + x[0].length <= total) continue;
      if (later > 0 && at >= end) break; // the file ends with its picture, not so much later
      // Follow the timestamps: cut overlaps, fill holes. Differences below 3 ms are container rounding.
      if (at < total && (total === 0 || total - at > sampleRate * 0.003)) x = part(x, total - at);
      else if (at - total > sampleRate * 0.003) {
        const lead = total === 0; // silence before the first sound (see audioStart): the worklet's fade-in passed on the silence
        for (let gap = at - total; gap > 0; gap -= 4800) if (!(await emit(silence(Math.min(gap, 4800))))) return;
        if (lead) for (const c of x) for (let k = 0, n = Math.min(c.length, FADE_IN); k < n; k++) c[k] *= (k + 1) / FADE_IN;
      }
      if (!(await emit(x))) return;
    }
  }
  // Without audio, or when audio is shorter than video, silence keeps the clock running to the end.
  while (total < end && ep === epoch) if (!(await emit(silence(Math.min(4800, end - total))))) return;
  if (ep !== epoch) return;
  if (stretch) await write(ep, stretch.push(Array.from({ length: ring.channels }, () => new Float32Array(Math.round(sampleRate * 0.1)))));
  if (ep !== epoch) return;
  Atomics.store(ci, I.Eos, 1);
  ready();
}
