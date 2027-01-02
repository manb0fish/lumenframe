import { describe, expect, it } from "vitest";
import { fillZoom, fitRect, isView, originOf, panBy, place, placeStored, settle, shapeOf, shift, subsView, talkPlace, talkRect, talkShift, type Turn, turnRect, turnTo, type View, WHOLE, ZOOM_MAX, zoomTo } from "../../src/core/view.ts";
import { scalerWeights } from "../../src/color/renderer.ts";

const SHAPES = [[1920, 1080, 3840, 1608], [1920, 1080, 3840, 2160], [1280, 800, 1440, 1080], [1001, 703, 1920, 800], [2560, 1080, 1920, 1080]] as [number, number, number, number][];
describe("zoom and pan", () => {
  it("the whole picture is placed as without zoom", () => { for (const s of SHAPES) expect(place(...s, WHOLE)).toEqual(fitRect(...s)); });
  it("the part in the canvas: within it, within the picture, and no line left where it fills", () => {
    for (const s of SHAPES) for (const zoom of [1.01, 1.34, 2, 3.7, ZOOM_MAX, "fill"] as const) for (const x of [0, 0.31, 0.5, 1]) for (const y of [0, 0.77, 1]) {
      const p = place(...s, { zoom, x, y }), [W, H] = s, c = p.crop;
      if (!c) { expect(zoom === "fill" && fillZoom(...s) === 1).toBe(true); continue; }
      expect([c.x >= 0, c.y >= 0, c.x + c.w <= p.w, c.y + c.h <= p.h, p.x + c.x >= 0, p.y + c.y >= 0, p.x + c.x + c.w <= W, p.y + c.y + c.h <= H].every(Boolean)).toBe(true);
      if (p.w >= W) expect([p.x + c.x, c.w]).toEqual([0, W]);
      if (p.h >= H) expect([p.y + c.y, c.h]).toEqual([0, H]);
      if (zoom === "fill") expect([c.w, c.h]).toEqual([W, H]);
      expect(p.whole).toEqual(fitRect(...s));
    }
  });
  it("the point under the pointer stays, a drag moves it by as much, the edges hold", () => {
    for (const [W, H, sw, sh] of SHAPES) {
      const k = Math.min(W / sw, H / sh), at = (v: any, z: number, px: number, py: number) => [v.x + (px - W / 2) / (sw * k * z), v.y + (py - H / 2) / (sh * k * z)];
      let v = zoomTo(WHOLE, 3, W / 2, H / 2, W, H, sw, sh);
      const p = at(v, 3, W * 0.45, H * 0.55), w = zoomTo(v, 5, W * 0.45, H * 0.55, W, H, sw, sh), q = at(w, 5, W * 0.45, H * 0.55);
      expect(q[0]).toBeCloseTo(p[0], 9); expect(q[1]).toBeCloseTo(p[1], 9);
      v = panBy(w, 30, -20, W, H, sw, sh);
      expect((w.x - v.x) * sw * k * 5).toBeCloseTo(30, 6); expect((v.y - w.y) * sh * k * 5).toBeCloseTo(20, 6);
      const far = panBy(v, 1e6, 1e6, W, H, sw, sh), r = place(W, H, sw, sh, far);
      expect([r.x, r.y]).toEqual([0, 0]);
      expect(panBy(far, -10, 0, W, H, sw, sh).x).toBeGreaterThan(far.x); // moves back at once
      expect(zoomTo(far, 0.2, 5, 5, W, H, sw, sh)).toEqual(WHOLE);
      expect(zoomTo(far, 99, 5, 5, W, H, sw, sh).zoom).toBe(ZOOM_MAX);
    }
    expect(settle({ zoom: 1, x: 0.9, y: 0.1 }, 1920, 1080, 1920, 1080)).toEqual(WHOLE);
  });
  it("between its black bars: moved by as much, held at the ends, kept through a zoom and back; the picture's place is the same for the page", () => {
    const [W, H, sw, sh] = [1080, 1920, 1920, 800], size = fitRect(W, H, sw, sh).h, top = panBy(WHOLE, 40, -1e6, W, H, sw, sh);
    expect(place(W, H, sw, sh, top)).toMatchObject({ x: 0, y: 0 });
    const v = panBy(top, 0, 300, W, H, sw, sh);
    expect(place(W, H, sw, sh, v).y).toBeCloseTo(300, 0);
    expect(place(W, H, sw, sh, panBy(v, 0, 1e6, W, H, sw, sh)).y).toBe(H - size);
    expect(panBy(v, 50, 0, W, H, sw, sh)).toEqual(v);
    expect(place(W, H, sw, sh, zoomTo(zoomTo(v, 5, 500, 500, W, H, sw, sh), 1, 500, 500, W, H, sw, sh))).toEqual(place(W, H, sw, sh, v));
    // zoomed from there, the point under the pointer stays
    const z = zoomTo(v, 6, 540, 500, W, H, sw, sh), a = place(W, H, sw, sh, v), b = place(W, H, sw, sh, z);
    expect((500 - b.y) / b.h).toBeCloseTo((500 - a.y) / a.h, 2);
    for (const x of [v, z, top, WHOLE]) { const p = place(W, H, sw, sh, x), at = shift(x, W, H, sw, sh); expect(Math.abs(p.x + p.w / 2 - W / 2 - at.x)).toBeLessThan(1.6); expect(Math.abs(p.y + p.h / 2 - H / 2 - at.y)).toBeLessThan(1.6); }
    expect(isView({ ...WHOLE, bar: 0 })).toBe(true); expect(isView({ ...WHOLE, bar: 1.2 })).toBe(false);
  });
  const talk = (W: number, H: number, sw: number, sh: number, v: View) => talkRect(subsView(W, H, sw, sh, v, true));
  /** The first and the last line of what a line at the top and one at the bottom have to lie in. */
  const edges = (W: number, H: number, sw: number, sh: number, v: any) => { const r = talk(W, H, sw, sh, v); return [r.y + r.top, r.y + r.h + r.bottom]; };
  it("dialogue: at the edges of the picture as it is seen, but on an upright display within the square in the middle", () => {
    const up = [1080, 1920, 1920, 804] as const, whole = fitRect(...up);
    expect(talk(...up, WHOLE)).toEqual({ ...whole, top: 0, bottom: 0 });
    expect(edges(...up, { zoom: 5, x: 0.5, y: 0.5 })).toEqual([420, 1500]); expect(edges(...up, { zoom: "fill", x: 0.1, y: 0.5, bar: 0 })).toEqual([420, 1500]);
    expect(edges(...up, { zoom: 2, x: 0.5, y: 0.5 })).toEqual([960 - 452, 960 + 452].map(v => expect.closeTo(v, -0.5))); // not there yet: with the picture
    // at the lower end of its bars and a little zoomed: still on the picture
    const p = place(...up, { zoom: 1.2, x: 0.5, y: 0.5, bar: 1 }), e = edges(...up, { zoom: 1.2, x: 0.5, y: 0.5, bar: 1 });
    expect(e[1]).toBeCloseTo(p.y + whole.h, -0.5); expect(e[0]).toBeCloseTo(p.y, -0.5);
    // no upright display: the edges of what is seen; a picture without bars: nothing changes
    expect(edges(1920, 1080, 3840, 1608, { zoom: 3, x: 0.2, y: 0.3 })).toEqual([0, 1080]);
    expect(talk(1920, 1080, 3840, 2160, { zoom: 3, x: 0.2, y: 0.3 })).toEqual({ x: 0, y: 0, w: 1920, h: 1080, top: 0, bottom: 0 });
  });
  it("dialogue: as large as without zoom, never less room than then, always on the picture, and no jump on the way", () => {
    for (const s of [...SHAPES, [1080, 1920, 1920, 804], [1013, 1920, 1080, 1920], [800, 900, 1920, 1080]] as const) for (const bar of [0, 0.3, 0.5, 1]) {
      const [W, H, sw, sh] = s, whole = fitRect(...s as [number, number, number, number]);
      let last: number[] | null = null;
      for (let zoom = 1; zoom <= 6; zoom *= 1.002) {
        const v = { zoom, x: 0.5, y: 0.5, bar }, r = talk(W, H, sw, sh, v), p = place(W, H, sw, sh, v), [a, b] = edges(W, H, sw, sh, v);
        expect([r.w, r.h]).toEqual([whole.w, whole.h]);
        if (zoom === 1) expect([r.x, r.y, r.top, r.bottom]).toEqual([p.x, p.y, 0, 0].map(v => expect.closeTo(v, -0.5)));
        if (b - a < whole.h - 2 || a < Math.max(0, p.y) - 2 || b > Math.min(H, p.y + p.h) + 2) throw new Error(JSON.stringify({ s, v, a, b, p }));
        if (last && (Math.abs(a - last[0]) > 7 || Math.abs(b - last[1]) > 7)) throw new Error(JSON.stringify({ s, v, a, b, last }));
        last = [a, b];
      }
    }
  });
  it("views", () => { expect([WHOLE, { zoom: "fill", x: 0, y: 1 }].every(isView)).toBe(true); expect([null, {}, { zoom: 0.5, x: 0, y: 0 }, { zoom: 9, x: 0, y: 0 }, { zoom: 2, x: -1, y: 0 }, { zoom: 2, x: NaN, y: 0 }].some(isView)).toBe(false); });
  it("the scaler's weights for a part are those of the whole", () => {
    for (const [i, o, down] of [[3840, 2571, true], [1920, 5123, false], [1080, 1080 * 8, false]] as const) {
      const all = scalerWeights(i, o, down), part = scalerWeights(i, o, down, 417, 300), row = all.taps + 1;
      expect(part.taps).toBe(all.taps); expect(part.data).toEqual(all.data.slice(417 * row, 717 * row));
    }
  });
});

