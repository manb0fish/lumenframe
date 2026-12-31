// PGS pictures on screen. A display set shows from its time until the next one's (a line ends with a display set that
// clears it). On the canvas paths the render worker draws them into the frames they belong to, as ASS (sub-overlay.ts); on
// the native path the page draws them on a canvas over the video element, shown only while a line is. Unlike animated
// ASS they change once a line, so the page needs no help keeping them with their frames (in-page.ts).
import type { Vec8 } from "../color/params.ts";
import type { SubtitleSink } from "../core/engine.ts";
import type { PgsPicture, PgsRect } from "./pgs.ts";
import { isSign, signTransform, SignCanvas, talkMove } from "./signs.ts";
import type { Rect, TalkBy } from "./view.ts";

/** Frame times are known to a millisecond or so (Matroska rounds them). */
const TOL = 0.002;
/** Display sets prepared ahead of the one on screen: the render worker draws frames ahead of the clock. */
const AHEAD = 2, AHEAD_S = 3;

/** A part in CSS pixels of the player, and where it came from. */
export interface Placed { x: number; y: number; w: number; h: number; r: PgsRect; sign: boolean }
/**
 * Where a composition's parts go over the picture (rect, in the player box): the composition over all of the picture and
 * centred on it, as a Blu-ray frames it. A cropped 2.39:1 encode with 16:9 subtitles then has them where the disc had
 * them, which may be below the picture, in the bar. A 4:3 picture without the disc's side bars: as high as the picture,
 * and parts may be beside it. Parts are kept inside the player.
 */
export function placePgs(p: PgsPicture, rect: Rect, box: { w: number; h: number }): Placed[] {
  const k = Math.max(rect.w / p.w, rect.h / p.h), x0 = rect.x + (rect.w - p.w * k) / 2, y0 = rect.y + (rect.h - p.h * k) / 2;
  return p.rects.map(r => {
    const w = r.w * k, h = r.h * k;
    return { x: Math.max(0, Math.min(box.w - w, x0 + r.x * k)), y: Math.max(0, Math.min(box.h - h, y0 + r.y * k)), w, h, r, sign: isSign(r.x / p.w, r.y / p.h, r.w / p.w, r.h / p.h) };
  });
}

/** How far the composition reaches past the picture, above and below. */
const overhang = (p: { w: number; h: number } | null, rect: Rect) => p ? Math.max(0, p.h * Math.max(rect.w / p.w, rect.h / p.h) - rect.h) / 2 : 0;
/** The same for the render worker's overlay: in composition pixels over the picture, whose size in them is w x h (it scales that to the picture). */
export function overlayParts(p: PgsPicture | null, placed: Placed[], rect: Rect) {
  const k = Math.max(rect.w / (p?.w ?? 1920), rect.h / (p?.h ?? 1080)); // as placePgs
  return { w: rect.w / k, h: rect.h / k, over: overhang(p, rect) / k, parts: placed.map(q => ({ x: (q.x - rect.x) / k, y: (q.y - rect.y) / k, w: q.r.w, h: q.r.h, sign: q.sign })) };
}

interface Item { id: number; k: number; t0: number; end: number; parts: Placed[]; over: number; bmps: ImageBitmap[] | null; to: SubtitleSink | null }

export class PgsView {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private sink: SubtitleSink | null = null;
  private items: Item[] = []; // by t0
  private shown: Item | null = null;
  private nextId = 1;
  private gen = 0;
  private rect: Rect | null = null;
  private signs = new SignCanvas(() => this.canvas);
  private zoomed: Rect | null = null;
  private by: TalkBy = { top: 0, bottom: 0 };
  private box = { w: 0, h: 0 };
  private dpr = 1;
  private now = { s: 0, fd: 1 / 24, offset: 0 };
  private lateBase = 0;
  private pageLate = 0;
  constructor(private host: HTMLElement, sink: SubtitleSink | null) { this.output(sink); }

