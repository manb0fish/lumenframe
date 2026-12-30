import { describe, expect, it } from "vitest";
import { fillZoom, fitRect, isView, panBy, place, settle, WHOLE, ZOOM_MAX, zoomTo } from "../../src/core/view.ts";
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
  it("views", () => { expect([WHOLE, { zoom: "fill", x: 0, y: 1 }].every(isView)).toBe(true); expect([null, {}, { zoom: 0.5, x: 0, y: 0 }, { zoom: 9, x: 0, y: 0 }, { zoom: 2, x: -1, y: 0 }, { zoom: 2, x: NaN, y: 0 }].some(isView)).toBe(false); });
  it("the scaler's weights for a part are those of the whole", () => {
    for (const [i, o, down] of [[3840, 2571, true], [1920, 5123, false], [1080, 1080 * 8, false]] as const) {
      const all = scalerWeights(i, o, down), part = scalerWeights(i, o, down, 417, 300), row = all.taps + 1;
      expect(part.taps).toBe(all.taps); expect(part.data).toEqual(all.data.slice(417 * row, 717 * row));
    }
  });
});
