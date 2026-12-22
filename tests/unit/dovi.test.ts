import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BitReader, BitWriter, escapeRbsp, unescapeRbsp } from "../../src/io/bits.ts";
import { doviIsHdr10, findRpu, RpuParser } from "../../src/io/dovi-rpu.ts";
import { LMS2RGB_DV } from "../../src/color/params.ts";
import { colorSpaceOf, packetSpsColor, rewriteHvcc, rewritePacket, rewriteSps, SAME_FULL, type VuiColor, YCGCO_FULL } from "../../src/io/hevc-sps.ts";
import { chromeScale, clipUniform, doviNeutral, reshapeComponent } from "../../src/color/renderer.ts";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map(b => parseInt(b, 16)));
const toHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
// x265 streams with different SPS layouts, and FFmpeg's hevc_metadata output for each (YCgCo, full range, BT.709)
const FIXTURES: { name: string; sps: string; expected: string }[] = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "hevc-sps.json"), "utf8"));

describe("bits", () => {
  it("reads and writes exp-Golomb codes and fixed fields", () => {
    const w = new BitWriter();
    w.bits(5, 3); w.bits(0xdeadbeef, 32); w.trailing();
    const r = new BitReader(w.bytes());
    expect([r.bits(3), r.bits(32), r.bit()]).toEqual([5, 0xdeadbeef, 1]);
    const r2 = new BitReader(Uint8Array.from([0b00100110, 0b01000000])); // 00100 = 3, 1 = 0, 1 = 0, 00100 = 3 -> se +2
    expect([r2.ue(), r2.ue(), r2.ue(), r2.se()]).toEqual([3, 0, 0, 2]);
  });
  it("escapes and unescapes emulation prevention bytes", () => {
    const raw = Uint8Array.from([0, 0, 1, 0, 0, 0, 0, 0, 3, 5, 0, 0]);
    expect(toHex(escapeRbsp(raw))).toBe("000003010000030000030003050000");
    expect(unescapeRbsp(escapeRbsp(raw))).toEqual(raw);
  });
});

describe("SPS color rewrite", () => {
  for (const f of FIXTURES) it(`gives the same SPS as FFmpeg's hevc_metadata: ${f.name}`, () => {
    expect(toHex(rewriteSps(hex(f.sps), YCGCO_FULL)!)).toBe(f.expected);
  });
  it("rewrites parameter sets in hvcC and in packets, and leaves everything else alone", () => {
    const sps = hex(FIXTURES[0].sps), other = Uint8Array.from([0x40, 0x01, 0x0c, 0x01]);
    const hvcc = new Uint8Array([...new Uint8Array(21), 0x0f, 2, 0xa0, 0, 1, 0, other.length, ...other, 0xa1, 0, 1, 0, sps.length, ...sps]);
    const out = rewriteHvcc(hvcc, YCGCO_FULL);
    expect(toHex(out)).toBe(toHex(hvcc.subarray(0, 23)) + "a00001" + "0004" + toHex(other) + "a10001" + (FIXTURES[0].expected.length / 2).toString(16).padStart(4, "0") + FIXTURES[0].expected);
    const pkt = (nals: Uint8Array[], n = 4) => new Uint8Array(nals.flatMap(x => [...new Uint8Array(n - 2), x.length >> 8, x.length & 255, ...x]));
    const exp = hex(FIXTURES[0].expected);
    for (const n of [2, 4]) expect(toHex(rewritePacket(pkt([other, sps, other], n), n, YCGCO_FULL))).toBe(toHex(pkt([other, exp, other], n)));
    const plain = pkt([other, other]);
    expect(rewritePacket(plain, 4, YCGCO_FULL)).toBe(plain);
  });
  it("reads the color description it replaces, and can keep the matrix (full range rewrite for HLG)", () => {
    for (const f of FIXTURES) {
      let old: VuiColor | null | undefined, now: VuiColor | null | undefined;
      const out = rewriteSps(hex(f.sps), SAME_FULL, v => { old = v; })!;
      rewriteSps(out, SAME_FULL, v => { now = v; });
      expect(now).toEqual({ fullRange: true, primaries: 1, transfer: 1, matrix: old?.matrix ?? 2 });
    }
  });
  it("reads where chroma samples sit", () => {
    const place = FIXTURES.map((f: { sps: string }) => { let p: number | null = null; rewriteSps(hex(f.sps), SAME_FULL, (_, x) => { p = x; }); return p; });
    expect(place).toEqual([null, null, null, null, 2, null, null, null]); // top left, as on UHD discs
  });
  it("returns null for a truncated SPS", () => {
    expect(rewriteSps(hex(FIXTURES[0].sps).subarray(0, 12), YCGCO_FULL)).toBeNull();
  });
  it("reads the colors of the first SPS in packets (hev1 with its parameter sets in key frames only)", () => {
    const other = Uint8Array.from([0x40, 0x01, 0x0c, 0x01]), pkt = (nals: Uint8Array[]) => new Uint8Array(nals.flatMap(x => [0, 0, x.length >> 8, x.length & 255, ...x]));
    const by = (name: string) => hex(FIXTURES.find(f => f.name === name)!.sps);
    const pq = packetSpsColor([pkt([other]), pkt([other, by("10-bit, PQ, full range"), other])], 4);
    expect(pq).toMatchObject({ transfer: 16, primaries: 9, matrix: 9 });
    expect(colorSpaceOf(pq!)).toEqual({ primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: true });
    expect(colorSpaceOf(packetSpsColor([pkt([by("default 8-bit")])], 4)!)).toEqual({ primaries: null, transfer: null, matrix: null, fullRange: false }); // unspecified
    expect(packetSpsColor([pkt([other])], 4)).toBeUndefined();
  });
});

