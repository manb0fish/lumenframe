// Decodes video packets with one of three backends and forwards frames to the render worker.
//   wasm: FFmpeg (HEVC, 10-bit H.264), frame threads, frames stay in shared WASM memory (exact)
//   software: WebCodecs software decoder, planes copied to shared memory (exact)
//   hardware: WebCodecs hardware decoder, VideoFrames are transferred (8-bit on the way to the GPU)
import type { PacketMsg } from "./io.worker.ts";
import { writeSpan } from "./render-protocol.ts";
import type { FrameColor } from "../color/renderer.ts";
import { colorSpace, type ColorSpace, guessPrimaries, guessSystem, type PrimName, type Transfer, type Vec8, fromPq } from "../color/params.ts";
import { ClockView, F, setClockOffset } from "../core/shared.ts";
import { closeWhenIdle, track } from "../core/shutdown.ts";
import type { VideoInfo } from "../io/probe.ts";
import { doviIsHdr10, findRpu, RpuParser } from "../io/dovi-rpu.ts";
import { nonReferencePacket } from "../io/nal.ts";
import { applyHdr10Plus, findHdr10Plus, type Hdr10Plus } from "../io/hdr10plus.ts";
import { HevcPlan } from "../io/hevc-plan.ts";
import { colorSpaceOf, rewriteHvcc, rewritePacket, SAME_FULL, SAME_RANGE, type Seen, YCGCO_FULL } from "../io/hevc-sps.ts";

export type Backend = "wasm" | "software" | "hardware";
/** testStall: a decoder that never delivers a frame. testNoYcgco: Dolby Vision 5 on the hardware decoder without the YCgCo rewrite (a browser that ignores it).
 * testRecovery: recovery of clipped pixels (FrameColor.recovery). testHwPlanes: the hardware path's planes, 0 Chrome's RGB as it is, 1 recovered, 2 recovered from a full-range rewrite.
 * testHold: pictures out of the hardware decoder the player may hold (default HW_HOLD). testSlots: decoded frames the FFmpeg
 * backend may have handed over and not got back (default 3 or 4 for pictures over 16 MB, else 8). testLowThreads: the FFmpeg backend's
 * frame threads up to 36.5 fps (default 6, 0: all). testPqWebgl: PQ on the hardware decoder through WebGL, as before round 24 (not
 * rewritten). */
export interface DecodeInit { type: "init"; backend: Backend; info: VideoInfo; threads: number; ctrl: SharedArrayBuffer; packets: MessagePort; frames: MessagePort; testStall?: boolean; testNoYcgco?: boolean; testRecovery?: number; testHwPlanes?: 0 | 1 | 2; testHold?: number; testSlots?: number; testLowThreads?: number; testPqWebgl?: boolean; testDv8?: number }
export interface PlaneLayoutMsg { ptr: number; stride: number; height: number }
export type FrameMsg =
  | { type: "reset"; epoch: number; target: number; refetch?: boolean; upto?: number } // refetch: the paused frame again, larger (render-lean); upto: show the frame at this time, those from the target on are for steps back
  | { type: "frame"; epoch: number; pts: number; dur: number; preview: boolean; width: number; height: number; color: FrameColor; planes?: PlaneLayoutMsg[]; interleaved?: boolean; memory?: SharedArrayBuffer; slot?: number; frame?: VideoFrame }
  | { type: "eos"; epoch: number };
/** waitingMs: how long the decoder has had packets without delivering a frame (0: it is not waiting for one); fed: packets given to it since its last frame. */
export interface DecodeStats { type: "stats"; decoded: number; skipped: number; busyMs: number; input: number; behind: number; wasmMB: number; waitingMs: number; fed: number; codecThreads?: number; openMs?: number; threadWorkers?: number }

let init: DecodeInit, clock: ClockView, frames: MessagePort, packets: MessagePort;
let epoch = -1, target = 0, wake: (() => void) | null = null, closed = false, testStall = false, refetching = false, quiet = false;
const queue: Extract<PacketMsg, { type: "packet" | "eos" }>[] = [];
let resetTo: Extract<PacketMsg, { type: "reset" }> | null = null;
const stats: DecodeStats = { type: "stats", decoded: 0, skipped: 0, busyMs: 0, input: 0, behind: 0, wasmMB: 0, waitingMs: 0, fed: 0 };
let fedAt = 0; // when the decoder was given a packet with no frame delivered since (0: none)
const fail = (e: unknown) => postMessage({ type: "error", message: String((e as Error)?.message ?? e) });

onmessage = ({ data: m }: MessageEvent<DecodeInit | { type: "close" } | { type: "stats" } | { type: "clock"; sent: number } | { type: "clock-offset"; ms: number }>) => {
  if (m.type === "init") start(m).catch(fail);
  else if (m.type === "stats") postMessage({ ...stats, ...memInfo?.(), waitingMs: fedAt ? performance.now() - fedAt : 0 });
  else if (m.type === "clock") postMessage({ type: "clock", sent: m.sent, worker: performance.now() });
  else if (m.type === "clock-offset") setClockOffset(m.ms);
  else { closed = true; yielder.port1.close(); wake?.(); void closeWhenIdle(() => backend?.close()); }
};
// Lets messages in (a reset, releases) between packets. One channel for all (not one per packet).
const yielder = new MessageChannel();
let yielded: (() => void) | null = null;
yielder.port1.onmessage = () => { const r = yielded; yielded = null; r?.(); };
const yieldNow = () => new Promise<void>(r => { yielded = r; yielder.port2.postMessage(0); });
const sleepUntilWake = () => new Promise<void>(r => { wake = r; });

