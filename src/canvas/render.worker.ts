// Uploads frames, measures them, and presents each at the right display refresh, following the shared audio clock.
import { absNow, ClockView, F, I, setClockOffset, toAbs } from "../core/shared.ts";
import { Renderer, type PlaneData, type Slot, wrapLut } from "../color/renderer.ts";
import type { FrameMsg } from "./decode.worker.ts";
import { blendShare, CadenceLock, DisplaySync, FrameGrid, Hysteresis, isDue } from "./cadence.ts";

export interface RenderInit { type: "init"; canvas: OffscreenCanvas; ctrl: SharedArrayBuffer; frames: MessagePort; width: number; height: number; pixelAspect: number; emulate?: boolean; testProfile?: boolean; testPacing?: { lock?: boolean; hyst?: number; ahead?: boolean; budget?: number; defer?: boolean; noWait?: boolean; noGrid?: boolean; noDisplayGrid?: boolean; dsync?: boolean; dsyncVsync?: number; queue?: number; split?: boolean; spread?: boolean; adapt?: boolean; blend?: boolean | "auto"; vdrop?: boolean; maxChange?: number; snap?: boolean; hwCopy?: "frame"; noCopy?: boolean; copyAt?: number; copyMin?: number } }
export type RenderIn = RenderInit | { type: "resize"; width: number; height: number } | { type: "visible"; value: boolean } | { type: "stats"; id: number; log: boolean } | { type: "capture"; id: number; width: number; height: number; float: boolean } | { type: "clock"; sent: number } | { type: "clock-offset"; ms: number } | { type: "close" };
export interface RenderStats {
  shown: number; dropped: number; repeated: number; lockSnaps: number; pacing: NonNullable<RenderInit["testPacing"]>; longDiag: { phase: number[]; sinceFrame: number[]; sinceFrameAll: number[]; copyPhase: number[]; len: number[] }; adapter: { vendor: string; architecture: string; description: string; powerPreference: string | null } | null; frameQueue: { hits: number; misses: number; notDone: number; marginP1: number | null } | null; dsync: { on: boolean; speed: number; audio: number; avdMs: number; resyncs: number; starts: number; drops: number }; adapt: { low: boolean; switches: number } | null; blends: number; ahead: { copies: number; fallbacks: number; jobs: number; overBudget: number }; presentGpu: ReturnType<typeof presentTiming>; vsyncMs: number; tickJitter: { p50: number; p99: number; onGrid: number } | null; queue: number; ticks: number; longTicks: number; uploadMs: number; peakMs: number;
  lastPts: number; clock: number /* media clock, and time, at the moment of these numbers */; at: number; map: { exposure: number; inputMax: number; outputMax: number; kneeIn: number; peak: unknown } | null; errors: string[];
  gpu: Record<string, { n: number; avg: number; max: number }> | null; tickWork: { avg: number; p99: number; max: number } | null;
 slow: [number, string, number][]; log: Float64Array | null; // triples: pts, expected presentation time (absolute ms), media clock at that time
}
export type RenderOut =
  | { type: "ready"; adapter: string }
  | { type: "clock"; sent: number; worker: number }
  | { type: "video-ready"; epoch: number; pts: number }
  | { type: "preview"; epoch: number; pts: number }
  | { type: "first"; epoch: number; pts: number } // the frame at the seek target is on screen
  | { type: "size"; width: number; height: number }
  | { type: "ended"; epoch: number }
  | { type: "starving"; epoch: number; value: boolean }
  | { type: "stats"; id: number; stats: RenderStats }
  | { type: "capture"; id: number; width: number; height: number; pts: number; data: ArrayBuffer }
  | { type: "error"; message: string } | { type: "lost"; message: string };

type Frame = Extract<FrameMsg, { type: "frame" }>;
const MAX_SLOTS = 6, post = (m: RenderOut, t: Transferable[] = []) => (postMessage as any)(m, t);
const fail = (e: unknown) => post({ type: "error", message: String((e as Error)?.message ?? e) });

/**
 * Frame queue (test switch queue: depth): frames are rendered ahead into a second canvas and taken out as ImageBitmaps; the
 * vsync tick hands the due one to the visible canvas (bitmaprenderer), which needs no GPU work of ours at that moment, so a
 * GPU held by another program delays only the rendering ahead, not the frame change. Like mpv's swapchain depth.
 */