describe("Dolby Vision RPU", () => {
  // A synthetic profile 5 RPU: polynomial luma curve, MMR chroma curves, display management with a level 1 block
  // Out of range (tests of the checks FFmpeg makes): denom, luma pivots, polynomial order, MMR order, base layer depth
  function rpu(o: { usePrev?: boolean; dm?: boolean; id?: number; denom?: number; pivots?: number; poly?: number; mmr?: number; bl?: number } = {}) {
    const w = new BitWriter(), ue = (v: number) => { const z = Math.floor(Math.log2(v + 1)); w.bits(0, z); w.bits(v + 1, z + 1); }, se = (v: number) => ue(v > 0 ? 2 * v - 1 : -2 * v);
    const D = o.denom ?? 23, coef = (v: number) => { const i = Math.floor(v); se(i); w.bits(Math.round((v - i) * 2 ** D), D); };
    w.bits(2, 6); w.bits(18, 11); w.bits(0, 4); w.bits(0, 4); // rpu type, format, profile 0 (= DV profile 5), level
    w.bit(1); w.bit(0); w.bits(0, 2); ue(o.denom ?? 23); w.bits(1, 2); w.bit(1); // seq info, fixed point, log2 denominator 23, normalized, full range
    ue((o.bl ?? 10) - 8); ue(2); ue(4); w.bit(0); w.bits(0, 3); w.bit(0); w.bit(1); // bit depths 10/10/12, no compression, residual disabled
    w.bit(o.dm !== false ? 1 : 0); w.bit(o.usePrev ? 1 : 0);
    if (o.usePrev) ue(o.id ?? 0);
    else {
      ue(o.id ?? 0); ue(0); ue(0);
      const np = o.pivots ?? 3; // luma: 3 pivots
      const B = o.bl ?? 10; ue(np - 2); w.bits(0, B); w.bits(512, B); for (let k = 2; k < np; k++) w.bits(Math.floor(511 / (np - 2)), B);
      ue(0); w.bits(0, B); w.bits(1023, B); ue(0); w.bits(0, B); w.bits(1023, B);
      ue(0); ue(0); // partitions
      for (let k = 0; k < np - 1; k++) { const p = o.poly ?? 2; ue(0); ue(p - 1); if (p === 1) w.bit(0); for (let j = 0; j <= p; j++) coef([0.25, 0.5, -0.125][j] ?? 0); } // quadratic pieces
      const mo = o.mmr ?? 2;
      for (let c = 0; c < 2; c++) { ue(1); w.bits(mo - 1, 2); coef(0.5); for (let j = 0; j < 7 * mo; j++) coef(j / 64 - 0.1); } // MMR order 2
    }
    if (o.dm !== false) {
      ue(0); ue(0); ue(1);
      for (const v of [8192, 799, 1681, 8192, -933, 1091, 8192, 267, -5545]) w.bits(v & 0xffff, 16);
      for (const v of [0, 134217728, 134217728]) w.bits(v, 32);
      for (const v of [17081, -349, -349, -349, 17081, -349, -349, -349, 17081]) w.bits(v & 0xffff, 16);
      w.bits(65535, 16); w.bits(0, 16); w.bits(0, 16); w.bits(0, 32); w.bits(12, 5); w.bits(2, 2); w.bits(0, 2); w.bits(1, 2);
      w.bits(7, 12); w.bits(3079, 12); w.bits(42, 10);
      ue(1); w.align(); // num_ext_blocks
      ue(5); w.bits(1, 8); w.bits(0, 12); w.bits(2000, 12); w.bits(1000, 12); w.bits(0, 4); // level 1, 5 bytes
    }
    w.trailing(); // stands in for CRC and terminator, which the parser does not check
    const body = w.bytes();
    return new Uint8Array([0x7c, 0x01, 0x19, ...escapeRbsp(body)]);
  }

  it("reads every field into hevc_dovi's layout", () => {
    const p = new RpuParser();
    expect(p.parse(rpu())).toBe(true);
    const v = p.values()!;
    expect(Array.from(v.subarray(0, 3))).toEqual([0, 0.5, 0.5]);
    expect(v[3]).toBe(1); expect(v[4]).toBe(Math.fround(799 / 8192)); expect(v[12]).toBe(Math.fround(17081 / 16384));
    expect(v[21]).toBe(Math.fround(7 / 4095)); expect(v[22]).toBe(Math.fround(3079 / 4095));
    expect([v[23], v[24], v[25]]).toEqual([1, Math.fround(2000 / 4095), Math.fround(1000 / 4095)]);
    expect([v[32], v[33], v[34], v[35]]).toEqual([3, 0, 0.5, Math.fround(1023 / 1024)]);
    expect([v[44], v[45], v[46], v[47]]).toEqual([0.25, 0.5, -0.125, 0]); // first luma piece: polynomial
    const u = 32 + 168;
    expect([v[u], v[u + 12], v[u + 13], v[u + 15]]).toEqual([2, 0.5, 0, 2]); // chroma: MMR constant, segment, order
    expect(v[u + 44]).toBe(Math.fround(Math.round(-0.1 * 2 ** 23) / 2 ** 23));
  });
  it("keeps the mapping of a reused RPU id, and falls back to default display management", () => {
    const p = new RpuParser();
    p.parse(rpu({ id: 3 }));
    const first = p.values()!;
    expect(p.parse(rpu({ usePrev: true, id: 3, dm: false }))).toBe(true);
    const v = p.values()!;
    expect(v.subarray(32)).toEqual(first.subarray(32));
    expect(v[3]).toBe(Math.fround(9575 / 8192)); // FFmpeg's default color metadata
    expect(v[23]).toBe(0);
    expect(new RpuParser().parse(rpu({ usePrev: true, id: 1 }))).toBe(false); // nothing to reuse
  });
  it("rejects what FFmpeg rejects, keeping the previous state", () => {
    const p = new RpuParser();
    expect(p.parse(rpu())).toBe(true);
    const before = p.values()!;
    for (const bad of [{ id: 16 }, { usePrev: true, id: 99 }, { denom: 40 }, { denom: 12 }, { pivots: 10 }, { poly: 3 }, { mmr: 4 }, { bl: 17 }]) {
      expect(p.parse(rpu(bad)), JSON.stringify(bad)).toBe(false);
      expect(p.values()).toEqual(before);
    }
    for (const good of [{ id: 15 }, { denom: 13 }, { pivots: 9 }, { poly: 1 }, { mmr: 3 }, { bl: 16 }]) expect(p.parse(rpu(good)), JSON.stringify(good)).toBe(true);
  });
  it("finds the RPU unit in a packet", () => {
    const r = rpu(), slice = Uint8Array.from([0x26, 0x01, 0xaf]), other62 = Uint8Array.from([0x7c, 0x02, 0x19, 0x08]); // temporal id 1: ignored
    const pkt = new Uint8Array([0, 0, 0, 3, ...slice, 0, 0, 0, r.length, ...r, 0, 0, 0, 4, ...other62]);
    expect(findRpu(pkt, 4)).toEqual(r);
    expect(findRpu(new Uint8Array([0, 0, 0, 3, ...slice]), 4)).toBeNull();
  });
});

