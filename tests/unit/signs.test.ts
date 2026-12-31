import { describe, expect, it } from "vitest";
import { hdrPng, pqOfHalf } from "../../src/player/hdr-png.ts";
import { assLines, isSign, signTransform, talkMove } from "../../src/subs/signs.ts";

describe("signs", () => {
  it("dialogue is low, or high in the middle", () => {
    expect([isSign(0.34, 0.83, 0.3, 0.11), isSign(0.05, 0.86, 0.2, 0.06), isSign(0.35, 0.04, 0.3, 0.06)]).toEqual([false, false, false]);
    expect([isSign(0.05, 0.07, 0.2, 0.09), isSign(0.4, 0.4, 0.2, 0.1), isSign(0.7, 0.3, 0.1, 0.3)]).toEqual([true, true, true]);
  });
  it("a zoom moves lines at the top with the upper edge, the others with the lower one, those in the black bar already only by what is left", () => {
    const by = { top: -100, bottom: 100 };
    expect([talkMove(0.04, 0.06, by), talkMove(0.8, 0.12, by), talkMove(0.5, 0.45, by)]).toEqual([-100, 100, 100]);
    expect([talkMove(-0.1, 0.06, by, 60), talkMove(1.02, 0.06, by, 60), talkMove(1.02, 0.06, by, 140)]).toEqual([-40, 40, 0]);
    expect(talkMove(1.02, 0.06, { top: -300, bottom: -200 }, 140)).toBe(-200); // back up, as the picture grows past the square
  });
  it("what kinds of lines an ASS script has on screen", () => {
    const line = (a: number, b: number, t: string, how = "Dialogue") => `${how}: 0,0:00:0${a}.00,0:00:0${b}.00,Default,,0,0,0,,${t}`;
    const r = assLines(["[Events]", line(1, 3, "Hello, \\position"), line(2, 5, "{\\an5\\pos(10,20)}Sign"), line(4, 6, "{\\move(1,2,3,4)}x"), line(7, 8, "{\\p1}m 0 0 l 1 1"), line(0, 9, "{\\pos(1,1)}x", "Comment")].join("\r\n"));
    expect(r.at).toEqual([1, 2, 3, 4, 5, 6, 7, 8]); expect([...r.kind]).toEqual([1, 3, 2, 2, 2, 0, 2, 0]);
  });
  it("the page moves its signs as the picture", () => {
    const m = /translate\((.*)px, (.*)px\) scale\((.*)\)/.exec(signTransform({ x: 0, y: 40, w: 1280, h: 720 }, { x: -300, y: -500, w: 2560, h: 1440 }, 0, 40))!.slice(1).map(Number);
    expect([m[0] + 100 * m[2], 40 + m[1] + (90 - 40) * m[2]]).toEqual([-300 + 200, -500 + 100]);
  });
});

describe("HDR pictures", () => {
  const half = (v: number) => { const f = new Float32Array([v]), b = new Uint32Array(f.buffer)[0], e = (b >> 23 & 255) - 112; return v ? e << 10 | b >> 13 & 1023 : 0; };
  it("PQ of light", () => { const t = pqOfHalf(203); for (const [nits, want] of [[203, 0.5807], [1000, 0.7518], [100, 0.5081], [10, 0.2996]]) expect(t[half(nits / 203)] / 65535).toBeCloseTo(want, 3); expect([t[0], t[half(-0) | 0x8000 + 15000]]).toEqual([0, 0]); });
  it("a PNG with its colors declared, and the pixels", async () => {
    const w = 5, h = 3, px = new Uint16Array(w * h * 4); for (let k = 0; k < px.length; k++) px[k] = half((k % 11) / 3);
    const b = new DataView(await (await hdrPng(px, w, h, 203)).arrayBuffer()), chunks: Record<string, Uint8Array> = {};
    for (let o = 8; o < b.byteLength;) { const n = b.getUint32(o), type = String.fromCharCode(...new Uint8Array(b.buffer, o + 4, 4)); chunks[type] = new Uint8Array(b.buffer, o + 8, n); o += 12 + n; }
    expect(Object.keys(chunks)).toEqual(["IHDR", "cICP", "cLLI", "IDAT", "IEND"]); expect([...chunks.cICP]).toEqual([12, 16, 0, 1]);
    const raw = new Uint8Array(await new Response(new Blob([chunks.IDAT as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer()), t = pqOfHalf(203);
    for (let y = 0; y < h; y++) { const l = [0, 0, 0, 0, 0, 0]; for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) { for (let k = 0; k < 2; k++) l[c * 2 + k] = l[c * 2 + k] + raw[y * (w * 6 + 1) + 1 + x * 6 + c * 2 + k] & 255; expect(l[c * 2] << 8 | l[c * 2 + 1]).toBe(t[px[(y * w + x) * 4 + c]]); } }
  });
});
