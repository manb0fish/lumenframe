import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PgsDecoder, pgsColor, pgsRle, splitSup, type PgsPicture } from "../../src/subs/pgs.ts";
import { matroskaBlockSize, readEmbedded, readMatroskaPacket, type ByteReader } from "../../src/subs/containers.ts";
import { overlayParts, placePgs } from "../../src/subs/pgs-view.ts";
// @ts-expect-error a plain JS helper of the browser tests
import { readPng } from "../e2e/png.mjs";

// A small PGS writer (as tests/gen_media.py's, for hand-made streams)
const be = (v: number) => [v >> 8 & 255, v & 255];
const seg = (k: number, p: number[]) => [k, ...be(p.length), ...p];
function rle(rows: number[][]): number[] {
  const out: number[] = [];
  for (const row of rows) {
    for (let x = 0; x < row.length;) {
      const c = row[x]; let L = 1;
      while (x + L < row.length && row[x + L] === c && L < 16383) L++;
      if (c && L < 3) for (let k = 0; k < L; k++) out.push(c);
      else if (!c) out.push(0, ...(L < 64 ? [L] : [0x40 | L >> 8, L & 255]));
      else out.push(0, ...(L < 64 ? [0x80 | L] : [0xc0 | L >> 8, L & 255]), c);
      x += L;
    }
    out.push(0, 0);
  }
  return out;
}
type Obj = { id: number; x: number; y: number; forced?: boolean; crop?: [number, number, number, number] };
const pcs = (state: number, objs: Obj[], palUpdate = false, w = 1920, h = 1080) =>
  seg(0x16, [...be(w), ...be(h), 0x10, 0, 0, state, palUpdate ? 0x80 : 0, 0, objs.length,
    ...objs.flatMap(o => [...be(o.id), 0, (o.crop ? 0x80 : 0) | (o.forced ? 0x40 : 0), ...be(o.x), ...be(o.y), ...(o.crop ? o.crop.flatMap(be) : [])])]);
const pds = (version: number, ent: number[][]) => seg(0x14, [0, version, ...ent.flat()]);
function ods(id: number, rows: number[][], max = 65535): number[] {
  const data = rle(rows), out: number[] = [];
  for (let o = 0, first = true; first || o < data.length; first = false) {
    const room = max - 4 - (first ? 7 : 0), part = data.slice(o, o + room);
    o += part.length;
    out.push(...seg(0x15, [...be(id), 0, (first ? 0x80 : 0) | (o >= data.length ? 0x40 : 0), ...(first ? [(data.length + 4) >> 16, ...be(data.length + 4), ...be(rows[0].length), ...be(rows.length)] : []), ...part]));
  }
  return out;
}
const END = seg(0x80, []);
const block = (...s: number[][]) => new Uint8Array(s.flat());
const WHITE = [1, 235, 128, 128, 255], BLACK = [2, 16, 128, 128, 255], HALF = [3, 126, 128, 128, 128];
const px = (p: PgsPicture, r: number, x: number, y: number) => Array.from(p.rects[r].rgba.subarray((y * p.rects[r].w + x) * 4, (y * p.rects[r].w + x) * 4 + 4));

