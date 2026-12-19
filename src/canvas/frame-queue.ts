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
  /** Bitmaps put on screen so far: a tick that leaves it unchanged put nothing there (see repeat). */
  count = 0;
  /**
   * Holds on the picture on screen, to put it there again (repeat): master, a clone kept, and spare, a clone of master
   * made ahead (createImageBitmap is async). A clone of an ImageBitmap shares its picture: 600 clones of a 4K frame took
   * 0.4 ms each and no memory (test VM), and the GPU does nothing for them.
   */
  private master: ImageBitmap | null = null;
  private spare: ImageBitmap | null = null;
  private held = 0;
  /** Set by the worker: keep holds on what goes on screen, for repeat(). */
  holds = false;
  repeats = 0; repeatMisses = 0;

  constructor(visible: OffscreenCanvas, w: number, h: number) {
    this.shown = visible.getContext("bitmaprenderer")!;
    this.canvas = new OffscreenCanvas(Math.max(w, 1), Math.max(h, 1));
  }

  /** Puts b on screen (b is then detached), keeping a hold on it first if asked for. */
  private put(b: ImageBitmap) {
    const g = ++this.held;
    this.master?.close(); this.spare?.close(); this.master = this.spare = null;
    // createImageBitmap takes its copy (here: a share) of b's picture at the call, before b is handed on
    if (this.holds) createImageBitmap(b).then(m => { if (g !== this.held) { m.close(); return; } this.master = m; this.prime(g); }, () => {});
    this.shown.transferFromImageBitmap(b);
    this.count++;
  }
  private prime(g: number) {
    const m = this.master;
    if (m) createImageBitmap(m).then(x => { if (g !== this.held || this.spare) x.close(); else this.spare = x; }, () => {});
  }
  /**
   * Puts the picture on screen there again, with no GPU work: a refresh that shows no new frame still commits one (round
   * 47). The other AI's 60 Hz captures on the user's machine: a canvas left alone for a refresh or two came back a refresh
   * late, unevenly (23.976 fps blended: 2-1-2 became 3-1-1 in half the runs; unblended 3:2 became 4-1), and committing
   * every refresh evened it out in all 16 runs. False if no hold is ready.
   */
  repeat(): boolean {
    const s = this.spare;
    if (!s) { this.repeatMisses++; return false; }
    this.spare = null;
    this.shown.transferFromImageBitmap(s);
    this.repeats++;
    this.prime(this.held);
    return true;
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
    this.put(b.bmp);
    this.ahead.delete(s);
    this.hits++;
    if (Number.isNaN(b.done)) this.notDone++; else { this.margins.push(performance.now() - b.done); if (this.margins.length > 4096) this.margins.shift(); }
    return true;
  }

  /** Puts what was just drawn on screen (a frame not rendered ahead, or a blend). */
  showDrawn() { this.put(this.canvas.transferToImageBitmap()); }

  drop(s: Slot) { const b = this.ahead.get(s); if (b) { b.bmp.close(); this.ahead.delete(s); } }

  /** At the end: the bitmaps of these slots and the canvas's memory (render-lean). */
  close(slots: Iterable<Slot>) {
    for (const s of slots) this.drop(s);
    this.held++; this.master?.close(); this.spare?.close(); this.master = this.spare = null;
    this.canvas.width = this.canvas.height = 0;
  }

  stats() {
    const m = this.margins;
    return { hits: this.hits, misses: this.misses, notDone: this.notDone, marginP1: m.length ? +[...m].sort((a, b) => a - b)[Math.floor(m.length * 0.01)].toFixed(1) : null, repeats: this.repeats, repeatMisses: this.repeatMisses };
  }
}
