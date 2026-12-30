// The CPU side of the color map against what mpv really used, frame by frame (tests/fixtures, from mpv-probe).
// Set FILM_FIXTURES to a directory with more recordings to check them too.
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { colorSpace, computeColorMap, fromPq, guessPrimaries, guessSystem, PRIMARIES, primValid, HDR_GAMMAS, HDR_OUTPUTS, HDR_WHITES, hdrTarget, inferMap, isHdrOutput, isHdrScreen, isHdrSpec, parsePrimaries, SCREEN_GAMUTS, screenPrimaries, mappingMatrix, mul, outGamma, outName, PeakState, transferParams, type ColorSpace, type Vec8 } from "../../src/color/params.ts";
import { SDR_TARGET, wrapLut, type LutModule } from "../../src/color/renderer.ts";
import { SDR_TARGET as SDR_TARGET_LEAN } from "../../src/color/renderer-lean.ts";

const ROOT = path.join(import.meta.dirname, "..", "..");
let lut: LutModule;
beforeAll(async () => { lut = wrapLut(await (await import("../../public/wasm/lut.mjs" as string)).default()); });

const prim = (p: any): Vec8 => [...p.red, ...p.green, ...p.blue, ...p.white] as Vec8;
const space = (c: any): ColorSpace => ({
  primaries: c.primaries, transfer: c.transfer, minLuma: c.min_luma, maxLuma: c.max_luma, maxCll: c.max_cll, maxFall: c.max_fall,
  hdrPrim: c.hdr_primaries ? prim(c.hdr_primaries) : null, sceneMax: c.scene_max, sceneAvg: c.scene_avg, maxPqY: c.max_pq_y, avgPqY: c.avg_pq_y,
});
const files = [path.join(ROOT, "tests", "fixtures"), process.env.FILM_FIXTURES].filter((d): d is string => !!d)
  .flatMap(d => fs.readdirSync(d).filter(f => f.endsWith(".json")).map(f => path.join(d, f)));