describe("PGS palette and run-length code", () => {
  it("shows limited-range white and black as full range, BT.709 above 576 lines and BT.601 below", () => {
    const rgba = (v: number) => [v & 255, v >> 8 & 255, v >> 16 & 255, v >>> 24];
    expect(rgba(pgsColor(235, 128, 128, 255, true))).toEqual([255, 255, 255, 255]);
    expect(rgba(pgsColor(16, 128, 128, 7, true))).toEqual([0, 0, 0, 7]);
    // pure red in 8 bits: BT.709 Y 63 Cr 240 Cb 102, BT.601 Y 81 Cr 240 Cb 90; back within a level (8-bit rounding)
    const near = (got: number[], want: number[]) => got.every((v, i) => Math.abs(v - want[i]) <= 1);
    expect(near(rgba(pgsColor(63, 240, 102, 255, true)), [255, 0, 0, 255])).toBe(true);
    expect(near(rgba(pgsColor(81, 240, 90, 255, false)), [255, 0, 0, 255])).toBe(true);
    expect(near(rgba(pgsColor(81, 240, 90, 255, true)), [255, 0, 0, 255])).toBe(false); // the other matrix is far off
  });
  it("decodes single pixels, short and long runs of a colour and of transparency, line by line", () => {
    const rows = [[1, 2, 2, 0, 0, 0, ...Array(70).fill(3), ...Array(99).fill(0), 1], [...Array(176).fill(2)], [...Array(176).fill(0)]];
    expect(Array.from(pgsRle(new Uint8Array(rle(rows)), 176, 3))).toEqual(rows.flat());
  });
  it("fills a short line with index 0 and drops what runs past a line's end", () => {
    // line 1: 2 pixels then end of line (2 short); line 2: a run of 6 into a line of 4, then end of line
    expect(Array.from(pgsRle(new Uint8Array([1, 1, 0, 0, 0, 0x86, 5, 0, 0]), 4, 2))).toEqual([1, 1, 0, 0, 5, 5, 5, 5]);
  });
});

describe("PGS display sets", () => {
  const A = [[1, 1, 2, 2], [3, 3, 0, 1]];
  it("shows an epoch start's objects at their places, and clears", () => {
    const d = new PgsDecoder();
    const [p] = d.push(block(pcs(0x80, [{ id: 0, x: 100, y: 900 }]), pds(0, [WHITE, BLACK, HALF]), ods(0, A), END), 1.5);
    expect([p.t, p.w, p.h, p.rects.length, p.rects[0].x, p.rects[0].y, p.rects[0].w, p.rects[0].h]).toEqual([1.5, 1920, 1080, 1, 100, 900, 4, 2]);
    expect([px(p, 0, 0, 0), px(p, 0, 2, 0), px(p, 0, 0, 1), px(p, 0, 2, 1)]).toEqual([[255, 255, 255, 255], [0, 0, 0, 255], [128, 128, 128, 128], [0, 0, 0, 0]]);
    const [c] = d.push(block(pcs(0, []), END), 3);
    expect([c.t, c.rects.length]).toEqual([3, 0]);
  });
  it("keeps objects through the epoch: a palette update shows them in new colours, a later set crops and moves them", () => {
    const d = new PgsDecoder();
    d.push(block(pcs(0x80, [{ id: 0, x: 10, y: 20 }]), pds(0, [WHITE, BLACK]), ods(0, A), END), 1);
    const [f] = d.push(block(pcs(0, [{ id: 0, x: 10, y: 20 }], true), pds(1, [[1, 235, 128, 128, 100]])), 2);
    expect(f).toBe(undefined); // its END is in the next block
    const [g] = d.push(block(END), 2);
    expect([px(g, 0, 0, 0), px(g, 0, 2, 0)]).toEqual([[255, 255, 255, 100], [0, 0, 0, 255]]); // entry 2 kept
    const [h] = d.push(block(pcs(0, [{ id: 0, x: 50, y: 60, crop: [1, 0, 2, 2] }]), END), 3);
    expect([h.rects[0].x, h.rects[0].y, h.rects[0].w, h.rects[0].h, px(h, 0, 0, 0), px(h, 0, 1, 0)]).toEqual([50, 60, 2, 2, [255, 255, 255, 100], [0, 0, 0, 255]]);
  });
  it("puts together an object split over segments", () => {
    const rows = Array.from({ length: 40 }, (_, y) => Array.from({ length: 300 }, (_, x) => (x * 7 + y * 3) % 5));
    const whole = new PgsDecoder().push(block(pcs(0x80, [{ id: 3, x: 0, y: 0 }]), pds(0, [WHITE, BLACK, HALF, [4, 82, 240, 90, 255]]), ods(3, rows), END), 0)[0];
    const split = new PgsDecoder().push(block(pcs(0x80, [{ id: 3, x: 0, y: 0 }]), pds(0, [WHITE, BLACK, HALF, [4, 82, 240, 90, 255]]), ods(3, rows, 500), END), 0)[0];
    const segs = (b: number[]) => { let n = 0; for (let o = 0; o < b.length; o += 3 + (b[o + 1] << 8 | b[o + 2])) n++; return n; };
    expect([segs(ods(3, rows)), segs(ods(3, rows, 500))]).toEqual([1, 30]);
    expect(Array.from(split.rects[0].rgba)).toEqual(Array.from(whole.rects[0].rgba));
  });
  it("after a reset, shows nothing for a set whose objects came before it, until an epoch start or acquisition point", () => {
    const d = new PgsDecoder();
    d.push(block(pcs(0x80, [{ id: 0, x: 0, y: 0 }]), pds(0, [WHITE]), ods(0, A), END), 1);
    d.reset();
    expect(d.push(block(pcs(0, [{ id: 0, x: 0, y: 0 }], true), pds(1, [WHITE]), END), 2)).toEqual([]);
    expect(d.push(block(pcs(0, []), END), 3)[0].rects).toEqual([]); // a clear needs nothing
    expect(d.push(block(pcs(0x40, [{ id: 0, x: 5, y: 5, forced: true }]), pds(0, [WHITE, BLACK]), ods(0, A), END), 4)[0].rects[0].forced).toBe(true);
  });
});

