// Drawing subtitles over the video: text cues as HTML (system fonts cover every script; sharp at any size), ASS/SSA
// with libass (Jellyfin's libass-wasm, a worker), drawn by the render worker with the video frames or by the page.
import type { TextCue } from "./text.ts";
import type { SubtitleSink } from "../core/engine.ts";
import { keepInPage } from "../native/in-page.ts";
import { assLines, isSign, isWide, sameSeen, type Seen, signTransform, SignCanvas, atTop } from "./signs.ts";

/** Where the picture is in the player, in CSS pixels, and the device pixel ratio. */
export interface Rect { x: number; y: number; w: number; h: number }
/** How far a zoom moves lines at the top and the bottom of the picture (core/view.ts talkShift). */
export interface TalkBy { top: number; bottom: number }
export interface TextLook { size: number; background: boolean; lift: number }

const VIEW_CSS = `.subs-text{position:absolute;box-sizing:border-box;display:flex;flex-direction:column;justify-content:space-between;pointer-events:none;
font-family:"Segoe UI",system-ui,"Noto Sans",sans-serif;font-weight:500;line-height:1.22;color:#fff;text-align:center}
.subs-text .band{display:flex;flex-direction:column;gap:.15em;width:100%}
.subs-text .cue{max-width:92%;white-space:pre-wrap;unicode-bidi:plaintext;overflow-wrap:break-word;paint-order:stroke fill;-webkit-text-stroke:.12em #000;
text-shadow:0 .03em .12em rgba(0,0,0,.65)}
.subs-text[data-bg] .cue{-webkit-text-stroke:0;text-shadow:none}
.subs-text[data-bg] .cue>span{background:rgba(0,0,0,.72);box-decoration-break:clone;-webkit-box-decoration-break:clone;padding:.04em .28em}
.subs-ass{position:absolute;pointer-events:none}
.subs-text{transition:padding .2s}`;

export function viewStyle() { const s = document.createElement("style"); s.textContent = VIEW_CSS; return s; }

/** Text cues in three bands (top, middle, bottom), each cue placed left, center or right by its \an. */
export class TextView {
  readonly el = document.createElement("div");
  private bands = [0, 1, 2].map(() => document.createElement("div"));
  private shown: TextCue[] = [];
  constructor(host: HTMLElement) {
    this.el.className = "subs-text";
    for (const b of this.bands) { b.className = "band"; this.el.append(b); }
    host.append(this.el);
  }
  place(r: Rect, look: TextLook, by: TalkBy = { top: 0, bottom: 0 }) {
    const y = r.y + by.top, h = r.h - by.top + by.bottom, s = this.el.style, px = Math.max(12, r.h * 0.052 * look.size), pad = r.h * 0.045;
    s.left = r.x + "px"; s.top = y + "px"; s.width = r.w + "px"; s.height = h + "px";
    s.fontSize = px.toFixed(1) + "px";
    // the controls cover the player's top and bottom strips while they show: cues there move inside the picture, past them
    const below = this.el.parentElement!.clientHeight - y - h;
    s.padding = `${Math.max(pad, look.lift - y).toFixed(1)}px ${(r.w * 0.03).toFixed(1)}px ${Math.max(pad, look.lift - below).toFixed(1)}px`;
    if (look.background) this.el.dataset.bg = ""; else delete this.el.dataset.bg;
  }
  show(cues: TextCue[]) {
    if (cues.length === this.shown.length && cues.every((c, k) => c === this.shown[k])) return;
    this.shown = cues;
    const [top, mid, bottom] = this.bands;
    for (const b of this.bands) b.replaceChildren();
    for (const c of cues) {
      const v = Math.ceil(c.an / 3), h = (c.an - 1) % 3, d = document.createElement("div");
      d.className = "cue";
      d.style.alignSelf = h === 0 ? "flex-start" : h === 2 ? "flex-end" : "center";
      d.style.textAlign = h === 0 ? "left" : h === 2 ? "right" : "center";
      c.lines.forEach((line, k) => {
        if (k) d.append(document.createElement("br"));
        for (const r of line) {
          const sp = document.createElement("span");
          sp.textContent = r.text;
          if (r.i) sp.style.fontStyle = "italic";
          if (r.b) sp.style.fontWeight = "700";
          if (r.u || r.s) sp.style.textDecoration = [r.u ? "underline" : "", r.s ? "line-through" : ""].join(" ").trim();
          if (r.color && CSS.supports("color", r.color)) sp.style.color = r.color;
          d.append(sp);
        }
      });
      (v === 3 ? top : v === 2 ? mid : bottom).append(d);
    }
  }
  /** The text on screen (tests). */
  get text() { return this.shown.map(c => c.lines.map(l => l.map(r => r.text).join("")).join("\n")); }
  destroy() { this.el.remove(); }
}