/** A decoded frame that has not been handed over yet. */
interface Out { pts: number; dur: number; send(preview: boolean): void; drop(): void }
interface BackendImpl {
  reset(config: VideoDecoderConfig, rate: number): Promise<void> | void;
  decode(p: Extract<PacketMsg, { type: "packet" }>, skip: boolean): Promise<void>;
  drain(): Promise<void>;
  close(): void;
}
let backend: BackendImpl;

// --- seeking: frames before the target are dropped, except the one that covers it ---
let candidate: Out | null = null, reached = false, previewAt = 0;
function onFrame(f: Out, ep: number) {
  fedAt = 0; stats.fed = 0;
  if (ep !== epoch) return f.drop();
  stats.decoded++;
  if (reached) return f.send(false);
  if (f.pts <= target + 1e-4) {
    // On a long way to the target, show where we are: the key frame at once, then a few pictures per second
    if (!quiet && target - f.pts > 0.3 && f.pts + f.dur < target - 0.001 /* not the frame wanted: slides last long */ && performance.now() - previewAt > 220) { previewAt = performance.now(); f.send(true); return; }
    candidate?.drop();
    candidate = f;
    if (f.pts > target - 1e-4) { reached = true; candidate = null; f.send(false); }
    return;
  }
  reached = true;
  if (candidate) { candidate.send(false); candidate = null; }
  f.send(false);
}
function finishSeek() {
  if (!reached && candidate) { candidate.send(false); candidate = null; }
  reached = true;
}

async function start(m: DecodeInit) {
  init = m;
  testStall = !!m.testStall;
  clock = new ClockView(m.ctrl);
  frames = m.frames;
  packets = m.packets;
  backend = m.backend === "wasm" ? await track(wasmBackend(m.threads)) : webCodecsBackend(m.backend);
  if (closed) return;
  packets.onmessage = ({ data: p }: MessageEvent<PacketMsg>) => {
    if (p.type === "reset") { resetTo = p; queue.length = 0; } else if (!resetTo || p.epoch === resetTo.epoch) queue.push(p);
    stats.input = queue.length;
    wake?.();
  };
  frames.onmessage = ({ data: r }: MessageEvent<{ type: "release"; slot?: number; epoch: number }>) => { onRelease(r.slot); wake?.(); };
  postMessage({ type: "ready" });
  let lastYield = performance.now();
  for (;;) {
    if (closed) return;
    if (resetTo) {
      const r = resetTo;
      resetTo = null;
      epoch = r.epoch; target = r.target; reached = false; previewAt = 0; refetching = !!r.refetch; quiet = refetching || r.upto !== undefined;
      candidate?.drop(); candidate = null; fedAt = 0; stats.fed = 0;
      frames.postMessage({ type: "reset", epoch, target, ...(refetching ? { refetch: true } : {}), upto: r.upto } satisfies FrameMsg);
      // the rate comes with the reset: the shared clock gets it only after (io.worker's start)
      await backend.reset(r.config, r.rate ?? (clock.f[F.Rate] || 1));
      lastYield = performance.now();
      continue;
    }
    const p = queue.shift();
    if (!p) { await sleepUntilWake(); lastYield = performance.now(); continue; }
    stats.input = queue.length;
    const ep = epoch;
    if (p.type === "eos") {
      await backend.drain();
      if (ep === epoch && !resetTo) { finishSeek(); frames.postMessage({ type: "eos", epoch: ep } satisfies FrameMsg); }
      continue;
    }
    stats.behind = clock.now() - p.pts;
    // While catching up, or on the way to a seek target, leave out frames that nothing refers to.
    const skip = !reached ? p.pts < target - 2.5 * Math.max(p.dur, 0.02) : stats.behind > 0.25;
    if (skip) stats.skipped++;
    fedAt ||= performance.now(); stats.fed++;
    // Tests only: a decoder that accepts a packet and then nothing more, never delivering a frame (as a hung hardware decoder does).
    if (testStall) { while (!resetTo && !closed) await sleepUntilWake(); continue; }
    await backend.decode(p, skip);
    packets.postMessage({ type: "credit", epoch: ep, n: 1 });
    // On the way to a seek target only every 4 ms (other AI, V2): seeks took 0-8% less at the median on the test VM.
    const now = performance.now();
    if (reached || now - lastYield >= 4) { await yieldNow(); lastYield = performance.now(); }
  }
}

// --- color metadata ---
const AVP: Record<number, PrimName> = { 1: "bt.709", 5: "bt.601-625", 6: "bt.601-525", 7: "bt.601-525", 9: "bt.2020", 12: "display-p3" };
const AVT: Record<number, Transfer> = { 1: "bt.1886", 4: "gamma2.2", 5: "gamma2.8", 6: "bt.1886", 8: "linear", 13: "srgb", 14: "bt.1886", 15: "bt.1886", 16: "pq", 18: "hlg" };
const AVM: Record<number, FrameColor["system"]> = { 1: "bt.709", 5: "bt.601", 6: "bt.601", 9: "bt.2020-ncl", 10: "bt.2020-ncl" };
const WCP: Record<string, PrimName> = { bt709: "bt.709", bt470bg: "bt.601-625", smpte170m: "bt.601-525", bt2020: "bt.2020", smpte432: "display-p3" };
const WCT: Record<string, Transfer> = { bt709: "bt.1886", smpte170m: "bt.1886", "iec61966-2-1": "srgb", linear: "linear", pq: "pq", hlg: "hlg" };
const WCM: Record<string, FrameColor["system"]> = { bt709: "bt.709", bt470bg: "bt.601", smpte170m: "bt.601", "bt2020-ncl": "bt.2020-ncl" };

