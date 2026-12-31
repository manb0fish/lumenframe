import { describe, expect, it } from "vitest";
import { matroskaChapters, neroChapters } from "../../src/subs/containers.ts";

const el = (id: number[], ...body: (Uint8Array | number[])[]): Uint8Array => { const b = body.flatMap(x => [...x]); return new Uint8Array([...id, 0x40 | b.length >> 8, b.length & 255, ...b]); };
const n8 = (v: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v)); return b; }, text = (s: string) => new TextEncoder().encode(s);
const name = (t: string, lang: string) => el([0x80], el([0x85], text(t)), el([0x43, 0x7c], text(lang)));
const atom = (s: number, ...more: Uint8Array[]) => el([0xb6], el([0x91], n8(Math.round(s * 1e9))), ...more);
const edition = (...x: Uint8Array[]) => el([0x45, 0xb9], ...x), flag = (id: number[], v = 1) => el(id, [v]);

describe("chapters", () => {
  it("Matroska: in order, unnamed ones numbered, hidden ones left out, two at a moment once", () => {
    const b = edition(atom(30, name("Second", "eng")), atom(0, name("First", "eng")), atom(60), atom(90, name("Not this", "eng"), flag([0x98])), atom(95, name("Nor this", "eng"), flag([0x45, 0x98], 0)), atom(30.0004, name("Again", "eng")));
    expect(matroskaChapters(b)).toEqual([{ time: 0, title: "First" }, { time: 30, title: "Second" }, { time: 60, title: "Chapter 3" }]);
  });
  it("Matroska: the default edition, no ordered or hidden one, chapters within chapters not", () => {
    const one = (t: string, ...f: Uint8Array[]) => edition(...f, atom(1, name(t, "eng"), atom(2, name("inner", "eng"))));
    expect(matroskaChapters(new Uint8Array([...one("a"), ...one("b", flag([0x45, 0xdb]))]))).toEqual([{ time: 1, title: "b" }]);
    expect(matroskaChapters(new Uint8Array([...one("a", flag([0x45, 0xdd])), ...one("b")]))).toEqual([{ time: 1, title: "b" }]);
    expect(matroskaChapters(one("a", flag([0x45, 0xbd])))).toEqual([]);
  });
  it("Matroska: damaged data ends it without an error", () => {
    const b = edition(atom(0, name("First", "eng")), atom(30, name("Second", "eng")));
    for (let k = 0; k < b.length; k++) expect(Array.isArray(matroskaChapters(b.subarray(0, k)))).toBe(true);
  });
  it("Nero's list, both versions, also cut short", () => {
    const list = (v: number) => { const items = [[0, "Start"], [12.5, "Überfahrt"]] as [number, string][]; return new Uint8Array([v, 0, 0, 0, ...(v ? [0, 0, 0, 0] : []), items.length, ...items.flatMap(([t, s]) => { const x = text(s); return [...n8(Math.round(t * 1e7)), x.length, ...x]; })]); };
    for (const v of [0, 1]) expect(neroChapters(list(v))).toEqual([{ time: 0, title: "Start" }, { time: 12.5, title: "Überfahrt" }]);
    for (let k = 0; k < 40; k++) expect(Array.isArray(neroChapters(list(1).subarray(0, k)))).toBe(true);
  });
});