const LIB = "/libass/", TOL = 0.002;
/**
 * One subtitle picture from libass, rendered for time t0, for the frames whose subtitle time is in [t0, end): a still one
 * until the next line starts or ends (libass counts in ms), an animated one the frame alone. Frame times are known to a
 * millisecond or so (Matroska rounds them), hence TOL. parts: its bitmaps when the page draws it; to: the render worker it
 * went to (id there) when that draws it.
 */
interface Item { id: number; t0: number; end: number; animated: boolean; parts: { x: number; y: number; bmp: ImageBitmap; sign: boolean }[]; has: boolean; bytes: number; to: SubtitleSink | null }
/**
 * ASS/SSA through libass (Jellyfin's libass-wasm 4.2.4: its worker, driven here directly, without its main-thread class).
 *
 * Timing as mpv and Jellyfin web do it, not by libass-wasm's own clock: round 35 used its default mode, where the worker
 * renders on its own 60 Hz timer for a time it guesses from the last one sent (sent every refresh, so the guess restarted
 * every refresh), and the picture was drawn whenever it arrived. Styled and animated subtitles stuttered on the
 * hardware (reported). Now each picture is rendered for the time of a video frame (mpv draws subtitles for the frame on
 * screen) and ahead of it (Jellyfin web's renderAhead mode, with targetFps the film's frame rate): a still picture serves
 * until the next line starts or ends, an animated one (moves, fades, karaoke) one frame.
 *
 * Where it is drawn: on the canvas paths the render worker draws each picture into the frames it was rendered for, in the
 * same pass (sink; sub-overlay.ts), at the size of the picture in the canvas. Drawn by the page (rounds 36 and 37), a
 * picture changed with the page's paint and the frame with the worker's present, a refresh apart at about a third of the
 * frame changes: on real hardware, tracked signs trailed the picture faintly during pans (round 37). On the native path the
 * page draws them (ImageBitmaps, whole) over the video element, every refresh the picture for the frame on screen.
 *
 * Size: libass costs by pixels. A heavy animated script at a 4K page took 46 to 50 ms a picture on both the test VM and
 * the round 35 machine (an i5-12500), more than a 24 fps frame lasts; at 1080 lines 16 to 18 ms. So the canvas is full size
 * until libass falls behind (24 animated pictures averaging over 60% of a frame), then 1080 lines until it has been light
 * for 5 s.
 */