let bctx: ImageBitmapRenderingContext | null = null, gcanvas: OffscreenCanvas | null = null;
const bitmaps = new WeakMap<Slot, { bmp: ImageBitmap; key: string; done: number }>();
const queue = { hits: 0, misses: 0, notDone: 0, margins: [] as number[] };
let canvas: OffscreenCanvas, ctx: GPUCanvasContext, renderer: Renderer, clock: ClockView, frames: MessagePort, emulate = false;
const FORMAT: GPUTextureFormat = "bgra8unorm";
let epoch = -1, eos = false, first = false, readySent = false, endedSent = false, starving = false, starvingSince = 0;
let pending: Frame[] = [], ready: Slot[] = [], free: Slot[] = [], current: Slot | null = null, slotCount = 0, uploading = false;
let prepared = new Set<string>(), closed = false, warm = false, visible = true;
let pixelAspect = 1, W = 0, H = 0, vsync = 16.7, lastTick = 0, pacing: NonNullable<RenderInit["testPacing"]> = {};
/** Cadence lock, on unless the test switch turns it off (lock: false); see cadence.ts. */
/**
 * Default pacing (load tests 5 to 11 on 60 to 165 Hz): mpv's display-resample with frame blending only where no whole cadence
 * exists, three frames rendered ahead, and hardware pictures copied mid-frame, where a stall in Chrome's copy (10 to 50 ms at
 * 4K) passes while the same picture stays on screen (load tests 8 to 11; see copyWindow). Tests turn each off with blend:
 * false, queue: 0, copyAt: 0.
 */
const PACING: NonNullable<RenderInit["testPacing"]> = { blend: "auto", queue: 3, copyAt: 2, copyMin: 5.5 };
const lock = new CadenceLock();
/** Frame times on a steady grid (container rounding removed), what a running clock chooses frames by; see cadence.ts. */
const grid = new FrameGrid(), sched = new WeakMap<Slot, number>();
/** Refresh times on a steady grid too: frames are chosen for the fitted vsync time (test switch noDisplayGrid: the raw one). */
const dgrid = new FrameGrid(1), jitter: number[] = [];
/** Display sync (test switch dsync: true), on once the refresh grid has held for a second; see cadence.ts. */
let dsync = new DisplaySync();
/** ExoPlayer's vsync hysteresis (test switch snap); see cadence.ts. */
const hyst = new Hysteresis();
let dsyncVs = 0, dsyncLost = 0, lastLongTick = 0;
// Where long ticks fall (diagnostics): refreshes since the last frame change, and ms since the last decoded frame arrived,
// at the tick before each gap; "all" is the same for every tick, the baseline a cause unrelated to frames would follow.
let lastArrival = 0, lastChange = 0;
const SINCE = [5, 10, 20, 40], longDiag = { phase: new Array(9).fill(0), sinceFrame: new Array(5).fill(0), sinceFrameAll: new Array(5).fill(0), copyPhase: new Array(9).fill(0), len: new Array(9).fill(0) };
const sinceBin = (ms: number) => { const k = SINCE.findIndex(x => ms < x); return k < 0 ? SINCE.length : k; };
/** Render-ahead (test switch): frames are rendered to the output size ahead of time by jobs that run right after a
 * vsync within a GPU budget; the vsync tick itself only copies a finished image to the canvas. */
type Job = { s: Slot; gen: number; ep: number; t1: number };
const gens = new WeakMap<Slot, number>(), outs = new WeakMap<Slot, { tex: GPUTexture; key: string }>(), advanced = new WeakSet<Slot>();
let measureJobs: Job[] = [];
const ahead = { copies: 0, fallbacks: 0, jobs: 0, overBudget: 0 };
const outKey = (s: Slot) => `${W}x${H}:${gens.get(s)}`;
const deltas: number[] = [], work: number[] = [];
/**
 * GPU timing (with profiling): empty timestamped passes before and after each present, frame copy and measurement.
 * GPU and CPU clocks are matched by the smallest submit-to-start gap within 3 s (the queue was idle then); a window, not
 * one minimum over the session, because the two clocks drift apart. Reset with each seek or new file.
 */