describe("Dolby Vision gray chroma (hardware path recovery of clipped pixels)", () => {
  // components: pivots, then [c0, c1, c2] per polynomial piece (layout of hevc_dovi)
  const rpu = (pieces: number[][][], pivots: number[][]) => {
    const d = new Float32Array(544); d.set([0, 0.5, 0.5], 0);
    pieces.forEach((ps, k) => { const b = 32 + 168 * k; d[b] = pivots[k].length; d.set(pivots[k], b + 1); ps.forEach((p, s) => d.set([...p, 0], b + 12 + 4 * s)); });
    return d;
  };
  it("finds the codes that reshape to gray: linear chroma, as in a film's intro", () => {
    const d = rpu([[[0, 1, 0]], [[0.149, 0.9678, 0]], [[0.0973, 0.9685, 0]]], [[0, 1], [0, 0.999], [0, 0.999]]);
    const { n, w } = doviNeutral(d);
    expect(n[0]).toBeCloseTo(((0.5 - 0.149) / 0.9678) * 1024, 1); // 371.4: black of that intro is coded at U 372, V 425
    expect(n[1]).toBeCloseTo(((0.5 - 0.0973) / 0.9685) * 1024, 1);
    expect(w).toEqual([1, 1]);
  });
  it("solves curved, piecewise chroma reshaping, and marks chroma that reshaping ignores", () => {
    const d = rpu([[[0, 1, 0]], [[0.1, 0.5, 0], [0.05, 0.6, 0.3]], [[0.5, 0, 0]]], [[0, 1], [0, 0.4, 1], [0, 1]]);
    const { n, w } = doviNeutral(d);
    expect(reshapeComponent(d, 1, [0.05, n[0] / 1024, 0.5])).toBeCloseTo(0.5, 5);
    expect(n[0] / 1024).toBeGreaterThan(0.4); // in the second piece
    expect(w).toEqual([1, 0]); // the third component is gray whatever the code
  });
  it("sets up the recovery: luma floor and ceiling at the first and last luma pivots, gate, joint steps and fill only on the YCgCo path", () => {
    const d = rpu([[[0, 1, 0]], [[0.149, 0.9678, 0]], [[0.0973, 0.9685, 0]]], [[0.0625, 1], [0, 0.999], [0, 0.999]]);
    const color = { color: {} as never, system: "dolbyvision" as const, full: true, depth: 10, chromaX: 0, chromaY: 0, dovi: d };
    const read = (c: object) => { const b = clipUniform(c as never); return { f: new Float32Array(b), u: new Uint32Array(b) }; };
    const def = read({ ...color, rgbFrom: { matrix: null, full: true } });
    expect([def.u[4], def.u[5], def.u[7], def.f[14], def.f[6], def.f[15]]).toEqual([1, 2, 1, 64, 1024, 32]);
    const named = read({ ...color, rgbFrom: { matrix: "bt709", full: true } }); // a browser that ignored YCgCo: the plain bounded rule
    expect([named.u[5], named.u[7], named.f[14] < -1e8, named.f[6] > 1e8, named.f[15] > 1e8]).toEqual([0, 0, true, true, true]);
    expect([read({ ...color, rgbFrom: { matrix: null, full: true }, recovery: 2 }).u[5], read({ ...color, rgbFrom: { matrix: null, full: true }, recovery: 2 }).u[7]]).toEqual([2, 0]);
    expect(read({ ...color, rgbFrom: { matrix: null, full: true }, recovery: 0 }).u[4]).toBe(0);
  });
});

