// PGS (Blu-ray "Presentation Graphic Stream") subtitles: display sets of segments decoded into pictures, RGBA rectangles
// on the composition (often 1920 x 1080, also under 4K video). Display sets come one per Matroska block or, in a .sup file,
// as segments with a 13-byte "PG" header each.
//
// Segments: PCS (0x16) composition: size, state, palette, objects and where they go (cropped or not); WDS (0x17) windows;
// PDS (0x14) palette entries Y Cr Cb A; ODS (0x15) objects, run-length coded and split over segments when large; END (0x80).
// Objects and palettes last for an epoch (from a PCS whose state is "epoch start"): a later display set may show objects
// sent earlier with another palette (a fade) or other cropping. Checked against FFmpeg's decoder (pgssubdec) on generated
// streams (tests/gen_media.py, pgs.mkv): same pixels, colours within a level, except that FFmpeg ignores cropping.

/** A rectangle of the picture: straight (not premultiplied) RGBA. */
export interface PgsRect { x: number; y: number; w: number; h: number; rgba: Uint8ClampedArray<ArrayBuffer>; forced: boolean }
/** What a display set puts on screen from its time on (no rects: nothing, the screen is cleared). */
export interface PgsPicture { t: number; w: number; h: number; rects: PgsRect[] }

interface Obj { w: number; h: number; size: number; data: Uint8Array[]; got: number; indices: Uint8Array | null }
interface Placed { id: number; x: number; y: number; forced: boolean; crop: [number, number, number, number] | null }
interface Composition { w: number; h: number; state: number; paletteUpdate: boolean; palette: number; objects: Placed[] }

const PDS = 0x14, ODS = 0x15, PCS = 0x16, END = 0x80; // and WDS 0x17, not needed
const be16 = (b: Uint8Array, o: number) => b[o] << 8 | b[o + 1];

/**
 * A palette entry as players show it: limited-range Y Cr Cb to full-range RGB, BT.709 above 576 lines and BT.601 below (as
 * FFmpeg), rounded; alpha as given. Packed little-endian RGBA (byte order r, g, b, a in memory).
 */
export function pgsColor(y: number, cr: number, cb: number, a: number, hd: boolean): number {
  const Y = (y - 16) * 255 / 219, R = (cr - 128) * 255 / 224, B = (cb - 128) * 255 / 224;
  const [kr, kgb, kgr, kb] = hd ? [1.5748, 0.1873, 0.4681, 1.8556] : [1.402, 0.344136, 0.714136, 1.772];
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return (c(Y + kr * R) | c(Y - kgb * B - kgr * R) << 8 | c(Y + kb * B) << 16 | a << 24) >>> 0;
}

/**
 * An object's run-length code to palette indices (w x h). Lines end with 0 0; a short line is filled with index 0 (FFmpeg
 * rejects it), extra pixels on a line are dropped with the rest of it.
 */
export function pgsRle(src: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  let i = 0, x = 0, y = 0;
  while (i < src.length && y < h) {
    let c = src[i++], run = 1;
    if (c === 0) {
      const f = src[i++] ?? 0;
      run = f & 0x3f;
      if (f & 0x40) run = run << 8 | (src[i++] ?? 0);
      c = f & 0x80 ? src[i++] ?? 0 : 0;
      if (run === 0) { x = 0; y++; continue; } // end of line
    }
    const n = Math.min(run, w - x);
    if (n > 0 && c) out.fill(c, y * w + x, y * w + x + n);
    x += n;
  }
  return out;
}

/** A palette entry's color as shown (8-bit RGB in and out): image subtitles of HDR video, color/overlay.ts. */
export type PgsColorMap = (r: number, g: number, b: number) => [number, number, number];

/** Pixels of an object at most: a disc's fit its 1920x1080 or 3840x2160 picture; damaged sizes go to 65535x65535. */
const MAX_OBJECT = 4096 * 4096;
export class PgsDecoder {
  private palettes = new Map<number, Uint32Array>();
  private map: PgsColorMap | null;
  constructor(map: PgsColorMap | null = null) { this.map = map; }
  private objects = new Map<number, Obj>();
  private comp: Composition | null = null;
  private epoch = false; // an epoch start was seen since the last reset: objects of a normal display set can be known

  /** Forgets every object and palette (a seek: the next display set to use is an epoch start or acquisition point). */
  reset() { this.palettes.clear(); this.objects.clear(); this.comp = null; this.epoch = false; }

  /**
   * Feeds segments (a Matroska block: one display set; or any part of one) at time t (s). Returns the picture of each display
   * set that ended in them; a display set that needs objects or a palette not seen (its epoch began before a reset) gives
   * none.
   */
  push(data: Uint8Array, t: number): PgsPicture[] {
    const out: PgsPicture[] = [];
    let o = 0;
    while (o + 3 <= data.length) {
      const kind = data[o], size = be16(data, o + 1), p = data.subarray(o + 3, Math.min(data.length, o + 3 + size));
      o += 3 + size;
      if (kind === PCS) this.pcs(p);
      else if (kind === PDS) this.pds(p);
      else if (kind === ODS) this.ods(p);
      else if (kind === END) { const pic = this.end(t); if (pic) out.push(pic); }
      // WDS: windows bound where objects may be drawn; players draw objects where the composition puts them
    }
    return out;
  }