/** The colors of a frame: what the bitstream itself says (stream, where that is known), else the container, else WebCodecs (cs), else mpv's guess. */
function containerColor(cs: VideoColorSpaceInit | null | undefined, width: number, height: number, stream: VideoColorSpaceInit | null = null): { color: ColorSpace; system: FrameColor["system"]; full: boolean } {
  const i = init.info, c = { ...i.colorSpace };
  for (const k of ["primaries", "transfer", "matrix", "fullRange"] as const) {
    if (stream && stream[k] !== undefined && stream[k] !== null) (c as any)[k] = stream[k];
    else if (c[k] === undefined || c[k] === null) (c as any)[k] = cs?.[k];
  }
  const system = WCM[c.matrix ?? ""] ?? guessSystem(width, height);
  const color = colorSpace(WCP[c.primaries ?? ""] ?? guessPrimaries(system, width, height), WCT[c.transfer ?? ""] ?? (c.fullRange ? "srgb" : "bt.1886"));
  return { color, system, full: !!c.fullRange };
}
function addStaticHdr(c: ColorSpace, m: { prim: number[]; min: number; max: number } | undefined, cll: [number, number] | undefined) {
  if (c.transfer !== "pq" && c.transfer !== "hlg") return;
  if (m && m.max >= 5 && m.min < m.max) { c.maxLuma = m.max; c.minLuma = m.min; }
  if (m && m.prim.some(v => v > 0)) c.hdrPrim = m.prim as Vec8;
  if (cll) { c.maxCll = cll[0]; c.maxFall = cll[1]; }
  // Like mpv, assume the nominal range of the transfer function where nothing is tagged
  if (!c.maxLuma) c.maxLuma = c.maxCll || (c.transfer === "pq" ? 10000 : 1000);
  if (!c.minLuma) c.minLuma = 1e-6;
}

/** Colors of a Dolby Vision frame: the RPU's matrices and curves give BT.2020 PQ. */
function doviColor(out: FrameColor, dovi: Float32Array): FrameColor {
  out.dovi = dovi;
  out.system = "dolbyvision";
  const color = out.color;
  // As mpv: the RPU gives the space and the range; the mastering display's primaries and HDR10+ stay. Without the primaries (P3
  // on UHD discs) tone and gamut mapping worked in BT.2020, and saturated colors came out in another hue: 300 cd/m2 red 20 delta E ITP off.
  const { hdrPrim, sceneMax, sceneAvg, maxPqY, avgPqY } = color;
  Object.assign(color, colorSpace("bt.2020", "pq", { hdrPrim, sceneMax, sceneAvg, maxPqY, avgPqY }));
  color.minLuma = fromPq(dovi[21]); color.maxLuma = fromPq(dovi[22]);
  if (dovi[23]) { color.maxPqY = dovi[24]; color.avgPqY = dovi[25]; }
  return out;
}