describe("damaged objects", () => {
  it("an object of 65535 x 65535 is not made", () => {
    const seg = (type: number, p: number[]) => [type, p.length >> 8, p.length & 255, ...p], big = seg(0x15, [0, 0, 0, 0xc0, 0, 0, 5, 0xff, 0xff, 0xff, 0xff, 1]);
    const d = new PgsDecoder(), pcs = seg(0x16, [7, 128, 4, 56, 0x10, 0, 0, 0x80, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(d.push(new Uint8Array([...pcs, ...seg(0x14, [0, 0, 1, 235, 128, 128, 255]), ...big, ...seg(0x80, [])]), 1)).toEqual([]);
  });
});
describe("PGS placement over the picture", () => {
  const rect = (x: number, y: number, w: number, h: number) => ({ x: x, y: y, w: w, h: h, rgba: new Uint8ClampedArray(w * h * 4), forced: false });
  const pic = (...rects: ReturnType<typeof rect>[]): PgsPicture => ({ t: 0, w: 1920, h: 1080, rects });
  it("scales a composition of the picture's shape onto it", () => {
    const [p] = placePgs(pic(rect(460, 944, 1000, 60)), { x: 0, y: 100, w: 1280, h: 720 }, { w: 1280, h: 920 });
    expect([p.x, p.y, p.w, p.h].map(v => +v.toFixed(3))).toEqual([306.667, 729.333, 666.667, 40]);
  });
  it("4:3 video without the disc's side bars: as large and as low as on the disc, beside the picture if it must", () => {
    const player = { w: 1920, h: 1080 }, [a, b] = placePgs(pic(rect(460, 950, 1000, 60), rect(100, 950, 100, 60)), { x: 240, y: 0, w: 1440, h: 1080 }, player);
    expect([a.x, a.y, a.w, a.h, b.x]).toEqual([460, 950, 1000, 60, 100]);
    // the canvas paths' overlay draws them at the same place: its item is stretched over the picture
    for (const pr of [{ x: 240, y: 0, w: 1440, h: 1080 }, { x: 0, y: 138, w: 1920, h: 804 }, { x: 0, y: 0, w: 1920, h: 1080 }]) {
      const c0 = pic(rect(460, 880, 1000, 60), rect(460, 950, 1000, 60)), pl = placePgs(c0, pr, player), o = overlayParts(c0, pl, pr), kx = pr.w / o.w, ky = pr.h / o.h;
      o.parts.forEach((q, i) => [pr.x + q.x * kx, pr.y + q.y * ky, q.w * kx, q.h * ky].forEach((v, n) => expect(v).toBeCloseTo([pl[i].x, pl[i].y, pl[i].w, pl[i].h][n], 6)));
    }
    const [c] = placePgs(pic(rect(100, 950, 100, 60)), { x: 0, y: 0, w: 1440, h: 1080 }, { w: 1440, h: 1080 });
    expect(c.x).toBe(0); // no room beside it
  });
  it("keeps a cropped encode's 16:9 subtitles where the disc had them, inside the player", () => {
    // 1920x804 (2.39:1) in a 16:9 player: the composition centred on it, a line in the lower bar stays there
    const [a] = placePgs(pic(rect(460, 944, 1000, 60)), { x: 0, y: 138, w: 1920, h: 804 }, { w: 1920, h: 1080 });
    expect([a.x, a.y]).toEqual([460, 944]);
    // the player as wide as the picture: a line below the picture is moved up into the player
    const [b] = placePgs(pic(rect(460, 1000, 1000, 60)), { x: 0, y: 0, w: 1920, h: 804 }, { w: 1920, h: 804 });
    expect([b.x, b.y]).toEqual([460, 744]);
  });
});

describe("Matroska blocks longer than the first read", () => {
  it("tells how much of a SimpleBlock is needed, or that it is all there", () => {
    const block = (track: number, n: number) => { const body = new Uint8Array(n + 4); body[0] = 0x80 | track; const size = body.length; return new Uint8Array([0xa3, 0x40 | size >> 8, size & 255, ...body]); };
    const b = block(7, 5000);
    expect(matroskaBlockSize(b.subarray(0, 2056), 7)).toBe(b.length);
    expect(matroskaBlockSize(b, 7)).toBe(null);
    expect(matroskaBlockSize(b.subarray(0, 2056), 6)).toBe(null); // another track's block
  });
});

// The generated stream (python tests/gen_media.py pgs.mkv): checked against FFmpeg's decoder (same pixels, colours within a
// level; FFmpeg ignores cropping, display set 4)
const media = (n: string) => path.join(import.meta.dirname, "..", "media", n);
function compose(p: PgsPicture) {
  const img = new Uint8Array(p.w * p.h * 4);
  for (const r of p.rects) for (let y = 0; y < r.h; y++) img.set(r.rgba.subarray(y * r.w * 4, (y + 1) * r.w * 4), ((r.y + y) * p.w + r.x) * 4);
  return img;
}
function maxDiff(p: PgsPicture, k: number) {
  const e = readPng(fs.readFileSync(media(`pgs-expected/ds${k}.png`))), img = compose(p);
  let m = 0;
  for (let i = 0; i < img.length; i++) m = Math.max(m, Math.abs(img[i] - e.px[i]));
  return m;
}
describe.skipIf(!fs.existsSync(media("pgs.sup")))("the generated PGS stream (npm run media)", () => {
  const meta = fs.existsSync(media("pgs.json")) ? JSON.parse(fs.readFileSync(media("pgs.json"), "utf8")) : { sets: [] };
  it("decodes every display set of the .sup to the expected picture", () => {
    const sets = splitSup(new Uint8Array(fs.readFileSync(media("pgs.sup")))), d = new PgsDecoder();
    expect(sets.length).toBe(meta.sets.length);
    expect(sets.every((s, k) => Math.abs(s.t - meta.sets[k].t) < 0.001)).toBe(true); // PTS in 90 kHz ticks
    sets.forEach((s, k) => { const [p] = d.push(s.data, s.t); expect([k, p.rects.length, maxDiff(p, k)]).toEqual([k, meta.sets[k].objects, 0]); });
  });
  it("decodes the Matroska track's blocks the same", async () => {
    const f = media("pgs.mkv"), fd = fs.openSync(f, "r"), size = fs.fstatSync(fd).size;
    const read = async (p: number, n: number) => { const b = Buffer.alloc(Math.max(0, Math.min(n, size - p))); fs.readSync(fd, b, 0, b.length, p); return new Uint8Array(b); };
    const r: ByteReader = { read, readMany: rs => Promise.all(rs.map(([p, n]) => read(p, n))), size: async () => size };
    const t = (await readEmbedded(r))!.tracks.find(x => x.codec === "S_HDMV/PGS")!;
    expect(t.packets.length).toBe(meta.sets.length);
    const d = new PgsDecoder();
    for (const [k, q] of t.packets.entries()) {
      const got = (await readMatroskaPacket(r, t.index, q))!, [p] = d.push(await t.decode(got.payload), q.time);
      expect([k, Math.abs(q.time - meta.sets[k].t) < 0.001, maxDiff(p, k)]).toEqual([k, true, 0]);
    }
  });
});
