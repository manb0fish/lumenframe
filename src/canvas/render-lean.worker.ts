// Uploads frames, measures them, and presents each at the right display refresh, following the shared audio clock.
import { OpenFrames } from "./open-frames.ts";
import { absNow, ClockView, F, I, setClockOffset, toAbs } from "../core/shared.ts";
import { type PrepareKind, Renderer, requestAdapter, type PlaneData, type Slot, workAhead, wrapLut } from "../color/renderer-lean.ts";
import { type ColorMap, colorSpace, type ColorSpace, HDR_OUTPUTS, hdrTarget, type HdrSpec, type PrimName, type Vec8 } from "../color/params.ts";
import type { FrameMsg } from "./decode.worker.ts";
import { autoBlend, blendShare, CadenceLock, DisplaySync, FrameGrid, isDue } from "./cadence.ts";
import { type ColorHint, type Pacing, type RenderIn, type RenderInit, type RenderOut, type SubsMsg, writeSpan } from "./render-protocol.ts";
import { SubOverlay, type SubDrawn } from "./sub-overlay.ts";
import { placeStored, type Placed, shapeOf, subsView, talkRect, type Turn, turnOf, type View, WHOLE } from "../core/view.ts";
import { FrameQueue } from "./frame-queue.ts";
import { TextureQueue } from "./texture-queue.ts";
import { GpuTiming, SPAN } from "./gpu-timing.ts";
import { RenderRecord } from "./render-stats.ts";
import { VideoFrameCopy } from "./video-frame-copy.ts";

type Frame = Extract<FrameMsg, { type: "frame" }>;
interface ExtHold { f: Frame; busy: boolean; dropped: boolean }
const MAX_SLOTS = 5, HIGH_FPS_SLOTS = 7, post = (m: RenderOut, t: Transferable[] = []) => (postMessage as any)(m, t);
const fail = (e: unknown) => post({ type: "error", message: String((e as Error)?.message ?? e) });

/**
 * Default pacing (load tests 5 to 12 on 60 to 165 Hz): mpv's display-resample with frame blending only where no whole cadence
 * exists, three frames rendered ahead (frame-queue.ts), and hardware pictures imported mid-frame, where a stall in Chrome's GPU
 * process (10 to 50 ms at 4K) passes while the same picture stays on screen (load tests 8 to 12; see copyWindow).
 * directExt: sample VideoFrames directly via texture_external in compute passes (0 s.rgb textures, 0 copy render pass). Unset:
 * up to 40 frames a second, and above with compact staging (see useExt).
 */
/** swAt (software uploads mid-frame) as render.worker.ts. */
const PACING: Pacing = { blend: "auto", queue: 3, copyAt: 2, copyShort: 1, copyMin: 4.5, upload: 6, uploadOneAbove: 65, importFrames: true, swAt: 1, swMin: 3.5, swUntil: 2 };