// --- FFmpeg in WebAssembly ---
let onRelease: (slot?: number) => void = () => {};
/** The WASM decoder's heap (diagnosis): in use, frame buffers. mallinfo walks the heap (0.1 ms at 4K), so only when stats are asked for. */
let memInfo: (() => { wasmUsedMB: number; frameBuffers: number; frameMB: number }) | null = null;
/** The decoder's thread workers. They must be ended before this worker, or Chrome keeps them and the decoder's memory. */
const threadWorkers: Worker[] = [];
const NativeWorker = self.Worker;
self.Worker = class extends NativeWorker { constructor(...a: ConstructorParameters<typeof Worker>) { super(...a); threadWorkers.push(this); } };
async function wasmBackend(threads: number): Promise<BackendImpl> {
  const hevc = init.info.wasm !== "h264", url = new URL(`/wasm/${hevc ? "hevc" : "h264"}.mjs`, self.location.origin).href;
  // Frame threads. Each holds a picture and its own tables (4K 10-bit: about 35 MB). Up to 36.5 frames a second (1x of 24 to
  // 30 fps) 6 of them, else all: round 24 on the i5-12500 (other AI's runs), 6 against 12 threads seeked as fast paused and
  // 3-11% slower playing; with the yields every 4 ms (see start) within 1%. Test VM, 6 of 8: 0-5% at the median, ~10% at the
  // 90th percentile. The decoder is opened anew (ms) at a seek or speed change when the count changes; its thread workers
  // start with what the first opening needs and are added when more are needed (hevc-post.js). Tests: lowThreads (0: all).
  const low = init.testLowThreads ?? 6, fpsAt = (rate: number) => (init.info.fps || 24) * rate;
  const codecThreads = (rate: number) => low > 0 && fpsAt(rate) <= 36.5 ? Math.min(threads, low) : threads;
  // Frames handed over and not yet given back (waiting for an upload). Each holds its picture in the WASM heap; the heap
  // holds about threads + slots + 3 pictures. Pictures over 16 MB (4K 10-bit: 24 MB) get 4 slots instead of 8 (96 MB less;
  // on the test VM as many frames shown at 1.5x, 2x and 3x), and 3 up to 36.5 frames a second (round 24, other AI's runs:
  // 4K HDR10 at 1x on 120 Hz, 0 drops). Smaller pictures keep 8. Tests: slots.
  const pic = init.info.width * init.info.height * 1.5 * (init.info.depth > 8 ? 2 : 1);
  const slotsFor = (rate: number) => init.testSlots ?? (pic > 16e6 ? (fpsAt(rate) <= 36.5 ? 3 : 4) : 8);
  const M = await (await import(/* @vite-ignore */ url)).default({ threads: codecThreads(clock.f[F.Rate] || 1) });
  let slots = slotsFor(clock.f[F.Rate] || 1);
  const free: number[] = [], out = new Set<number>(); // out: handed over, not given back yet
  for (let k = 0; k < slots; k++) free.push(k);
  const setSlots = (n: number) => {
    for (let k = slots; k < n; k++) if (!out.has(k)) free.push(k);
    for (let i = free.length - 1; i >= 0; i--) if (free[i] >= n) free.splice(i, 1);
    slots = n;
  };
  onRelease = s => { if (s === undefined) return; M._hevc_release(s); out.delete(s); if (s < slots) free.push(s); };
  // Decoder threads can grow the memory at any time, so views are always made fresh.
  const mem = () => M.wasmMemory.buffer as SharedArrayBuffer;
  memInfo = () => { const m = new Float64Array(mem(), M._hevc_mem(), 4); return { wasmUsedMB: m[0] / 1048576, frameBuffers: m[2], frameMB: m[3] / 1048576 }; };
  const put = (b: Uint8Array) => { const q = M._malloc(b.length); new Uint8Array(mem(), q, b.length).set(b); return q; };
  let opened = 0, fallbackDur = 1 / (init.info.fps || 24); // opened: the decoder's thread count (0: not open)

  const color = (s: number, h: Float64Array): FrameColor => {
    const c = containerColor(null, h[0], h[1]), prim = AVP[h[6]], trc = AVT[h[7]], sys = AVM[h[8]];
    const color = { ...c.color, primaries: prim ?? c.color.primaries, transfer: trc ?? c.color.transfer };
    const out: FrameColor = { color, system: sys ?? c.system, full: h[5] ? h[5] === 2 : c.full, depth: h[2], chromaX: 0, chromaY: 0 };
    // chroma location: 1 left 2 center 3 top-left 4 top 5 bottom-left 6 bottom
    const loc = h[9] || 1;
    if (loc === 1 || loc === 3 || loc === 5) out.chromaX = -0.5;
    if (loc === 3 || loc === 4) out.chromaY = -0.5;
    if (loc === 5 || loc === 6) out.chromaY = 0.5;
    const dv = h[17] ? M._hevc_dovi(s) : 0;
    if (dv && color.transfer !== "hlg") color.transfer = "pq"; // an untagged base layer's metadata counts too
    addStaticHdr(color, h[29] ? { prim: h[20] ? Array.from(h.subarray(21, 29)) : [], min: h[30], max: h[31] } : init.info.side.mastering, h[32] || h[33] ? [h[32], h[33]] : init.info.side.cll);
    if (h[40] && color.transfer === "pq") {
      const n = Math.min(h[46], 15), dist = Array.from({ length: n }, (_, i) => [h[47 + 2 * i], h[48 + 2 * i]] as [number, number]);
      applyHdr10Plus(color, { version: h[45], maxscl: [h[41] / 10000, h[42] / 10000, h[43] / 10000], avg: h[44] / 10000, dist });
    }
    return dv ? doviColor(out, new Float32Array(mem(), dv, 544).slice()) : out;
  };
  const slotFree = async () => {
    while (!free.length && !resetTo && !closed) await sleepUntilWake();
    return free.length > 0;
  };
  /** Takes out every frame the decoder has ready. */
  const receive = async () => {
    for (;;) {
      if (!(await slotFree())) return -1;
      const s = free.pop()!, t = performance.now(), r = M._hevc_recv(s);
      stats.busyMs += performance.now() - t;
      if (r < 0) { free.push(s); return r; }
      out.add(s);
      const h = new Float64Array(mem(), M._hevc_info(s), 96).slice();
      if (h[3] !== 1 || h[4] !== 1) { onRelease(s); throw new Error("Only 4:2:0 video is supported on this path"); }
      const pts = h[16] / 1e6, ep = epoch;
      onFrame({
        pts, dur: fallbackDur,
        send: preview => frames.postMessage({
          type: "frame", epoch: ep, pts, dur: fallbackDur, preview, width: h[0], height: h[1], color: color(s, h), memory: mem(), slot: s,
          planes: [0, 1, 2].map(k => ({ ptr: h[10 + k], stride: h[13 + k], height: k ? (h[1] + 1) >> 1 : h[1] })),
        } satisfies FrameMsg),
        drop: () => onRelease(s),
      }, epoch);
    }
  };
  const AGAIN = -6, EOF = -541478725; // AVERROR(EAGAIN) and AVERROR_EOF in Emscripten
  let lengthSize = 4, plan: HevcPlan<PacketMsg & { type: "packet" }> | null = null; // plan: HEVC, which packets are worth sending
  /** how: see hevc_send. */
  const send = async (b: Uint8Array, pts: number, how: number) => {
    const q = put(b);
    for (;;) {
      const t = performance.now(), r = M._hevc_send(q, b.length, Math.round(pts * 1e6), how);
      stats.busyMs += performance.now() - t;
      if (r !== AGAIN) break; // damaged packets are skipped, the decoder resynchronizes
      await receive();
      if (resetTo || closed) break;
    }
    M._free(q);
    await receive();
  };
  const sendPlanned = async (list: ReturnType<NonNullable<typeof plan>["take"]>, pts: number) => {
    for (const { p, partial } of list) {
      if (resetTo || closed) return;
      if (p instanceof Uint8Array) await send(p, pts, 0); else await send(new Uint8Array(p.data), p.pts, partial ? 2 : 0);
    }
  };
  return {
    async reset(config, rate) {
      plan?.reset();
      const n = codecThreads(rate), t = performance.now();
      setSlots(slotsFor(rate));
      if (opened === n) { M._hevc_flush(); return; }
      if (opened) {
        // The threads exit with the decoder, but go back to the pool only once this worker has taken their messages: opening
        // at once found none free and started new ones (other AI: 18 workers after 6 -> 12 threads).
        M._hevc_close_codec(n < opened ? 1 : 0);
        opened = 0;
        await M.waitIdle();
        if (closed || resetTo) return;
      }
      await M.ensureThreads(n);
      if (closed || resetTo) return;
      const d = config.description, ex = d ? (ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d as ArrayBuffer)) : new Uint8Array(0);
      if (!hevc) lengthSize = ex.length > 4 ? (ex[4] & 3) + 1 : 4;
      else plan = new HevcPlan(ex);
      const q = put(ex), r = M._hevc_open(q, ex.length, n);
      M._free(q);
      if (r < 0) throw new Error("The decoder failed to open: " + r);
      opened = n;
      stats.codecThreads = n; stats.openMs = performance.now() - t; stats.threadWorkers = M.threadPoolCount();
    },
    async decode(p, skip) {
      if (!opened) return;
      if (p.dur > 0) fallbackDur = p.dur;
      // Pictures nobody needs are not even sent: each would take a turn of the frame threads with nothing to do (H.264: exact
      // seeks took 1.5 to 2.2 times as long). HEVC on the way to a target: only what the target needs (hevc-plan.ts).
      if (plan) await sendPlanned(plan.take(p, !skip ? "all" : reached ? "shown" : "way"), p.pts);
      else {
        const b = new Uint8Array(p.data);
        if (skip && nonReferencePacket(b, lengthSize, "avc")) return;
        await send(b, p.pts, 0);
      }
      stats.wasmMB = mem().byteLength / 1048576;
    },
    async drain() {
      if (!opened) return;
      if (plan) await sendPlanned(plan.finish(), 0);
      M._hevc_send(0, 0, 0, 0);
      // One thread's error is no end: the others still hold pictures (a damaged packet among the last cost them all)
      for (let bad = 0; !resetTo && !closed;) { const r = await receive(); if (r !== -1 && (r === EOF || r === AGAIN || ++bad > 64)) break; }
      if (!resetTo && !closed) M._hevc_flush();
    },
    close() { try { M._hevc_close(); } catch { /* going away */ } for (const w of threadWorkers) w.terminate(); },
  };
}

