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
});