let fq: FrameQueue | TextureQueue | null = null;
/** fq on the hardware path, as in render.worker.ts. An output goes back once it is copied to the canvas; what is not drawn ahead is drawn into the canvas. */
let tq: TextureQueue | null = null;
let canvas: OffscreenCanvas, ctx: GPUCanvasContext, renderer: Renderer, clock: ClockView, frames: MessagePort, emulate = false;
const FORMAT: GPUTextureFormat = "bgra8unorm";
let epoch = -1, eos = false, first = false, readySent = false, endedSent = false, starving = false, starvingSince = 0;
let pending: Frame[] = [], ready: Slot[] = [], free: Slot[] = [], current: Slot | null = null, slotCount = 0, uploading = false;
const openFrames = new OpenFrames();
let prepared = new Set<string>(), closed = false, warm = false, visible = true;
let pixelAspect = 1, fileTurn: Turn = 0, W = 0, H = 0, vsync = 16.7, lastTick = 0, pacing: Pacing = {};
let extInFlight = 0;
let firstSlot: Slot | null = null, refetching = false, refetchSlot: Slot | null = null;
let nativeTimer: ReturnType<typeof setTimeout> | undefined, nativePending: { pts: number; at: number } | null = null;
let nativeWaiters: (() => void)[] = [];
/** Live VideoFrame kept ONLY on the single paused displayed/initial frame for instant 0 ms 4K resize & capture; empty during playback. */
const slotExt = new Map<Slot, ExtHold>();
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
/** The output for HDR video (params.ts HdrSpec): part of the key, so a change draws again what is kept or queued. */
let hdrOut: HdrSpec = HDR_OUTPUTS.reference;
const outKey = (s: Slot) => `${W}x${H}/${viewNo}:${hdrOut.white}/${hdrOut.transfer}:${renderer.deband ? "deband:" : ""}${gens.get(s)}${subs?.key(s.pts) ?? ""}`;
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
/** A new output for HDR video, taken once its gamut table is ready (if the helper fails, the first draw makes it, as before). */
function setHdrOutput(v: HdrSpec) {
  const want = ++hdrWant, t = hdrTarget(v), c = current?.color.color;
  const take = () => { if (want !== hdrWant || closed) return; hdrOut = v; renderer?.setHdrTarget(t); redraw(); };
  if (!renderer || !c || (c.transfer !== "pq" && c.transfer !== "hlg")) { take(); return; }
  renderer.prepareTarget(t, c, tableOffThread).then(take, take);
}
/** Debanding (color/deband.ts) as last asked for; the frame on screen is drawn again once the renderer has taken it. */
let deband = false;
function setDeband() { renderer?.setDeband(deband).then(changed => { if (changed && !closed) redraw(); }, fail); }
/** ASS pictures, drawn with the frames they were rendered for (sub-overlay.ts, as in render.worker.ts). */
let subs: SubOverlay | null = null;
const subsEarly: SubsMsg[] = [], subDrawn = new WeakMap<Slot, SubDrawn | null>(), keyDrawn = new WeakMap<Slot, string>();
function onSubs(m: SubsMsg) {
  if (!subs) { subsEarly.push(m); return; }
  subs.message(m);
  if (current && keyDrawn.get(current) !== outKey(current)) redraw();
}
function shownSub(s: Slot) {
  if (W && H) { const r = talkRect(subPlan(s)); clock.f[F.PicW] = r.w; clock.f[F.PicH] = r.h; }
  const d = subDrawn.get(s) ?? null;
  clock.f[F.SubShown] = d ? d.t0 : NaN;
  Atomics.store(clock.i, I.SubDrawn, d?.drawn ? 1 : 0);
}
/** The subtitle picture over what renderer.draw just drew for s (and a blend's next frame, each by its share). */
function overlay(view: GPUTextureView, s: Slot, blend?: { s: Slot; w: number }) {
  if (!subs) return;
  keyDrawn.set(s, outKey(s));
  const same = blend && subs.key(blend.s.pts) === subs.key(s.pts);
  subDrawn.set(s, subs.draw(view, FORMAT, subPlan(s), s.pts, blend && !same ? 1 - blend.w : 1));
  if (blend && !same) subs.draw(view, FORMAT, subPlan(blend.s), blend.s.pts, blend.w);
}
/** Refresh intervals, for the vsync estimate until a refresh grid is fitted. */
const deltas: number[] = [];
const record = new RenderRecord(), stats = record.counts, longDiag = record.longDiag;
const copier = new VideoFrameCopy();
let timing: GpuTiming | null = null;
/** GPU timing (with profiling) of what runs while playing and visible. */
const gpuSpan = <T>(kind: number, f: () => T): T => timing && first && clockRunning() && visible && warm ? timing.span(kind, f) : f();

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
  else if (m.type === "hdr-output") setHdrOutput(m.value as HdrSpec); // never an HDR display's: canvas-engine.ts
  else if (m.type === "view") viewWanted = m.value;
  else if (m.type === "deband") { deband = m.value; setDeband(); }
  else {
    closed = true;
    gamutWorker?.terminate();
    subs?.clear();
    clearTimeout(nativeTimer);
    resolveNativeWaiters();
    void openFrames.end(frames, renderer?.device).then(() => {
      pending = [];
      slotExt.clear();
      fq?.close([...(current ? [current] : []), ...ready, ...free]);
      copier.close();
      renderer?.destroy();
      setTimeout(() => close(), 20);
    });
  }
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
  canvas = m.canvas; W = m.width; H = m.height; emulate = !!m.emulate;
  pacing = { ...PACING, ...m.testPacing };
  if (m.testCompact !== undefined) pacing.compact = m.testCompact;
  if (m.testDirectExt !== undefined) pacing.directExt = m.testDirectExt;
  dsync = new DisplaySync({ edge: pacing.blend === "auto" ? "pattern" : !!pacing.blend, mode: "resample", ...(pacing.maxChange ? { maxChange: pacing.maxChange } : {}) });
  if (m.pixelAspect > 0.1 && m.pixelAspect < 10) pixelAspect = m.pixelAspect;
  fileTurn = m.turn ?? 0;
  clock = new ClockView(m.ctrl);
  hdrOut = m.hdrOutput as HdrSpec ?? HDR_OUTPUTS.reference; // before the first wait: a change made meanwhile must win
  deband = !!m.deband;
  view = m.view ?? WHOLE;
  frames = m.frames;
  const lut = wrapLut(await (await import(/* @vite-ignore */ new URL("/wasm/lut.mjs", self.location.origin).href)).default());
  let adapted = false;
  void adapter.then(() => { adapted = true; });
  const made = Renderer.create(lut, { adapter, emulate, compact: !!pacing.compact, hdrTarget: hdrTarget(hdrOut), debandSeed: m.testDebandSeed, profile: !!m.testProfile, onError: e => { if (stats.errors.length < 20) stats.errors.push(e); }, onLost: r => post({ type: "lost", message: r }) });
  await Promise.resolve(); // lets a settled adapter go on first: the work below only fills the wait for it
  if (!adapted) workAhead(lut, guessColor(m.hint), hdrTarget(hdrOut)); // guesses are HDR (SDR needs no table)
  renderer = await made;
  renderer.setHdrTarget(hdrTarget(hdrOut)); // a target sent while it was made
  setDeband();
  if ((pacing.output ?? m.output) === "texture") { ctx = canvas.getContext("webgpu")!; fq = tq = new TextureQueue(renderer.device, canvasTexture, FORMAT); }
  else if (pacing.queue) { const q = fq = new FrameQueue(canvas, W, H); ctx = q.canvas.getContext("webgpu")!; }
  else ctx = canvas.getContext("webgpu")!;
  timing = new GpuTiming(renderer.device, !!m.testProfile);
  subs = new SubOverlay(renderer.device);
  for (const x of subsEarly.splice(0)) subs.message(x);
  ctx.configure({ device: renderer.device, format: FORMAT, alphaMode: "opaque", usage: GPUTextureUsage.RENDER_ATTACHMENT | (tq ? GPUTextureUsage.COPY_DST : 0) });
  frames.onmessage = ({ data }: MessageEvent<FrameMsg>) => { if (data.type === "frame") openFrames.add(data.frame); onMessage(data); };
  requestAnimationFrame(tick);
  post({ type: "ready", adapter: "" });
}