  /** The render worker that draws the pictures (null: the page does). */
  setSink(sink: SubtitleSink | null) { if (sink !== this.sink) this.output(sink); }
  private output(sink: SubtitleSink | null) {
    this.sink?.post({ type: "subs-set", on: false, offset: this.now.offset, fd: this.now.fd });
    this.flush();
    this.sink = sink;
    if (sink) {
      this.signs.remove(); this.canvas?.remove(); this.canvas = null; this.ctx = null;
      this.lateBase = sink.late;
      sink.post({ type: "subs-set", on: true, offset: this.now.offset, fd: this.now.fd });
    } else if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.canvas.className = "subs-pgs";
      this.canvas.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;display:none";
      this.ctx = this.canvas.getContext("2d")!;
      this.host.append(this.canvas);
      this.size();
    }
  }
  /** The picture's place in the player (CSS pixels), the player's size, the device pixel ratio. */
  place(rect: Rect, box: { w: number; h: number }, dpr: number) {
    const r = this.rect;
    if (r && r.x === rect.x && r.y === rect.y && r.w === rect.w && r.h === rect.h && box.w === this.box.w && box.h === this.box.h && dpr === this.dpr) return;
    this.rect = rect; this.box = { ...box }; this.dpr = dpr;
    this.size();
    this.flush(); // placed anew
  }
  /** Where the picture is while zoomed (null: it is not), and how far the dialogue goes with its edges; the render worker knows by itself. */
  zoom(to: Rect | null, by: TalkBy) {
    const o = this.zoomed;
    if (o === to || o && to && o.x === to.x && o.y === to.y && o.w === to.w && by.top === this.by.top && by.bottom === this.by.bottom) return;
    this.zoomed = to; this.by = by;
    if (this.canvas && this.shown) { this.shown = null; this.paint(); }
  }
  private size() {
    if (!this.canvas) return;
    const s = this.canvas.style;
    s.width = this.box.w + "px"; s.height = this.box.h + "px";
    this.canvas.width = Math.max(1, Math.round(this.box.w * this.dpr)); this.canvas.height = Math.max(1, Math.round(this.box.h * this.dpr));
    this.shown = null;
  }
  /** On an HDR display: the light of the pictures' white, cd/m2, and their primaries (SubsMsg). */
  light = 203;
  prim: Vec8 | undefined;
  /** Every picture goes (another place, sink or filter); the ones needed are made again. */
  flush() {
    this.gen++;
    const ids: number[] = [];
    for (const x of this.items) this.drop(x, ids);
    this.items = [];
    if (ids.length) this.sink?.post({ type: "subs-drop", ids });
  }
  private drop(x: Item, ids: number[]) {
    if (x === this.shown) this.shown = null;
    for (const b of x.bmps ?? []) b.close();
    if (x.to && x.to === this.sink) ids.push(x.id);
  }
  /**
   * Every refresh: s is the subtitle time of the video frame on screen, fd a frame's length, offset the subtitle delay,
   * times the display sets' times, get(k) display set k's picture (null: not read or decodable yet), end when the last
   * one stops. Shows the picture for s (the page) or gives the render worker the ones it needs.
   */
  show(s: number, fd: number, playing: boolean, offset: number, times: readonly number[], get: (k: number) => PgsPicture | null, end = Infinity) {
    const changed = Math.abs(fd - this.now.fd) > 1e-6 || offset !== this.now.offset;
    this.now = { s, fd, offset };
    if (this.sink && changed) this.sink.post({ type: "subs-set", on: true, offset, fd });
    if (!this.rect) return;
    // the display set on screen: the last one at or before s
    let lo = 0, hi = times.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] <= s + TOL) lo = m + 1; else hi = m; }
    const first = lo - 1;
    // pictures behind, or (after a seek) far away, go
    const keep: Item[] = [], gone: number[] = [];
    for (const x of this.items) {
      if ((x.end <= s - (playing ? 0 : 2) || x.t0 > s + 30) && (this.sink || x !== this.shown)) this.drop(x, gone);
      else keep.push(x);
    }
    this.items = keep;
    if (gone.length) this.sink?.post({ type: "subs-drop", ids: gone });
    for (let k = first, n = 0; k < times.length && n <= AHEAD && (k === first || times[k] < s + AHEAD_S); k++, n++) {
      if (this.items.some(x => x.k === k)) continue;
      if (k < 0) { this.add(-1, 0, times[0] ?? end, null); continue; } // before the first: nothing, said so (the render worker counts frames without a picture)
      const pic = get(k);
      if (pic) this.add(k, times[k], times[k + 1] ?? end, pic);
    }
    if (!this.sink && !this.paint() && playing && first >= 0) this.pageLate++;
  }
  private add(k: number, t0: number, end: number, pic: PgsPicture | null) {
    const parts = pic ? placePgs(pic, this.rect!, this.box) : [], it: Item = { id: this.nextId++, k, t0, end, parts, over: overhang(pic, this.rect!), bmps: parts.length ? null : [], to: this.sink };
    const at = this.items.findIndex(x => x.t0 > t0);
    this.items.splice(at < 0 ? this.items.length : at, 0, it);
    if (this.sink) {
      // in composition pixels over the picture: the overlay scales the item's w x h to the picture
      const { w, h, over, parts: at } = overlayParts(pic, parts, this.rect!), sp = parts.map((p, i) => ({ ...at[i], data: p.r.rgba.slice().buffer }));
      this.sink.post({ type: "subs-add", id: it.id, t0, end, w, h, over, parts: sp, light: this.light, prim: this.prim }, sp.map(p => p.data));
      return;
    }
    if (!parts.length) { this.paint(); return; }
    const gen = this.gen;
    void Promise.all(parts.map(p => createImageBitmap(new ImageData(p.r.rgba, p.r.w, p.r.h)))).then(b => {
      if (gen !== this.gen || !this.items.includes(it)) { for (const x of b) x.close(); return; }
      it.bmps = b;
      this.paint();
    }, () => { /* left out */ });
  }
  private cover(s: number) { return this.items.find(x => x.t0 - TOL <= s && s < x.end) ?? null; }
  /** Shows the picture for the frame on screen (the page draws); false if it is not ready. */
  private paint(): boolean {
    if (!this.ctx || !this.canvas) return true;
    const s = this.now.s, it = this.cover(s), ready = !!it?.bmps;
    if (ready && it === this.shown) return true;
    if (!ready) {
      // not ready: keep the last picture while it is a frame or two late, else clear (a seek)
      const sh = this.shown;
      if (sh && s >= sh.t0 && s < sh.end + 2.5 * this.now.fd) return false;
      if (!sh && !it) return true;
    }
    const c = this.ctx, d = this.dpr;
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const use = ready ? it! : null;
    this.canvas.style.display = use?.parts.length ? "" : "none"; // nothing over the video between lines
    const z = this.zoomed, away = this.signs.take(z && use?.parts.some(p => p.sign) ? signTransform(this.rect!, z, 0, 0) : "");
    for (const [i, p] of (use?.parts ?? []).entries()) (p.sign && away || c).drawImage(use!.bmps![i], p.x * d, this.top(p, use!.over) * d, p.w * d, p.h * d);
    this.shown = use;
    return ready;
  }
  /** Where a part goes: dialogue with the edge of the picture it lies at, inside the player. */
  private top(p: Placed, over: number) {
    const r = this.rect!, by = p.sign ? 0 : talkMove((p.y - r.y) / r.h, p.h / r.h, this.by, over);
    return by ? Math.max(0, Math.min(this.box.h - p.h, p.y + by)) : p.y;
  }
  /** Whether a picture with anything in it is shown now (tests). */
  get drawn() { return this.sink ? this.sink.drawn : !!this.shown?.parts.length; }
  /** The time of the display set on screen (tests). */
  get shownAt() { if (!this.sink) return this.shown ? this.shown.t0 : null; const t = this.sink.shownAt; return Number.isNaN(t) ? null : t; }
  /** Frames (render worker) or refreshes (page), while playing, shown without their picture ready (tests). */
  get late() { return this.sink ? this.sink.late - this.lateBase : this.pageLate; }
  get where() { return this.sink ? "render worker" : "page"; }
  /** The parts on screen in CSS pixels of the player (tests). */
  get parts() { const at = this.sink?.shownAt; return (this.sink ? this.items.find(x => Math.abs(x.t0 - at!) < TOL) : this.shown)?.parts.map(p => ({ x: Math.round(p.x), y: Math.round(p.y), w: Math.round(p.w), h: Math.round(p.h), forced: p.r.forced })) ?? []; }
  destroy() {
    this.flush();
    this.sink?.post({ type: "subs-set", on: false, offset: this.now.offset, fd: this.now.fd });
    this.signs.remove();
    this.canvas?.remove();
  }
}