let marks: { qs: GPUQuerySet; resolve: GPUBuffer; free: GPUBuffer[] } | null = null;
const SPAN = { present: 0, copy: 1, measure: 2 } as const;
let spans: [number, number, number, number][] = []; // [kind, cpu submit ms, gpu start ms, gpu end ms]
const gaps: [number, number][] = []; // long ticks: [previous tick, late tick] (worker ms)
function mark(e: GPUCommandEncoder, at: number) { e.beginComputePass({ timestampWrites: { querySet: marks!.qs, beginningOfPassWriteIndex: at, endOfPassWriteIndex: at + 1 } }).end(); }
/** Runs f between two timestamp marks when timing is on (playing, visible, profiling). */
function gpuSpan<T>(kind: number, f: () => T): T {
  if (!marks || !first || !clockRunning() || !visible || !warm) return f();
  const d = renderer.device, m = marks, t0 = performance.now();
  let e = d.createCommandEncoder(); mark(e, 0); d.queue.submit([e.finish()]);
  const r = f();
  const rb = m.free.pop() ?? d.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), ep = epoch;
  e = d.createCommandEncoder(); mark(e, 2); e.resolveQuerySet(m.qs, 0, 4, m.resolve, 0); e.copyBufferToBuffer(m.resolve, 0, rb, 0, 32); d.queue.submit([e.finish()]);
  rb.mapAsync(GPUMapMode.READ).then(() => {
    const t = new BigInt64Array(rb.getMappedRange());
    if (ep === epoch) { spans.push([kind, t0, Number(t[0]) / 1e6, Number(t[3]) / 1e6]); if (spans.length > 8192) spans.shift(); }
    rb.unmap(); m.free.push(rb);
  }, () => {});
  return r;
}
function presentTiming() {
  const pres = spans.filter(x => x[0] === SPAN.present);
  if (pres.length < 10) return null;
  const wait: number[] = [], done: number[] = [], late = { copy: 0, measure: 0, other: 0 };
  let lo = 0;
  for (const [, c, g0, g1] of pres) {
    while (spans[lo][1] < c - 3000) lo++;
    let off = Infinity;
    for (let k = lo; k < spans.length && spans[k][1] < c + 3000; k++) off = Math.min(off, spans[k][2] - spans[k][1]);
    wait.push(g0 - c - off); done.push(g1 - c - off);
    if (g1 - c - off > 8.3) { // what was on the GPU between this present's submit and its start
      const by = spans.find(x => x[0] !== SPAN.present && x[3] > c + off && x[2] < g0);
      late[by ? (by[0] === SPAN.copy ? "copy" : "measure") : "other"]++;
    }
  }
  wait.sort((a, b) => a - b); done.sort((a, b) => a - b);
  const q = (a: number[], f: number) => +a[Math.floor(a.length * f)].toFixed(2), span = (k: number) => { const a = spans.filter(x => x[0] === k).map(x => x[3] - x[2]).sort((a, b) => a - b); return a.length ? { n: a.length, p50: q(a, 0.5), p90: q(a, 0.9), p99: q(a, 0.99) } : null; };
  // long ticks: was our copy or measurement on the GPU while refreshes were missed (from a vsync after the last tick on)?
  const longBehind = { copy: 0, measure: 0, none: 0 };
  for (const [a, b] of gaps) {
    let off = Infinity;
    for (const x of spans) if (Math.abs(x[1] - b) < 3000) off = Math.min(off, x[2] - x[1]);
    if (!Number.isFinite(off)) continue;
    const by = spans.find(x => x[0] !== SPAN.present && x[3] - off > a + vsync && x[2] - off < b);
    longBehind[by ? (by[0] === SPAN.copy ? "copy" : "measure") : "none"]++;
  }
  return { longBehind, n: done.length, waitP50: q(wait, 0.5), waitP99: q(wait, 0.99), doneP50: q(done, 0.5), doneP90: q(done, 0.9), doneP99: q(done, 0.99), over6: +(done.filter(v => v > 6).length / done.length).toFixed(3), over8: +(done.filter(v => v > 8.3).length / done.length).toFixed(3), lateBehind: late, copyGpu: span(SPAN.copy), measureGpu: span(SPAN.measure) };
}
const stats = { shown: 0, dropped: 0, repeated: 0, blends: 0, ticks: 0, longTicks: 0, uploadMs: 0, peakMs: 0, errors: [] as string[] };
const LOG = 65536, log = new Float64Array(LOG * 3);
let logN = 0;
/** Slow operations, for diagnosing stutter: [absolute ms, what, duration ms]. */
const slow: [number, string, number][] = [];
function timed<T>(what: string, f: () => T, limit = 12): T {
  const t = performance.now(), r = f(), d = performance.now() - t;
  if (d > limit) { slow.push([Math.round(absNow()), what, Math.round(d)]); if (slow.length > 400) slow.shift(); }
  return r;
}

onmessage = ({ data: m }: MessageEvent<RenderIn>) => {
  if (m.type === "init") init(m).catch(fail);
  else if (m.type === "clock") post({ type: "clock", sent: m.sent, worker: performance.now() });
  else if (m.type === "clock-offset") setClockOffset(m.ms);
  else if (m.type === "resize") { W = m.width; H = m.height; redraw(); }
  else if (m.type === "visible") { visible = m.value; if (visible) redraw(); }
  else if (m.type === "stats") sendStats(m.id, m.log);
  else if (m.type === "capture") capture(m).catch(fail);
  else { closed = true; for (const f of pending) f.frame?.close(); renderer?.destroy(); setTimeout(() => close(), 20); }
};