function release(f: Frame) { openFrames.drop(f.frame); frames.postMessage({ type: "release", slot: f.slot, epoch: f.epoch }); }
function dropExt(s: Slot) {
  const h = slotExt.get(s);
  if (!h) return;
  slotExt.delete(s);
  h.dropped = true;
  if (!h.busy) { h.f.frame?.close(); release(h.f); }
}
function releaseAllExt() { for (const s of [...slotExt.keys()]) dropExt(s); }
function hasSource(s: Slot) { return renderer.hasRaw(s) || slotExt.has(s); }
function needsNative(s: Slot, r: Placed) {
  return !hasSource(s) && !!s.staged && (renderer.stale(s, r) || !r.crop && (Math.min(r.w, s.width) > s.staged.tex.width || Math.min(r.h, s.height) > s.staged.tex.height));
}
function resolveNativeWaiters() { for (const r of nativeWaiters.splice(0)) r(); }
function emitNeedNative(pts: number) {
  if (closed || clockRunning() || refetching) return;
  if (nativePending && Math.abs(nativePending.pts - pts) < 0.01 && performance.now() - nativePending.at < 1500) return;
  nativePending = { pts, at: performance.now() };
  post({ type: "need-native", epoch, pts });
}
function scheduleNative(pts: number, immediate: boolean) {
  clearTimeout(nativeTimer);
  if (immediate) { emitNeedNative(pts); return; }
  nativeTimer = setTimeout(() => {
    if (!closed && !clockRunning() && current) {
      if (needsNative(current, fit(current))) emitNeedNative(current.pts);
    }
  }, 60);
}
function waitNative(pts: number): Promise<void> {
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
    const t = setTimeout(() => { const i = nativeWaiters.indexOf(finish); if (i >= 0) nativeWaiters.splice(i, 1); finish(); }, 2000);
    nativeWaiters.push(finish);
    scheduleNative(pts, true);
  });
}

function stagedSmaller(s: Slot) {
  const r = stageRect(s);
  if (!r) return false;
  if (s.kind === "rgb" && !s.rgb) return true; // directExt has no raw s.rgb texture
  return (r.crop ?? r).w * (r.crop ?? r).h * renderer.stagedBpp < renderer.rawBytes(s);
}
function effectiveFps() { return clock.f[F.Rate] / (grid.interval || current?.duration || 1 / 24); }
/**
 * Many frames a second: more slots, and hardware frames copied first (useExt). On software above 62, on hardware above 40 (was 62). Rounds 76
 * and 77, 4K at 48 to 60 fps on 120 Hz: now and then every frame came too late from the first to the last, 49 to 89 of 400 to 480 lost, however
 * they were imported; with all of this 3. It takes about 100 MB more there (900 against 800, standard 1160). They still came late in that run,
 * and unevenly: why is not known. Tests: copyAbove.
 */
