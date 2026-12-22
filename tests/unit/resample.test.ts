import { describe, expect, it } from "vitest";
import { Resampler, sincAt } from "../../src/core/resample.ts";

describe("fixed rates (a 192 kHz track in a 96 kHz context)", () => {
  for (const [from, to] of [[192000, 96000], [176400, 96000], [44100, 48000], [48000, 44100]]) it(`${from} to ${to}: the same tones at the same times, block by block`, () => {
    const f = [100, 1000, 9000, 17000], sig = (t: number) => f.reduce((s, h, i) => s + Math.sin(2 * Math.PI * h * t + i) / f.length, 0), T0 = 12.5, secs = 0.5;
    const r = new Resampler(T0, from, to, 2), got: number[] = [];
    let at = 0, err = 0, pow = 0, k = 0;
    const take = (b: { time: number; pcm: Float32Array[] } | null) => { if (!b) return; expect(b.time).toBeCloseTo(T0 + got.length / to, 9); expect(b.pcm[1][0]).toBe(-b.pcm[0][0]); got.push(...b.pcm[0]); };
    while (at < secs * from) { const n = [1024, 40, 3000, 1][k++ % 4], x = Float32Array.from({ length: n }, (_, i) => sig((at + i) / from)); expect(r.takes(T0 + at / from, from, 2)).toBe(true); take(r.push([x, x.map(v => -v)])); at += n; }
    take(r.flush());
    expect(Math.abs(got.length - at * to / from)).toBeLessThanOrEqual(1);
    for (let i = 200; i < got.length - 200; i++) { const w = sig(i / to); err += (got[i] - w) ** 2; pow += w ** 2; }
    expect(10 * Math.log10(pow / err)).toBeGreaterThan(60);
  });
  it("lets nothing above the new limit fold back", () => {
    const r = new Resampler(0, 192000, 96000, 1), y = r.push([Float32Array.from({ length: 19200 }, (_, i) => Math.sin(2 * Math.PI * 60000 * i / 192000))])!.pcm[0];
    expect(Math.max(...y.slice(200, -200).map(Math.abs))).toBeLessThan(0.001);
  });
  it("a jump in time or another rate is not the same run", () => {
    const r = new Resampler(5, 192000, 96000, 2); r.push([new Float32Array(1920), new Float32Array(1920)]);
    expect([r.takes(5.01, 192000, 2), r.takes(5.02, 192000, 2), r.takes(5.01, 96000, 2), r.takes(5.01, 192000, 6)]).toEqual([true, false, false, false]);
  });
});
describe("display sync resampling", () => {
  it("plays a sum of sines 0.1 % fast as the exact signal at those positions (48 kHz)", () => {
    const fs = 48000, n = 1 << 16, f = [100, 1000, 5000, 10000, 15000, 18000, 20000], sig = (t: number) => f.reduce((s, h, i) => s + Math.sin(2 * Math.PI * h * t / fs + i) / f.length, 0);
    const data = new Float32Array(n);
    for (let k = 0; k < n; k++) data[k] = sig(k);
    let err = 0, pow = 0, pos = 1000;
    for (let k = 0; k < 40000; k++, pos += 1.001) {
      const r = Math.floor(pos), y = sincAt(data, 0, n, r, pos - r), want = sig(pos);
      err += (y - want) ** 2; pow += want ** 2;
    }
    const snr = 10 * Math.log10(pow / err);
    expect(snr).toBeGreaterThan(80); // the 4-point cubic it replaced: 13 dB on this signal
  });
  it("reads straight and around the ring end alike, to the bit", () => {
    const cap = 4096, ch = 2, data = Float32Array.from({ length: cap * ch }, (_, k) => Math.sin(k * 0.37) * 0.8);
    // the same ring, rotated: positions near the end wrap in one and not in the other
    const rot = 1000, data2 = new Float32Array(cap * ch);
    for (let c = 0; c < ch; c++) for (let k = 0; k < cap; k++) data2[c * cap + ((k + rot) % cap)] = data[c * cap + k];
    for (let c = 0; c < ch; c++) for (let r = 16; r < 3 * cap; r += 7) for (const frac of [0, 0.123, 0.5, 0.999]) {
      const a = sincAt(data, c * cap, cap, r, frac), b = sincAt(data2, c * cap, cap, r + rot, frac);
      if (a !== b) throw new Error(`channel ${c}, position ${r}, frac ${frac}: ${a} != ${b}`);
    }
  });
});