async function init(m: RenderInit) {
  canvas = m.canvas; W = m.width; H = m.height; emulate = !!m.emulate; pacing = { ...PACING, ...m.testPacing };
  dsync = new DisplaySync({ edge: pacing.blend === "auto" ? "pattern" : !!pacing.blend, mode: pacing.vdrop ? "vdrop" : "resample", ...(pacing.maxChange ? { maxChange: pacing.maxChange } : {}) });
  if (m.pixelAspect > 0.1 && m.pixelAspect < 10) pixelAspect = m.pixelAspect;
  clock = new ClockView(m.ctrl);
  frames = m.frames;
  const lut = wrapLut(await (await import(/* @vite-ignore */ new URL("/wasm/lut.mjs", self.location.origin).href)).default());
  renderer = await Renderer.create(lut, { emulate, split: !!m.testPacing?.split, spread: !!m.testPacing?.spread, profile: !!m.testProfile || !!m.testPacing?.ahead, onError: e => { if (stats.errors.length < 20) stats.errors.push(e); }, onLost: r => post({ type: "lost", message: r }) });
  if (pacing.queue) { bctx = canvas.getContext("bitmaprenderer")!; gcanvas = new OffscreenCanvas(Math.max(W, 1), Math.max(H, 1)); ctx = gcanvas.getContext("webgpu")!; }
  else ctx = canvas.getContext("webgpu")!;
  if ((m.testProfile || m.testPacing?.ahead) && renderer.device.features.has("timestamp-query"))
    marks = { qs: renderer.device.createQuerySet({ type: "timestamp", count: 4 }), resolve: renderer.device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }), free: [] };
  ctx.configure({ device: renderer.device, format: FORMAT, alphaMode: "opaque", usage: GPUTextureUsage.RENDER_ATTACHMENT | (pacing.ahead ? GPUTextureUsage.COPY_DST : 0) });
  frames.onmessage = ({ data }: MessageEvent<FrameMsg>) => onMessage(data);
  requestAnimationFrame(tick);
  post({ type: "ready", adapter: "" });
}

function release(f: Frame) { frames.postMessage({ type: "release", slot: f.slot, epoch: f.epoch }); }
function recycle(s: Slot) { const b = bitmaps.get(s); if (b) { b.bmp.close(); bitmaps.delete(s); } free.push(s); }

function onMessage(m: FrameMsg) {
  if (m.type === "reset") {
    for (const f of pending) { f.frame?.close(); release(f); }
    pending = [];
    for (const s of ready) recycle(s);
    ready = [];
    copied = [];
    grid.reset();
    spans = []; gaps.length = 0;
    measureJobs = [];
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
let gl: WebGL2RenderingContext | null = null, glCanvas: OffscreenCanvas;
/** VideoFrame to RGBA8 without color conversion by the browser (nonlinear RGB of the stream). */
function drawVideoFrame(f: VideoFrame, w: number, h: number): OffscreenCanvas {
  if (!gl) {
    glCanvas = new OffscreenCanvas(w, h);
    gl = glCanvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, desynchronized: false })!;
    const sh = (type: number, src: string) => { const s = gl!.createShader(type)!; gl!.shaderSource(s, src); gl!.compileShader(s); return s; };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, "#version 300 es\nvoid main(){vec2 p=vec2(gl_VertexID&1,gl_VertexID>>1)*4.-1.;gl_Position=vec4(p,0,1);}"));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float;uniform sampler2D t;out vec4 o;void main(){ivec2 s=textureSize(t,0);o=texelFetch(t,ivec2(gl_FragCoord.x,float(s.y)-gl_FragCoord.y),0);}"));
    gl.linkProgram(p);
    gl.useProgram(p);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  }
  if (glCanvas.width !== w || glCanvas.height !== h) { glCanvas.width = w; glCanvas.height = h; }
  gl.viewport(0, 0, w, h);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, f);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  return glCanvas;
}

function takeSlot(f: Frame): Slot | null {
  const kind = f.frame ? "rgb" : "planes", bytes = f.frame ? 1 : f.color.depth > 8 ? 2 : 1, inter = !!f.interleaved;
  const k = free.findIndex(s => renderer.matches(s, f.width, f.height, kind, bytes, inter));
  if (k >= 0) return free.splice(k, 1)[0];
  if (slotCount < MAX_SLOTS) {
    slotCount++;
    post({ type: "size", width: f.width, height: f.height });
    return f.frame ? renderer.rgbSlot(f.width, f.height, f.color) : renderer.planeSlot(f.width, f.height, f.color, inter);
  }
  if (free.length) { renderer.freeSlot(free.pop()!); slotCount--; return takeSlot(f); }
  return null;
}

/**
 * Hardware frames copied into WebGPU, measured once the copy is done. The copy sometimes waits 30 to 45 ms for Chrome's GPU
 * process (every 5 to 10 frames on the test machine, whatever the source: WebGL canvas or VideoFrame); measuring right behind
 * it would hold the queue longer still, past the next present. done: the queue has finished the copy.
 */