const fast = () => effectiveFps() > (pacing.copyAbove ?? (software ? 62 : 40));
function slotCap() { return (fast() ? HIGH_FPS_SLOTS : MAX_SLOTS) + stepSlots(); }
function hwRawCap() { return fast() ? 3 : effectiveFps() > 40 ? 2 : 1; }
/** Zero-copy directExt holds 0 MB s.rgb, so allow deeper in-flight submits at high fps (within HW_HOLD=10) to hide GPU IPC latency. */
/**
 * Hardware frames sampled directly (directExt) or copied first. Round 25 on the i5-12500 / RX 6600 XT at 120 Hz (other AI's
 * runs), 4K HDR10 hardware at 3x (72 fps), exact staging: directly 270, 134, 36 frames dropped; copied first 0, and 0 with
 * compact staging too (DV5 at 3x: 40 and 0 against 0; 4K 50 fps DV at 2x directly: 0). The copy costs up to 3
 * pooled 4K RGB textures (33 MB each). Tests: directExt (true or false: always).
 */
function useExt() { return pacing.directExt ?? (!!pacing.compact || !fast()); }
function hwExtCap() { const fps = effectiveFps(); return fps > 62 ? 5 : fps > 40 ? 3 : 1; }
function recycle(s: Slot) {
  fq?.drop(s);
  dropExt(s);
  if (s === firstSlot) firstSlot = null;
  if (s === refetchSlot) refetchSlot = null;
  const cap = slotCap();
  // A slot over the cap (back from many frames a second) goes with its textures: pooled, they stayed (round 27, other AI's runs).
  if (slotCount > cap) { renderer.freeSlot(s); slotCount--; return; }
  if (stagedSmaller(s)) {
    renderer.releaseRaw(s, s.kind === "rgb" ? hwRawCap() : 1);
    renderer.releaseStaged(s, cap);
  } else {
    renderer.releaseStaged(s, effectiveFps() > 40 ? 2 : 1);
  }
  free.push(s);
}

function onMessage(m: FrameMsg) {
  if (m.type === "reset") {
    releaseAllExt(); // its decoder is closed now: a picture held on to could keep all of the decoder's
    const isRefetch = !!m.refetch && first && !!current && !clockRunning();
    nativePending = null;
    clearTimeout(nativeTimer);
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
    epoch = m.epoch; eos = false; endedSent = false; starving = false; starvingSince = 0;
    firstSlot = null;
    if (isRefetch) {
      refetching = true;
      refetchSlot = null;
      readySent = false; // the frames after it are gone: video-ready again once there are some, which play() waits for
    } else {
      refetching = false;
      refetchSlot = null;
      resolveNativeWaiters();
      first = false; readySent = false;
      renderer.peaks.reset();
    }
  } else if (m.type === "eos") {
    if (m.epoch !== epoch) return;
    eos = true;
    if (refetching) { refetching = false; resolveNativeWaiters(); }
    checkReady();
  } else if (m.epoch !== epoch) { m.frame?.close(); release(m); }
  else { lastArrival = performance.now(); pending.push(m); void pump(); }
}

// --- upload ---
function takeSlot(f: Frame, needRgb: boolean): Slot | null {
  software = !f.frame;
  const kind = f.frame ? "rgb" : "planes", bytes = f.frame ? 1 : f.color.depth > 8 ? 2 : 1, inter = !!f.interleaved;
  const k = free.findIndex(s => renderer.matches(s, f.width, f.height, kind, bytes, inter));
  if (k >= 0) {
    const s = free.splice(k, 1)[0];
    if (kind === "planes") renderer.ensureRaw(s);
    else if (needRgb) renderer.ensureRgb(s);
    else if (s.rgb) renderer.releaseRaw(s, 0);
    return s;
  }
  if (slotCount < slotCap()) {
    slotCount++;
    post({ type: "size", width: f.width, height: f.height });
    return f.frame ? renderer.rgbSlot(f.width, f.height, f.color, needRgb) : renderer.planeSlot(f.width, f.height, f.color, inter);
  }
  if (free.length) { renderer.freeSlot(free.pop()!); slotCount--; return takeSlot(f, needRgb); }
  // frames kept for steps back make room for those to come
  const old = !first && upto !== null && f.pts <= upto + 1e-4 && ready.length > 1 ? ready : first && ready.length < 2 ? before : [];
  if (old.length) { recycle(old.shift()!); return takeSlot(f, needRgb); }
  return null;
}

/**
 * Hardware frames copied into WebGPU (fallback path: WebGL or directExt: false), measured once the copy is done.
 */
let copied: { s: Slot; ep: number; gen: number; t1: number; done: boolean }[] = [];
/** Room for a measurement before the next frame change, or nothing to wait for. At most 80 % of a frame is asked for: at
 * 50 or 60 fps a frame never has 10 ms plus a refresh left, and measurements would wait until the queue ran nearly dry. */
