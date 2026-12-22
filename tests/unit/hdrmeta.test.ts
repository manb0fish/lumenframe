import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { av1Hdr, matroskaHdr, mp4Hdr } from "../../src/io/hdrmeta.ts";

const u16 = (x: number) => [x >> 8, x & 255], u32 = (x: number) => [(x >>> 24) & 255, (x >> 16) & 255, (x >> 8) & 255, x & 255];
const P3 = [0.68, 0.32, 0.265, 0.69, 0.15, 0.06, 0.3127, 0.329];
const f64 = (x: number) => [...new Uint8Array(new Float64Array([x]).buffer)].reverse();
const el = (id: number[], body: number[]) => [...id, 0x80 | body.length, ...body];
const big = (id: number[], body: number[]) => [...id, 0x40 | (body.length >> 8), body.length & 255, ...body];

describe("matroskaHdr", () => {
  const mast = P3.flatMap((v, k) => el([0x55, 0xd1 + k], f64(v)));
  const colour = [...el([0x55, 0xbc], [3, 0xe8]), ...el([0x55, 0xbd], [1, 0x90]), ...big([0x55, 0xd0], [...mast, ...el([0x55, 0xd9], f64(1000)), ...el([0x55, 0xda], f64(0.005))])];
  const file = Uint8Array.from([...el([0x1a, 0x45, 0xdf, 0xa3], [0x42, 0x86, 0x81, 1]), 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    ...big([0x16, 0x54, 0xae, 0x6b], big([0xae], big([0xe0], big([0x55, 0xb0], colour))))]);
  it("reads mastering and light level, also with a segment of unknown size", () => {
    const h = matroskaHdr(file);
    expect(h.cll).toEqual([1000, 400]);
    expect(h.mastering!.max).toBe(1000);
    expect(h.mastering!.min).toBe(0.005);
    expect(h.mastering!.prim).toEqual(P3);
  });
  it("survives truncation and noise", () => {
    for (let n = 0; n < file.length; n += 3) matroskaHdr(file.subarray(0, n));
    for (let s = 1; s < 60; s++) matroskaHdr(Uint8Array.from({ length: 400 }, (_, k) => (k * s * 37 + s) & 255));
  });
});
describe("Matroska PixelCrop", () => {
  it("adds up what is cut off each way", () => {
    const el = (id: number[], b: number[]) => [...id, 0x80 | b.length, ...b], video = (...x: number[][]) => Uint8Array.from(el([0x16, 0x54, 0xae, 0x6b], el([0xae], el([0xe0], x.flat()))));
    expect(matroskaHdr(video(el([0xb0], [7, 128]), el([0x54, 0xbb], [140]), el([0x54, 0xaa], [140]), el([0x54, 0xcc], [1, 4])))).toEqual({ crop: [260, 280] });
    expect(matroskaHdr(video(el([0xb0], [7, 128])))).toEqual({});
  });
});
describe("mp4Hdr", () => {
  it("reads mdcv and clli", () => {
    const c = (v: number) => Math.round(v * 50000), b = [0, 0, 0, 32, ...Buffer.from("mdcv"), ...[P3[2], P3[3], P3[4], P3[5], P3[0], P3[1], P3[6], P3[7]].flatMap(v => u16(c(v))), ...u32(10000000), ...u32(50), 0, 0, 0, 12, ...Buffer.from("clli"), ...u16(1000), ...u16(400)];
    const h = mp4Hdr(Uint8Array.from([1, 2, 3, ...b, ...new Array(40).fill(0)]));
    expect(h.cll).toEqual([1000, 400]);
    h.mastering!.prim.forEach((v, k) => expect(v).toBeCloseTo(P3[k], 4));
    expect([h.mastering!.max, h.mastering!.min]).toEqual([1000, 0.005]);
  });
});
describe("av1Hdr", () => {
  it("reads metadata OBUs after other OBUs", () => {
    const md = [2, ...P3.flatMap(v => u16(Math.round(v * 65536))), ...u32(1000 * 256), ...u32(Math.round(0.005 * 16384)), 0x80], obu = (t: number, b: number[]) => [(t << 3) | 2, b.length, ...b];
    const h = av1Hdr(Uint8Array.from([...obu(2, []), ...obu(1, [9, 9, 9]), ...obu(5, md), ...obu(5, [1, ...u16(1000), ...u16(400), 0x80])]));
    expect(h.cll).toEqual([1000, 400]);
    expect(h.mastering!.max).toBe(1000);
    expect(h.mastering!.min).toBeCloseTo(0.005, 4);
  });
});
describe.runIf(fs.existsSync(path.join(import.meta.dirname, "../media/sync4k.mkv")))("generated clip", () => {
  it("does not mistake other data for metadata", () => {
    const fd = fs.openSync(path.join(import.meta.dirname, "../media/sync1080.mp4"), "r"), b = Buffer.alloc(1 << 20);
    fs.readSync(fd, b);
    expect(mp4Hdr(b)).toEqual({});
  });
  it("stops at masters nested without end (unknown sizes)", () => {
    const d = new Uint8Array(40000);
    for (let k = 0; k < d.length; k += 2) { d[k] = 0xae; d[k + 1] = 0xff; } // TrackEntry of unknown size, again and again
    expect(matroskaHdr(d)).toEqual({});
  });
});
const INBAND = path.join(import.meta.dirname, "../media/inband-pq.mkv");
describe.runIf(fs.existsSync(INBAND))("probe", () => {
  it("takes HDR10 from the SPS in the key frames when neither the hvcC nor the container has colors", async () => {
    const { probe } = await import("../../src/io/probe.ts");
    const info = await probe({ file: new File([fs.readFileSync(INBAND)], "inband-pq.mkv") });
    expect(info.video?.hdr).toBe("hdr10");
    expect(info.video?.colorSpace).toMatchObject({ primaries: "bt2020", transfer: "pq", matrix: "bt2020-ncl", fullRange: false });
    expect(info.video?.side.cll).toEqual([1000, 400]);
  });
});
