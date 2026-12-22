// Debanding's parameters against the constants mpv 6a98198 (libplacebo 01097db) wrote into its shaders, in units of the
// texture's largest value (mpv-probe recordings of the banding clips, tools/mpv-probe/build/mkdeband.py, and of a Dolby
// Vision 8.1 film).
import { expect, it } from "vitest";
import { codeUnit, type Deband, putDeband } from "../../src/color/deband.ts";

const fields = (depth: number, full: boolean, d: Deband | null) => {
  const buf = new ArrayBuffer(384);
  putDeband(buf, depth, full, d);
  const f = new Float32Array(buf), [threshold, grain, black, gray, unit] = f.subarray(84, 89);
  return { threshold, grain, black, gray, unit, seed: new Uint32Array(buf)[89] };
};
const near = (a: number, b: number) => expect(Math.abs(a / b - 1)).toBeLessThan(1e-6); // float32 storage

it("10-bit HDR, limited range: 3 codes, the grain divided by the peak over 203 cd/m2", () => {
  const d = fields(10, false, { seed: 7, hdrPeak: 1000 });
  near(d.threshold / 65535, 4.57763671875e-05); near(d.grain / 65535, 1.2390136362228077e-05);
  expect([d.black, d.gray, d.seed]).toEqual([64, 512, 7]);
  expect(d.threshold).toBeLessThan(3); // a pixel exactly 3 codes from its samples' mean is kept
});
it("8-bit SDR", () => {
  const d = fields(8, false, { seed: 1, hdrPeak: 0 });
  near(d.threshold / 255, 0.0029296875); near(d.grain / 255, 0.00390625);
  expect([d.black, d.gray]).toEqual([16, 128]);
});
it("full range (Dolby Vision): black at 0, the signal stretched to 1023", () => {
  const d = fields(10, true, { seed: 1, hdrPeak: 1000.60327 });
  near(d.threshold / 65535, 4.573235855787061e-05); near(d.grain / 65535, 1.237076230609091e-05);
  expect([d.black, d.gray]).toEqual([0, 512]);
});
it("only the unit without debanding", () => {
  expect(fields(10, false, null)).toEqual({ threshold: 0, grain: 0, black: 0, gray: 0, unit: Math.fround(codeUnit(10, false)), seed: 0 });
});