function offVsync() {
  if (!first || !clockRunning() || ready.filter(s => s.measured).length < 2) return true;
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
      if (f.preview && refetching) { pending.shift(); f.frame?.close(); release(f); continue; }
      const tr = f.frame?.colorSpace.transfer;
      const canImport = !!f.frame && !pacing.noCopy && !!pacing.importFrames && (tr === "bt709" || tr === "smpte170m");
      const directExt = canImport && useExt();
      const kind: PrepareKind = f.frame
        ? (f.color.rgbFrom ? (directExt ? "rgb-planes-ext" : "rgb-planes") : (directExt ? "rgb-ext" : "rgb"))
        : f.interleaved ? "planes-interleaved" : "planes";
      const key = kind + c.transfer;
      if (!prepared.has(key)) {
        await renderer.prepare(kind, c.transfer, hdr, FORMAT);
        prepared.add(key);
        record.timed("gamut", () => renderer.prime(c));
        continue;
      }
      // Too late to be seen: do not waste an upload on it, unless nothing newer is queued.
      if (first && pending.length > 1 && pending[1].pts < clock.at(absNow()) && clockRunning()) { pending.shift(); f.frame?.close(); release(f); stats.dropped++; stats.dropEarly++; continue; }
      if (f.frame && (!copyWindow() || (first && clockRunning() && (directExt ? extInFlight >= hwExtCap() : copied.length >= hwRawCap())))) break;
      if (!f.frame && !uploadWindow()) break;
      const needRgb = !!f.frame && !directExt;
      const s = takeSlot(f, needRgb);
      if (!s) break;
      pending.shift();
      const t0 = performance.now();
      if (f.frame && pacing.noCopy) { // decode only (diagnostics): the picture is not copied, the slot keeps an old one
        f.frame.close(); release(f); finishUpload(f, s, t0, null, true);
      } else if (directExt) {
        renderer.trimRawRgb(0); // copies pooled while there were many frames a second (see useExt)
        finishExternal(f, s, t0);
      } else if (f.frame) {
        const fr = f.frame;
        if (canImport) { stats.imported++; finishUpload(f, s, t0, () => renderer.importFrame(s, fr)); }
        else { stats.webglCopies++; const cv = record.timed("webgl", () => copier.draw(fr, f.width, f.height)); finishUpload(f, s, t0, () => renderer.device.queue.copyExternalImageToTexture({ source: cv }, { texture: s.rgb!, premultipliedAlpha: false }, [f.width, f.height])); }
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
 * Software frames upload (split-Y direct writeTexture at <=65 fps to shrink staging buffer 24.9 -> 8.3 MB;
 * single block write above 65 fps to maximize 120 Hz pacing at 72/100 fps).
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
    const fps = clock.f[F.Rate] / (grid.interval || f.dur || 1 / 24), one = fps > (pacing.uploadOneAbove ?? Infinity);
    const yBytes = ps[0].stride * ps[0].height;
    // At <=65 fps with a large Y plane (>=8 MiB, e.g. 4K), write Y directly in >4.5 MiB slices and stage only chroma
    // (8.3 MiB instead of 24.9 MiB), cutting staging buffer VRAM by 16.6 MB while staying on Chrome's >4 MiB fast path.
    if (!one && ps.length >= 2 && yBytes >= (8 << 20)) {
      const ny = Math.max(1, Math.min(Math.round(yBytes / (mb * 2 ** 20)), Math.floor(yBytes / (4.5 * 2 ** 20))));
      for (let i = 0; i < ny; i++) {
        if (!await later()) return null;
        const r0 = Math.floor(i * ps[0].height / ny), r1 = Math.floor((i + 1) * ps[0].height / ny), rows = r1 - r0;
        const data = new Uint8Array(f.memory!, ps[0].ptr + r0 * ps[0].stride, rows * ps[0].stride);
        timed(() => renderer.uploadPlaneSlice(s, 0, r0, rows, { data, stride: ps[0].stride }));
      }
      const cBase = ps[1].ptr, cSize = last.ptr + last.stride * last.height - cBase;
      const cSpan = Math.max(cSize, Math.min(writeSpan(cSize), f.memory!.byteLength - cBase));
      if (!await later()) return null;
      timed(() => renderer.writeBlock(cSpan, 0, new Uint8Array(f.memory!, cBase, cSpan)));
      timed(() => renderer.copyBlock(s, ps.slice(1).map((p, k) => ({ plane: k + 1, offset: p.ptr - cBase, stride: p.stride }))));
    } else {
      const span = Math.max(size, Math.min(writeSpan(size), f.memory!.byteLength - base)); // see writeSpan
      const n = one ? 1 : Math.max(1, Math.round(span / (mb * 2 ** 20))), piece = Math.ceil(span / n / 256) * 256, mem = new Uint8Array(f.memory!, base, span);
      for (let at = 0; at < span; at += piece) {
        if (!await later()) return null;
        timed(() => renderer.writeBlock(span, at, mem.subarray(at, Math.min(span, at + piece))));
      }
      timed(() => renderer.copyBlock(s, ps.map(p => ({ offset: p.ptr - base, stride: p.stride }))));
    }
  } else for (let k = 0; k < ps.length; k++) {
    if (mb > 0 && !await later()) return null;
    timed(() => renderer.uploadPlane(s, k, plane(k)));
  }
  return cpu;
}

