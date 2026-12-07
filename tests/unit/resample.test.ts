import { describe, expect, it } from "vitest";
import { sincAt } from "../../src/core/resample.ts";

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