describe("Chrome's conversion of hardware frames (measured)", () => {
  it("depends on bit depth and, at 10 bits, on the matrix", () => {
    expect(chromeScale("bt709", false, 8)).toEqual({ y: 876.25, y0: 64.02, c: 896.25, c0: 512 });
    expect(chromeScale("bt2020-ncl", false, 10)).toEqual({ y: 877.09, y0: 64.08, c: 897.12, c0: 512.49 });
    expect(chromeScale("bt709", false, 10)).toEqual({ y: 879.67, y0: 64.27, c: 899.75, c0: 514 });
    expect(chromeScale("smpte170m", true, 10)).toEqual({ y: 1024.28, y0: 0.03, c: 1024.27, c0: 514 });
  });
});

describe("doviIsHdr10 (profile 8 RPUs that only describe the HDR10 base)", () => {
  // RPU values as RpuParser.values lays them out: identity curves, BT.2020 limited range, the inverse of LMS2RGB_DV
  const base = () => {
    const f = new Float32Array(544), Kr = 0.2627, Kb = 0.0593, Kg = 1 - Kr - Kb, y = 1024 / 876, c = 1024 / 896;
    f.set([64 / 1024, 0.5, 0.5, y, 0, 2 * (1 - Kr) * c, y, -2 * Kb * (1 - Kb) / Kg * c, -2 * Kr * (1 - Kr) / Kg * c, y, 2 * (1 - Kb) * c, 0]);
    const [a, b, d] = LMS2RGB_DV, det = a[0] * (b[1] * d[2] - b[2] * d[1]) - a[1] * (b[0] * d[2] - b[2] * d[0]) + a[2] * (b[0] * d[1] - b[1] * d[0]);
    const inv = [[b[1] * d[2] - b[2] * d[1], a[2] * d[1] - a[1] * d[2], a[1] * b[2] - a[2] * b[1]], [b[2] * d[0] - b[0] * d[2], a[0] * d[2] - a[2] * d[0], a[2] * b[0] - a[0] * b[2]], [b[0] * d[1] - b[1] * d[0], a[1] * d[0] - a[0] * d[1], a[0] * b[1] - a[1] * b[0]]];
    inv.forEach((r, i) => r.forEach((v, j) => { f[12 + 3 * i + j] = v / det; }));
    for (let k = 0; k < 3; k++) { const o = 32 + 168 * k; f.set([2, 0, 1023 / 1024], o); f.set([0, 1, 0, 0], o + 12); }
    return f;
  };
  it("accepts an RPU that leaves the base layer as it is", () => expect(doviIsHdr10(base())).toBe(true));
  it("rejects one that reshapes, uses another matrix or MMR", () => {
    const curve = base(); curve[32 + 168 + 13] = 1.1; expect(doviIsHdr10(curve)).toBe(false);
    const pieces = base(); pieces[32] = 3; expect(doviIsHdr10(pieces)).toBe(false);
    const ycc = base(); ycc[5] = 1.5; expect(doviIsHdr10(ycc)).toBe(false);
    const lms = base(); lms[12] += 0.01; expect(doviIsHdr10(lms)).toBe(false);
    const mmr = base(); mmr[32 + 12 + 3] = 1; expect(doviIsHdr10(mmr)).toBe(false);
  });
});