export class AssView {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private unpin = () => {};
  private sink: SubtitleSink | null = null;
  private lateBase = 0;
  private nextId = 1;
  private worker: Worker | null = null;
  private gen = 0; // pictures and requests of older generations (another size, another script) are dropped
  private items: Item[] = []; // by t0
  private asked = new Map<number, number>(); // times requested and not yet answered (ms) -> generation
  private busy = 0; // requests libass has not answered, of any generation: it works through old ones too
  private shown: Item | null = null;
  private lines = assLines(""); // where a line starts or ends: a still picture lasts until the next
  private spent: number[] = [];
  private capped = false;
  private lightSince = 0;
  private rect: Rect | null = null;
  private signs = new SignCanvas(() => this.canvas);
  private tops = new SignCanvas(() => this.canvas); // lines at the top, where a zoom moves them otherwise than the rest
  private zoomed: Seen | null = null;
  private by: TalkBy = { top: 0, bottom: 0 };
  private dpr = 1;
  private pic: [number, number] | null = null; // the picture's size in the render worker's canvas
  private W = 0;
  private H = 0;
  private now = { s: 0, fd: 1 / 24, rate: 1, playing: false, offset: 0 };
  private pageLate = 0;
  failed: string | null = null;
  /** Made for a picture wider than high (core/view.ts subsView). */
  readonly wide: boolean;
  frames = 0; // pictures libass rendered (tests)
  avgMs = 0; // libass's time a picture, the last 24 animated ones' average, and the highest such average (tests)
  peakMs = 0;
  caps = 0; // times the canvas went down to 1080 lines (tests)
  constructor(private host: HTMLElement, private script: string, private fonts: string[], private onFail: (e: string) => void, sink: SubtitleSink | null) {
    this.lines = assLines(script);
    this.wide = isWide(script);
    this.output(sink);
  }
  /** The render worker that draws the pictures (null: the page does). Pictures made for the other go; libass stays. */
  setSink(sink: SubtitleSink | null) { if (sink !== this.sink) this.output(sink); }
  private output(sink: SubtitleSink | null) {
    this.sink?.post({ type: "subs-set", on: false, offset: this.now.offset, fd: this.now.fd });
    this.sink = sink;
    if (sink) {
      this.signs.remove(); this.tops.remove(); this.canvas?.remove(); this.canvas = null; this.ctx = null;
      this.unpin(); this.unpin = () => {};
      this.lateBase = sink.late; this.pic = null;
      sink.post({ type: "subs-set", on: true, offset: this.now.offset, fd: this.now.fd, wide: this.wide });
    } else if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.canvas.className = "subs-ass";
      this.ctx = this.canvas.getContext("2d")!;
      this.host.append(this.canvas);
      this.unpin = keepInPage(this.host); // the signs with their frames (in-page.ts)
      if (this.rect) this.style(this.rect);
    }
    this.flush();
    this.W = this.H = 0;
    this.resize();
  }
  private start() {
    if (this.worker || this.failed || !this.W) return;
    const w = this.worker = new Worker(LIB + "subtitles-octopus-worker.js");
    this.busy = 0;
    w.onmessage = e => this.message(e.data);
    w.onerror = e => this.fail(e.message || "the libass worker failed");
    w.postMessage({
      target: "worker-init", width: this.W, height: this.H, URL: document.URL, currentScript: LIB + "subtitles-octopus-worker.js", preMain: true,
      renderMode: "wasm-blend", subContent: this.script, fonts: this.fonts, availableFonts: {}, fallbackFont: LIB + "default.woff2", lazyFileLoading: false,
      debug: false, targetFps: 24, libassMemoryLimit: 40, libassGlyphLimit: 40, renderOnDemand: true, dropAllAnimations: false,
    });
  }
  private fail(e: string) { if (this.failed) return; this.failed = e; this.onFail(e); this.worker?.terminate(); this.worker = null; this.flush(); }
  private message(d: any) {
    switch (d?.target) {
      case "canvas": if (d.op === "oneshot-result") void this.result(d); break;
      case "tick": this.worker?.postMessage({ target: "tock", id: d.id }); break;
      case "setimmediate": this.worker?.postMessage({ target: "setimmediate" }); break;
      case "stderr": case "console-error": { const m = d.content ?? ""; if (/fonctconfig|fontconfig/i.test(m)) break; console.warn("libass:", m); break; } // the fontconfig one comes at every start: there is none in a browser
    }
  }
  private async result(d: any) {
    this.busy = Math.max(0, this.busy - 1);
    if (d.iteration === this.gen) this.asked.delete(Math.round(d.lastRenderedTime * 1000));
    if (d.iteration !== this.gen) { this.pump(); return; }
    this.frames++;
    const t0 = d.lastRenderedTime as number, animated = !!d.animated, fd = this.now.fd;
    if (animated) this.load(d.spentTime ?? 0);
    const cs = (d.canvases as { w: number; h: number; x: number; y: number; buffer: ArrayBuffer }[]).filter(c => c.w && c.h && c.buffer.byteLength >= c.w * c.h * 4);
    const bytes = cs.reduce((a, c) => a + c.w * c.h * 4, 0), end = animated ? t0 + fd - TOL : next(this.lines.at, t0) - 0.0005;
    const item: Item = { id: this.nextId++, t0, end, animated, parts: [], has: cs.length > 0, bytes, to: this.sink };
    const kind = this.lines.kind[last(this.lines.at, t0)] ?? 0, sign = (c: { x: number; y: number; w: number; h: number }) => kind === 3 ? isSign(c.x / this.W, c.y / this.H, c.w / this.W, c.h / this.H) : kind === 2;
    if (this.sink) {
      // libass's pixels as they are, to the render worker (it uploads them to the GPU)
      this.sink.post({ type: "subs-add", id: item.id, t0, end, w: this.W, h: this.H, parts: cs.map(c => ({ x: c.x, y: c.y, w: c.w, h: c.h, data: c.buffer, sign: sign(c) })) }, [...new Set(cs.map(c => c.buffer))]);
    } else {
      for (const c of cs) item.parts.push({ x: c.x, y: c.y, sign: sign(c), bmp: await createImageBitmap(new ImageData(new Uint8ClampedArray(c.buffer, 0, c.w * c.h * 4), c.w, c.h)) });
      if (d.iteration !== this.gen || item.to !== this.sink) { for (const p of item.parts) p.bmp.close(); this.pump(); return; }
    }
    const k = this.items.findIndex(x => x.t0 > t0);
    this.items.splice(k < 0 ? this.items.length : k, 0, item);
    if (!this.sink) this.paint();
    this.pump();
  }
  private load(ms: number) {
    this.spent.push(ms);
    if (this.spent.length < 24) return;
    const avg = this.spent.reduce((a, b) => a + b, 0) / this.spent.length, budget = this.now.fd / Math.max(0.25, this.now.rate) * 1000;
    this.spent = [];
    this.avgMs = +avg.toFixed(1);
    if (avg > this.peakMs) this.peakMs = +avg.toFixed(1);
    const now = performance.now();
    if (!this.capped && avg > budget * 0.6 && this.H > 1080) { this.capped = true; this.caps++; this.lightSince = 0; this.resize(); }
    else if (this.capped) {
      if (avg < 7) { this.lightSince ||= now; if (now - this.lightSince > 5000) { this.capped = false; this.resize(); } }
      else this.lightSince = 0;
    }
  }
  private style(r: Rect) { if (!this.canvas) return; const s = this.canvas.style; s.left = r.x + "px"; s.top = r.y + "px"; s.width = r.w + "px"; s.height = r.h + "px"; s.transform = this.by.bottom ? `translateY(${this.by.bottom}px)` : ""; }
  place(r: Rect, dpr: number) {
    const changed = !this.rect || r.x !== this.rect.x || r.y !== this.rect.y || r.w !== this.rect.w || r.h !== this.rect.h || dpr !== this.dpr;
    this.rect = r; this.dpr = dpr;
    this.style(r);
    if (changed) { this.shown = null; this.resize(); }
  }
  /** Where the picture is while zoomed or turned (null: neither), and how far the dialogue goes with its edges; the render worker knows by itself. */
  zoom(to: Seen | null, by: TalkBy) {
    if (sameSeen(this.zoomed, to) && by.top === this.by.top && by.bottom === this.by.bottom) return;
    this.zoomed = to; this.by = by;
    if (this.rect) this.style(this.rect);
    if (this.shown) { this.shown = null; this.paint(); }
  }
  private resize() {
    if (!this.rect) return;
    // the picture's size in the render worker's canvas once it has drawn a frame, else the page's
    const [w, h] = this.sink && this.pic ? this.pic : [this.rect.w * this.dpr, this.rect.h * this.dpr], k = this.capped && h > 1080 ? 1080 / h : 1;
    const W = Math.max(1, Math.round(w * k)), H = Math.max(1, Math.round(h * k));
    if (W === this.W && H === this.H) return;
    this.W = W; this.H = H;
    if (this.canvas) { this.canvas.width = W; this.canvas.height = H; } // clears it
    this.shown = null;
    if (!this.worker) { this.start(); return; }
    this.worker.postMessage({ target: "canvas", width: W, height: H });
    this.flush();
  }
  /** Drops every picture and pending request (another size or script); the frame on screen is rendered anew at once. */
  private flush(from = -Infinity, to = Infinity) {
    this.gen++;
    this.asked.clear();
    const gone: number[] = [];
    this.items = this.items.filter(x => { const keep = x.end <= from || x.t0 >= to; if (!keep) this.drop(x, gone); return keep; });
    if (gone.length) this.sink?.post({ type: "subs-drop", ids: gone });
    this.pump();
  }
  /** A picture goes: its bitmaps, or its id for the render worker. */
  private drop(x: Item, ids: number[]) {
    if (x === this.shown) this.shown = null;
    for (const p of x.parts) p.bmp.close();
    if (x.to && x.to === this.sink) ids.push(x.id);
  }
  get cappedNow() { return this.capped; }
  /** libass's canvas size in pixels (tests). */
  get size() { return [this.W, this.H]; }
  /** A new or longer script (embedded tracks are read in pieces): pictures for [from, to) (where lines were added) go. */
  setScript(s: string, from = -Infinity, to = Infinity) {
    if (s === this.script) return;
    this.script = s;
    this.lines = assLines(s);
    this.worker?.postMessage({ target: "set-track", content: s });
    this.flush(from, to);
  }
  /**
   * Every refresh: s is the subtitle time of the video frame on screen, fd a frame's length (s), rate the playback rate,
   * offset the subtitle delay. Shows the picture for s (the page) or tells the render worker what it needs; asks libass for
   * the picture if missing and for the frames ahead.
   */
  show(s: number, fd: number, rate: number, playing: boolean, offset = 0) {
    const fdChanged = Math.abs(fd - this.now.fd) > 1e-6, offChanged = offset !== this.now.offset;
    this.now = { s, fd, rate, playing, offset };
    if (this.sink && (fdChanged || offChanged)) this.sink.post({ type: "subs-set", on: true, offset, fd, wide: this.wide });
    if (fdChanged) this.flush();
    const pic = this.sink?.picSize;
    if (pic && (!this.pic || pic[0] !== this.pic[0] || pic[1] !== this.pic[1])) { this.pic = pic; this.resize(); }
    // pictures behind (or, after a seek, far away) go; the render worker's frame on screen is s or later
    const keep: Item[] = [], gone: number[] = [];
    for (const x of this.items) {
      if ((x.end <= s - (playing ? 0 : 2) || x.t0 > s + 30) && (this.sink || x !== this.shown)) this.drop(x, gone);
      else keep.push(x);
    }
    this.items = keep;
    if (gone.length) this.sink?.post({ type: "subs-drop", ids: gone });
    if (!this.sink && !this.paint() && playing && this.worker) this.pageLate++;
    this.pump();
  }
  private cover(t: number) { return this.items.find(x => x.t0 - TOL <= t && t < x.end) ?? null; }
  /** Shows the picture for the frame on screen (the page draws); false if it is not rendered yet. */
  private paint(): boolean {
    const { s } = this.now, it = this.cover(s);
    if (!this.ctx) return !!it;
    if (it && it === this.shown) return true;
    if (!it) {
      // not rendered yet: keep the last picture while it is a frame or two late, else clear (a seek)
      const sh = this.shown;
      if (sh && s >= sh.t0 && s < sh.end + 2.5 * this.now.fd) return false;
      if (!sh) return false;
    }
    if (this.shown && this.shown !== it && !this.items.includes(this.shown)) for (const p of this.shown.parts) p.bmp.close();
    this.ctx.clearRect(0, 0, this.W, this.H);
    const z = this.zoomed, away = this.signs.take(z && it?.parts.some(p => p.sign) ? signTransform(this.rect!, z, this.rect!.x, this.rect!.y) : "");
    const top = (p: { y: number; bmp: ImageBitmap; sign: boolean }) => !p.sign && atTop(p.y / this.H, p.bmp.height / this.H), up = this.tops.take(this.by.top !== this.by.bottom && it?.parts.some(top) ? `translateY(${this.by.top}px)` : "");
    for (const p of it?.parts ?? []) (p.sign && away || up && top(p) && up || this.ctx).drawImage(p.bmp, p.x, p.y);
    this.shown = it;
    return !!it;
  }
  /** Keeps libass busy (two requests at most): the frame on screen first, then the frames ahead, up to 1 s and 96 MB. */
  private pump() {
    if (!this.worker || this.failed) return;
    const { s, fd, rate, playing } = this.now, grid = (x: number) => s + Math.ceil((x - s - TOL) / fd) * fd; // the first frame from x
    let t = s, bytes = 0;
    const horizon = s + (playing ? Math.min(1, 24 * fd) * Math.max(1, rate) : 6 * fd);
    while (this.busy < 2 && t < horizon && bytes < 96 << 20) {
      const it = this.cover(t);
      if (it) { bytes += it.bytes; t = grid(Math.max(it.end, t + fd / 2)); continue; }
      const ms = Math.round(t * 1000);
      if (this.asked.has(ms)) break; // its end is not known before it comes
      this.asked.set(ms, this.gen); this.busy++;
      this.worker.postMessage({ target: "oneshot-render", lastRendered: ms / 1000, renderNow: true, iteration: this.gen });
      break;
    }
  }
  /** Whether a picture with anything in it is shown now (tests). */
  get drawn() { return this.sink ? this.sink.drawn : !!this.shown?.parts.length; }
  /** The subtitle time the picture on screen was rendered for (tests). */
  get shownAt() { if (!this.sink) return this.shown ? this.shown.t0 : null; const t = this.sink.shownAt; return Number.isNaN(t) ? null : t; }
  /** Frames (render worker) or refreshes (page), while playing, shown without the picture rendered for them (tests). */
  get late() { return this.sink ? this.sink.late - this.lateBase : this.pageLate; }
  /** Where the pictures are drawn (tests). */
  get where() { return this.sink ? "render worker" : "page"; }
  destroy() {
    this.worker?.terminate(); this.worker = null;
    this.gen++;
    const gone: number[] = [];
    for (const x of this.items) this.drop(x, gone);
    if (this.shown) for (const p of this.shown.parts) p.bmp.close();
    this.items = []; this.shown = null;
    this.sink?.post({ type: "subs-set", on: false, offset: this.now.offset, fd: this.now.fd });
    this.signs.remove(); this.tops.remove();
    this.canvas?.remove();
    this.unpin();
  }
}

/** The first bound after t (a still picture serves until then), Infinity after the last. */
function next(b: number[], t: number): number {
  let lo = 0, hi = b.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (b[m] <= t + 0.0005) lo = m + 1; else hi = m; }
  return lo < b.length ? b[lo] : Infinity;
}
/** The index of the last bound at or before t, -1 before the first. */
function last(b: number[], t: number): number { const n = next(b, t); return (n === Infinity ? b.length : b.indexOf(n)) - 1; }