const TURNS = [0, 1, 2, 3] as Turn[];
describe("quarter turns", () => {
  /** Clockwise, as a picture is turned: of a grid w x h, where the cell at x, y comes to lie. */
  const cell = (x: number, y: number, w: number, h: number, t: number): [number, number] => { for (let k = 0; k < t; k++) { [x, y] = [h - 1 - y, x]; [w, h] = [h, w]; } return [x, y]; };
  it("a rectangle turns as its cells do, and back", () => {
    for (const t of TURNS) for (const [x, y] of [[0, 0], [6, 1], [2, 3]]) {
      const r = turnRect({ x, y, w: 1, h: 1 }, 7, 4, t); expect([r.x, r.y]).toEqual(cell(x, y, 7, 4, t));
      expect(turnRect(r, ...shapeOf(7, 4, t), (4 - t) % 4 as Turn)).toEqual({ x, y, w: 1, h: 1 });
    }
  });
  it("the renderers' part of the stored picture is the part that is seen, and goes where it is seen", () => {
    for (const t of TURNS) for (const v of [WHOLE, { zoom: 3, x: 0.2, y: 0.7 }, { zoom: "fill", x: 0.5, y: 0.4 }, { zoom: 1.3, x: 0.5, y: 0.5, bar: 0 }] as View[]) {
      const r = placeStored(1280, 800, 1920, 1080, v, t), seen = place(1280, 800, ...shapeOf(1920, 1080, t), v), c = r.crop ?? { x: 0, y: 0, w: r.w, h: r.h }, [w, h] = shapeOf(c.w, c.h, t);
      expect(shapeOf(r.w, r.h, t)).toEqual([seen.w, seen.h]); expect(r.turn ?? 0).toBe(t);
      const [x, y] = originOf(r, c.w, c.h);
      expect([x, y, w, h]).toEqual(seen.crop ? [seen.x + seen.crop.x, seen.y + seen.crop.y, seen.crop.w, seen.crop.h] : [seen.x, seen.y, seen.w, seen.h]);
      // the part's first pixel in the canvas is that of the whole picture, turned
      const [fx, fy] = cell(c.x, c.y, r.w, r.h, t), [px, py] = cell(0, 0, c.w, c.h, t); expect([seen.x + fx, seen.y + fy]).toEqual([x + px, y + py]);
      if (r.whole) expect(shapeOf(r.whole.w, r.whole.h, t)).toEqual([seen.whole!.w, seen.whole!.h]);
    }
  });
  it("turned, one looks at the same point; four turns are none; a zoom and a move keep the turn", () => {
    const v: View = { zoom: 3, x: 0.2, y: 0.7 };
    expect(turnTo(v, 1)).toEqual({ zoom: 3, x: expect.closeTo(0.3), y: 0.2, turn: 1 });
    let a = v; for (const t of [1, 2, 3, 0] as Turn[]) a = turnTo(a, t);
    expect([a.x, a.y, a.turn]).toEqual([expect.closeTo(0.2), expect.closeTo(0.7), undefined]);
    for (const x of [zoomTo({ ...v, turn: 1 }, 2, 5, 5, 800, 600, 9, 16), panBy({ ...v, turn: 1 }, 5, 5, 800, 600, 9, 16), settle({ ...v, turn: 1 }, 800, 600, 9, 16)]) expect(x.turn).toBe(1);
    expect(isView({ ...v, turn: 3 })).toBe(true); expect(isView({ ...v, turn: 4 })).toBe(false);
  });
  it("dialogue stays as it was without the turn: in a wide player at the same place, on an upright display in the square in the middle", () => {
    for (const t of TURNS) expect(talkRect(subsView(1920, 1080, 1920, 1080, { ...WHOLE, turn: t }, true))).toEqual({ x: 0, y: 0, w: 1920, h: 1080, top: 0, bottom: 0 });
    const r = talkRect(subsView(1080, 1920, 1920, 1080, { ...WHOLE, turn: 1 }, true));
    expect([r.w, r.h, r.y + r.top, r.y + r.h + r.bottom]).toEqual([1080, 608, 420, 1500]);
    for (const bar of [0, 1]) { const p = talkPlace(subsView(1920, 1080, 1920, 1080, { ...WHOLE, turn: 1, bar }, true)); expect([p.x, p.w]).toEqual([0, 1920]); } // the narrow picture moved aside: not out of the player with it
  });
  it("whose picture the script was made for: signs turn with the file's, stay on the turned one's", () => {
    const v = { ...WHOLE, turn: 1 } as View;
    expect(subsView(1920, 1080, 1920, 1080, v, true)).toMatchObject({ lay: [1920, 1080], seen: [1080, 1920], sign: 1 });
    expect(subsView(1920, 1080, 1080, 1920, v, true)).toMatchObject({ lay: [1920, 1080], seen: [1920, 1080], sign: 0 }); // on its side, turned upright: subtitles for that
    expect(subsView(1920, 1080, 1080, 1920, v, false)).toMatchObject({ lay: [1080, 1920], sign: 1 });
    expect(subsView(1920, 1080, 1080, 1920, { ...v, turn: 2 }, true)).toMatchObject({ lay: [1080, 1920], sign: 2 });
    expect(talkShift(subsView(1920, 1080, 1080, 1920, v, true))).toEqual({ top: 0, bottom: 0 });
  });
  it("turned along: the whole player turned back, with the picture where it is", () => {
    for (const t of [1, 2, 3] as Turn[]) for (const [W, H] of [[1280, 800], [800, 1280]]) for (const o of [WHOLE, { zoom: 3, x: 0.2, y: 0.7 }, { zoom: 1, x: 0.5, y: 0.5, bar: 0.1 }] as View[]) {
      const shape = shapeOf(1920, 1080, t), v = settle({ ...o, turn: t, along: true }, W, H, ...shape), s = subsView(W, H, 1920, 1080, v, true), flat = place(s.W, s.H, 1920, 1080, s.v), seen = place(W, H, ...shape, v), r = turnRect(flat, s.W, s.H, s.all);
      expect([s.all, s.sign, s.W]).toEqual([t, 0, t & 1 ? H : W]);
      for (const k of ["x", "y", "w", "h"] as const) expect(Math.abs(r[k] - seen[k]), JSON.stringify([t, W, o, r, seen])).toBeLessThanOrEqual(1);
    }
  });
});