/** Handles completion of measure/measureExternal, including paused native-4K refetch handoff. */
function onMeasured(s: Slot, ep: number, t1: number) {
  if (ep !== epoch) return; // one from before a seek: neither counted nor waited for
  if (performance.now() - t1 > 60) record.slow("peak readback", performance.now() - t1);
  stats.peakMs += (performance.now() - t1 - stats.peakMs) * 0.05;
  if (refetching && s === refetchSlot) {
    refetching = false;
    if (!clockRunning()) {
      const idx = ready.indexOf(s);
      if (idx >= 0) ready.splice(idx, 1);
      advanced.add(s); // preserve smoothed PeakState across resolution upgrade
      if (current && Math.abs(current.pts - s.pts) < 1e-3 && current.scene) { s.scene = current.scene; renderer.peaks.value = { ...current.scene }; } // its own scene's: frames drawn ahead may be past a cut
      present(s);
    }
    resolveNativeWaiters();
    checkReady();
    return;
  }
  checkReady();
}

/** Zero-copy hardware path: runs texture_external -> rgbPrepass -> merge/scale -> s.staged -> peakDetect in ONE submit. */
function finishExternal(f: Frame, s: Slot, t0: number) {
  const ep = f.epoch, fr = f.frame!;
  s.color = f.color; s.pts = f.pts; s.duration = f.dur;
  const gen = (gens.get(s) ?? 0) + 1;
  gens.set(s, gen); advanced.delete(s);
  stats.imported++;
  if (first && clockRunning()) longDiag.copyPhase[Math.min(8, Math.round((performance.now() - lastChange) / vsync))]++;
  if (!f.preview) {
    if (!first && !firstSlot) firstSlot = s;
    if (refetching && !refetchSlot) refetchSlot = s;
  }
  const keepPaused = !f.preview && !clockRunning() && (s === firstSlot || s === refetchSlot);
  const hold: ExtHold | null = keepPaused ? { f, busy: true, dropped: false } : null;
  if (hold) { dropExt(s); slotExt.set(s, hold); }
  const rect = stageRect(s);
  extInFlight++;
  const tc = performance.now(), at = first && clockRunning() ? absNow() : 0;
  const done = gpuSpan(SPAN.measure, () => renderer.measureExternal(s, fr, rect));
  const t1 = performance.now();
  stats.uploadMs += (t1 - t0 - stats.uploadMs) * 0.05;
  const finishGpu = (ok: boolean) => {
    extInFlight = Math.max(0, extInFlight - 1);
    if (ok && at) record.copy(at, performance.now() - tc);
    if (hold) {
      hold.busy = false;
      if (!ok || hold.dropped || closed || ep !== epoch || gen !== gens.get(s) || clockRunning() || (s !== current && s !== firstSlot && s !== refetchSlot)) {
        if (slotExt.get(s) === hold) slotExt.delete(s);
        fr.close(); release(f);
      }
    } else {
      fr.close(); release(f);
    }
    void pump();
  };
  renderer.device.queue.onSubmittedWorkDone().then(() => finishGpu(true), () => finishGpu(false));
  if (f.preview) {
    const serial = s.serial;
    done.then(() => {
      if (s.serial !== serial) return;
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
  done.then(() => onMeasured(s, ep, t1)).catch(fail);
}

/** src: puts a hardware frame's picture into the slot on the GPU (fallback path: WebGL or directExt: false). */
function finishUpload(f: Frame, s: Slot, t0: number, src: (() => void) | null, skip = false) {
  const ep = f.epoch;
  s.color = f.color; s.pts = f.pts; s.duration = f.dur;
  gens.set(s, (gens.get(s) ?? 0) + 1); advanced.delete(s);
  if (!f.preview) {
    if (!first && !firstSlot) firstSlot = s;
    if (refetching && !refetchSlot) refetchSlot = s;
  }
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
 * copyAt (default 2): while playing, a hardware picture is imported only from copyAt refreshes after a frame change until 3 before
 * the next one, so that a stall in Chrome's GPU process (10 to 50 ms) passes while the same frame stays on screen.
 */
function copyWindow() {
  if (!pacing.copyAt || !first || !clockRunning() || !current || ready.length < 2) return true;
  const rate = clock.f[F.Rate] || 1;
  const frame = (grid.interval || current.duration) * 1000 / (rate * vsync);
  if (frame < (pacing.copyMin ?? 4.5)) return true;
  const at = frame < 5.5 ? pacing.copyShort ?? 1 : pacing.copyAt;
  const since = Math.round((lastTick - lastChange) / vsync), next = ready.find(s => s.measured) ?? ready[0];
  const until = ((sched.get(next) ?? next.pts) - clock.at(toAbs(lastTick))) * 1000 / (rate * vsync);
  return since >= at && until >= 3;
}
/** Software frames mid-frame too where a frame lasts swMin refreshes or more (round 47; see render.worker.ts). */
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
  const rect = stageRect(s);
  const done = gpuSpan(SPAN.measure, () => renderer.measure(s, rect));
  // When downscaling (e.g. 4K -> 1080p), staged RGB is smaller than raw 4K planes/RGB. Release raw back to the pool right
  // after measure() submits (queue is FIFO), keeping raw on the single paused displayed frame so paused 4K resize/capture is instant.
  if (rect && s.staged && s.staged.tex !== s.rgb && stagedSmaller(s) && (clockRunning() || (s !== firstSlot && s !== refetchSlot))) {
    renderer.releaseRaw(s, s.kind === "rgb" ? hwRawCap() : 1);
  }
  done.then(() => onMeasured(s, ep, t1)).catch(fail);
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
 * stepped (4K shown at 1080p: about 170 MB, less here).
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
  stepWanted = refetching /* the frame on screen comes again first */ || !done && !(first && s?.measured);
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
  if (current) { fq?.drop(current); }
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
  W = w; H = h; viewNew = viewSized = true;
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
let sizeWanted: [number, number] | null = null, sizedAt = -Infinity, held = false, viewSized = false;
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
  if (clockRunning() && current && !hasSource(current) && !viewSized) return; // all there is of it is the part staged: the next frames have the new one
  viewSized = false;
  viewBusy++;
  redraw();
  renderer?.device.queue.onSubmittedWorkDone().then(() => { viewBusy--; }, () => { viewBusy--; });
}
function sizeCanvas() { if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; } }
function drawTo(s: Slot, advance: boolean, blend?: { s: Slot; w: number }, extFrame?: VideoFrame, keepStage = false) {
  if (!W || !H) return;
  sizeCanvas();
  fq?.size(W, H);
  const view = canvasTexture().createView();
  renderer.draw(s, view, FORMAT, W, H, fit(s), { advance, dither: 1 / 255, blend, extFrame, keepStage });
  overlay(view, s, blend);
  if (fq && !tq) (fq as FrameQueue).showDrawn();
}
/** Renders a frame ahead into the frame queue. Frames go in order: scene state advances here. */
function prerender(q: FrameQueue | TextureQueue, s: Slot) {
  q.size(W, H);
  const view = (tq ? tq.target(s, outKey(s)) : canvasTexture()).createView();
  renderer.draw(s, view, FORMAT, W, H, fit(s), { advance: !advanced.has(s), dither: 1 / 255 });
  overlay(view, s);
  advanced.add(s);
  q.keep(s, outKey(s), renderer.device.queue.onSubmittedWorkDone());
}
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
    if (tq) { gpuSpan(SPAN.present, () => tq!.show(s, outKey(s))); tq.drop(s); } else fq.show(s, outKey(s));
    if (!deferPump) void pump();
    return;
  }
  if (fq && first && clockRunning()) fq.misses++;
  // Not rendered ahead, and a blend covers this refresh: drawn into the canvas it would be drawn over at once (as in
  // render.worker.ts, round 33). Only its scene state advances.
  if (cover && visible && warm && W && H) {
    try { if (!advanced.has(s)) renderer.advanceScene(s); } catch (e) { fail(e); }
    advanced.add(s);
    stats.coveredSkips++;
    if (!deferPump) void pump();
    return;
  }
  gpuSpan(SPAN.present, () => {
    const ext = slotExt.get(s)?.f.frame; // paused: its source, for a picture larger than the staged one
    try { if (visible || !warm) record.timed("draw", () => drawTo(s, !advanced.has(s), undefined, ext, !clockRunning() && (renderer.hasRaw(s) || !!ext))); } catch (e) { fail(e); }
    advanced.add(s);
  });
  if (!deferPump) void pump();
}
function redraw() {
  if (!current || !renderer || closed) return;
  // a size waits for a refresh before which nothing was drawn (held): drawn with it then. Else, redrawn between any two refreshes, it never came
  if (sizeWanted && warm) { viewNew = true; return; }
  const rect = fit(current);
  const extFrame = slotExt.get(current)?.f.frame;
  const keepStage = !clockRunning() && (renderer.hasRaw(current) || !!extFrame);
  try { drawTo(current, false, undefined, extFrame, keepStage); shownSub(current); } catch (e) { fail(e); }
  if (!clockRunning() && needsNative(current, rect)) scheduleNative(current.pts, false);
}

