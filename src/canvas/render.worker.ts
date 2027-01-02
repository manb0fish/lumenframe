// Uploads frames, measures them, and presents each at the right display refresh, following the shared audio clock.
import { OpenFrames } from "./open-frames.ts";
import { absNow, ClockView, F, I, setClockOffset, toAbs } from "../core/shared.ts";
import { Renderer, requestAdapter, type PlaneData, type Slot, workAhead, wrapLut } from "../color/renderer.ts";
import { type ColorMap, colorSpace, type ColorSpace, HDR_OUTPUTS, type HdrOut, hdrTarget, isScreen, outName, type PrimName, type Vec8 } from "../color/params.ts";
import type { FrameMsg } from "./decode.worker.ts";
import { autoBlend, blendShare, CadenceLock, DisplaySync, FrameGrid, isDue } from "./cadence.ts";
import { type ColorHint, type Pacing, type RenderIn, type RenderInit, type RenderOut, SNAP_WHITE, type SubsMsg, writeSpan } from "./render-protocol.ts";
import { SubOverlay, type SubDrawn } from "./sub-overlay.ts";
import { placeStored, shapeOf, subsView, talkRect, type Turn, turnOf, type View, WHOLE } from "../core/view.ts";
import { FrameQueue } from "./frame-queue.ts";
import { TextureQueue } from "./texture-queue.ts";
import { GpuTiming, SPAN } from "./gpu-timing.ts";
import { RenderRecord } from "./render-stats.ts";
import { VideoFrameCopy } from "./video-frame-copy.ts";

type Frame = Extract<FrameMsg, { type: "frame" }>;
const MAX_SLOTS = 6, post = (m: RenderOut, t: Transferable[] = []) => (postMessage as any)(m, t);
const fail = (e: unknown) => post({ type: "error", message: String((e as Error)?.message ?? e) });

/**
 * Default pacing (load tests 5 to 12 on 60 to 165 Hz): mpv's display-resample with frame blending only where no whole cadence
 * exists, three frames rendered ahead (frame-queue.ts), and hardware pictures copied mid-frame, where a stall in Chrome's copy
 * (10 to 50 ms at 4K) passes while the same picture stays on screen (load tests 8 to 12; see copyWindow). Tests turn each off
 * with blend: false, queue: 0, copyAt: 0, swAt: 0. Software frames are uploaded mid-frame too (uploadWindow). A refresh with no new
 * frame puts nothing on screen. From round 47 to 67 it put the same frame there again, as 10 of 19 runs at 60 Hz fell to 3-1-1
 * otherwise: that came from the test's page, whose glass lay over the picture. With the player's own page and quiet controls
 * (controls-clock.ts) no run at 60 Hz did (rounds 66 to 68), at 120 Hz there was no difference beyond chance, and it cost up to
 * a quarter of all the CPU Chrome uses.
 */
const PACING: Pacing = { blend: "auto", queue: 3, copyAt: 2, copyShort: 1, copyMin: 4.5, upload: 6, uploadOneAbove: 65, importFrames: true, swAt: 1, swMin: 3.5, swUntil: 2 };

let fq: FrameQueue | TextureQueue | null = null;
/**
 * fq where the canvas is WebGPU's own: on an HDR display (linear), and for the hardware path (round 75: handed over as bitmaps while the view moved, 4K at
 * 120 Hz, pictures came up to 210 ms late now and then; as textures never). Test switch output: "texture" or "bitmap" for everything in SDR.
 */
let tq: TextureQueue | null = null;
/** Drawing for an HDR display (HdrScreen): the canvas is in linear light, and holds more than the page's white. */
let linear = false;
let canvas: OffscreenCanvas, ctx: GPUCanvasContext, renderer: Renderer, clock: ClockView, frames: MessagePort, emulate = false;
let FORMAT: GPUTextureFormat = "bgra8unorm", dither = 1 / 255;
let epoch = -1, eos = false, first = false, readySent = false, endedSent = false, starving = false, starvingSince = 0;
let pending: Frame[] = [], ready: Slot[] = [], free: Slot[] = [], current: Slot | null = null, slotCount = 0, uploading = false;
const openFrames = new OpenFrames();
let prepared = new Set<string>(), closed = false, warm = false, visible = true;
let pixelAspect = 1, fileTurn: Turn = 0, W = 0, H = 0, vsync = 16.7, lastTick = 0, pacing: Pacing = {};
/** Cadence lock, on unless the test switch turns it off (lock: false); see cadence.ts. */
const lock = new CadenceLock();
/** Frame times on a steady grid (container rounding removed), what a running clock chooses frames by; see cadence.ts. */
const grid = new FrameGrid(), sched = new WeakMap<Slot, number>();
/** Refresh times on a steady grid too: frames are chosen for the fitted vsync time. */
const dgrid = new FrameGrid(1);
/** Display sync, on once the refresh grid has held for a second; see cadence.ts. */
let dsync = new DisplaySync();
let dsyncVs = 0, dsyncLost = 0;
/** When the last decoded frame arrived and the frame on screen last changed (worker ms). */
let lastArrival = 0, lastChange = 0;
/** Per slot: how many frames it has held (a measurement or bitmap for an older one is stale), and whether the scene state
 * has advanced for its frame (once per presented frame). */