let copied: { s: Slot; ep: number; gen: number; t1: number; done: boolean }[] = [];
/** Room for a measurement before the next frame change, or nothing to wait for. */
function offVsync() {
  if (!first || !clockRunning() || ready.filter(s => s.measured).length < 2) return true;
  return (ready[0].pts - clock.at(absNow())) * 1000 > (renderer.cost("measure") ?? 10) + vsync;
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
        timed("gamut", () => renderer.prime(c));
        continue;
      }
      // Too late to be seen: do not waste an upload on it, unless nothing newer is queued.
      if (first && pending.length > 1 && pending[1].pts < clock.at(absNow()) && clockRunning()) { pending.shift(); f.frame?.close(); release(f); stats.dropped++; continue; }
      if (f.frame && !copyWindow()) break;
      const s = takeSlot(f);
      if (!s) break;
      pending.shift();
      const t0 = performance.now();
      if (f.frame && pacing.noCopy) { // decode only (diagnostics): the picture is not copied, the slot keeps an old one
        f.frame.close(); release(f); finishUpload(f, s, t0, null, true);
      } else if (f.frame) {
        finishUpload(f, s, t0, pacing.hwCopy === "frame" ? f.frame : timed("webgl", () => drawVideoFrame(f.frame!, f.width, f.height)));
      } else finishUpload(f, s, t0, null);
    }
  } catch (e) { fail(e); } finally { uploading = false; }
}
/** src: the picture to copy (WebGL canvas, or with hwCopy "frame" the VideoFrame itself, colors converted by Chrome). */
function finishUpload(f: Frame, s: Slot, t0: number, src: OffscreenCanvas | VideoFrame | null, skip = false) {
  const ep = f.epoch;
  s.color = f.color; s.pts = f.pts; s.duration = f.dur;
  gens.set(s, (gens.get(s) ?? 0) + 1); advanced.delete(s);
  if (src) {
    if (first && clockRunning()) longDiag.copyPhase[Math.min(8, Math.round((performance.now() - lastChange) / vsync))]++;
    gpuSpan(SPAN.copy, () => renderer.device.queue.copyExternalImageToTexture({ source: src }, { texture: s.rgb!, premultipliedAlpha: false }, [f.width, f.height]));
  } else if (!skip) timed("upload", () => renderer.uploadPlanes(s, f.planes!.map((p): PlaneData => ({ data: new Uint8Array(f.memory!, p.ptr, p.stride * p.height), stride: p.stride }))));
  // A hardware frame goes back to the decoder only once the GPU has copied it. Given back at once, the decoder reuses
  // the picture while the copy is still queued, and Chrome then holds WebGPU's queue for 30 to 45 ms, every 5 to 10 frames.
  if (src) renderer.device.queue.onSubmittedWorkDone().then(() => { f.frame!.close(); release(f); }, () => { f.frame!.close(); release(f); });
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
  if (pacing.ahead && pacing.defer && first && clockRunning()) { s.measured = false; s.peak = null; measureJobs.push({ s, gen: gens.get(s)!, ep, t1 }); }
  else if (src && first && clockRunning() && !pacing.noWait && !pacing.spread) {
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
 * Only where a frame lasts copyMin refreshes or more (default 5.5: 24 fps at 144 Hz and up), and never while fewer than 2
 * frames are ready. At 120 Hz (5 refreshes a frame) load test 9 found the opposite: a stall that starts 2 refreshes in runs
 * past the next change (75 broken frames in a minute), at 1 refresh in still 12, while copying at the change left 4 to 5
 * refreshes for it (3 and 0 in two runs). Frame length is the fitted grid interval: some MKV muxes give one packet in eight
 * the duration of 2 or 4 frames (a B-frame pyramid in decode order) while the time stamps sit on a steady grid.
 */
function copyWindow() {
  if (!pacing.copyAt || !first || !clockRunning() || !current || (grid.interval || current.duration) * 1000 < (pacing.copyMin ?? 4) * vsync || ready.length < 2) return true;
  const since = Math.round((lastTick - lastChange) / vsync), next = ready.find(s => s.measured) ?? ready[0];
  const until = ((sched.get(next) ?? next.pts) - clock.at(toAbs(lastTick))) * 1000 / vsync;
  return since >= pacing.copyAt && until >= 3;
}
/** Where a frame will be drawn, so that the upload stages it (all the work before the color map) once, off the vsync. */
const stageRect = (s: Slot) => W && H ? fit(s) : undefined;
function startMeasure(s: Slot, ep: number, t1: number) {
  gpuSpan(SPAN.measure, () => renderer.measure(s, stageRect(s))).then(() => {
    if (performance.now() - t1 > 60) slow.push([Math.round(absNow()), "peak readback", Math.round(performance.now() - t1)]);
    stats.peakMs += (performance.now() - t1 - stats.peakMs) * 0.05;
    if (ep === epoch) checkReady();
  }).catch(fail);
}
/** Runs queued GPU work right after a vsync, within a budget of the refresh interval (render-ahead switch). */
function background(m: number) {
  // Until the next new frame is due only the canvas copy needs the GPU queue; leave a margin of 30 % of a refresh.
  const next0 = ready[0], until = next0 ? Math.floor((next0.pts - m) * 1000 / vsync) : 1;
  let budget = vsync * Math.max(pacing.budget ?? 0.7, until - 0.3), any = false;
  const cost = (name: string) => renderer.cost(name) ?? 4;
  for (;;) {
    // the next frame to render ahead: the earliest ready one without a current image; frames go in order (scene state)
    const next = ready.find(s => outs.get(s)?.key !== outKey(s));
    const job = measureJobs[0];
    let did = false;
    if (next && next.measured && !advanced.has(next)) {
      const c = cost("draw");
      if (any && c > budget) break;
      let o = outs.get(next);
      if (!o || o.tex.width !== W || o.tex.height !== H) { o?.tex.destroy(); o = { tex: renderer.device.createTexture({ size: [W, H], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }), key: "" }; outs.set(next, o); }
      renderer.draw(next, o.tex.createView(), FORMAT, W, H, fit(next), { advance: true, dither: 1 / 255 });
      o.key = outKey(next); advanced.add(next);
      budget -= c; did = true;
    } else if (job) {
      if (job.gen !== gens.get(job.s) || job.ep !== epoch) { measureJobs.shift(); continue; }
      const c = cost("measure");
      if (any && c > budget) break;
      measureJobs.shift();
      startMeasure(job.s, job.ep, job.t1);
      budget -= c; did = true;
    }
    if (!did) break;
    any = true; ahead.jobs++;
    if (budget < 0) ahead.overBudget++;
  }
}

function checkReady() {
  if (closed) return;
  if (!first && ready.length && ready[0].measured) {
    first = true;
    const s = ready.shift()!;
    present(s);
    post({ type: "first", epoch, pts: s.pts });
    if (!warm) warmUp().catch(fail);
  }
  if (first && warm && !readySent && (ready.filter(s => s.measured).length >= 4 || (eos && !pending.length && ready.every(s => s.measured)))) {
    readySent = true;
    post({ type: "video-ready", epoch, pts: current?.pts ?? 0 });
  } else if (!first && eos && !pending.length && !ready.length && !readySent) {
    readySent = true; first = true; // nothing to show at this position
    post({ type: "video-ready", epoch, pts: NaN });
  }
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
function fit(s: Slot) {
  const sw = s.width * pixelAspect, k = Math.min(W / sw, H / s.height), w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(s.height * k));
  return { x: Math.round((W - w) / 2), y: Math.round((H - h) / 2), w, h };
}
function drawTo(s: Slot, advance: boolean, blend?: { s: Slot; w: number }) {
  if (!W || !H) return;
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  if (gcanvas && (gcanvas.width !== W || gcanvas.height !== H)) { gcanvas.width = W; gcanvas.height = H; }
  renderer.draw(s, ctx.getCurrentTexture().createView(), FORMAT, W, H, fit(s), { advance, dither: 1 / 255, blend });
  if (bctx) bctx.transferFromImageBitmap(gcanvas!.transferToImageBitmap());
}
/** Renders a frame ahead into an ImageBitmap (frame queue switch). Frames go in order: scene state advances here. */
function prerender(s: Slot) {
  if (gcanvas!.width !== W || gcanvas!.height !== H) { gcanvas!.width = W; gcanvas!.height = H; }
  renderer.draw(s, ctx.getCurrentTexture().createView(), FORMAT, W, H, fit(s), { advance: !advanced.has(s), dither: 1 / 255 });
  advanced.add(s);
  const b = { bmp: gcanvas!.transferToImageBitmap(), key: outKey(s), done: NaN };
  bitmaps.get(s)?.bmp.close();
  bitmaps.set(s, b);
  renderer.device.queue.onSubmittedWorkDone().then(() => { b.done = performance.now(); }, () => {});
}
function present(s: Slot) {
  if (current && current !== s) recycle(current);
  current = s;
  const b = bctx ? bitmaps.get(s) : undefined;
  if (bctx && b && b.key === outKey(s) && visible && warm) {
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    bctx.transferFromImageBitmap(b.bmp);
    bitmaps.delete(s);
    queue.hits++;
    if (Number.isNaN(b.done)) queue.notDone++; else { queue.margins.push(performance.now() - b.done); if (queue.margins.length > 4096) queue.margins.shift(); }
    void pump();
    return;
  }
  if (bctx && first && clockRunning()) queue.misses++;
  gpuSpan(SPAN.present, () => {
    const o = pacing.ahead ? outs.get(s) : undefined;
    if (o && o.key === outKey(s) && visible && warm) {
      if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
      const e = renderer.device.createCommandEncoder();
      e.copyTextureToTexture({ texture: o.tex }, { texture: ctx.getCurrentTexture() }, [W, H]);
      renderer.device.queue.submit([e.finish()]);
      ahead.copies++;
    } else {
      if (pacing.ahead) ahead.fallbacks++;
      try { if (visible || !warm) timed("draw", () => drawTo(s, !advanced.has(s))); } catch (e) { fail(e); }
      advanced.add(s);
    }
  });
  void pump();
}
function redraw() { if (current && renderer && !closed) try { drawTo(current, false); } catch (e) { fail(e); } }

function tick(t: number) {
  if (closed) return;
  requestAnimationFrame(tick);
  stats.ticks++;
  if (lastTick) {
    const d = t - lastTick;
    if (d > 2 && d < 100) { deltas.push(d); if (deltas.length > 61) deltas.shift(); if (deltas.length > 10 && stats.ticks % 8 === 0) vsync = [...deltas].sort((a, b) => a - b)[deltas.length >> 1]; }
    const bin = sinceBin(lastTick - lastArrival);
    if (first) longDiag.sinceFrameAll[bin]++;
    if (d > vsync * 1.6 && first) { longDiag.phase[Math.min(8, Math.round((lastTick - lastChange) / vsync))]++; longDiag.len[Math.min(8, Math.round(d / vsync))]++; longDiag.sinceFrame[bin]++; }
    if (d > vsync * 1.6) { stats.longTicks++; lastLongTick = t; gaps.push([lastTick, t]); if (gaps.length > 2048) gaps.shift(); if (d > 80) slow.push([Math.round(absNow()), "tick gap", Math.round(d)]); }
  }
  const prevTick = lastTick || t;
  lastTick = t;
  const ts = dgrid.next(t, vsync);
  jitter.push(t - ts); if (jitter.length > 2048) jitter.shift();
  if (!first) { renderer?.flushHeld(); checkReady(); return; }
  const at = toAbs(pacing.noDisplayGrid ? t : ts) + vsync, running = clockRunning();
  let m = clock.at(at);
  const real = m;
  // display sync needs a refresh grid that has held for a second; once on, it keeps the last interval through 2 s without one
  const fit = dgrid.held * dgrid.interval > 1000 ? dgrid.interval : 0;
  if (fit) { dsyncVs = fit; dsyncLost = 0; } else if (dsync.on && dsyncVs) { dsyncLost ||= t; if (t - dsyncLost > 2000) dsyncVs = 0; }
  const rate = clock.f[F.Rate], steady = pacing.dsyncVsync ?? (fit || (dsync.on ? dsyncVs : 0));
  if (running && (pacing.dsync || pacing.vdrop || pacing.blend === "auto") && steady) {
    m = dsync.at(at, m, rate, epoch, steady, grid.interval, current ? sched.get(current) ?? current.pts : NaN, Math.min(0.1, (t - prevTick) / 1000));
    lock.on = false;
  } else if (dsync.on) dsync.off();
  if (!dsync.on) {
    if (pacing.lock !== false && running) m = lock.at(at, m, rate, epoch, vsync, pacing.hyst);
    else lock.on = false;
  }
  if (clock.f[F.Speed] !== dsync.audio) clock.f[F.Speed] = dsync.audio;
  let due: Slot | null = null;
  // A running clock may show a frame up to half a refresh early, by its time on the grid; a standing one shows exactly the frame that covers it.
  const step = vsync * rate * (dsync.on ? dsync.speed : 1) / 1000, blend = running && (pacing.blend === "auto" ? !dsync.on || dsync.pattern > 1 : !!pacing.blend), gridT = (s: Slot) => running && !pacing.noGrid ? sched.get(s) ?? s.pts : s.pts;
  while (ready.length && ready[0].measured && (blend ? blendShare(gridT(ready[0]), ready[0].duration, m, step) === 1 : pacing.snap && running ? hyst.due(gridT(ready[0]), m, step) : isDue(gridT(ready[0]), ready[0].duration, m, vsync, running))) {
    if (due) { stats.dropped++; recycle(due); }
    due = ready.shift()!;
  }
  if (due) {
    if (dsync.on && running) dsync.shown(sched.get(due) ?? due.pts, m);
    const w0 = performance.now();
    lastChange = t; // before present: with the frame queue, present starts the next copy itself (copyAt reads this)
    present(due);
    work.push(performance.now() - w0); if (work.length > 4096) work.shift();
    // how long the GPU needs to finish this present, measured from the vsync tick (a 120 Hz display allows 8.3 ms)
    stats.shown++;
    const k = (logN++ % LOG) * 3;
    log[k] = due.pts; log[k + 1] = at; log[k + 2] = real;
  } else if (blend && current && ready.length && ready[0].measured && visible && warm) {
    // frame blending: a refresh that straddles a frame change shows both, by their share of it
    const w = blendShare(gridT(ready[0]), ready[0].duration, m, step);
    if (w > 0 && w < 1) { try { drawTo(current, false, { s: ready[0], w }); } catch (e) { fail(e); } stats.blends++; } else stats.repeated++;
  } else if (running) stats.repeated++;
  if (pacing.ahead && running && visible) background(m);
  if (bctx && running && visible && warm) // keep the queue full: the next frames, in order, once measured
    for (const s of ready.slice(0, pacing.queue)) { if (!s.measured) break; const b = bitmaps.get(s); if (!b || b.key !== outKey(s)) prerender(s); }
  if (copied.length || (pacing.copyAt && pending.length)) void pump();
  if (pacing.spread) renderer.pumpHeld(running && visible ? 0.35 * vsync : 0); // a share of each refresh, all at once when standing
  if (pacing.adapt) adapt(t);
  // Out of frames while the clock runs: report, so the player can wait or switch to a faster path
  const dry = running && !eos && !ready.length && !pending.length && !!current && m > current.pts + 2 * current.duration;
  if (dry && !starvingSince) starvingSince = t;
  if (!dry) starvingSince = 0;
  const now = dry && t - starvingSince > 250;
  if (now !== starving) { starving = now; post({ type: "starving", epoch, value: now }); }
  if (eos && !ready.length && !pending.length && !endedSent && Atomics.load(clock.i, I.Ended) === 1) { endedSent = true; post({ type: "ended", epoch }); }
}

/**
 * Adaptive quality (test switch adapt), after webgpu-aquarium's dynamic resolution: while refreshes are being missed (3 or
 * more long ticks within 2 s), Dolby Vision's joint refinement is left out; it comes back after a hold without a long tick
 * in 10 s. The hold is 10 s and doubles (to 2 minutes) each time it has to switch back within a minute of leaving: aquarium
 * holds a fixed 90 frames, which suits its continuous resolution, but flaps for an on/off switch (tools/pacing-sim).
 */
const adaptState = { switches: 0, since: -1e9, left: -1e9, hold: 10000 }, missed: number[] = [];
function adapt(t: number) {
  if (lastLongTick === t) missed.push(t);
  while (missed.length && missed[0] < t - 10000) missed.shift();
  if (t - adaptState.since < (renderer.lowCost ? adaptState.hold : 10000)) return;
  const recent = missed.filter(x => x > t - 2000).length;
  if (!renderer.lowCost && recent >= 3) {
    adaptState.hold = t - adaptState.left < 60000 ? Math.min(adaptState.hold * 2, 120000) : 10000;
    renderer.lowCost = true; adaptState.switches++; adaptState.since = t;
  } else if (renderer.lowCost && missed.length < 1) { renderer.lowCost = false; adaptState.switches++; adaptState.since = adaptState.left = t; }
}
function sendStats(id: number, withLog: boolean) {
  const m = renderer?.lastMap, n = Math.min(logN, LOG);
  let out: Float64Array | null = null;
  if (withLog) {
    out = new Float64Array(n * 3);
    for (let k = 0; k < n; k++) out.set(log.subarray(((logN - n + k) % LOG) * 3, ((logN - n + k) % LOG) * 3 + 3), k * 3);
  }
  post({ type: "stats", id, stats: {
    ...stats, pacing, lockSnaps: lock.snaps, longDiag, adapter: renderer?.adapterInfo ?? null, frameQueue: bctx ? { hits: queue.hits, misses: queue.misses, notDone: queue.notDone, marginP1: queue.margins.length ? +[...queue.margins].sort((a, b) => a - b)[Math.floor(queue.margins.length * 0.01)].toFixed(1) : null } : null, dsync: { on: dsync.on, speed: +dsync.speed.toFixed(6), audio: +dsync.audio.toFixed(6), avdMs: +(dsync.avd * 1000).toFixed(2), resyncs: dsync.resyncs, starts: dsync.starts, drops: dsync.drops }, adapt: pacing.adapt ? { low: renderer.lowCost, switches: adaptState.switches } : null, ahead, presentGpu: presentTiming(), vsyncMs: vsync, tickJitter: jitter.length ? (() => { const a = jitter.map(Math.abs).sort((x, y) => x - y); return { p50: +a[a.length >> 1].toFixed(3), p99: +a[Math.floor(a.length * 0.99)].toFixed(3), onGrid: +(jitter.filter(v => v !== 0).length / jitter.length).toFixed(3) }; })() : null, gpu: renderer?.takeProfile() ?? null,  tickWork: work.length ? (() => { const w = [...work].sort((a, b) => a - b); return { avg: +(w.reduce((s, v) => s + v, 0) / w.length).toFixed(2), p99: +w[Math.floor(w.length * 0.99)].toFixed(2), max: +w.at(-1)!.toFixed(2) }; })() : null, queue: ready.length + pending.length, lastPts: current?.pts ?? NaN, clock: clock?.now() ?? NaN, at: absNow(), log: out, slow: withLog ? slow : [],
    map: m ? { exposure: m.exposure, inputMax: m.tone.inputMax, outputMax: m.tone.outputMax, kneeIn: m.kneeIn, peak: renderer.peaks.value && { ...renderer.peaks.value } } : null,
  } });
}

/** Reads back the displayed frame, scaled to the given size (for tests and screenshots). */
async function capture(m: Extract<RenderIn, { type: "capture" }>) {
  const s = current;
  if (!s) { post({ type: "capture", id: m.id, width: 0, height: 0, pts: NaN, data: new ArrayBuffer(0) }); return; }
  const format: GPUTextureFormat = m.float ? "rgba32float" : "rgba8unorm", d = renderer.device, bpp = m.float ? 16 : 4;
  await renderer.prepare(s.rgb ? (s.color.rgbFrom ? "rgb-planes" : "rgb") : s.interleaved ? "planes-interleaved" : "planes", s.color.color.transfer, true, format);
  if (current !== s) return capture(m);
  const w = m.width || s.width, h = m.height || s.height, row = Math.ceil((w * bpp) / 256) * 256, pts = s.pts;
  const rect = { x: 0, y: 0, w, h }, map = await renderer.mapAt(s, rect); // HDR peaks measured at this size, as mpv would
  if (current !== s) return capture(m);
  const tex = d.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  renderer.draw(s, tex.createView(), format, w, h, rect, { advance: false, map });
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