/** What comes next: pictures ahead, then the next upload. For a WebGPU canvas in a task of its own: render.worker.ts drawAhead. */
function drawAhead(blend: boolean) {
  if (closed) return;
  if (fq && clockRunning() && visible && warm && !moving()) // keep the queue full: the next frames, in order, once measured
    for (let k = 0; k < Math.min(ready.length, pacing.queue!); k++) {
      const s = ready[k];
      if (!s.measured) break;
      if (!fq.has(s, outKey(s))) {
        prerender(fq, s);
        if (!blend && !stagedSmaller(s) && renderer.hasRaw(s)) renderer.releaseStaged(s, effectiveFps() > 40 ? 2 : 1);
      }
    }
  if (copied.length || pending.length) void pump();
}
let wasRunning = false;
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
  if (wasRunning && !running && current) { if (needsNative(current, fit(current))) scheduleNative(current.pts, false); } // paused on a frame staged before the window grew, or the view changed
  wasRunning = running;
  if (running) {
    if (slotExt.size) releaseAllExt();
    if (current && renderer.hasRaw(current) && current.staged && current.staged.tex !== current.rgb && stagedSmaller(current)) {
      renderer.releaseRaw(current, current.kind === "rgb" ? hwRawCap() : 1);
    }
  }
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
  // frame blending: a refresh that straddles a frame change shows both, by their share of it. Also at a refresh that has just
  // changed frames, where a frame lasts under 2 refreshes (simulated judder, 50 fps at 60 Hz: 0.11 ms with, 5.2 ms without;
  // 23.976 fps at 41 Hz: 0.31 and 2.4 ms). Known before the frame change, which a blend then covers.
  const w = blend && (current || due) && ready.length && ready[0].measured && visible && warm ? blendShare(gridT(ready[0]), len(ready[0]), m, step) : 0;
  const blendNow = w > 0 && w < 1;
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
  if (due) viewNew = viewSized = false; else drawView();
  if (blendNow && current) { try { drawTo(current, false, { s: ready[0], w }); } catch (e) { fail(e); } stats.blends++; }
  else if (!due && running) stats.repeated++;
  if (pacing.later ?? !!tq) void nextTask().then(() => drawAhead(blend)); else drawAhead(blend);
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
    queue: ready.length + pending.length, outTex: tq?.textures ?? 0, lastPts: current?.pts ?? NaN, clock: clock?.now() ?? NaN, at: absNow(), size: [W, H], subs: subs?.held ?? null,
    map: m ? { exposure: m.exposure, inputMax: m.tone.inputMax, outputMax: m.tone.outputMax, kneeIn: m.kneeIn, peak: renderer.peaks.value && { ...renderer.peaks.value } } : null,
    hdrOut: `${hdrOut.white}/${hdrOut.transfer}`, deband: renderer?.deband ?? false,
  } });
}

