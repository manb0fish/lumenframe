// Uploads frames, measures them, and presents each at the right display refresh, following the shared audio clock.
import { absNow, ClockView, I, setClockOffset, toAbs } from "../core/shared.ts";
import { Renderer, type PlaneData, type Slot, wrapLut } from "../color/renderer.ts";
import type { FrameMsg } from "./decode.worker.ts";

export interface RenderInit { type: "init"; canvas: OffscreenCanvas; ctrl: SharedArrayBuffer; frames: MessagePort; width: number; height: number; pixelAspect: number; emulate?: boolean }
export type RenderIn = RenderInit | { type: "resize"; width: number; height: number } | { type: "visible"; value: boolean } | { type: "stats"; id: number; log: boolean } | { type: "capture"; id: number; width: number; height: number; float: boolean } | { type: "clock"; sent: number } | { type: "clock-offset"; ms: number } | { type: "close" };
export interface RenderStats {
  shown: number; dropped: number; repeated: number; vsyncMs: number; queue: number; ticks: number; longTicks: number; uploadMs: number; peakMs: number;
  lastPts: number; clock: number /* media clock, and time, at the moment of these numbers */; at: number; map: { exposure: number; inputMax: number; outputMax: number; kneeIn: number; peak: unknown } | null; errors: string[];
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

let canvas: OffscreenCanvas, ctx: GPUCanvasContext, renderer: Renderer, clock: ClockView, frames: MessagePort, emulate = false;
const FORMAT: GPUTextureFormat = "bgra8unorm";
let epoch = -1, eos = false, first = false, readySent = false, endedSent = false, starving = false, starvingSince = 0;
let pending: Frame[] = [], ready: Slot[] = [], free: Slot[] = [], current: Slot | null = null, slotCount = 0, uploading = false;
let prepared = new Set<string>(), closed = false, warm = false, visible = true;
let pixelAspect = 1, W = 0, H = 0, vsync = 16.7, lastTick = 0;
const deltas: number[] = [];
const stats = { shown: 0, dropped: 0, repeated: 0, ticks: 0, longTicks: 0, uploadMs: 0, peakMs: 0, errors: [] as string[] };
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
  canvas = m.canvas; W = m.width; H = m.height; emulate = !!m.emulate;
  if (m.pixelAspect > 0.1 && m.pixelAspect < 10) pixelAspect = m.pixelAspect;
  clock = new ClockView(m.ctrl);
  frames = m.frames;
  const lut = wrapLut(await (await import(/* @vite-ignore */ new URL("/wasm/lut.mjs", self.location.origin).href)).default());
  renderer = await Renderer.create(lut, { emulate, onError: e => { if (stats.errors.length < 20) stats.errors.push(e); }, onLost: r => post({ type: "lost", message: r }) });
  ctx = canvas.getContext("webgpu")!;
  ctx.configure({ device: renderer.device, format: FORMAT, alphaMode: "opaque" });
  frames.onmessage = ({ data }: MessageEvent<FrameMsg>) => onMessage(data);
  requestAnimationFrame(tick);
  post({ type: "ready", adapter: "" });
}

function release(f: Frame) { frames.postMessage({ type: "release", slot: f.slot, epoch: f.epoch }); }
function recycle(s: Slot) { free.push(s); }

