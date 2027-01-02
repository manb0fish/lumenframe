// ASS pictures drawn by the render worker onto the video frames they were rendered for, in the same pass (as mpv draws
// subtitles into the frame it presents). Drawn on the page instead (round 36 and 37), a picture changed with the page's
// paint and the frame with the worker's present, which at a frame change are one refresh apart about a third of the time:
// tracked signs trailed their place in the picture by a refresh during pans (round 37 on real hardware: faint at 120 Hz).
import { mappingMatrix, PRIMARIES, type Vec8 } from "../color/params.ts";
import type { SubPart, SubsMsg } from "./render-protocol.ts";
import { place, type Rect, shapeOf, type SubsView, talkRect, type Turn, turnOf, turnRect } from "../core/view.ts";
import { talkMove } from "../subs/signs.ts";

/** Frame times are known to a millisecond or so (Matroska rounds them). */
const TOL = 0.002;
interface Part extends SubPart { tex: GPUTexture | null; uni: GPUBuffer | null; bind: GPUBindGroup | null }
interface Item { id: number; t0: number; end: number; w: number; h: number; over: number; parts: Part[]; light: number | null; prim: Vec8 }
export interface Picked<T> { it: T | null; exact: boolean }

/**
 * The picture for subtitle time t: the one rendered for it; else, not rendered yet, the latest one before it while t is under
 * 2.5 frames past its end (a picture a frame or two late, rather than none; as the page did, round 36). items: by t0.
 */
export function pickItem<T extends { t0: number; end: number }>(items: readonly T[], t: number, fd: number): Picked<T> {
  let prev: T | null = null;
  for (const x of items) {
    if (x.t0 - TOL > t) break;
    if (t < x.end) return { it: x, exact: true };
    prev = x;
  }
  return { it: prev && t < prev.end + 2.5 * fd ? prev : null, exact: false };
}

const WGSL = /* wgsl */ `
struct U { dst: vec4f, alpha: f32, gain: f32, turn: f32 /* quarters, clockwise */, toP3: mat3x3f }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var tex: texture_2d<f32>;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let c = vec2f(f32(i & 1u), f32(i >> 1u));
  var o: V;
  o.uv = select(select(select(c, vec2f(c.y, 1 - c.x), u.turn == 1), 1 - c, u.turn == 2), vec2f(1 - c.y, c.x), u.turn == 3);
  o.p = vec4f(mix(u.dst.x, u.dst.z, c.x), mix(u.dst.y, u.dst.w, c.y), 0.0, 1.0);
  return o;
}
// Bilinear by hand, each texel's color weighted by its alpha: the sampler mixed edges with the black of the transparent
// texels beside them, a dark fringe on everything enlarged (1080p PGS over a 4K picture). At 1:1 the texel itself.
// gain (an HDR display's canvas, in linear Display P3): the light of the picture's white, for ASS the page's (as
// mpv's is Windows' SDR white, and our SRT's on the page); toP3: from its primaries, sRGB's for
// ASS, the display's for PGS (as mpv).
fn at(p: vec2i, m: vec2i) -> vec4f {
  let c = textureLoad(tex, clamp(p, vec2i(0), m), 0); var v = c.rgb;
  if (u.gain > 0) { v = u.toP3 * select(pow((v + 0.055)/1.055, vec3f(2.4)), v/12.92, v <= vec3f(0.04045)) * u.gain; }
  return vec4f(v * c.a, c.a);
}
@fragment fn fs(v: V) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(tex)); let p = v.uv * size - 0.5; let i = vec2i(floor(p)); let f = p - floor(p); let m = vec2i(size) - 1;
  return mix(mix(at(i, m), at(i + vec2i(1, 0), m), f.x), mix(at(i + vec2i(0, 1), m), at(i + vec2i(1, 1), m), f.x), f.y) * u.alpha;
}`;

/** What was drawn with a frame: the picture's subtitle time (NaN: none), whether it had anything, whether it was its own. */
export interface SubDrawn { t0: number; drawn: boolean; exact: boolean }

export class SubOverlay {
  private items: Item[] = []; // by t0
  private on = false;
  private offset = 0;
  private fd = 1 / 24;
  /** Made for a picture wider than high (view.ts subsView). */
  wide = true;
  private pipes = new Map<GPUTextureFormat, GPURenderPipeline>();
  private layout: GPUBindGroupLayout | null = null;
  private module: GPUShaderModule | null = null;
  /** The light of the canvas's value 1, cd/m2: an HDR display's canvas in linear light (0: an SDR one). */
  white = 0;
  constructor(private device: GPUDevice) {}