  private pcs(p: Uint8Array) {
    if (p.length < 11) return;
    const state = p[7], objects: Placed[] = [];
    if (state & 0x80) { this.palettes.clear(); this.objects.clear(); this.epoch = true; } // epoch start
    else if (state & 0x40) this.epoch = true; // acquisition point: everything is sent again
    for (let k = 0, o = 11; k < p[10] && o + 8 <= p.length; k++) {
      const flags = p[o + 3], cropped = !!(flags & 0x80) && o + 16 <= p.length;
      objects.push({ id: be16(p, o), x: be16(p, o + 4), y: be16(p, o + 6), forced: !!(flags & 0x40), crop: cropped ? [be16(p, o + 8), be16(p, o + 10), be16(p, o + 12), be16(p, o + 14)] : null });
      o += cropped ? 16 : 8;
    }
    this.comp = { w: be16(p, 0), h: be16(p, 2), state, paletteUpdate: !!(p[8] & 0x80), palette: p[9], objects };
  }

  private pds(p: Uint8Array) {
    if (p.length < 2) return;
    const id = p[0], hd = (this.comp?.h ?? 1080) > 576;
    let pal = this.palettes.get(id);
    if (!pal) this.palettes.set(id, pal = new Uint32Array(256)); // entries not given are transparent
    for (let o = 2; o + 5 <= p.length; o += 5) {
      let c = pgsColor(p[o + 1], p[o + 2], p[o + 3], p[o + 4], hd);
      if (this.map && c >>> 24) { const [r, g, b] = this.map(c & 255, c >> 8 & 255, c >> 16 & 255); c = (r | g << 8 | b << 16 | (c & 0xff000000)) >>> 0; }
      pal[p[o]] = c;
    }
  }

  private ods(p: Uint8Array) {
    if (p.length < 4) return;
    const id = be16(p, 0), seq = p[3];
    if (seq & 0x80) {
      if (p.length < 11) return;
      // the data length counts the 4 bytes of width and height
      if (be16(p, 7) * be16(p, 9) > MAX_OBJECT) { this.objects.delete(id); return; }
      const size = (p[4] << 16 | p[5] << 8 | p[6]) - 4, obj: Obj = { w: be16(p, 7), h: be16(p, 9), size, data: [p.slice(11)], got: p.length - 11, indices: null };
      this.objects.set(id, obj);
    } else {
      const obj = this.objects.get(id);
      if (!obj || obj.indices) return;
      obj.data.push(p.slice(4)); obj.got += p.length - 4;
    }
  }

  private end(t: number): PgsPicture | null {
    const c = this.comp;
    this.comp = null;
    if (!c) return null;
    if (!c.objects.length) return { t, w: c.w, h: c.h, rects: [] }; // clears: needs nothing sent before
    if (!this.epoch) return null;
    const pal = this.palettes.get(c.palette), rects: PgsRect[] = [];
    for (const pl of c.objects) {
      const obj = this.objects.get(pl.id);
      if (!obj || !pal) return null; // its epoch began before what was read
      const idx = this.indices(obj);
      let [cx, cy, cw, ch] = pl.crop ?? [0, 0, obj.w, obj.h];
      cx = Math.min(cx, obj.w); cy = Math.min(cy, obj.h); cw = Math.min(cw, obj.w - cx); ch = Math.min(ch, obj.h - cy);
      if (cw <= 0 || ch <= 0) continue;
      const rgba = new Uint8ClampedArray(cw * ch * 4), px = new Uint32Array(rgba.buffer);
      for (let y = 0; y < ch; y++) {
        const row = (cy + y) * obj.w + cx;
        for (let x = 0; x < cw; x++) px[y * cw + x] = pal[idx[row + x]];
      }
      rects.push({ x: pl.x, y: pl.y, w: cw, h: ch, rgba, forced: pl.forced });
    }
    return { t, w: c.w, h: c.h, rects };
  }

  private indices(obj: Obj): Uint8Array {
    if (obj.indices) return obj.indices;
    const all = obj.data.length === 1 ? obj.data[0] : (() => { const b = new Uint8Array(obj.got); let o = 0; for (const d of obj.data) { b.set(d, o); o += d.length; } return b; })();
    obj.indices = pgsRle(all, obj.w, obj.h);
    obj.data = [];
    return obj.indices;
  }
}

/** A .sup file (segments with "PG", PTS, DTS headers) as display sets: each set's segments and its time (s). */
export function splitSup(sup: Uint8Array): { t: number; data: Uint8Array }[] {
  const sets: { t: number; data: Uint8Array }[] = [];
  let o = 0, start = -1, t = 0, parts: Uint8Array[] = [];
  while (o + 13 <= sup.length && sup[o] === 0x50 && sup[o + 1] === 0x47) {
    const pts = (sup[o + 2] * 2 ** 24 + (sup[o + 3] << 16 | sup[o + 4] << 8 | sup[o + 5])) / 90000, size = be16(sup, o + 11);
    if (start < 0) { start = o; t = pts; }
    parts.push(sup.subarray(o + 10, o + 13 + size));
    if (sup[o + 10] === END) {
      const n = parts.reduce((a, b) => a + b.length, 0), data = new Uint8Array(n);
      let k = 0; for (const b of parts) { data.set(b, k); k += b.length; }
      sets.push({ t, data }); parts = []; start = -1;
    }
    o += 13 + size;
  }
  return sets;
}