describe("what untagged and damaged files are taken for", () => {
  it("untagged video as mpv guesses it, by width too", () => {
    const g = (w: number, h: number) => { const s = guessSystem(w, h); return `${s} ${guessPrimaries(s, w, h)}`; };
    expect(Object.fromEntries([[1920, 1080], [1280, 536], [1280, 720], [1920, 540], [720, 576], [720, 480], [640, 486], [640, 360], [960, 540]].map(([w, h]) => [`${w}x${h}`, g(w, h)]))).toEqual({
      "1920x1080": "bt.709 bt.709", "1280x536": "bt.709 bt.709", "1280x720": "bt.709 bt.709", "1920x540": "bt.709 bt.709", "720x576": "bt.601 bt.601-625",
      "720x480": "bt.601 bt.601-525", "640x486": "bt.601 bt.601-525", "640x360": "bt.601 bt.709", "960x540": "bt.601 bt.709" });
    expect(guessPrimaries("bt.2020-ncl", 720, 576)).toBe("bt.2020");
  });
  it("mastering primaries that are no triangle around white are not used", () => {
    const w = [0.3127, 0.329], same = [...w, ...w, ...w, ...w], line = [0.2, 0.2, 0.3, 0.3, 0.4, 0.4, ...w], ok = [0.68, 0.32, 0.265, 0.69, 0.15, 0.06, ...w];
    expect([same, line, [0, 0, 0, 0, 0, 0, 0, 0], [0.64, 0.33, 0.3, 0.6, 0.15, 0.06, 0.7, 0.29], ok, [...PRIMARIES["bt.2020"]]].map(p => primValid(p as never))).toEqual([false, false, false, false, true, true]);
  });
});
describe("computeColorMap", () => {
  for (const file of files) {
    const frames = JSON.parse(fs.readFileSync(file, "utf8"));
    it(`matches mpv on ${path.basename(file)} (${frames.length} frames)`, () => {
      const peaks = new PeakState();
      const worst: Record<string, number> = {};
      const check = (k: string, a: number, b: number, tol: number, n: number) => {
        const d = Math.abs(a - b);
        worst[k] = Math.max(worst[k] ?? 0, d);
        expect(d, `${k} at frame ${n}: ${a} instead of ${b}`).toBeLessThanOrEqual(tol);
      };
      frames.forEach((f: any, n: number) => {
        if (f.peak) {
          const m = f.peak.measured;
          const s = peaks.update({ workgroups: f.peak.workgroups, active: f.peak.active, avgPq: m.avg_pq, maxPq: m.max_pq, sceneAvgPq: m.scene_avg_pq, sceneMaxPq: m.scene_max_pq, maxYPq: m.max_y_pq });
          check("smoothed avg", s.avgPq, f.peak.smoothed.avg_pq, 2e-5, n);
          check("smoothed max", s.maxPq, f.peak.smoothed.max_pq, 2e-5, n);
          check("smoothed scene avg", s.sceneAvgPq, f.peak.smoothed.scene_avg_pq, 2e-5, n);
          check("smoothed max y", s.maxYPq, f.peak.smoothed.max_y_pq, 2e-5, n);
        }
        if (!f.map) return;
        const c = computeColorMap(space(f.src), space(f.dst), f.peak ? peaks.value : null, lut), e = f.map;
        expect(c.needTone, `tone mapping at ${n}`).toBe(e.need_tone_map);
        expect(c.needGamut, `gamut mapping at ${n}`).toBe(e.need_gamut_map);
        if (!e.need_tone_map && !e.need_gamut_map) return;
        check("exposure", c.exposure, e.exposure, 2e-4, n);
        check("mastering clip", c.masteringClip, e.mastering_clip > 1e-3 ? e.mastering_clip : 0, 2e-3, n);
        if (e.need_tone_map) {
          for (const [k, v] of [["input_min", c.tone.inputMin], ["input_max", c.tone.inputMax], ["input_avg", c.tone.inputAvg], ["output_min", c.tone.outputMin], ["output_max", c.tone.outputMax]] as const) check(k, v, e.tone[k], 5e-5, n);
          check("flare", c.flare, e.flare, 1e-7, n);
          check("knee_in", c.kneeIn / Math.max(e.knee_in, 1e-9), 1, 2e-3, n);
          check("knee_gain", c.kneeGain / e.knee_gain, 1, 2e-3, n);
        }
        if (e.need_gamut_map) {
          check("gamut min", c.gamut.minLuma, e.gamut.min_luma, 1e-5, n);
          check("gamut max", c.gamut.maxLuma, e.gamut.max_luma, 1e-5, n);
          prim(e.gamut.output).forEach((v, k) => check("gamut output", c.gamut.output[k], v, 1e-5, n));
          prim(e.gamut.input).forEach((v, k) => check("gamut input", c.gamut.input[k], v, 1e-5, n));
        }
        if (e.mastering_space) e.space_mat.flat().forEach((v: number, k: number) => check("space_mat", c.spaceMat.flat()[k], v, 1e-5, n));
        e.rgb2lms.flat().forEach((v: number, k: number) => check("rgb2lms", c.rgb2lms.flat()[k], v, 1e-5, n));
        e.lms2rgb.flat().forEach((v: number, k: number) => check("lms2rgb", c.lms2rgbDst.flat()[k], v, 1e-4, n));
      });
      if (process.env.SHOW_WORST) console.log(path.basename(file), worst);
    });
  }
});

