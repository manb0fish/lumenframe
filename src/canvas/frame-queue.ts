// Frames rendered ahead (test switch queue: depth, default 3).
import type { Slot } from "../color/renderer.ts";

interface Ahead { bmp: ImageBitmap; key: string; done: number }

/**
 * Frames are rendered ahead into a second canvas and taken out as ImageBitmaps; the vsync tick hands the due one to the
 * visible canvas (bitmaprenderer), which needs no GPU work of ours at that moment, so a GPU held by another program delays
 * only the rendering ahead, not the frame change. Like mpv's swapchain depth.
 */
export class FrameQueue {
  readonly shown: ImageBitmapRenderingContext;
  /** What the renderer draws into. */
  readonly canvas: OffscreenCanvas;
  private ahead = new WeakMap<Slot, Ahead>();
  private margins: number[] = [];
  hits = 0; misses = 0; notDone = 0;

  constructor(visible: OffscreenCanvas, w: number, h: number) {
    this.shown = visible.getContext("bitmaprenderer")!;
    this.canvas = new OffscreenCanvas(Math.max(w, 1), Math.max(h, 1));
  }

  size(w: number, h: number) { if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; } }

  /** Has a frame for s been rendered for this output (key: size and the slot's frame)? */
  has(s: Slot, key: string) { return this.ahead.get(s)?.key === key; }

  /** Keeps what draw() rendered as s's frame; done: the GPU has finished it. */
  keep(s: Slot, key: string, done: Promise<void>) {
    const b: Ahead = { bmp: this.canvas.transferToImageBitmap(), key, done: NaN };
    this.ahead.get(s)?.bmp.close();
    this.ahead.set(s, b);
    done.then(() => { b.done = performance.now(); }, () => {});
  }

  /** Puts s's frame on screen if it was rendered ahead for this output. */
  show(s: Slot, key: string): boolean {
    const b = this.ahead.get(s);
    if (!b || b.key !== key) return false;
    this.shown.transferFromImageBitmap(b.bmp); // b.bmp is then detached
    this.ahead.delete(s);
    this.hits++;
    if (Number.isNaN(b.done)) this.notDone++; else { this.margins.push(performance.now() - b.done); if (this.margins.length > 4096) this.margins.shift(); }
    return true;
  }

  /** Puts what was just drawn on screen (a frame not rendered ahead, or a blend). */
  showDrawn() { this.shown.transferFromImageBitmap(this.canvas.transferToImageBitmap()); }

  drop(s: Slot) { const b = this.ahead.get(s); if (b) { b.bmp.close(); this.ahead.delete(s); } }

  /** At the end: the bitmaps of these slots and the canvas's memory (render-lean). */
  close(slots: Iterable<Slot>) {
    for (const s of slots) this.drop(s);
    this.canvas.width = this.canvas.height = 0;
  }

  stats() {
    const m = this.margins;
    return { hits: this.hits, misses: this.misses, notDone: this.notDone, marginP1: m.length ? +[...m].sort((a, b) => a - b)[Math.floor(m.length * 0.01)].toFixed(1) : null };
  }
}