const gens = new WeakMap<Slot, number>(), advanced = new WeakSet<Slot>();
/** The output for HDR video (params.ts HdrOut): part of the key, so a change draws again what is kept or queued. */
let hdrOut: HdrOut = HDR_OUTPUTS.reference;
const outKey = (s: Slot) => `${W}x${H}/${viewNo}:${outName(hdrOut)}:${renderer.deband ? "deband:" : ""}${gens.get(s)}${subs?.key(s.pts) ?? ""}`;
/** Gamut tables made off this thread (gamut.worker.ts) for a change of output: frames go on with the old output meanwhile. */
let gamutWorker: Worker | null = null, gamutId = 0, hdrWant = 0;
const gamutWaits = new Map<number, (f: Float32Array | null) => void>();
let gamutNext: { g: ColorMap["gamut"]; res: (f: Float32Array) => void; rej: (e: Error) => void } | null = null;
function tableOffThread(g: ColorMap["gamut"]): Promise<Float32Array> {
  if (gamutWaits.size) return new Promise((res, rej) => { gamutNext?.rej(new Error("superseded")); gamutNext = { g, res, rej }; }); // quick steps through settings: only the last is made next
  gamutWorker ??= (() => {
    const w = new Worker(new URL("./gamut.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = ({ data }: MessageEvent<{ id: number; table: Float32Array | null }>) => { const r = gamutWaits.get(data.id); gamutWaits.delete(data.id); r?.(data.table); const n = gamutNext; gamutNext = null; if (n) tableOffThread(n.g).then(n.res, n.rej); };
    w.onerror = () => { w.terminate(); gamutWorker = null; for (const r of gamutWaits.values()) r(null); gamutWaits.clear(); gamutNext?.rej(new Error("gamut worker")); gamutNext = null; }; // the next request tries a new one
    return w;
  })();
  const id = ++gamutId;
  return new Promise((res, rej) => { gamutWaits.set(id, f => f ? res(f) : rej(new Error("gamut worker"))); gamutWorker!.postMessage({ id, g }); });
}
/** A new output for HDR video, taken once its gamut table is ready (if the helper fails, the first draw makes it, as before). An
 * HDR display's or not is settled at the start: a canvas keeps its kind of context (media.ts makes another engine). */
function setHdrOutput(v: HdrOut) {
  if (isScreen(v) !== linear) return;
  const want = ++hdrWant, t = hdrTarget(v), c = current?.color.color;
  const take = () => { if (want !== hdrWant || closed) return; hdrOut = v; renderer?.setHdrTarget(t); if (subs && linear) subs.white = v.white; redraw(); };
  if (!renderer || !c || (c.transfer !== "pq" && c.transfer !== "hlg")) { take(); return; }
  renderer.prepareTarget(t, c, tableOffThread).then(take, take);
}
/** Debanding (color/deband.ts) as last asked for; the frame on screen is drawn again once the renderer has taken it. */
let deband = false;
function setDeband() { renderer?.setDeband(deband).then(changed => { if (changed && !closed) redraw(); }, fail); }
/** ASS pictures, drawn with the frames they were rendered for (sub-overlay.ts); messages before the renderer is made wait. */
let subs: SubOverlay | null = null;
const subsEarly: SubsMsg[] = [], subDrawn = new WeakMap<Slot, SubDrawn | null>(), keyDrawn = new WeakMap<Slot, string>();
function onSubs(m: SubsMsg) {
  if (!subs) { subsEarly.push(m); return; }
  subs.message(m);
  // the frame on screen without the picture now there for it (it came late, or the delay changed, or subtitles went off)
  if (current && keyDrawn.get(current) !== outKey(current)) redraw();
}
/** What the page reads: the picture's place, and the subtitle picture drawn with the frame on screen. */
function shownSub(s: Slot) {
  if (W && H) { const r = talkRect(subPlan(s)); clock.f[F.PicW] = r.w; clock.f[F.PicH] = r.h; }
  const d = subDrawn.get(s) ?? null;
  clock.f[F.SubShown] = d ? d.t0 : NaN;
  Atomics.store(clock.i, I.SubDrawn, d?.drawn ? 1 : 0);
}
/** Refresh intervals, for the vsync estimate until a refresh grid is fitted. */
const deltas: number[] = [];
const record = new RenderRecord(), stats = record.counts, longDiag = record.longDiag;
const copier = new VideoFrameCopy();
let timing: GpuTiming | null = null;
/** GPU timing (with profiling) of what runs while playing and visible. */
const gpuSpan = <T>(kind: number, f: () => T): T => timing && first && clockRunning() && visible && warm ? timing.span(kind, f) : f();
/**
 * Frame blending from finished outputs (round 32; test switch outBlend: false blends from the sources, as before). Round 31,
 * 4K HDR10 at 3x on 120 Hz (72 fps, 48 blends a second): every run at 4K dropped frames (2 to 33), at half the size or
 * without blending none, and a blend through draw() runs the whole color map twice (4K: 6.2 ms against 3.2 for a frame).
 * So while blending is on, each frame drawn is kept as a texture of its output (bgra8: 33 MB at 4K, for the frames drawn
 * ahead and the one on screen) and copied into the canvas, and a blended refresh mixes two of them. Freed 2 s after
 * blending stops.
 */
const outs = new Map<Slot, { tex: GPUTexture; key: string }>(), outPool: GPUTexture[] = [];
let keepOuts = false, blendSeen = 0;
function outTexFor(s: Slot) {
  if (tq) return tq.target(s, outKey(s));
  const old = outs.get(s);
  outs.delete(s);
  let tex: GPUTexture | null = null;
  if (old && old.tex.width === W && old.tex.height === H) tex = old.tex; else old?.tex.destroy();
  while (!tex && outPool.length) { const t = outPool.pop()!; if (t.width === W && t.height === H) tex = t; else t.destroy(); }
  tex ??= renderer.device.createTexture({ size: [W, H], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  outs.set(s, { tex, key: outKey(s) });
  return tex;
}
function dropOut(s: Slot) {
  const o = outs.get(s);
  if (!o) return;
  outs.delete(s);
  if (outPool.length < 2) outPool.push(o.tex); else o.tex.destroy();
}
function freeOuts() { for (const o of outs.values()) o.tex.destroy(); outs.clear(); for (const t of outPool) t.destroy(); outPool.length = 0; }
/** s's kept output, if drawn for this size and frame. */
const outOf = (s: Slot) => { if (tq) return tq.of(s, outKey(s)); const o = outs.get(s); return o && o.key === outKey(s) ? o.tex : null; };
/** Draws s into the canvas (the frame queue's while it runs): while blending, through a kept texture of its output. */
function drawFrame(s: Slot, advance: boolean) {
  if (tq) { drawInto(s, outTexFor(s).createView(), { advance, dither }); return; }
  if (keepOuts) {
    const tex = outTexFor(s);
    drawInto(s, tex.createView(), { advance, dither });
    if (renderer.mixOutputs(tex, null, 0, canvasTexture().createView(), FORMAT)) return;
    dropOut(s);
    advance = false;
  }
  drawInto(s, canvasTexture().createView(), { advance, dither });
}
/** renderer.draw at the canvas size. */
function drawInto(s: Slot, view: GPUTextureView, o: { advance: boolean; dither: number; blend?: { s: Slot; w: number } }) {
  renderer.draw(s, view, FORMAT, W, H, fit(s), o);
  if (!subs) return;
  keyDrawn.set(s, outKey(s));
  // a blend of two frames: each one's picture by its share, the same picture once
  const b = o.blend, same = b && subs.key(b.s.pts) === subs.key(s.pts);
  subDrawn.set(s, subs.draw(view, FORMAT, subPlan(s), s.pts, b && !same ? 1 - b.w : 1));
  if (b && !same) subs.draw(view, FORMAT, subPlan(b.s), b.s.pts, b.w);
}
/** In this tick: the frame presented without being shown, as a blend covers it. */
let covered: Slot | null = null;
/**
 * A refresh that shows a, the frame on screen, and b, the next, by b's share w. While outputs are kept, a blend with an
 * output missing (drawn at another size, before a resize, or before blending started) is skipped, a refresh of a alone:
 * the blend through draw() costs more than a frame (round 33). Test switch outBlend: false blends through draw() always.
 */
function blendTo(a: Slot, b: Slot, w: number) {
  if (keepOuts) {
    const ta = outOf(a), tb = ta && outOf(b);
    if (ta && tb && W && H) {
      sizeCanvas();
      fq!.size(W, H);
      const mix = () => renderer.mixOutputs(ta, tb, w, canvasTexture().createView(), FORMAT, dither);
      if (tq) { mix(); stats.outBlends++; return; }
      if (mix()) {
        (fq as FrameQueue).showDrawn();
        stats.outBlends++;
        if (pacing.blendCheck) checkBlend(a, b, w, ta, tb);
        return;
      }
    }
    stats.blendSkips++;
    if (covered === a) drawTo(a, false); // presented, but not on screen yet
    return;
  }
  drawTo(a, false, { s: b, w });
}
/** Test switch blendCheck: now and then, a blend from outputs against the same blend through draw(), in 8-bit code values. */
const bc = { n: 0, max: 0, sum: 0, px: 0, over2: 0, skipped: 0, busy: false };
function checkBlend(a: Slot, b: Slot, w: number, ta: GPUTexture, tb: GPUTexture) {
  if (bc.busy || bc.n + bc.skipped >= 12 || stats.outBlends % 20 !== 1) return;
  const d = renderer.device, U = GPUTextureUsage, mk = () => d.createTexture({ size: [W, H], format: FORMAT, usage: U.RENDER_ATTACHMENT | U.COPY_SRC });
  const ref = mk(), mine = mk(), w0 = W, h0 = H, row = Math.ceil(w0 * 4 / 256) * 256;
  renderer.draw(a, ref.createView(), FORMAT, w0, h0, fit(a), { advance: false, dither, blend: { s: b, w } });
  if (!renderer.lastBlended) { bc.skipped++; ref.destroy(); mine.destroy(); return; }
  renderer.mixOutputs(ta, tb, w, mine.createView(), FORMAT, 1 / 255);
  const bufs = [0, 1].map(() => d.createBuffer({ size: row * h0, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })), e = d.createCommandEncoder();
  [ref, mine].forEach((t, k) => e.copyTextureToBuffer({ texture: t }, { buffer: bufs[k], bytesPerRow: row }, [w0, h0]));
  d.queue.submit([e.finish()]);
  bc.busy = true;
  Promise.all(bufs.map(x => x.mapAsync(GPUMapMode.READ))).then(() => {
    const x = new Uint8Array(bufs[0].getMappedRange()), y = new Uint8Array(bufs[1].getMappedRange());
    let max = 0, sum = 0, over = 0, n = 0;
    for (let r = 0; r < h0; r++) for (let i = r * row, end = i + w0 * 4; i < end; i++) {
      if ((i & 3) === 3) continue;
      const dd = Math.abs(x[i] - y[i]);
      if (dd > max) max = dd;
      sum += dd; n++;
      if (dd > 2) over++;
    }
    bc.n++; bc.max = Math.max(bc.max, max); bc.sum += sum; bc.px += n; bc.over2 += over;
  }).catch(fail).finally(() => { bufs.forEach(x => x.destroy()); ref.destroy(); mine.destroy(); bc.busy = false; });
}

onmessage = ({ data: m }: MessageEvent<RenderIn>) => {
  if (m.type === "init") init(m).catch(fail);
  else if (m.type === "clock") post({ type: "clock", sent: m.sent, worker: performance.now() });
  else if (m.type === "clock-offset") setClockOffset(m.ms);
  else if (m.type === "resize") sizeWanted = [m.width, m.height];
  else if (m.type === "visible") { visible = m.value; if (visible) redraw(); }
  else if (m.type === "step") step(m.dir);
  else if (m.type === "step-end") { forget(); void pump(); }
  else if (m.type === "stats") sendStats(m.id, m.log);
  else if (m.type === "capture") capture(m).catch(fail);
  else if (m.type === "subs-add" || m.type === "subs-drop" || m.type === "subs-set") onSubs(m);
  else if (m.type === "hdr-output") setHdrOutput(m.value);
  else if (m.type === "view") viewWanted = m.value;
  else if (m.type === "deband") { deband = m.value; setDeband(); }
  else { closed = true; gamutWorker?.terminate(); subs?.clear(); void openFrames.end(frames, renderer?.device).then(() => { renderer?.destroy(); setTimeout(() => close(), 20); }); }
};

/** Asked for as soon as the worker starts: it takes 0.25 s or more, and is all the renderer waits for. */
const adapter = requestAdapter();
/** The colors the first frames will most likely have, from the container: for the gamut table, made while waiting. */
function guessColor(h: ColorHint | undefined): ColorSpace | null {
  if (!h) return null;
  if (h.hdr === "dolby-vision-5") return colorSpace("bt.2020", "pq"); // the RPU's
  const mastering = h.mastering?.some(v => v > 0) ? h.mastering as Vec8 : null;
  if (h.hdr === "sdr" && !mastering) return null;
  const prim: PrimName | null = !h.primaries || h.primaries === "bt2020" ? "bt.2020" : h.primaries === "smpte432" ? "display-p3" : null;
  if (!prim) return null;
  const c = colorSpace(prim, h.transfer === "hlg" ? "hlg" : "pq");
  if (mastering) c.hdrPrim = mastering;
  return c;
}

async function init(m: RenderInit) {
  canvas = m.canvas; W = m.width; H = m.height; emulate = !!m.emulate; pacing = { ...PACING, ...m.testPacing };
  dsync = new DisplaySync({ edge: pacing.blend === "auto" ? "pattern" : !!pacing.blend, mode: "resample", ...(pacing.maxChange ? { maxChange: pacing.maxChange } : {}) });
  if (m.pixelAspect > 0.1 && m.pixelAspect < 10) pixelAspect = m.pixelAspect;
  fileTurn = m.turn ?? 0;
  clock = new ClockView(m.ctrl);
  hdrOut = m.hdrOutput ?? HDR_OUTPUTS.reference; // before the first wait: a change made meanwhile must win
  deband = !!m.deband;
  view = m.view ?? WHOLE;
  frames = m.frames;
  const lut = wrapLut(await (await import(/* @vite-ignore */ new URL("/wasm/lut.mjs", self.location.origin).href)).default());
  let adapted = false;
  void adapter.then(() => { adapted = true; });
  const made = Renderer.create(lut, { adapter, emulate, hdrTarget: hdrTarget(hdrOut), debandSeed: m.testDebandSeed, profile: !!m.testProfile, onError: e => { if (stats.errors.length < 20) stats.errors.push(e); }, onLost: r => post({ type: "lost", message: r }) });
  await Promise.resolve(); // lets a settled adapter go on first: the work below only fills the wait for it
  if (!adapted) workAhead(lut, guessColor(m.hint), hdrTarget(hdrOut)); // guesses are HDR (SDR needs no table)
  renderer = await made;
  renderer.setHdrTarget(hdrTarget(hdrOut)); // a target sent while it was made
  setDeband();
  linear = isScreen(hdrOut);
  if (linear) { FORMAT = "rgba16float"; dither = 0; } // finer than the display's 10 bits: nothing to dither here
  if (linear || (pacing.output ?? m.output) === "texture") {
    ctx = canvas.getContext("webgpu")!;
    fq = tq = new TextureQueue(renderer.device, canvasTexture, FORMAT);
  } else if (pacing.queue) { const q = fq = new FrameQueue(canvas, W, H); ctx = q.canvas.getContext("webgpu")!; }
  else ctx = canvas.getContext("webgpu")!;
  timing = new GpuTiming(renderer.device, !!m.testProfile);
  subs = new SubOverlay(renderer.device);
  if (linear) subs.white = hdrOut.white;
  for (const x of subsEarly.splice(0)) subs.message(x);
  ctx.configure({
    device: renderer.device, format: FORMAT, alphaMode: "opaque", usage: GPUTextureUsage.RENDER_ATTACHMENT | (tq ? GPUTextureUsage.COPY_DST : 0),
    ...(linear ? { colorSpace: "display-p3-linear" as PredefinedColorSpace, toneMapping: { mode: "extended" } } : {}),
  });
  frames.onmessage = ({ data }: MessageEvent<FrameMsg>) => { if (data.type === "frame") openFrames.add(data.frame); onMessage(data); };
  requestAnimationFrame(tick);
  post({ type: "ready", adapter: "" });
}

function release(f: Frame) { openFrames.drop(f.frame); frames.postMessage({ type: "release", slot: f.slot, epoch: f.epoch }); }
function recycle(s: Slot) {
  fq?.drop(s); dropOut(s);
  if (slotCount > MAX_SLOTS + stepSlots()) { renderer.freeSlot(s); slotCount--; } else free.push(s);
}

function onMessage(m: FrameMsg) {
  if (m.type === "reset") {
    for (const f of pending) { f.frame?.close(); release(f); }
    pending = [];
    for (const s of ready) recycle(s);
    ready = [];
    forget();
    upto = m.upto ?? null;
    stepWanted = false;
    copied = [];
    grid.reset();
    timing?.reset();
    epoch = m.epoch; eos = false; first = false; readySent = false; endedSent = false; starving = false; starvingSince = 0;
    renderer.peaks.reset();
  } else if (m.type === "eos") {
    if (m.epoch !== epoch) return;
    eos = true;
    checkReady();
  } else if (m.epoch !== epoch) { m.frame?.close(); release(m); }
  else { lastArrival = performance.now(); pending.push(m); void pump(); }
}

// --- upload ---
function takeSlot(f: Frame): Slot | null {
  software = !f.frame;
  const kind = f.frame ? "rgb" : "planes", bytes = f.frame ? 1 : f.color.depth > 8 ? 2 : 1, inter = !!f.interleaved;
  const k = free.findIndex(s => renderer.matches(s, f.width, f.height, kind, bytes, inter));
  if (k >= 0) return free.splice(k, 1)[0];
  if (slotCount < MAX_SLOTS + stepSlots()) {
    slotCount++;
    post({ type: "size", width: f.width, height: f.height });
    return f.frame ? renderer.rgbSlot(f.width, f.height, f.color) : renderer.planeSlot(f.width, f.height, f.color, inter);
  }
  if (free.length) { renderer.freeSlot(free.pop()!); slotCount--; return takeSlot(f); }
  // frames kept for steps back make room for those to come
  const old = !first && upto !== null && f.pts <= upto + 1e-4 && ready.length > 1 ? ready : first && ready.length < 2 ? before : [];
  if (old.length) { recycle(old.shift()!); return takeSlot(f); }
  return null;
}

/**
 * Hardware frames copied into WebGPU, measured once the copy is done. The copy sometimes waits 30 to 45 ms for Chrome's GPU
 * process (every 5 to 10 frames on the test machine, whatever the source: WebGL canvas or VideoFrame); measuring right behind
 * it would hold the queue longer still, past the next present. done: the queue has finished the copy.
 */
let copied: { s: Slot; ep: number; gen: number; t1: number; done: boolean }[] = [];
/** Room for a measurement before the next frame change, or nothing to wait for. At most 80 % of a frame is asked for: at
 * 50 or 60 fps a frame never has 10 ms plus a refresh left, and measurements would wait until the queue ran nearly dry. */
function offVsync() {
  if (!first || !clockRunning() || ready.filter(s => s.measured).length < 2) return true;
  // media time to wall time: at 3x a frame lasts a third (round 25, found by the other AI; 120 Hz only, 41 Hz never got here)
  const rate = clock.f[F.Rate] || 1, frame = (grid.interval || ready[0].duration) * 1000 / rate;
  return (ready[0].pts - clock.at(absNow())) * 1000 / rate > Math.min((renderer.cost("measure") ?? 10) + vsync, frame * 0.8);
}
function measureCopied() {
  while (copied.length) {
    const c = copied[0];
    if (c.ep !== epoch || c.gen !== gens.get(c.s)) { copied.shift(); continue; }
    if (!c.done || !offVsync()) return;
    copied.shift();
    startMeasure(c.s, c.ep, c.t1);
  }
}

async function pump() {
  if (uploading || closed) return;
  uploading = true;
  try {
    for (;;) {
      measureCopied();
      if (!pending.length || closed) break;
      const f = pending[0], c = f.color.color, hdr = c.transfer === "pq" || c.transfer === "hlg";
      const kind = f.frame ? (f.color.rgbFrom ? "rgb-planes" as const : "rgb" as const) : f.interleaved ? "planes-interleaved" as const : "planes" as const, key = kind + c.transfer;
      if (!prepared.has(key)) {
        await renderer.prepare(kind, c.transfer, hdr, FORMAT);
        prepared.add(key);
        record.timed("gamut", () => renderer.prime(c));
        continue;
      }
      // Too late to be seen: do not waste an upload on it, unless nothing newer is queued.
      if (first && pending.length > 1 && pending[1].pts < clock.at(absNow()) && clockRunning()) { pending.shift(); f.frame?.close(); release(f); stats.dropped++; stats.dropEarly++; continue; }
      if (f.frame ? !copyWindow() : !uploadWindow()) break;
      const s = takeSlot(f);
      if (!s) break;
      pending.shift();
      const t0 = performance.now();
      if (f.frame && pacing.noCopy) { // decode only (diagnostics): the picture is not copied, the slot keeps an old one
        f.frame.close(); release(f); finishUpload(f, s, t0, null, true);
      } else if (f.frame) {
        // A picture Chrome would not convert (SDR transfer: SDR video, and HLG, PQ and Dolby Vision 5 with their rewritten
        // descriptions, see decode.worker.ts) is sampled straight from the decoder's picture: the same bytes as through WebGL
        // (measured), without WebGL's canvas and the hand-over between the two APIs. WebGL: anything WebGPU would convert to
        // sRGB (tests: pqWebgl).
        const fr = f.frame, t = fr.colorSpace.transfer;
        if (pacing.importFrames && (t === "bt709" || t === "smpte170m")) { stats.imported++; finishUpload(f, s, t0, () => renderer.importFrame(s, fr)); }
        else { stats.webglCopies++; const c = record.timed("webgl", () => copier.draw(fr, f.width, f.height)); finishUpload(f, s, t0, () => renderer.device.queue.copyExternalImageToTexture({ source: c }, { texture: s.rgb!, premultipliedAlpha: false }, [f.width, f.height])); }
      } else if (pacing.noCopy) { // decode only (diagnostics), software frames too
        release(f); finishUpload(f, s, t0, null, true);
      } else {
        if (first && clockRunning()) longDiag.uploadPhase[Math.min(8, Math.round((performance.now() - lastChange) / vsync))]++;
        const cpu = await uploadPlanes(f, s);
        if (cpu === null) { recycle(s); release(f); continue; } // a seek or close came in between
        finishUpload(f, s, performance.now() - cpu, null);
      }
    }
  } catch (e) { fail(e); } finally { uploading = false; if (eos) checkReady(); } // a frame being uploaded is in neither pending nor ready: a 4K software seek to the last frame was reported done with no picture
}
/** A task of its own: after the rAF callback that may have asked for an upload, and after the frame it commits. */
const wake = new MessageChannel(), woken: (() => void)[] = [];
wake.port1.onmessage = () => woken.shift()?.();
const nextTask = () => new Promise<void>(r => { woken.push(r); wake.port2.postMessage(null); });
/**
 * Software frames. A 4K 10-bit frame is 25 MB; written as it was, plane by plane in the frame-change tick (the decoded frame
 * had waited for the slot that change frees), it took 4.5 to 6 ms there and at 120 Hz delayed the frame on screen. Now each
 * piece is a task of its own, between ticks. And writes up to 4 MiB take Chrome's slow path, about 0.27 ms a MB against 0.08
 * over it (both 4K chroma planes are just under), so a frame whose planes come as one block (hevc.c's get_buffer, toPlanes'
 * layout) is written into a staging buffer in pieces of about pacing.upload MB (default 6, every piece over 4.5 MiB) and
 * copied into the planes on the GPU: 2 to 2.5 ms in all at 4K instead of 4.2 to 4.5 (test VM). Otherwise plane by plane.
 * Above pacing.uploadOneAbove frames a second (default 65; the content rate times the playback rate) a frame is one write
 * instead. Each large write costs Chrome more than its bytes: round 18, 4K 50 fps at 2x in pieces, the page's and this
 * worker's refreshes ran at 76 and 103 Hz; round 19 as one write: 117 and 120 Hz, 13% more frames shown, a third of the
 * drops. But one write holds the GPU queue for its whole copy, and draws submitted behind it (the frame queue's) finish
 * later: frame-queue margin 3.5 ms lower at 1x, and 4K HDR10 at 2.5x (60 fps, at the decode limit) dropped 3 to 85
 * frames a run where pieces dropped none (RX 6600 XT, 120 Hz). Round 20: at 72 fps (4K HDR10 at 3x) one write won
 * (0 long ticks against 28 and 52, half the drops), at 80 fps both were clean. Not a budget of writes a second: at 3x
 * pieces made fewer writes (~210 a second, late frames are dropped before upload) than at 2.5x (240), yet lost ticks.
 * Diagnostics: noCopy skips software uploads too.
 * upload: 0 writes plane by plane at once, as before (tests). The CPU ms it took, or null if a seek or close came first.
 */
async function uploadPlanes(f: Frame, s: Slot): Promise<number | null> {
  const ps = f.planes!, mb = pacing.upload ?? 0, last = ps[ps.length - 1], base = ps[0].ptr, size = last.ptr + last.stride * last.height - base;
  let cpu = 0;
  const timed = (g: () => void) => { const t = performance.now(); g(); const d = performance.now() - t; cpu += d; if (d > 12) record.slow("upload", d); };
  const later = async () => { await nextTask(); return !closed && f.epoch === epoch; };
  const plane = (k: number): PlaneData => ({ data: new Uint8Array(f.memory!, ps[k].ptr, ps[k].stride * ps[k].height), stride: ps[k].stride });
  const block = mb > 0 && ps.every((p, k) => p.stride % 256 === 0 && (k === 0 || p.ptr >= ps[k - 1].ptr + ps[k - 1].stride * ps[k - 1].height))
    && size <= 1.1 * ps.reduce((a, p) => a + p.stride * p.height, 0);
  if (block) {
    const span = Math.max(size, Math.min(writeSpan(size), f.memory!.byteLength - base)); // see writeSpan
    const fps = clock.f[F.Rate] / (grid.interval || f.dur || 1 / 24), one = fps > (pacing.uploadOneAbove ?? Infinity);
    const n = one ? 1 : Math.max(1, Math.round(span / (mb * 2 ** 20))), piece = Math.ceil(span / n / 256) * 256, mem = new Uint8Array(f.memory!, base, span);
    for (let at = 0; at < span; at += piece) {
      if (!await later()) return null;
      timed(() => renderer.writeBlock(span, at, mem.subarray(at, Math.min(span, at + piece))));
    }
    timed(() => renderer.copyBlock(s, ps.map(p => ({ offset: p.ptr - base, stride: p.stride }))));
  } else for (let k = 0; k < ps.length; k++) {
    if (mb > 0 && !await later()) return null;
    timed(() => renderer.uploadPlane(s, k, plane(k)));
  }
  return cpu;
}
/** src: puts a hardware frame's picture into the slot on the GPU (the frame is closed once the GPU is done with it). */
function finishUpload(f: Frame, s: Slot, t0: number, src: (() => void) | null, skip = false) {
  const ep = f.epoch;
  s.color = f.color; s.pts = f.pts; s.duration = f.dur;
  gens.set(s, (gens.get(s) ?? 0) + 1); advanced.delete(s);
  if (src) {
    if (first && clockRunning()) longDiag.copyPhase[Math.min(8, Math.round((performance.now() - lastChange) / vsync))]++;
    gpuSpan(SPAN.copy, src);
  }
  // A hardware frame goes back to the decoder only once the GPU has copied it. Given back at once, the decoder reuses
  // the picture while the copy is still queued, and Chrome then holds WebGPU's queue for 30 to 45 ms, every 5 to 10 frames.
  if (src) {
    const tc = performance.now(), at = first && clockRunning() ? absNow() : 0;
    renderer.device.queue.onSubmittedWorkDone().then(() => {
      if (at) record.copy(at, performance.now() - tc);
      f.frame!.close(); release(f);
    }, () => { f.frame!.close(); release(f); });
  }
  else if (!skip) release(f);
  const t1 = performance.now();
  stats.uploadMs += (t1 - t0 - stats.uploadMs) * 0.05;
  if (f.preview) {
    const serial = s.serial + 1;
    renderer.measure(s, stageRect(s)).then(() => {
      if (s.serial !== serial) return; // the slot has moved on
      if (ep !== epoch || first || closed) { recycle(s); return; }
      renderer.peaks.reset();
      present(s);
      renderer.peaks.reset();
      post({ type: "preview", epoch: ep, pts: s.pts });
    }).catch(fail);
    return;
  }
  ready.push(s);
  ready.sort((a, b) => a.pts - b.pts);
  sched.set(s, grid.next(s.pts, s.duration));
  if (src && first && clockRunning()) {
    s.measured = false; s.peak = null;
    const c = { s, ep, gen: gens.get(s)!, t1, done: false };
    copied.push(c);
    renderer.device.queue.onSubmittedWorkDone().then(() => { c.done = true; void pump(); });
  } else startMeasure(s, ep, t1);
}
const clockRunning = () => Atomics.load(clock.i, I.Running) === 1;
/**
 * copyAt (default 2): while playing, a hardware picture is copied only from copyAt refreshes after a frame change until 3 before
 * the next one, so that a copy that stalls Chrome's GPU process (10 to 50 ms) does it while the same frame stays on screen.
 * Only where a frame lasts copyMin refreshes or more (default 4.5: 24 fps at 120 Hz and up), and never while fewer than 2
 * frames are ready. Where a frame lasts under 5.5 refreshes (24 fps at 120 Hz) copies start at refresh copyShort (1): a
 * stall from refresh 2 runs past the next change (load test 9: 75 broken frames in a minute). Copying at the change itself
 * looked best by the presentation log, but a stall right after a change delays that frame on screen, which the log does not
 * see (lateChanges does). With the decoder 10 pictures ahead, load test 12 at 120 Hz missed 0 to 1 refreshes a minute
 * copying at refresh 0, 1 or 2; at 1 the frame-change tick does the least work and the frame queue keeps the most margin.
 * Frame length is the fitted grid interval: some MKV muxes give one packet in eight the duration of
 * 2 or 4 frames (a B-frame pyramid in decode order) while the time stamps sit on a steady grid.
 */
function copyWindow() {
  if (!pacing.copyAt || !first || !clockRunning() || !current || ready.length < 2) return true;
  // in refreshes of wall time: grid.interval and pts are media time (before round 25 4K at 3x counted as 5 refreshes a frame
  // instead of 1.7 and copies waited for windows: frame queue notDone 508-524, margin 0.5 ms; with the rate: 0, 17 ms)
  const rate = clock.f[F.Rate] || 1, frame = (grid.interval || current.duration) * 1000 / (rate * vsync);
  if (frame < (pacing.copyMin ?? 4.5)) return true;
  const at = frame < 5.5 ? pacing.copyShort ?? 1 : pacing.copyAt;
  const since = Math.round((lastTick - lastChange) / vsync), next = ready.find(s => s.measured) ?? ready[0];
  const until = ((sched.get(next) ?? next.pts) - clock.at(toAbs(lastTick))) * 1000 / (rate * vsync);
  return since >= at && until >= 3;
}
/**
 * swAt (round 47, from the other AI's captures on the user's machine): the same for software frames where a frame lasts
 * swMin refreshes or more (3.5: 24 fps at 120 Hz and up). Their upload (at 4K four writes of about 6 MB, then a copy and
 * the measurement) waited for the slot a frame change frees, so it ran right after that change, beside the compositor's
 * work for it. From refresh swAt (1) after a change while swUntil (2) or more remain before the next. 4K HDR10, frames
 * held exactly 6 refreshes at 144 Hz: 93% -> 98% and 92% -> 97.5% (3 runs each); 5 at 120 Hz (round 48, 28 runs on two
 * scenes): 92.4% -> 97.9% and 86.4% -> 97.5%. Without it, 9 of 14 runs settled where uploads and presents collide (6 to 15
 * frame changes a run a refresh off, as 4 then 6), the rest near 100%, so short studies disagreed; with it, none did.
 */
function uploadWindow() {
  if (!pacing.swAt || !first || !clockRunning() || !current || ready.length < 2) return true;
  const rate = clock.f[F.Rate] || 1, frame = (grid.interval || current.duration) * 1000 / (rate * vsync);
  if (frame < (pacing.swMin ?? 3.5)) return true;
  const since = Math.round((lastTick - lastChange) / vsync), next = ready.find(s => s.measured) ?? ready[0];
  const until = ((sched.get(next) ?? next.pts) - clock.at(toAbs(lastTick))) * 1000 / (rate * vsync);
  return since >= pacing.swAt && until >= (pacing.swUntil ?? 2);
}
/** Where a frame will be drawn, so that the upload stages it (all the work before the color map) once, off the vsync. */
const stageRect = (s: Slot) => W && H ? fit(s) : undefined;
function startMeasure(s: Slot, ep: number, t1: number) {
  // while the view moves it is another one by the time the frame is drawn: only what measuring needs
  const r = stageRect(s), rect = !moving() ? r : r && renderer.needsPeak(s.color.color) ? r.whole ?? r : undefined;
  gpuSpan(SPAN.measure, () => renderer.measure(s, rect)).then(() => {
    if (ep !== epoch) return; // one from before a seek: neither counted nor waited for
    if (performance.now() - t1 > 60) record.slow("peak readback", performance.now() - t1);
    stats.peakMs += (performance.now() - t1 - stats.peakMs) * 0.05;
    checkReady();
  }).catch(fail);
}
function checkReady() {
  if (closed) return;
  if (stepWanted) step(1);
  const lead = first || !ready.length ? -1 : upto === null ? (ready[0].measured ? 0 : -1) : wantedAt();
  if (lead >= 0) {
    first = true;
    before = ready.splice(0, lead);
    const s = ready.shift()!;
    lastChange = lastTick || performance.now();
    present(s);
    post({ type: "first", epoch, pts: s.pts });
    if (!warm) warmUp().catch(fail);
  }
  if (first && warm && !readySent && (ready.filter(s => s.measured).length >= 4 || (eos && !pending.length && !uploading && ready.every(s => s.measured)))) {
    readySent = true;
    post({ type: "video-ready", epoch, pts: current?.pts ?? 0 });
  } else if (!first && eos && !pending.length && !uploading && !ready.length && !readySent) {
    readySent = true; first = true; // nothing to show at this position
    post({ type: "video-ready", epoch, pts: NaN });
  }
}

/**
 * Frame by frame while paused. Forward: the next frame as soon as it is measured. Back: from those kept, the ones stepped over and the
 * few decoded on the way to the last one asked for (upto), in slots that nothing else needs while paused; 4K film, back by decoding from
 * the key frame each time: 0.3 to 0.7 s a step on the test VM. The clock's hold value goes with the frame, or the tick would go back.
 * Software decoding takes longest (0.75 s for 4K film on an i5-12500): 7 frames instead of 3, in slots added for as long as frames are
 * stepped (4K shown at 1080p: about 170 MB).
 */
let stepWanted = false, before: Slot[] = [], upto: number | null = null, software = false;
const STEP_SLOTS = 4, stepSlots = () => software && (before.length > 0 || !first && upto !== null) ? STEP_SLOTS : 0;
function step(dir: 1 | -1) {
  if (dir < 0) {
    const s = before.pop();
    if (s && current) { ready.unshift(current); stepTo(s); }
    post({ type: "stepped", epoch, pts: s ? s.pts : NaN });
    return;
  }
  const s = ready[0], done = !s && eos && !pending.length && !uploading;
  stepWanted = !done && !(first && s?.measured);
  if (stepWanted) return;
  if (s) {
    ready.shift();
    if (current) { before.push(current); while (before.length > (software ? 7 : 3)) recycle(before.shift()!); }
    stepTo(s);
  }
  post({ type: "stepped", epoch, pts: current?.pts ?? NaN });
}
/** The frame left keeps its slot, not its finished output (an HDR display's: 66 MB at 4K): drawn again if it comes back. */
function stepTo(s: Slot) {
  if (current) { fq?.drop(current); dropOut(current); }
  current = null; clock.f[F.Hold] = s.pts; lastChange = lastTick; present(s);
}
function forget() { for (const s of before.splice(0)) recycle(s); }
/** The frame that a step back asked for, among those decoded: known once a later one has come. How many of ready come before it, or -1. */
function wantedAt() {
  const later = ready.findIndex(s => s.pts > upto! + 1e-4), k = later < 0 ? (eos && !pending.length && !uploading || pending[0]?.pts > upto! + 1e-4 && !uploading ? ready.length - 1 : -1) : Math.max(0, later - 1);
  return k >= 0 && ready.slice(0, k + 1).every(s => s.measured) ? k : -1;
}
/** Drivers finish compiling shaders at first use, which can take half a second. Do that before playback starts. */
async function warmUp() {
  for (let k = 0; k < 2; k++) {
    redraw();
    await renderer.device.queue.onSubmittedWorkDone();
  }
  warm = true;
  checkReady();
}

// --- presentation ---
/** Where the picture goes, turned if it has to be: as large as fits, or zoomed (view.ts). */
const fit = (s: Slot) => placeStored(W, H, s.width * pixelAspect, s.height, view, turnOf(fileTurn + (view.turn ?? 0)));
/** Subtitles stay where they are without zoom, and upright: they are there to be read. Only signs go with the picture (sub-overlay.ts). */
const subPlan = (s: Slot) => subsView(W, H, ...shapeOf(s.width * pixelAspect, s.height, fileTurn), view, subs?.wide ?? true);
/**
 * Taken at the next refresh, however many came, unless the GPU still has the last two to draw. While it moves, playing, only the frame on
 * screen is drawn: those drawn ahead were thrown away at every refresh and drawn again (round 73, 4K 60 fps on hardware at 120 Hz: 99 to 185
 * frames dropped in 7 s; none with the view at rest).
 */
let view: View = WHOLE, viewWanted: View | null = null, viewNo = 0, viewAt = -Infinity, viewBusy = 0, viewNew = false;
const MOVING_MS = 150, moving = () => performance.now() - viewAt < MOVING_MS && clockRunning();
function takeView() {
  if (viewBusy > 1) return;
  const now = performance.now();
  if (viewWanted) { view = viewWanted; viewWanted = null; viewNo++; viewAt = now; viewNew = true; }
  if (!sizeWanted) return;
  askDrawn();
  waited ||= now;
  if (held || arrived < drawn && now - waited < 500) return;
  const [w, h] = sizeWanted;
  sizeWanted = null; waited = 0;
  if (w === W && h === H) return;
  W = w; H = h; viewNew = true;
  if (now - sizedAt < MOVING_MS) viewAt = now; // the window is being dragged
  sizedAt = now;
}
/**
 * The size too, never at once: resized with a frame drawn into it that is not on its way to the screen yet, a WebGPU canvas has its texture
 * taken away before the commands that name it arrive, and Chrome ends the page's WebGPU ("non-existent mailbox" in its log, "device lost"
 * here), the second time for good (round 74, an HDR display's canvas, a window dragged by its corner). held: drawn into since the last
 * refresh; what a refresh draws is sent when its callback ends. Sent is not there yet: a refresh that came late has the next one 3 ms after it,
 * and a size taken then still lost the device (1 in 10 runs of 20 s in resize-storm). So the GPU has to have done the last drawing (arrived),
 * or half a second has gone by, for a GPU that is behind all the time.
 */
let sizeWanted: [number, number] | null = null, sizedAt = -Infinity, held = false;
let drawn = 0, asked = 0, arrived = 0, waited = 0;
const canvasTexture = () => { held = true; drawn++; return ctx.getCurrentTexture(); };
/** Asks to be told once all drawn into the canvas so far is done. */
function askDrawn() {
  if (asked === drawn || !renderer) return;
  const n = asked = drawn;
  renderer.device.queue.onSubmittedWorkDone().then(() => { arrived = Math.max(arrived, n); }, () => {});
}
/** The frame on screen in the new view, unless this refresh brings the next frame, drawn in it anyway. */
function drawView() {
  if (!viewNew) return;
  viewNew = false;
  viewBusy++;
  redraw();
  renderer?.device.queue.onSubmittedWorkDone().then(() => { viewBusy--; }, () => { viewBusy--; });
}
function sizeCanvas() { if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; } }
function drawTo(s: Slot, advance: boolean, blend?: { s: Slot; w: number }) {
  if (!W || !H) return;
  sizeCanvas();
  fq?.size(W, H);
  if (tq) { drawFrame(s, advance); tq.show(s, outKey(s), false); return; } // (a blend here is a test's: skipped)
  if (blend) drawInto(s, canvasTexture().createView(), { advance, dither, blend });
  else drawFrame(s, advance);
  (fq as FrameQueue | null)?.showDrawn();
}
/** Renders a frame ahead into the frame queue. Frames go in order: scene state advances here. */
function prerender(q: FrameQueue | TextureQueue, s: Slot) {
  q.size(W, H);
  drawFrame(s, !advanced.has(s));
  advanced.add(s);
  q.keep(s, outKey(s), renderer.device.queue.onSubmittedWorkDone());
}
/** deferPump: the frame-change tick starts the next upload itself, after it has drawn the next frames ahead (their draws then
 * do not wait behind a copy on the GPU queue; with the copyWindow fix, round 25). */
/** cover: the next frame, when a blend of s with it is drawn in the same refresh (s itself is then not shown alone). */
function present(s: Slot, deferPump = false, cover: Slot | null = null) {
  presentFrame(s, deferPump, cover);
  shownSub(s);
  if (subs?.active && first && clockRunning() && !subDrawn.get(s)?.exact) Atomics.add(clock.i, I.SubLate, 1);
}
function presentFrame(s: Slot, deferPump: boolean, cover: Slot | null) {
  if (current && current !== s) recycle(current);
  current = s;
  clock.f[F.Shown] = s.pts; // the frame on screen from the next refresh: subtitles are drawn for its time (as mpv)
  if (fq && visible && warm && fq.has(s, outKey(s))) {
    sizeCanvas();
    if (tq) gpuSpan(SPAN.present, () => tq!.show(s, outKey(s))); else fq.show(s, outKey(s)); // (a bitmap: no work on the GPU to time)
    if (!deferPump) void pump();
    return;
  }
  if (fq && first && clockRunning()) fq.misses++;
  // Not rendered ahead, and a blend covers this refresh: drawn into the canvas it would be drawn over at once (round 31,
  // found by the other AI). Only its output is drawn, if the blend can use it, else only its scene state advances.
  // With outputs kept, only when the blend has the next frame's output (else the blend is skipped and s drawn as usual).
  if (cover && visible && warm && W && H && (!keepOuts || outOf(cover))) {
    try {
      if (keepOuts) gpuSpan(SPAN.present, () => drawInto(s, outTexFor(s).createView(), { advance: !advanced.has(s), dither }));
      else if (!advanced.has(s)) renderer.advanceScene(s);
    } catch (e) { fail(e); }
    advanced.add(s);
    covered = s;
    stats.coveredSkips++;
    if (!deferPump) void pump();
    return;
  }
  gpuSpan(SPAN.present, () => {
    try { if (visible || !warm) record.timed("draw", () => drawTo(s, !advanced.has(s))); } catch (e) { fail(e); }
    advanced.add(s);
  });
  if (!deferPump) void pump();
}
function redraw() {
  if (!current || !renderer || closed) return;
  // a size waits for a refresh before which nothing was drawn (held): drawn with it then. Else, redrawn between any two refreshes, it never came
  if (sizeWanted && warm) { viewNew = true; return; }
  try { drawTo(current, false); shownSub(current); } catch (e) { fail(e); }
}

/**
 * Keeps the queue full: the next frames, in order, once measured; then the next upload. For a WebGPU canvas (tq) in a task of its
 * own: the canvas is handed on only when the refresh callback ends, and work asked for before that goes ahead of it on Chrome's GPU
 * thread. 4K at 2x on 120 Hz (round 69, 6 runs each): pictures held too long in 8 s, median 97 -> 1.5. For bitmaps not: 4 of 6 runs
 * got even, but in 2 up to 51 blends never came on the screen (p 0.87). Test switch later: true or false for both.
 */
function drawAhead() {
  if (closed) return;
  if (fq && clockRunning() && visible && warm && !moving())
    for (let k = 0; k < Math.min(ready.length, pacing.queue!); k++) { const s = ready[k]; if (!s.measured) break; if (!fq.has(s, outKey(s))) prerender(fq, s); }
  if (copied.length || pending.length) void pump();
}

function tick(t: number) {
  if (closed) return;
  requestAnimationFrame(tick);
  stats.ticks++;
  let longNow = false;
  if (lastTick) {
    const d = t - lastTick;
    longNow = d > vsync * 1.6 && first;
    if (longNow && lastChange === lastTick) stats.lateChanges++; // the stall came right after a frame change
    if (d > 1 && d < 100) { deltas.push(d); if (deltas.length > 61) deltas.shift(); if (deltas.length > 10 && stats.ticks % 8 === 0) { vsync = [...deltas].sort((a, b) => a - b)[deltas.length >> 1]; dgrid.follow(vsync); } }
    const bin = RenderRecord.sinceBin(lastTick - lastArrival);
    if (first) longDiag.sinceFrameAll[bin]++;
    if (d > vsync * 1.6 && first) { longDiag.phase[Math.min(8, Math.round((lastTick - lastChange) / vsync))]++; longDiag.len[Math.min(8, Math.round(d / vsync))]++; longDiag.sinceFrame[bin]++; }
    if (d > vsync * 1.6) { stats.longTicks++; timing?.gap(lastTick, t); if (d > 80) record.slow("tick gap", d); }
  }
  const prevTick = lastTick || t;
  lastTick = t;
  const ts = dgrid.next(t, vsync);
  record.jitterAt(t - ts);
  queueMicrotask(() => { held = false; if (sizeWanted || t - sizedAt < 1000) askDrawn(); }); // runs when this callback has ended
  takeView();
  if (!first) { drawView(); checkReady(); return; }
  const at = toAbs(ts) + vsync, running = clockRunning();
  let m = clock.at(at);
  const real = m;
  // display sync needs a refresh grid that has held for a second; once on, it keeps the last interval through 2 s without one
  const fitted = dgrid.held * dgrid.interval > 1000 ? dgrid.interval : 0;
  if (fitted) { dsyncVs = fitted; dsyncLost = 0; } else if (dsync.on && dsyncVs) { dsyncLost ||= t; if (t - dsyncLost > 2000) dsyncVs = 0; }
  const rate = clock.f[F.Rate], steady = fitted || (dsync.on ? dsyncVs : 0);
  if (running && (pacing.dsync || pacing.blend === "auto") && steady) {
    m = dsync.at(at, m, rate, epoch, steady, grid.interval, current ? sched.get(current) ?? current.pts : NaN, Math.min(0.1, (t - prevTick) / 1000));
    if (dsync.on) lock.on = false; // only once display sync runs: while it cannot (no cadence: 23.976 fps at 165 or 75 Hz) the lock went every refresh (simulated judder 0.09 -> 0.34 ms at 165 Hz)
  } else if (dsync.on) dsync.off();
  if (!dsync.on) {
    if (pacing.lock !== false && running) m = lock.at(at, m, rate, epoch, vsync, pacing.hyst);
    else lock.on = false;
  }
  if (clock.f[F.Speed] !== dsync.audio) clock.f[F.Speed] = dsync.audio;
  let due: Slot | null = null;
  // A running clock may show a frame up to half a refresh early, by its time on the grid; a standing one shows exactly the frame that covers it.
  const step = vsync * rate * (dsync.on ? dsync.speed : 1) / 1000, blend = running && (pacing.blend === "auto" ? autoBlend(grid, step, dsync) : !!pacing.blend), gridT = (s: Slot) => running ? sched.get(s) ?? s.pts : s.pts, len = (s: Slot) => grid.length(s.duration);
  while (ready.length && ready[0].measured && (blend ? blendShare(gridT(ready[0]), len(ready[0]), m, step) === 1 : isDue(gridT(ready[0]), len(ready[0]), m, vsync, running))) {
    if (due) { stats.dropped++; recycle(due); }
    due = ready.shift()!;
  }
  keepOuts = blend && (pacing.outBlend !== false && !!fq || !!tq);
  if (blend) blendSeen = t;
  else if ((outs.size || outPool.length) && t - blendSeen > 2000) freeOuts();
  // frame blending: a refresh that straddles a frame change shows both, by their share of it. Also at a refresh that has just
  // changed frames, where a frame lasts under 2 refreshes (simulated judder, 50 fps at 60 Hz: 0.11 ms with, 5.2 ms without;
  // 23.976 fps at 41 Hz: 0.31 and 2.4 ms). Known before the frame change, which a blend then covers.
  const w = blend && (current || due) && ready.length && ready[0].measured && visible && warm ? blendShare(gridT(ready[0]), len(ready[0]), m, step) : 0;
  const blendNow = w > 0 && w < 1;
  covered = null;
  if (due) {
    if (longNow && lastChange !== prevTick) stats.lateChanges++; // the change waited for a stall
    if (dsync.on && running) dsync.shown(sched.get(due) ?? due.pts, m);
    const w0 = performance.now();
    lastChange = t; // before present: with the frame queue, present starts the next copy itself (copyAt reads this)
    present(due, true, blendNow ? ready[0] : null);
    record.presentWork(performance.now() - w0);
    stats.shown++;
    record.shown(due.pts, at, real, due.duration, epoch);
    if (running && record.fallsBehind()) post({ type: "behind" });
  }
  if (due) viewNew = false; else drawView();
  if (blendNow && current) { const a = current; try { gpuSpan(SPAN.present, () => blendTo(a, ready[0], w)); } catch (e) { fail(e); } stats.blends++; }
  else if (!due && running) stats.repeated++;
  if (pacing.later ?? !!tq) void nextTask().then(drawAhead); else drawAhead();
  // Out of frames while the clock runs: report, so the player can wait or switch to a faster path
  // (waiting stops the clock: it goes on until a few frames are there, or it would end itself at the next refresh)
  const dry = !eos && !!current && (running ? !ready.length && !pending.length && m > current.pts + 2 * current.duration : starving && ready.length + pending.length < 3);
  if (dry && !starvingSince) starvingSince = t;
  if (!dry) starvingSince = 0;
  const now = dry && t - starvingSince > 250;
  if (now !== starving) { starving = now; post({ type: "starving", epoch, value: now }); }
  if (eos && !pending.length && (!ready.length || ready[0].pts > clock.f[F.AnchorMedia] + 1e-4) /* past where the clock will stop: never due (it still runs for the output's latency after the last sample) */ && !uploading && !endedSent && Atomics.load(clock.i, I.Ended) === 1) { endedSent = true; post({ type: "ended", epoch }); }
}

function sendStats(id: number, withLog: boolean) {
  const m = renderer?.lastMap;
  post({ type: "stats", id, stats: {
    ...record.snapshot(withLog), pacing, lockSnaps: lock.snaps, adapter: renderer?.adapterInfo ?? null, frameQueue: fq?.stats() ?? null,
    dsync: { on: dsync.on, speed: +dsync.speed.toFixed(6), audio: +dsync.audio.toFixed(6), avdMs: +(dsync.avd * 1000).toFixed(2), resyncs: dsync.resyncs, starts: dsync.starts, drops: dsync.drops },
    presentGpu: timing?.presentTiming(vsync) ?? null, vsyncMs: vsync, gpu: renderer?.takeProfile() ?? null,
    queue: ready.length + pending.length, lastPts: current?.pts ?? NaN, clock: clock?.now() ?? NaN, at: absNow(), size: [W, H], outTex: outs.size + outPool.length + (tq?.textures ?? 0), subs: subs?.held ?? null,
    blendCheck: pacing.blendCheck ? { n: bc.n, max: bc.max, mean: +(bc.sum / Math.max(1, bc.px)).toFixed(4), over2: bc.over2, skipped: bc.skipped } : null,
    map: m ? { exposure: m.exposure, inputMax: m.tone.inputMax, outputMax: m.tone.outputMax, kneeIn: m.kneeIn, peak: renderer.peaks.value && { ...renderer.peaks.value } } : null,
    hdrOut: outName(hdrOut), deband: renderer?.deband ?? false,
  } });
}

/** Reads back the displayed frame, scaled to the given size (for tests and screenshots). */
async function capture(m: Extract<RenderIn, { type: "capture" }>) {
  const s = current;
  if (!s) { post({ type: "capture", id: m.id, width: 0, height: 0, pts: NaN, data: new ArrayBuffer(0) }); return; }
  const format: GPUTextureFormat = m.hdr ? "rgba16float" : m.float ? "rgba32float" : "rgba8unorm", d = renderer.device, bpp = m.hdr ? 8 : m.float ? 16 : 4;
  await renderer.prepare(s.rgb ? (s.color.rgbFrom ? "rgb-planes" : "rgb") : s.interleaved ? "planes-interleaved" : "planes", s.color.color.transfer, true, format);
  if (current !== s) return capture(m);
  const w = m.width || s.width, h = m.height || s.height, row = Math.ceil((w * bpp) / 256) * 256, pts = s.pts;
  const rect = { x: 0, y: 0, w, h }, // HDR peaks measured at this size, as mpv would; a picture (8 bits) from an HDR display's output is made for SDR
    map = await renderer.mapAt(s, rect, m.hdr ? { ...hdrTarget({ white: SNAP_WHITE, peak: 10000 }), minLuma: s.color.color.minLuma } : linear && !m.float ? hdrTarget("reference") : undefined);
  if (current !== s) return capture(m);
  const tex = d.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  renderer.draw(s, tex.createView(), format, w, h, rect, { advance: false, map, keepStage: false });
  const b = d.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), e = d.createCommandEncoder();
  e.copyTextureToBuffer({ texture: tex }, { buffer: b, bytesPerRow: row }, [w, h]);
  d.queue.submit([e.finish()]);
  await b.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(b.getMappedRange()), out = new Uint8Array(w * h * bpp);
  for (let y = 0; y < h; y++) out.set(src.subarray(y * row, y * row + w * bpp), y * w * bpp);
  b.destroy();
  tex.destroy();
  post({ type: "capture", id: m.id, width: w, height: h, pts, data: out.buffer }, [out.buffer]);
}
