// Frames rendered ahead as textures, for a canvas that is WebGPU's own.
import type { Slot } from "../color/renderer.ts";

interface Out { tex: GPUTexture; key: string; done: number }

/**
 * FrameQueue's part (frame-queue.ts) without ImageBitmaps: the outputs are textures, one per slot from its drawing until the
 * slot is given back; the vsync tick copies the due one into the canvas, or blends two. Used on an HDR display, where a
 * worker's bitmaprenderer canvas comes on screen clipped at the page's white although its bitmaps hold the light (Chrome
 * 159), and for everything with the test switch output: "texture". Blending needs no copy of the outputs beside the
 * bitmaps. But the tick has a copy on the GPU's queue, where a bitmap needs none: a GPU held by another program delays the
 * frame.
 */
export class TextureQueue {
  private outs = new Map<Slot, Out>();
  private pool: GPUTexture[] = [];
  private w = 0; private h = 0;
  /** What is on screen: how it was put there, and the textures that takes. */
  private last: { draw: () => void; uses: GPUTexture[] } | null = null;
  private margins: number[] = [];
  hits = 0; misses = 0; notDone = 0; repeats = 0; repeatMisses = 0;
  /** As FrameQueue's. */
  count = 0; holds = false;

  constructor(private device: GPUDevice, private ctx: GPUCanvasContext, private format: GPUTextureFormat) {}

  size(w: number, h: number) { if (w !== this.w || h !== this.h) { this.clear(); this.w = w; this.h = h; } }

  /** The texture to draw s's output into, for this key (FrameQueue.has). */
  target(s: Slot, key: string) {
    const U = GPUTextureUsage, tex = this.outs.get(s)?.tex ?? this.pool.pop()
      ?? this.device.createTexture({ size: [this.w, this.h], format: this.format, usage: U.RENDER_ATTACHMENT | U.TEXTURE_BINDING | U.COPY_SRC });
    this.outs.set(s, { tex, key, done: NaN });
    return tex;
  }
  /** s's output, if drawn for this key. */
  of(s: Slot, key: string) { const o = this.outs.get(s); return o?.key === key ? o.tex : null; }
  has(s: Slot, key: string) { return !!this.of(s, key); }
  /** s's output was drawn ahead; done: the GPU has finished it. */
  keep(s: Slot, _key: string, done: Promise<void>) { const o = this.outs.get(s)!; done.then(() => { o.done = performance.now(); }, () => {}); }

  /** Puts s's output on screen, if drawn for this key. ahead: it was drawn before this tick. */
  show(s: Slot, key: string, ahead = true): boolean {
    const o = this.outs.get(s);
    if (o?.key !== key) return false;
    this.put([o.tex], () => {
      const e = this.device.createCommandEncoder();
      e.copyTextureToTexture({ texture: o.tex }, { texture: this.ctx.getCurrentTexture() }, [this.w, this.h]);
      this.device.queue.submit([e.finish()]);
    });
    if (!ahead) return true;
    this.hits++;
    if (Number.isNaN(o.done)) this.notDone++; else { this.margins.push(performance.now() - o.done); if (this.margins.length > 4096) this.margins.shift(); }
    return true;
  }
  /** Puts something made from these outputs on screen (a blend). */
  put(uses: GPUTexture[], draw: () => void) { draw(); this.last = { draw, uses }; this.count++; }
  /** The same picture on screen again (FrameQueue.repeat). */
  repeat(): boolean {
    if (!this.last) { this.repeatMisses++; return false; }
    this.last.draw();
    this.repeats++;
    return true;
  }

  drop(s: Slot) {
    const o = this.outs.get(s);
    if (!o) return;
    this.outs.delete(s);
    if (this.last?.uses.includes(o.tex)) this.last = null;
    if (this.pool.length < 2) this.pool.push(o.tex); else o.tex.destroy();
  }
  private clear() {
    for (const o of this.outs.values()) o.tex.destroy();
    for (const t of this.pool) t.destroy();
    this.outs.clear(); this.pool = []; this.last = null;
  }
  get textures() { return this.outs.size + this.pool.length; }

  stats() {
    const m = this.margins;
    return { hits: this.hits, misses: this.misses, notDone: this.notDone, marginP1: m.length ? +[...m].sort((a, b) => a - b)[Math.floor(m.length * 0.01)].toFixed(1) : null, repeats: this.repeats, repeatMisses: this.repeatMisses };
  }
}