/** Reads back the displayed frame, scaled to the given size (for tests and screenshots). */
async function capture(m: Extract<RenderIn, { type: "capture" }>) {
  const s = current;
  if (!s) { post({ type: "capture", id: m.id, width: 0, height: 0, pts: NaN, data: new ArrayBuffer(0) }); return; }
  const w = m.width || s.width, h = m.height || s.height;
  // Paused capture above staged size: refetch native frame from the in-memory I/O cache before capturing.
  if (!clockRunning() && needsNative(s, { x: 0, y: 0, w, h })) {
    await waitNative(s.pts);
    if (current && current !== s) return capture(m);
  }
  const format: GPUTextureFormat = m.float ? "rgba32float" : "rgba8unorm", d = renderer.device, bpp = m.float ? 16 : 4;
  const hasExt = slotExt.has(s);
  const kind: PrepareKind = s.kind === "rgb"
    ? (s.color.rgbFrom ? (hasExt ? "rgb-planes-ext" : "rgb-planes") : (hasExt ? "rgb-ext" : "rgb"))
    : s.interleaved ? "planes-interleaved" : "planes";
  await renderer.prepare(kind, s.color.color.transfer, true, format);
  if (current !== s) return capture(m);
  const row = Math.ceil((w * bpp) / 256) * 256, pts = s.pts;
  const rect = { x: 0, y: 0, w, h };
  const map = await renderer.mapAt(s, rect, slotExt.get(s)?.f.frame); // HDR peaks measured at this size, as mpv would
  if (current !== s) return capture(m);
  const tex = d.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  renderer.draw(s, tex.createView(), format, w, h, rect, { advance: false, map, extFrame: slotExt.get(s)?.f.frame });
  const b = d.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), e = d.createCommandEncoder();
  e.copyTextureToBuffer({ texture: tex }, { buffer: b, bytesPerRow: row }, [w, h]);
  d.queue.submit([e.finish()]);
  await b.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(b.getMappedRange()), out = new Uint8Array(w * h * bpp);
  for (let y = 0; y < h; y++) out.set(src.subarray(y * row, y * row + w * bpp), y * w * bpp);
  b.destroy();
  tex.destroy();
  renderer.trimTransient(true);
  post({ type: "capture", id: m.id, width: w, height: h, pts, data: out.buffer }, [out.buffer]);
}