// --- WebCodecs ---
/**
 * Hardware pictures the player may hold. The player gives one back once it has copied it, and copies one per frame change;
 * with 5 the decoder got one packet per frame change and, with a B-frame pyramid holding pictures back, delivered in bursts
 * (4K Dolby Vision on the test VM, 30 s each: about 390 ticks with no new picture for 40 ms or more at 5, about 30 at 8,
 * 10 and 14; copies waited longer too, the slowest 1 in 100 about 44 ms at 5 and 15 to 23 ms at 8 to 14).
 */
const HW_HOLD = 10;
/** Per-packet values waiting for their picture: a packet that never comes out (a decode error) must not stay forever. */
function remember<V>(m: Map<number, V>, k: number, v: V) {
  m.set(k, v);
  if (m.size > 64) m.delete(m.keys().next().value!);
}
function webCodecsBackend(kind: "software" | "hardware"): BackendImpl {
  let dec: VideoDecoder | null = null, outstanding = 0, pendingCopies = 0, chain = Promise.resolve();
  // Pictures out of the decoder that the player holds (copied ones go back once the GPU is done with them), and while
  // seeking up to SEEK_OUT: dropped ones go back at once, so this only limits previews in flight.
  const MAX_OUT = kind === "hardware" ? init.testHold ?? HW_HOLD : 6, SEEK_OUT = 17, MAX_QUEUE = 6;
  let pool: { sab: SharedArrayBuffer; busy: boolean }[] = [];
  const durations = new Map<number, number>();
  onRelease = slot => { if (slot !== undefined && pool[slot]) pool[slot].busy = false; outstanding = Math.max(0, outstanding - 1); };
  let failed: unknown = null, generation = 0, broke = false, reopens: number[] = [], why: unknown = null, keyless = NaN; // broke: the decoder itself gave up (failed says why)
  // Dolby Vision profile 5 on the hardware decoder: the stream is told it is YCgCo, so Chrome's conversion to RGB loses
  // (almost) nothing and the shader can undo it. The RPU of each packet is parsed here and travels with its frame.
  const dv5 = kind === "hardware" && init.info.hdr === "dolby-vision-5", rpu = new RpuParser(), rpus = new Map<number, Float32Array>();
  // Dolby Vision 8 (an HDR10 or HLG base layer): Chrome converts the base layer like any HEVC; its RPU travels with the frame too.
  const dvRpu = kind === "hardware" && (dv5 || init.info.hdr === "dolby-vision");
  // HDR10+: the SEI of each packet travels with its frame (FFmpeg reads it on the software path).
  const h10p = kind === "hardware" && init.info.side.hdr10plus, h10s = new Map<number, Hdr10Plus>();
  let lengthSize = 4, lastRpu: Float32Array | null = null, lastH10: Hdr10Plus | null = null;
  // Pictures nothing refers to are left out on the way to a seek target, as on the software path (nal.ts nonReferencePacket)
  let skipCodec: "hevc" | "avc" | null = null, topLayer = -1;
  // Everything else on the hardware decoder: Chrome converts with the stream's own matrix and range, and the shader recovers
  // the planes from that RGB with Chrome's measured constants (planesMode 1). HLG in HEVC is first rewritten to full range
  // (planesMode 2): limited range would clip the codes above white that HLG uses. Tests may set 0: Chrome's RGB as it is.
  let planesMode = 0, vui = YCGCO_FULL;
  let rewrite = false; // the SPS of every packet is rewritten to vui
  // hev1 may have no SPS in its description, only in the key frames (and a container that says nothing): then the first key
  // frame decides, before it is decoded. spsTransfer: what it said, kept for later resets.
  let findSps = false, spsTransfer: number | null = null;
  let streamColor: VideoColorSpaceInit | null = null; // what the rewritten SPS said: the frames' real colors
  const seen: Seen = (v, place) => { streamColor = v ? colorSpaceOf(v) : null; if (streamColor && hlgSei) (streamColor as Record<string, unknown>).transfer = "hlg"; placed(v, place); };
  const hlgSei = init.info.side.preferredTransfer === 18; // HLG, whatever the parameter sets say
  /** Where chroma samples sit, in luma pixels from the middle of their four: left if the stream does not say (as mpv), top left on UHD discs. */
  let chromaAt = { chromaX: -0.5, chromaY: 0 };
  const placed: Seen = (_, place) => { if (place !== null && place <= 5) chromaAt = { chromaX: [0, 2, 4].includes(place) ? -0.5 : 0, chromaY: place === 2 || place === 3 ? -0.5 : place >= 4 ? 0.5 : 0 }; };

  const frameColor = (f: VideoFrame, depth: number, real: VideoColorSpaceInit | null = null): FrameColor => {
    const c = containerColor(real ? null : f.colorSpace.toJSON(), f.visibleRect!.width, f.visibleRect!.height, real); // real: the description before a rewrite
    addStaticHdr(c.color, init.info.side.mastering, init.info.side.cll);
    return { ...c, depth, ...chromaAt };
  };
  const toPlanes = async (f: VideoFrame, ep: number, dur: number) => {
    const fmt = f.format ?? "", m = /^(I420|NV12)(P10|P12)?$/.exec(fmt);
    if (!m) throw new Error("The software decoder returned an unsupported format: " + fmt);
    // planes back to back, rows a multiple of 256 bytes: the render worker uploads them as one block (see uploadPlanes there)
    const v = f.visibleRect!, bytes = m[2] ? 2 : 1, cw = (v.width + 1) >> 1, ch = (v.height + 1) >> 1;
    let size = 0;
    const want = (m[1] === "NV12" ? [[v.width, v.height], [2 * cw, ch]] : [[v.width, v.height], [cw, ch], [cw, ch]]).map(([w, h]) => {
      const l = { offset: size, stride: Math.ceil((w * bytes) / 256) * 256 };
      size += l.stride * h;
      return l;
    });
    let k = pool.findIndex(p => !p.busy && p.sab.byteLength >= size);
    if (k < 0) { pool.push({ sab: new SharedArrayBuffer(writeSpan(size)), busy: false }); k = pool.length - 1; } // room to write past a small frame
    const slot = pool[k];
    slot.busy = true;
    const layout = await f.copyTo(new Uint8Array(slot.sab), { layout: want }), r = f.visibleRect!, depth = m[2] === "P10" ? 10 : m[2] === "P12" ? 12 : 8, color = frameColor(f, depth);
    const pts = f.timestamp / 1e6;
    f.close();
    onFrame({
      pts, dur,
      send: preview => frames.postMessage({
        type: "frame", epoch: ep, pts, dur, preview, width: r.width, height: r.height, color, memory: slot.sab, slot: k, interleaved: m[1] === "NV12",
        planes: layout.map((l, n) => ({ ptr: l.offset, stride: l.stride, height: n ? (r.height + 1) >> 1 : r.height })),
      } satisfies FrameMsg),
      drop: () => onRelease(k),
    }, ep);
  };
  const output = (f: VideoFrame, ep: number, gen: number) => {
    if (gen !== generation || ep !== epoch || closed) { f.close(); return; }
    const dur = f.duration ? f.duration / 1e6 : durations.get(f.timestamp) ?? 1 / (init.info.fps || 24);
    durations.delete(f.timestamp);
    outstanding++;
    if (kind === "software") {
      pendingCopies++;
      chain = chain.then(() => toPlanes(f, ep, dur)).catch(e => { failed = e; }).finally(() => { pendingCopies--; wake?.(); });
      return;
    }
    const pts = f.timestamp / 1e6, r = f.visibleRect!;
    // Pixels that are not square: the GPU reads a frame at its display size, but the slots hold it as stored (the renderer applies the aspect)
    if (f.displayWidth !== r.width || f.displayHeight !== r.height) { const g = new VideoFrame(f, { displayWidth: r.width, displayHeight: r.height }); f.close(); f = g; }
    let color: FrameColor = { ...frameColor(f, 8), system: "rgb" };
    // The planes come back out of a matrix WebCodecs names, or YCgCo (Dolby Vision 5, by our own hand). Another one (SMPTE 240M, FCC) it calls null: Chrome's RGB then
    const planes = planesMode && (dv5 || (f.colorSpace.matrix ?? "") in WCM);
    if (planes) color = { ...frameColor(f, 10, rewrite ? streamColor : null), rgbFrom: { matrix: f.colorSpace.matrix ?? null, full: !!f.colorSpace.fullRange, depth: init.info.depth }, recovery: init.testRecovery };
    if (h10p) { // before the RPU, whose level 1 counts where there are both, as in mpv
      const h = h10s.get(f.timestamp) ?? lastH10;
      h10s.delete(f.timestamp);
      if (h) { lastH10 = h; if (color.color.transfer === "pq") applyHdr10Plus(color.color, h); }
    }
    if (dvRpu) {
      const d = rpus.get(f.timestamp) ?? lastRpu; // a frame without an RPU keeps the previous one, as in FFmpeg
      rpus.delete(f.timestamp);
      if (d) {
        lastRpu = d;
        if (dv5) color = doviColor({ ...color, color: { ...color.color }, full: true, depth: 10, rgbFrom: { matrix: f.colorSpace.matrix ?? null, full: !!f.colorSpace.fullRange, depth: 10 }, recovery: init.testRecovery }, d);
        // Profile 8: an RPU that only describes the HDR10 base gives its level 1 and range to the tone mapping (as mpv takes
        // them); one that reshapes (8.4's HLG to PQ, or real curves) is applied to the planes recovered from Chrome's RGB.
        // Tests: dv8 0 ignores the RPU, 1 always level 1 only, 2 always the whole RPU.
        else if (init.testDv8 !== 0) {
          if (planes && (init.testDv8 === 2 || (init.testDv8 === undefined && !doviIsHdr10(d)))) color = doviColor({ ...color, color: { ...color.color } }, d);
          else { const c = color.color; c.minLuma = fromPq(d[21]); c.maxLuma = fromPq(d[22]); if (d[23]) { c.maxPqY = d[24]; c.avgPqY = d[25]; } }
        }
      }
    }
    onFrame({
      pts, dur,
      send: preview => frames.postMessage({ type: "frame", epoch: ep, pts, dur, preview, width: r.width, height: r.height, color, frame: f } satisfies FrameMsg, [f]),
      drop: () => { f.close(); onRelease(); },
    }, ep);
    wake?.();
  };
  const check = () => { if (failed) throw failed; };
  const config = (c: VideoDecoderConfig): VideoDecoderConfig => {
    const out: VideoDecoderConfig = { ...c, hardwareAcceleration: kind === "hardware" ? "prefer-hardware" : "prefer-software", optimizeForLatency: false };
    rewrite = false;
    const hevc = /^(hvc1|hev1)/.test(c.codec), d = c.description;
    const b = d ? (ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d as ArrayBuffer)) : null;
    planesMode = kind === "hardware" && !dv5 ? (init.testHwPlanes ?? 1) : 0;
    findSps = false;
    vui = dv5 ? YCGCO_FULL : SAME_FULL;
    if (planesMode === 1 && init.testHwPlanes === undefined && hevc && b) {
      // PQ only from an SPS that says so: the rewrite keeps the SPS's matrix and range, which must be there
      let transfer = init.info.hdr === "hlg" ? 18 : 0, inDescription = false;
      rewriteHvcc(b, SAME_FULL, v => { inDescription = true; if (v && !hlgSei) transfer = v.transfer; }); // only to read the SPS
      if (!inDescription && !transfer) { if (spsTransfer === null) findSps = true; else transfer = spsTransfer; }
      byTransfer(transfer);
    }
    chromaAt = { chromaX: -0.5, chromaY: 0 };
    if (hevc && b) rewriteHvcc(b, SAME_FULL, placed); // only to read it
    if (/^av01\./.test(c.codec) && c.codec.split(".")[5]?.[2] === "2") chromaAt = { chromaX: -0.5, chromaY: -0.5 }; // AV1's chroma_sample_position 2, at the top left
    if (hevc && b) lengthSize = b.length > 21 ? (b[21] & 3) + 1 : 4;
    const avc = /^avc[13]/.test(c.codec) && !!b && b.length > 4;
    if (avc) lengthSize = (b![4] & 3) + 1;
    skipCodec = hevc && b && b.length > 21 ? "hevc" : avc ? "avc" : null;
    topLayer = skipCodec === "hevc" ? ((b![21] >> 3) & 7) - 1 : 0; // numTemporalLayers 0: unknown (-1: nothing left out)
    if ((dv5 || ((planesMode === 2 || vui === SAME_RANGE) && hevc)) && b) {
      if (!init.testNoYcgco) {
        rewrite = true;
        out.description = rewriteHvcc(b, vui, seen);
        delete out.colorSpace; // the stream's own (rewritten) description must decide
      }
    }
    return out;
  };
  /** HLG: full range (planesMode 2). PQ: BT.709 primaries and transfer in place of PQ's, the stream's matrix and range. Chrome
   * then converts nothing but the matrix and the frames go straight to WebGPU (as SDR, HLG and Dolby Vision 5 do) instead of
   * through WebGL, which WebGPU's conversion of PQ to sRGB needed: the same pictures (4K captures of three PQ films, bit for
   * bit), without WebGL's 4K canvas and texture and the hand-over between the two APIs. The real colors: streamColor. */
  const byTransfer = (transfer: number) => {
    if (transfer === 18) planesMode = 2;
    else if (transfer === 16 && !init.testPqWebgl) vui = SAME_RANGE;
  };
  let conf: VideoDecoderConfig, needKey = true;
  const open = () => {
    try { dec?.close(); } catch { /* already closed */ }
    const ep = epoch, gen = ++generation;
    dec = new VideoDecoder({ output: f => output(f, ep, gen), error: e => { if (gen === generation) { failed = e; broke = true; wake?.(); } } });
    dec.configure(conf);
    dec.ondequeue = () => wake?.();
    outstanding = 0; needKey = true;
    durations.clear();
    rpu.reset(); rpus.clear(); lastRpu = null; h10s.clear(); lastH10 = null;
  };
  /**
   * After data it could not decode a decoder is closed for good. A new one goes on at the next key frame, as FFmpeg does; at
   * most 5 times in a minute of video, and 30 s without a key frame: then it is an error, and another path is offered.
   */
  const reopen = (pts: number) => {
    if (!broke || ["NotSupportedError", "QuotaExceededError"].includes((failed as DOMException)?.name)) return; // no decoder for this, or taken back by the browser: no key frame cures it
    reopens = reopens.filter(t => Math.abs(pts - t) < 60);
    if (reopens.push(pts) > 5) return;
    why = failed; keyless = pts; failed = null; broke = false;
    open();
  };
  return {
    async reset(c) {
      conf = config(c);
      failed = null; broke = false; keyless = NaN;
      await chain;
      pool = pool.filter(p => p.sab.byteLength > 0);
      open();
    },
    async decode(p, skip) {
      while (!resetTo && !closed && !failed && (dec!.decodeQueueSize >= MAX_QUEUE || outstanding >= (reached ? MAX_OUT : Math.max(MAX_OUT, SEEK_OUT)))) await sleepUntilWake();
      if (resetTo || closed) return;
      reopen(p.pts);
      check();
      if (needKey && !p.key) { if (p.pts - keyless > 30) throw why; return; }
      needKey = false; keyless = NaN;
      const ts = Math.round(p.pts * 1e6);
      remember(durations, ts, p.dur);
      let data: ArrayBuffer | Uint8Array = p.data;
      if (dvRpu) {
        const b = new Uint8Array(p.data), nal = findRpu(b, lengthSize);
        if (nal && rpu.parse(nal)) { const v = rpu.values(); if (v) remember(rpus, ts, v); }
      }
      if (h10p) { const h = findHdr10Plus(new Uint8Array(p.data), lengthSize); if (h) remember(h10s, ts, h); }
      if (findSps && p.key) {
        let t: number | null = null;
        rewritePacket(new Uint8Array(p.data), lengthSize, SAME_FULL, (v, place) => { t = v?.transfer ?? 2; placed(v, place); }); // only to read the SPS
        if (t !== null) {
          findSps = false; spsTransfer = t; byTransfer(t);
          rewrite = (planesMode === 2 || vui === SAME_RANGE) && !init.testNoYcgco;
          // the rewritten stream must decide, not the container (nothing decoded yet: configuring again costs nothing)
          if (rewrite && conf.colorSpace) { conf = { ...conf }; delete conf.colorSpace; dec!.configure(conf); }
        }
      }
      // after the metadata above: a later RPU may refer to this one
      if (skip && !reached && skipCodec && nonReferencePacket(new Uint8Array(p.data), lengthSize, skipCodec, topLayer)) return;
      if (rewrite) data = rewritePacket(new Uint8Array(p.data), lengthSize, vui, seen);
      dec!.decode(new EncodedVideoChunk({ type: p.key ? "key" : "delta", timestamp: ts, duration: Math.round(p.dur * 1e6) || undefined, data }));
    },
    async drain() {
      const gen = generation;
      const flushed = dec!.flush().catch(e => { if (gen === generation && !resetTo) failed = e; });
      let done = false;
      void flushed.then(() => { done = true; wake?.(); });
      while (!resetTo && !closed && !(done && !pendingCopies)) await sleepUntilWake();
      if (!resetTo && !closed && !broke) check(); // damaged at the very end: that was all
    },
    close() { try { dec?.close(); } catch { /* already closed */ } candidate?.drop(); },
  };
}