  get active() { return this.on; }
  /** A message from the main thread. */
  message(m: SubsMsg) {
    if (m.type === "subs-set") {
      this.offset = m.offset; this.fd = m.fd > 0 ? m.fd : 1 / 24; this.wide = m.wide ?? true;
      if (this.on && !m.on) this.clear();
      this.on = m.on;
    } else if (m.type === "subs-drop") {
      const ids = new Set(m.ids);
      this.items = this.items.filter(x => { if (!ids.has(x.id)) return true; this.free(x); return false; });
    } else if (this.on) {
      const it: Item = { id: m.id, t0: m.t0, end: m.end, w: m.w, h: m.h, over: m.over ?? 0, light: m.light ?? null, prim: m.prim ?? PRIMARIES["bt.709"], parts: m.parts.map(p => ({ ...p, tex: null, uni: null, bind: null })) };
      for (const p of it.parts) this.upload(p); // now, between refreshes, not in the tick that draws it
      const k = this.items.findIndex(x => x.t0 > it.t0);
      this.items.splice(k < 0 ? this.items.length : k, 0, it);
    }
  }
  /** The picture for the frame at pts, if subtitles are on. */
  pick(pts: number): Picked<Item> | null { return this.on ? pickItem(this.items, pts - this.offset, this.fd) : null; }
  /** Part of a frame's output key: frames drawn ahead with another picture than this one are drawn again. */
  key(pts: number) {
    const p = this.pick(pts);
    return !p ? "" : !p.it?.parts.length ? ":-" : ":" + p.it.id;
  }
  /**
   * Draws the picture for the frame at pts in view, as s says: dialogue upright where it can be read, signs with the picture, zoomed and
   * turned as it is. alpha: its weight (a blend of two frames draws each frame's picture by its share). null if subtitles are off.
   */
  draw(view: GPUTextureView, format: GPUTextureFormat, s: SubsView, pts: number, alpha = 1): SubDrawn | null {
    const p = this.pick(pts);
    if (!p) return null;
    const it = p.it, out: SubDrawn = { t0: it ? it.t0 : NaN, drawn: !!it?.parts.length, exact: p.exact };
    if (!it?.parts.length || alpha <= 0) return out;
    const d = this.device, pipe = this.pipe(format), { W, H } = s, [cw, ch] = shapeOf(W, H, s.all), rect = talkRect(s), signs = place(W, H, ...s.seen, s.v), [sw, sh] = shapeOf(signs.w, signs.h, s.sign);
    const e = d.createCommandEncoder(), pass = e.beginRenderPass({ colorAttachments: [{ view, loadOp: "load", storeOp: "store" }] });
    pass.setPipeline(pipe);
    const m = this.white ? mappingMatrix(it.prim, PRIMARIES["display-p3"]) : [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const q of it.parts) {
      if (!q.bind) continue;
      let r: Rect;
      if (q.sign) { const kx = sw / it.w, ky = sh / it.h, t = turnRect({ x: q.x * kx, y: q.y * ky, w: q.w * kx, h: q.h * ky }, sw, sh, s.sign); r = { ...t, x: signs.x + t.x, y: signs.y + t.y }; } else {
        const kx = rect.w / it.w, ky = rect.h / it.h, by = talkMove(q.y / it.h, q.h / it.h, rect, it.over * ky), y = rect.y + q.y * ky + by;
        r = { x: rect.x + q.x * kx, y: by ? Math.max(0, Math.min(H - q.h * ky, y)) : y, w: q.w * kx, h: q.h * ky };
      }
      r = turnRect(r, W, H, s.all);
      const x1 = r.x + r.w, y1 = r.y + r.h, turn: Turn = turnOf((q.sign ? s.sign : 0) + s.all);
      d.queue.writeBuffer(q.uni!, 0, new Float32Array([r.x / cw * 2 - 1, 1 - r.y / ch * 2, x1 / cw * 2 - 1, 1 - y1 / ch * 2, alpha, this.white && (it.light ?? this.white) / this.white, turn, 0, ...[0, 1, 2].flatMap(c => [m[0][c], m[1][c], m[2][c], 0])]));
      pass.setBindGroup(0, q.bind);
      pass.draw(4);
    }
    pass.end();
    d.queue.submit([e.finish()]);
    return out;
  }
  private pipe(format: GPUTextureFormat) {
    let p = this.pipes.get(format);
    if (p) return p;
    const d = this.device;
    this.module ??= d.createShaderModule({ code: WGSL });
    this.layout ??= d.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
    ] });
    p = d.createRenderPipeline({
      layout: d.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: { module: this.module, entryPoint: "vs" },
      fragment: { module: this.module, entryPoint: "fs", targets: [{ format, blend: { color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } } }] },
      primitive: { topology: "triangle-strip" },
    });
    this.pipes.set(format, p);
    return p;
  }
  private upload(q: Part) {
    if (!q.w || !q.h || q.data.byteLength < q.w * q.h * 4) return;
    const d = this.device;
    this.pipe("bgra8unorm"); // the layout
    // RENDER_ATTACHMENT: Chrome clears a new texture that cannot be rendered to by an upload from the CPU, on its GPU process's
    // main thread (a 4K resize hitch, round 33)
    q.tex = d.createTexture({ size: [q.w, q.h], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    d.queue.writeTexture({ texture: q.tex }, q.data, { bytesPerRow: q.w * 4 }, [q.w, q.h]);
    q.data = new ArrayBuffer(0);
    q.uni = d.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    q.bind = d.createBindGroup({ layout: this.layout!, entries: [{ binding: 0, resource: { buffer: q.uni } }, { binding: 1, resource: q.tex.createView() }] });
  }
  private free(x: Item) { for (const q of x.parts) { q.tex?.destroy(); q.uni?.destroy(); q.tex = null; q.uni = null; q.bind = null; } }
  clear() { for (const x of this.items) this.free(x); this.items = []; }
  /** Pictures held and their bytes (stats). */
  get held() { return { n: this.items.length, bytes: this.items.reduce((a, x) => a + x.parts.reduce((b, q) => b + q.w * q.h * 4, 0), 0) }; }
}