function onMessage(m: FrameMsg) {
  if (m.type === "reset") {
    for (const f of pending) { f.frame?.close(); release(f); }
    pending = [];
    for (const s of ready) recycle(s);
    ready = [];
    epoch = m.epoch; eos = false; first = false; readySent = false; endedSent = false; starving = false; starvingSince = 0;
    renderer.peaks.reset();
  } else if (m.type === "eos") {
    if (m.epoch !== epoch) return;
    eos = true;
    checkReady();
  } else if (m.epoch !== epoch) { m.frame?.close(); release(m); }
  else { pending.push(m); void pump(); }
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

async function pump() {
  if (uploading || closed) return;
  uploading = true;
  try {
    while (pending.length && !closed) {
      const f = pending[0], ep = f.epoch, c = f.color.color, hdr = c.transfer === "pq" || c.transfer === "hlg";
      const kind = f.frame ? (f.color.rgbFrom ? "rgb-planes" as const : "rgb" as const) : f.interleaved ? "planes-interleaved" as const : "planes" as const, key = kind + c.transfer;
      if (!prepared.has(key)) {
        await renderer.prepare(kind, c.transfer, hdr, FORMAT);
        prepared.add(key);
        timed("gamut", () => renderer.prime(c));
        continue;
      }
      // Too late to be seen: do not waste an upload on it, unless nothing newer is queued.
      if (first && pending.length > 1 && pending[1].pts < clock.at(absNow()) && clockRunning()) { pending.shift(); f.frame?.close(); release(f); stats.dropped++; continue; }
      const s = takeSlot(f);
      if (!s) break;
      pending.shift();
      const t0 = performance.now();
      s.color = f.color; s.pts = f.pts; s.duration = f.dur;
      if (f.frame) {
        const src = timed("webgl", () => drawVideoFrame(f.frame!, f.width, f.height));
        renderer.device.queue.copyExternalImageToTexture({ source: src }, { texture: s.rgb!, premultipliedAlpha: false }, [f.width, f.height]);
        f.frame.close();
      } else timed("upload", () => renderer.uploadPlanes(s, f.planes!.map((p): PlaneData => ({ data: new Uint8Array(f.memory!, p.ptr, p.stride * p.height), stride: p.stride }))));
      release(f);
      const t1 = performance.now();
      stats.uploadMs += (t1 - t0 - stats.uploadMs) * 0.05;
      if (f.preview) {
        const serial = s.serial + 1;
        renderer.measure(s).then(() => {
          if (s.serial !== serial) return; // the slot has moved on
          if (ep !== epoch || first || closed) { recycle(s); return; }
          renderer.peaks.reset();
          present(s);
          renderer.peaks.reset();
          post({ type: "preview", epoch: ep, pts: s.pts });
        }).catch(fail);
        continue;
      }
      ready.push(s);
      ready.sort((a, b) => a.pts - b.pts);
      renderer.measure(s).then(() => {
        if (performance.now() - t1 > 60) slow.push([Math.round(absNow()), "peak readback", Math.round(performance.now() - t1)]);
        stats.peakMs += (performance.now() - t1 - stats.peakMs) * 0.05;
        if (ep === epoch) checkReady();
      }).catch(fail);
    }
  } catch (e) { fail(e); } finally { uploading = false; }
}
const clockRunning = () => Atomics.load(clock.i, I.Running) === 1;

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
function drawTo(s: Slot, advance: boolean) {
  if (!W || !H) return;
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  renderer.draw(s, ctx.getCurrentTexture().createView(), FORMAT, W, H, fit(s), { advance, dither: 1 / 255 });
}
function present(s: Slot) {
  if (current && current !== s) recycle(current);
  current = s;
  try { if (visible || !warm) timed("draw", () => drawTo(s, true)); } catch (e) { fail(e); }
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
    if (d > vsync * 1.6) { stats.longTicks++; if (d > 80) slow.push([Math.round(absNow()), "tick gap", Math.round(d)]); }
  }
  lastTick = t;
  if (!first) { checkReady(); return; }
  const at = toAbs(t) + vsync, m = clock.at(at), running = clockRunning();
  let due: Slot | null = null;
  // A running clock may show a frame up to half a refresh early; a standing one shows exactly the frame that covers it.
  const early = running ? vsync / 2000 : 1e-4;
  while (ready.length && ready[0].measured && ready[0].pts <= m + Math.min(early, ready[0].duration * 0.45)) {
    if (due) { stats.dropped++; recycle(due); }
    due = ready.shift()!;
  }
  if (due) {
    present(due);
    stats.shown++;
    const k = (logN++ % LOG) * 3;
    log[k] = due.pts; log[k + 1] = at; log[k + 2] = m;
  } else if (running) stats.repeated++;
  // Out of frames while the clock runs: report, so the player can wait or switch to a faster path
  const dry = running && !eos && !ready.length && !pending.length && !!current && m > current.pts + 2 * current.duration;
  if (dry && !starvingSince) starvingSince = t;
  if (!dry) starvingSince = 0;
  const now = dry && t - starvingSince > 250;
  if (now !== starving) { starving = now; post({ type: "starving", epoch, value: now }); }
  if (eos && !ready.length && !pending.length && !endedSent && Atomics.load(clock.i, I.Ended) === 1) { endedSent = true; post({ type: "ended", epoch }); }
}

function sendStats(id: number, withLog: boolean) {
  const m = renderer?.lastMap, n = Math.min(logN, LOG);
  let out: Float64Array | null = null;
  if (withLog) {
    out = new Float64Array(n * 3);
    for (let k = 0; k < n; k++) out.set(log.subarray(((logN - n + k) % LOG) * 3, ((logN - n + k) % LOG) * 3 + 3), k * 3);
  }
  post({ type: "stats", id, stats: {
    ...stats, vsyncMs: vsync, queue: ready.length + pending.length, lastPts: current?.pts ?? NaN, clock: clock?.now() ?? NaN, at: absNow(), log: out, slow: withLog ? slow : [],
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
  const tex = d.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  renderer.draw(s, tex.createView(), format, w, h, { x: 0, y: 0, w, h }, { advance: false });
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
