import { describe, expect, it } from "vitest";
import { fillZoom, fitRect, isView, panBy, place, settle, shift, talkRect, WHOLE, ZOOM_MAX, zoomTo } from "../../src/core/view.ts";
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
  /** The first and the last line of what a line at the top and one at the bottom have to lie in. */
  const edges = (W: number, H: number, sw: number, sh: number, v: any) => { const r = talkRect(W, H, sw, sh, v); return [r.y + r.top, r.y + r.h + r.bottom]; };
  it("dialogue: at the edges of the picture as it is seen, but on an upright display within the square in the middle", () => {
    const up = [1080, 1920, 1920, 804] as const, whole = fitRect(...up);
    expect(talkRect(...up, WHOLE)).toEqual({ ...whole, top: 0, bottom: 0 });
    expect(edges(...up, { zoom: 5, x: 0.5, y: 0.5 })).toEqual([420, 1500]); expect(edges(...up, { zoom: "fill", x: 0.1, y: 0.5, bar: 0 })).toEqual([420, 1500]);
    expect(edges(...up, { zoom: 2, x: 0.5, y: 0.5 })).toEqual([960 - 452, 960 + 452].map(v => expect.closeTo(v, -0.5))); // not there yet: with the picture
    // at the lower end of its bars and a little zoomed: still on the picture
    const p = place(...up, { zoom: 1.2, x: 0.5, y: 0.5, bar: 1 }), e = edges(...up, { zoom: 1.2, x: 0.5, y: 0.5, bar: 1 });
    expect(e[1]).toBeCloseTo(p.y + whole.h, -0.5); expect(e[0]).toBeCloseTo(p.y, -0.5);
    // no upright display: the edges of what is seen; a picture without bars: nothing changes
    expect(edges(1920, 1080, 3840, 1608, { zoom: 3, x: 0.2, y: 0.3 })).toEqual([0, 1080]);
    expect(talkRect(1920, 1080, 3840, 2160, { zoom: 3, x: 0.2, y: 0.3 })).toEqual({ x: 0, y: 0, w: 1920, h: 1080, top: 0, bottom: 0 });
  });
  it("dialogue: as large as without zoom, never less room than then, always on the picture, and no jump on the way", () => {
    for (const s of [...SHAPES, [1080, 1920, 1920, 804], [1013, 1920, 1080, 1920], [800, 900, 1920, 1080]] as const) for (const bar of [0, 0.3, 0.5, 1]) {
      const [W, H, sw, sh] = s, whole = fitRect(...s as [number, number, number, number]);
      let last: number[] | null = null;
      for (let zoom = 1; zoom <= 6; zoom *= 1.002) {
        const v = { zoom, x: 0.5, y: 0.5, bar }, r = talkRect(W, H, sw, sh, v), p = place(W, H, sw, sh, v), [a, b] = edges(W, H, sw, sh, v);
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