describe("HDR output presets", () => {
  it("reference is the target both renderers always had", () => {
    expect(hdrTarget("reference")).toEqual(SDR_TARGET);
    expect(hdrTarget("reference")).toEqual(SDR_TARGET_LEAN);
  });
  // tests/fixtures/*_mpv80.json and *_brighter100.json: mpv-probe with --target-trc=gamma2.2 --target-peak=80 (or 100), what
  // stock mpv on Windows with HDR off uses (80); computeColorMap is checked against them above, frame by frame
  for (const [preset, file] of [["mpv", "hdr10_p3_1000_mpv80.json"], ["brighter", "hdr10plus_brighter100.json"]] as const) it(`${preset} is the target mpv used in ${file}`, () => {
    const d = JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "fixtures", file), "utf8"))[0].dst, t = hdrTarget(preset);
    expect([t.primaries, t.transfer]).toEqual([d.primaries, d.transfer]);
    expect(t.maxLuma).toBeCloseTo(d.max_luma, 5);
    expect(t.minLuma).toBeCloseTo(d.min_luma, 6);
  });
  it("gamma 2.2 output: light = a V^2.2 + b, in units of 203 cd/m2, from black to white", () => {
    const { white } = HDR_OUTPUTS.mpv, t = transferParams(hdrTarget("mpv"));
    expect(t.b).toBeCloseTo(white / 1000 / 203, 9);
    expect(t.a + t.b).toBeCloseTo(white / 203, 9);
  });
  // libplacebo infer_map: HLG's peak (and with it the system gamma that linearizes it) follows the output only if the output is
  // HDR to pl_color_space_is_hdr: an HDR curve or a white above 203 cd/m2. The fixtures above cannot see it (the measured peak
  // sets the tone map's input; the system gamma is a shader parameter): this tuned HLG to 203 cd/m2 at the reference target once.
  it("HLG's peak: 1000 cd/m2 for outputs up to SDR white, the output's peak above it", () => {
    const hlg = colorSpace("bt.2020", "hlg");
    for (const [o, peak] of [["reference", 1000], ["mpv", 1000], [{ white: 203, transfer: "gamma2.2" }, 1000], [{ white: 250, transfer: "gamma2.4" }, 250], [{ white: 400, transfer: "bt.1886" }, 400]] as const)
      expect(inferMap(hlg, hdrTarget(o))[0].maxLuma, JSON.stringify(o)).toBeCloseTo(peak, 6);
  });
  it("accepts only known presets", () => {
    expect(["reference", "brighter", "mpv", "custom"].every(isHdrOutput)).toBe(true);
    expect([null, "", "toString", "hasOwnProperty", 80].some(isHdrOutput)).toBe(false);
  });
  it("custom outputs: a white level within HDR_WHITES' range and one of HDR_GAMMAS, black at 1000:1", () => {
    expect(isHdrSpec({ white: 150, transfer: "gamma2.4" }) && isHdrSpec({ white: HDR_WHITES[0], transfer: "bt.1886" }) && isHdrSpec({ white: HDR_WHITES.at(-1), transfer: "gamma1.8" })).toBe(true);
    for (const bad of [null, "reference", { white: 150 }, { white: 150, transfer: "gamma2.8" }, { white: 150, transfer: "pq" }, { white: 39, transfer: "gamma2.2" }, { white: 401, transfer: "gamma2.2" }, { white: "150", transfer: "gamma2.2" }])
      expect(isHdrSpec(bad), JSON.stringify(bad)).toBe(false);
    const t = hdrTarget({ white: 150, transfer: "gamma2.4" });
    expect([t.primaries, t.transfer, t.maxLuma, t.minLuma]).toEqual(["bt.709", "gamma2.4", 150, 0.15]);
    expect([outGamma("gamma1.8"), outGamma("gamma2.6"), outGamma("bt.1886"), outGamma("pq")]).toEqual([1.8, 2.6, 0, 0]);
  });
  it("HDR_GAMMAS go from darker to brighter mid-tones: 18% and 50% grey's code values rise along the list", () => {
    for (const grey of [0.18, 0.5]) {
      const code = (g: (typeof HDR_GAMMAS)[number]) => {
        const t = transferParams(hdrTarget({ white: 100, transfer: g })), l = grey * 100 / 203, e = outGamma(g); // light in units of 203 cd/m2
        return e ? ((l - t.b) / t.a) ** (1 / e) : (l / t.a) ** (1 / 2.4) - t.b;
      };
      const v = HDR_GAMMAS.map(code);
      v.slice(1).forEach((x, i) => expect(x, `${grey}: ${HDR_GAMMAS[i + 1]} after ${HDR_GAMMAS[i]}`).toBeGreaterThan(v[i]));
    }
  });
});

