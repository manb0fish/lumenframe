// HDR10+ (ST 2094-40): the SEI parser (a port of FFmpeg's av_dynamic_hdr_plus_from_t35) and libplacebo's mapping.
import { describe, expect, it } from "vitest";
import { colorSpace, toPq } from "../../src/color/params.ts";
import { BitWriter } from "../../src/io/bits.ts";
import { applyHdr10Plus, findHdr10Plus, parseHdr10Plus } from "../../src/io/hdr10plus.ts";

interface Msg { version?: number; windows?: number; maxscl?: number[]; avg?: number; dist?: [number, number][]; peakRows?: number; tone?: number; cut?: number }
/** Values in the units of the bitstream: maxscl, avg and percentiles in 1/100000 of 10000 nits. */
function payload(m: Msg = {}): Uint8Array {
  const w = new BitWriter(), windows = m.windows ?? 1;
  w.bits(m.version ?? 1, 8); w.bits(windows, 2);
  for (let k = 1; k < windows; k++) w.bits(0, 153);
  w.bits(400, 27);
  if (m.peakRows) { w.bit(1); w.bits(m.peakRows, 5); w.bits(m.peakRows, 5); w.bits(0, m.peakRows * m.peakRows * 4); } else w.bit(0);
  for (let k = 0; k < windows; k++) {
    for (const v of m.maxscl ?? [40000, 30000, 20000]) w.bits(v, 17);
    w.bits(m.avg ?? 5000, 17);
    const d = m.dist ?? [];
    w.bits(d.length, 4);
    for (const [pct, v] of d) { w.bits(pct, 7); w.bits(v, 17); }
    w.bits(0, 10);
  }
  w.bit(0);
  for (let k = 0; k < windows; k++) {
    if (m.tone) { w.bit(1); w.bits(1000, 12); w.bits(2000, 12); w.bits(m.tone, 4); w.bits(0, m.tone * 10); } else w.bit(0);
    w.bit(0);
  }
  w.align();
  const b = w.bytes();
  return m.cut ? b.subarray(0, b.length - m.cut) : b;
}
const HIST: [number, number][] = [[1, 10], [5, 2000], [10, 255], [25, 300], [50, 800], [75, 2000], [90, 6000], [95, 9000], [99, 15000]];

describe("parseHdr10Plus", () => {
  it("reads window 0 as FFmpeg does", () => {
    const h = parseHdr10Plus(payload({ dist: HIST }))!;
    expect(h.version).toBe(1);
    expect(h.maxscl).toEqual([0.4, 0.3, 0.2]);
    expect(h.avg).toBeCloseTo(0.05);
    expect(h.dist[1]).toEqual([5, 0.02]);
  });
  it("skips the other windows, peak tables and tone curves", () => {
    const h = parseHdr10Plus(payload({ windows: 3, peakRows: 3, tone: 4, maxscl: [1, 2, 3] }))!;
    expect(h.maxscl).toEqual([1e-5, 2e-5, 3e-5]);
  });
  it("rejects what FFmpeg rejects: a message cut short, no window, a bad peak table", () => {
    expect(parseHdr10Plus(payload({ tone: 2, cut: 2 }))).toBeNull();
    expect(parseHdr10Plus(Uint8Array.of(1, 0))).toBeNull(); // num_windows 0
    expect(parseHdr10Plus(payload({ peakRows: 1 }))).toBeNull(); // a 1x1 peak table
  });
  it("finds the message in an access unit's prefix SEI (ITU-T T.35, Samsung)", () => {
    const p = payload({ dist: HIST }), sei = [0xb5, 0, 0x3c, 0, 1, 4, ...p];
    const nal = [39 << 1, 1, 4, sei.length, ...sei, 0x80];
    const au = Uint8Array.from([0, 0, 0, nal.length, ...nal]);
    expect(findHdr10Plus(au, 4)?.dist.length).toBe(9);
    const other = Uint8Array.from(au); other[9] = 2; // another provider oriented code
    expect(findHdr10Plus(other, 4)).toBeNull();
  });
});

describe("applyHdr10Plus (libplacebo pl_map_hdr_metadata)", () => {
  it("version 1 with the 9-entry histogram: V1 as max PQ Y, the average scaled by it", () => {
    const c = colorSpace("bt.2020", "pq");
    applyHdr10Plus(c, parseHdr10Plus(payload({ dist: HIST }))!);
    expect(c.sceneMax).toEqual([4000, 3000, 2000]);
    expect(c.sceneAvg).toBeCloseTo(500);
    expect(c.maxPqY).toBeCloseTo(toPq(200));
    expect(c.avgPqY).toBeCloseTo(toPq((200 / 4000) * 500));
  });
  it("without that histogram only scene max and average; a missing MaxSCL falls back to the last percentile", () => {
    const c = colorSpace("bt.2020", "pq");
    applyHdr10Plus(c, parseHdr10Plus(payload({ version: 0, maxscl: [0, 30000, 0], dist: [[50, 800], [99, 15000]] }))!);
    expect(c.sceneMax).toEqual([1500, 3000, 1500]);
    expect(c.maxPqY).toBe(0); expect(c.avgPqY).toBe(0);
  });
  it("ignores application version 2 and up", () => {
    const c = colorSpace("bt.2020", "pq");
    applyHdr10Plus(c, parseHdr10Plus(payload({ version: 2, dist: HIST }))!);
    expect(c.sceneAvg).toBe(0);
  });
});
