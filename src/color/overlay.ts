// libplacebo's mapping of an overlay whose colors are not the video's (renderer.c draw_overlays, osd_params): its default
// color map with the linear tone curve (a straight line in PQ) and saturation gamut mapping, which keeps the RGB values.
// mpv draws image subtitles of an HDR video this way: in the video's color space with a peak of its own
// (--image-subs-hdr-peak, 1000 cd/m2 by default, sdr = 203), so the mapping never depends on the frame. The same steps as
// linear() in color/wgsl.ts, done once per palette entry; checked against mpv in tests/unit/overlay.test.ts.
import { colorSpace, computeColorMap, fromPq, type ColorSpace, type Lut, type Mat3, outGamma, type ToneParams, toPq, transferParams } from "./params.ts";

/** The linear curve (pl_tone_map_linear at exposure 1): [input min, max] onto [output min, max], in PQ. */
const linearTone = (x: number, t: ToneParams) =>
  t.outputMin + (Math.min(Math.max(x, t.inputMin), t.inputMax) - t.inputMin) / (t.inputMax - t.inputMin) * (t.outputMax - t.outputMin);
const LINEAR: Lut = { toneAt: linearTone, clipGamut: target => target };
const apply = (m: Mat3, v: number[]) => m.map(r => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);

/** An image subtitle's colors in a PQ video: BT.2020, PQ, peak in cd/m2 (mpv's overlay: the video's space, hdr = { max_luma }). */
export const pqOverlay = (peak: number) => colorSpace("bt.2020", "pq", { maxLuma: peak });

/**
 * The map from an overlay's colors (src) to the output (dst, an SDR target): 8-bit RGB in, 8-bit RGB out as the output
 * encodes it (a linear output, an HDR display's: sRGB's curve from 0 to its white, which canvas/sub-overlay.ts undoes). PQ overlays
 * only (what image subtitles of HDR10 and Dolby Vision video are).
 */
export function overlayMap(src: ColorSpace, dst: ColorSpace): (r: number, g: number, b: number) => [number, number, number] {
  if (src.transfer !== "pq") throw new Error("overlayMap: PQ overlays only");
  const m = computeColorMap(src, dst, null, LINEAR), out = transferParams(m.dst), gamma = outGamma(m.dst.transfer), linear = m.dst.transfer === "linear";
  const W = 203 / 10000, tone = (v: number) => linearTone(v, m.tone);
  const enc = (l: number) => Math.min(1, Math.max(0, linear ? (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055) : gamma ? Math.max(l - out.b / out.a, 0) ** (1 / gamma) : l ** (1 / 2.4) - out.b));
  return (r, g, b) => {
    let c = [r, g, b].map(v => fromPq(v / 255) / 203); // light, 1 = 203 cd/m2
    if (m.needTone) {
      const lms = apply(m.rgb2lms, c), o = lms.map(v => fromPq(tone(toPq(v * 203))) / 10000);
      const x = Math.min(Math.max(Math.max(...c) * W, 0), 1);
      const gain = Math.max(fromPq(tone(toPq(x * 10000))) / 10000 - m.flare, 0) / Math.max(x, 1e-9);
      let u = x > m.kneeIn ? Math.min(Math.max(1 - gain / m.kneeGain, 0), 1) : 0;
      u *= u;
      const top = Math.max(Math.max(...lms), 1e-9);
      const mixed = lms.map((v, k) => { const s = Math.min(Math.max(v / top, 0), 1), w = 0.3 * (s * (1 - u) + u); return v * gain * W * (1 - w) + (o[k] - m.flare) * w; });
      c = apply(m.lms2rgbSrc, mixed.map(v => m.flare + v)).map(v => m.exposure / W * v);
    }
    // saturation gamut mapping: the RGB values stay as they are, read as the output's primaries
    return c.map(v => Math.round(255 * enc(Math.max(v, 0) / out.a))) as [number, number, number];
  };
}