describe("HDR output on an HDR display", () => {
  const P3 = PRIMARIES["display-p3"], film = (extra: Partial<ColorSpace>) => colorSpace("bt.2020", "pq", { minLuma: 0.0001, maxLuma: 1000, hdrPrim: P3, ...extra });
  it("a film within the display's range is only converted, from its own primaries", () => { // mpv's fast path; it went through the mastering display's, delta E 6.6 off
    const m = computeColorMap(film({ minLuma: 0.00005, hdrPrim: PRIMARIES["bt.709"] }), hdrTarget({ white: 160, peak: 1000 }), { avgPq: 0.33, maxPq: 0.49, sceneAvgPq: 0.4, sceneMaxPq: 0.49, maxYPq: 0.48 }, lut);
    expect([m.needTone, m.needGamut, m.useSpaceMat, m.exposure]).toEqual([false, false, false, 1]);
    const got = mul(m.lms2rgbDst, m.rgb2lms), want = mappingMatrix(PRIMARIES["bt.2020"], P3);
    got.forEach((r, i) => r.forEach((v, j) => expect(v).toBeCloseTo(want[i][j], 4)));
  });
  it("tone mapping ends at the display's peak, black stays black", () => {
    const m = computeColorMap(film({ maxLuma: 4000 }), hdrTarget({ white: 203, peak: 460 }), null, lut);
    expect(m.needTone).toBe(true);
    expect(fromPq(lut.toneAt(m.tone.inputMax, m.tone)) * m.exposure).toBeCloseTo(460, 0);
    expect(m.flare).toBe(0);
    expect(transferParams(m.dst).a).toBeCloseTo(1, 9); // 203 cd/m2 is the page's white
  });
  it("the display's colors: presets by their share of P3, or its own primaries; what the film is mapped to", () => {
    const area = (p: Vec8) => Math.abs((p[2] - p[0]) * (p[5] - p[1]) - (p[4] - p[0]) * (p[3] - p[1]));
    expect(SCREEN_GAMUTS.map(g => +(area(screenPrimaries(g)) / area(P3)).toFixed(3))).toEqual([0.737, 0.8, 0.9, 1]);
    expect([screenPrimaries("srgb"), screenPrimaries("p3"), screenPrimaries()]).toEqual([PRIMARIES["bt.709"], P3, P3]);
    const own: Vec8 = [0.66, 0.325, 0.28, 0.65, 0.155, 0.07, 0.3127, 0.329]; // within the film's P3: what sticks out is cut to it, as in mpv
    for (const gamut of [...SCREEN_GAMUTS, own]) {
      const screen = { white: 160, peak: 460, gamut }, m = computeColorMap(film({}), hdrTarget(screen), null, lut);
      expect(isHdrScreen(screen)).toBe(true);
      expect(m.needGamut).toBe(true); // a P3 film on a P3 display too, as in mpv: P3's red is cut to BT.2020
      m.gamut.output.forEach((v, i) => expect(v).toBeCloseTo(screenPrimaries(gamut)[i], gamut === "p3" ? 2 : 5));
      expect(m.dst.primaries).toBe("display-p3"); // the canvas's
    }
    for (const gamut of ["p3-85", null, 1, [], own.slice(0, 6), [0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3127, 0.329]]) expect(isHdrScreen({ white: 160, peak: 460, gamut })).toBe(false);
    expect(new Set([...SCREEN_GAMUTS, own].map(gamut => outName({ white: 160, peak: 460, gamut }))).size).toBe(5); // frames drawn for another are drawn again
  });
  it("a display's primaries from text: dxdiag's line, or the numbers", () => {
    const line = "Color Primaries: Red(0.649414,0.340820), Green(0.310547,0.630859), Blue(0.147461,0.050781), White Point(0.313477,0.329102)";
    const own = [0.649414, 0.34082, 0.310547, 0.630859, 0.147461, 0.050781, 0.313477, 0.329102];
    for (const t of [line, `Display Color Space: X\r\n    ${line}\r\n  Display Luminance: Min Luminance = 0.059900, Max Luminance = 460.000000`, own.join(", "), own.join(","), own.join(" "), own.join(" ").replaceAll(".", ",")]) expect(parsePrimaries(t), t).toEqual(own);
    expect(parsePrimaries(".64 .33 .30 .60 .15 .06")).toEqual(PRIMARIES["bt.709"]);
    expect(isHdrScreen({ white: 160, peak: 460, gamut: parsePrimaries(line) })).toBe(true);
    // none, too few, a dxdiag without them, green before red, no triangle, not between 0 and 1
    for (const t of ["", "sRGB", "0.64 0.33 0.30", "Color Primaries: Unknown", "0.30,0.60,0.64,0.33,0.15,0.06,0.3127,0.329", "0.3 0.3 0.3 0.3 0.3 0.3 0.31 0.33", "1.64 0.33 0.30 0.60 0.15 0.06 0.3127 0.329", "0.64 0.33 0.30 0.60 0.15 0.06 0.3127 90% 0.329", "0.64, 0.33, 0.30, 0.60, 0.15, 0.06 P3"]) expect(parsePrimaries(t), t).toBe(null);
    // a whole report: with one display its line, with two none (round 72: the first was the wrong one)
    const other = "Color Primaries: Red(0.643555,0.337891), Green(0.319336,0.607422), Blue(0.151367,0.048828), White Point(0.290039,0.309570)", none = "Color Primaries: Unknown";
    expect(parsePrimaries([line, none].join("\r\n"))).toEqual(own);
    expect(parsePrimaries([other, line, none].join("\r\n"))).toBe(null);
  });
  it("settings", () => {
    for (const v of [{ white: 160, peak: 460 }, { white: 160, peak: 460, black: 0 }, { white: 160, peak: 460, black: 0.0599 }]) expect(isHdrScreen(v)).toBe(true);
    for (const black of [-0.1, 1, NaN, "0"]) expect(isHdrScreen({ white: 160, peak: 460, black })).toBe(false);
    expect([undefined, 0, 0.06].map(black => hdrTarget({ white: 160, peak: 460, black }).minLuma)).toEqual([1e-6, 1e-6, 0.06]);
    for (const v of [null, {}, { white: 160 }, { white: 480, peak: 400 }, { white: 10, peak: 1000 }, { white: 203, peak: NaN }, { white: "203", peak: 1000 }]) expect(isHdrScreen(v)).toBe(false);
  });
});
