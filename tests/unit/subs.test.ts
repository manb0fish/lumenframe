import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { languageName, sameLanguage } from "../../src/subs/controller.ts";
import { byteReader, mp4SampleText, readEmbedded, readMatroskaPacket, type ByteReader } from "../../src/subs/containers.ts";
import { CueIndex, decodeText, markupCue, parseSrt, parseVtt, sniffFormat, type TextCue } from "../../src/subs/text.ts";
import { pickItem } from "../../src/canvas/sub-overlay.ts";

const text = (c: TextCue | null) => c?.lines.map(l => l.map(r => r.text).join("")).join("\n");
const media = (n: string) => path.join(import.meta.dirname, "..", "media", n);
function fileReader(f: string): ByteReader {
  const fd = fs.openSync(f, "r"), size = fs.fstatSync(fd).size;
  const read = async (p: number, n: number) => { const b = Buffer.alloc(Math.max(0, Math.min(n, size - p))); fs.readSync(fd, b, 0, b.length, p); return new Uint8Array(b); };
  return { read, readMany: rs => Promise.all(rs.map(([p, n]) => read(p, n))), size: async () => size };
}

describe("subtitle files as they are found", () => {
  const cues = (s: string, f = parseSrt) => f(s).map(c => [c.start, c.end, text(c)]);
  it("SRT: blank lines inside a cue, and right after its timing, do not end it", () => {
    expect(cues("1\n00:00:01,000 --> 00:00:02,000\n- One\n\n- Two\n\n2\n00:00:03,000 --> 00:00:04,000\n\nThree\n")).toEqual([[1, 2, "- One\n- Two"], [3, 4, "Three"]]);
    expect(cues("00:00:01,000 --> 00:00:02,000\n42\n\n00:00:03,000 --> 00:00:04,000\nx")).toEqual([[1, 2, "42"], [3, 4, "x"]]); // no numbers: 42 is text
    expect(cues("1\n00:00:01,000 --> 00:00:02,000\n1984\n\n2\n00:00:03,000 --> 00:00:04,000\nx")).toEqual([[1, 2, "1984"], [3, 4, "x"]]);
  });
  it("SRT: a timing line that cannot be read ends the cue before it, and nothing of it shows", () => {
    expect(cues("1\n00:00:01,000 --> 00:00:02,000\nThe end\n\n9999\n00:00:0,500 --> 00:00:2,00\nwww\n")).toEqual([[1, 2, "The end"]]);
    expect(cues("1\n00:00:01,000 --> 00:00:02,000\nA\n\n2\n00:00:03, 500 --> 00:00:04, 000\nB\n\n3\n00:00:05,000 --> 00:00:06,000\nC")).toEqual([[1, 2, "A"], [5, 6, "C"]]);
    expect(cues("1\n00:00:01,000 --> 00:00:02,000\nA\n\n2\n\n00:00:03,000 --> 00:00:04,000\nB\n\n3\n")).toEqual([[1, 2, "A"], [3, 4, "B"]]);
  });
  it("WebVTT: YouTube's automatic captions start with a line of one space", () => expect(cues("WEBVTT\n\n00:01.000 --> 00:02.000\n \nhello<00:01.500><c> there</c>\n\n", parseVtt)).toEqual([[1, 2, "hello there"]]));
  it("WebVTT: separators with a space or missing, loose timings, notes", () => {
    expect(cues("WEBVTT\n\nNOTE a\n00:00.000 --> 00:09.000\nno\n\n00:01.000 --> 00:02.000\nA\n \n 00:03,5-->00:04.000 align:start\nB\n00:05.000 --> 00:06.000\nC", parseVtt)).toEqual([[1, 2, "A"], [3.5, 4, "B"], [5, 6, "C"]]);
    expect(parseVtt("WEBVTT\n\n00:01.000 --> 00:02.000 line:1\nA\n\n00:01.000 --> 00:02.000 line:14\nB").map(c => c.an)).toEqual([8, 2]);
    expect(cues("WEBVTT\n\n00:01.000 --> 00:02.000\n<ruby>漢字<rt>kanji</rt></ruby>!", parseVtt)).toEqual([[1, 2, "漢字!"]]);
  });
  it("encodings: a few bad bytes in UTF-8, and old ones by the language in the name", () => {
    expect(decodeText(new Uint8Array([...new TextEncoder().encode("Café déjà vu, où ça été élevé là-bas"), 0x92]))).toContain("Café déjà vu");
    const ru = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
    expect([decodeText(ru, "ru"), decodeText(ru)]).toEqual(["Привет", "Ïðèâåò"]);
    expect(decodeText(new Uint8Array([0x82, 0xb1, 0x82, 0xf1]), "ja")).toBe("こん");
    const fr = new Uint8Array([..."C'est ".split("").map(c => c.charCodeAt(0)), 0xe9, 0x74, 0xe9]);
    expect(["jam", "ja", "be", "sr"].map(l => decodeText(fr, l))).toEqual(["C'est été", "C'est été", "C'est été", "C'est été"]); // a title's word, or Latin letters
    const cp1251 = (s: string) => [...s].map(c => c >= "А" ? c.charCodeAt(0) - 0x350 : c.charCodeAt(0));
    expect(decodeText(new Uint8Array(cp1251('<font color="#ffff00">Привет</font>')), "ru")).toBe('<font color="#ffff00">Привет</font>'); // tags are not the text
    const zh = [0xce, 0xd2, 0xc3, 0xc7, 0xc3, 0xf7, 0xcc, 0xec]; // GB18030, with an English line in each cue
    expect(decodeText(new Uint8Array([...zh, ...new TextEncoder().encode("\nWe are leaving tomorrow morning")]), "zh")).toBe("我们明天\nWe are leaving tomorrow morning");
    expect(decodeText(new Uint8Array([0x54, 0xf4, 0x69, 0x20, 0xf0, 0xe2, 0x75]), "vi")).toBe("Tôi đâu"); // Latin letters of its own
    expect(decodeText(new TextEncoder().encode("♪ Don\uFFFDt stop ♪"))).toBe("♪ Don\uFFFDt stop ♪"); // damaged before it was saved, UTF-8 all the same
  });
  it("override tags are read whole: \\bord is not bold, \\iclip not italic", () => expect(markupCue(0, 1, "{\\bord2\\iclip(1)\\clip(2)}x")!.lines).toEqual([[{ text: "x" }]]));
  it("150,000 cues", () => { const i = new CueIndex(); i.add(Array.from({ length: 150_000 }, (_, k) => ({ start: k, end: k + 1, lines: [[{ text: "x" }]], an: 2 }))); expect(i.at(140_000.5).length).toBe(1); });
});
describe("reading a track over the network", () => {
  const real = globalThis.fetch, bytes = (r: RequestInit | undefined) => /bytes=(\d+)-(\d+)/.exec((r!.headers as Record<string, string>).Range)!.slice(1).map(Number);
  const answer = (r: RequestInit | undefined) => { const [a, b] = bytes(r); return new Response(new Uint8Array(b - a + 1).fill(a & 255), { status: 206, headers: { "Content-Range": `bytes ${a}-${b}/100000` } }); };
  afterEach(() => { globalThis.fetch = real; });
  it("a dropped connection is tried again; a file that is gone is not", async () => {
    let n = 0;
    globalThis.fetch = (async (_: unknown, r?: RequestInit) => { if (n++ < 2) throw new TypeError("Failed to fetch"); return answer(r); }) as typeof fetch;
    expect((await byteReader({ url: "http://x/a" }).read(7, 3))).toEqual(new Uint8Array([7, 7, 7]));
    n = 0; // and one that breaks off inside the answer
    globalThis.fetch = (async (_: unknown, r?: RequestInit) => n++ ? answer(r) : new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([7])); c.error(new TypeError("network error")); } }), { status: 206 })) as typeof fetch;
    expect((await byteReader({ url: "http://x/a" }).read(7, 3))).toEqual(new Uint8Array([7, 7, 7]));
    globalThis.fetch = (async () => { n = -1; return new Response("", { status: 404 }); }) as typeof fetch;
    await expect(byteReader({ url: "http://x/a" }).read(7, 3)).rejects.toThrow("404");
  });
  it("a server that refuses the parameter for several ranges gets single requests", async () => {
    vi.stubGlobal("location", { href: "http://x/" });
    const asked: string[] = [];
    globalThis.fetch = (async (u: unknown, r?: RequestInit) => { asked.push(String(u)); return String(u).includes("lf-ranges") ? new Response("", { status: 403 }) : answer(r); }) as typeof fetch;
    const rd = byteReader({ url: "http://x/a?sig=1" });
    for (let k = 0; k < 2; k++) expect((await rd.readMany([[1, 2], [5, 1]])).map(b => [...b])).toEqual([[1, 1], [5]]);
    expect(asked.filter(u => u.includes("lf-ranges")).length).toBe(1);
    vi.unstubAllGlobals();
  });
});
describe("subtitle text", () => {
  it("decodes UTF-8, UTF-16 by byte-order mark, and falls back to Windows-1252", () => {
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0xc3, 0xa9]))).toBe("hé");
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x68, 0, 0xe9, 0]))).toBe("hé");
    expect(decodeText(new Uint8Array([0xfe, 0xff, 0, 0x68, 0, 0xe9]))).toBe("hé");
    expect(decodeText(new Uint8Array([0x68, 0xc3, 0xa9]))).toBe("hé");
    expect(decodeText(new Uint8Array([0x68, 0xe9, 0x93]))).toBe("hé“"); // not UTF-8: an old Windows file
  });
  it("tells formats apart by content", () => {
    expect(sniffFormat("﻿WEBVTT\n\n00:01.000 --> 00:02.000\nx")).toBe("vtt");
    expect(sniffFormat("[Script Info]\nScriptType: v4.00+")).toBe("ass");
    expect(sniffFormat("1\n00:00:01,000 --> 00:00:02,000\nx")).toBe("srt");
    expect(sniffFormat("just some text")).toBe(null);
  });
  it("parses SRT markup into runs, without HTML", () => {
    const c = markupCue(1, 2, '<i>Hi</i> <font color="#ff0000">red</font> &amp; <b>bold</b>\nsecond<script>x</script>')!;
    expect(c.lines.length).toBe(2);
    expect(c.lines[0]).toEqual([{ text: "Hi", i: true }, { text: " " }, { text: "red", color: "#ff0000" }, { text: " & " }, { text: "bold", b: true }]);
    expect(text(c)).toBe("Hi red & bold\nsecondx");
    expect(markupCue(0, 1, "{\\an8}Top")!.an).toBe(8);
    expect(markupCue(0, 1, "{\\a6}Top legacy")!.an).toBe(8);
    expect(text(markupCue(0, 1, "a\\Nb{\\i1}c{\\i0}"))).toBe("a\nbc");
    expect(markupCue(0, 1, "a{\\i1}c")!.lines[0][1]).toEqual({ text: "c", i: true });
    expect(text(markupCue(0, 1, "{music} keeps braces without tags"))).toBe("{music} keeps braces without tags");
    expect(markupCue(0, 1, "  \n ")).toBe(null);
    expect(markupCue(2, 2, "zero length")).toBe(null);
  });
  it("parses SRT files, also without blank lines or numbers", () => {
    const arrows = parseSrt("1\n00:00:01,000 --> 00:00:02,000\nLondon --> Paris\nlast line\n\n2\n00:00:03,000 --> 00:00:04,000\nNext").map(c => c.lines.map(l => l.map(r => r.text).join("")));
    expect(arrows).toEqual([["London --> Paris", "last line"], ["Next"]]); // an arrow of the text is no timing line
    const cues = parseSrt("1\r\n00:00:01,000 --> 00:00:02,500\r\nOne\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nTwo\r\nlines\r\n3\r\n00:00:05,000 --> 00:00:06,000\r\nThree\r\n00:00:07.5 --> 00:00:08\r\n\r\n00:00:09,000-->00:00:10,000\r\nFive");
    expect(cues.map(c => [c.start, c.end, text(c)])).toEqual([[1, 2.5, "One"], [3, 4, "Two\nlines"], [5, 6, "Three"], [9, 10, "Five"]]);
  });
  it("parses WebVTT with settings, tags and notes", () => {
    const cues = parseVtt("WEBVTT - title\n\nNOTE a comment\n\nid1\n00:01.000 --> 00:02.000 line:0 align:start\n<c.yellow>Top</c> <v Bob>left</v>\n\n01:00:03.000 --> 01:00:04.500\n<i>x</i><00:00:03.500>y &lt;z&gt;\n\nSTYLE\n::cue { color: red }");
    expect(cues.length).toBe(2);
    expect(cues[0].an).toBe(7);
    expect(cues[0].lines[0][0]).toEqual({ text: "Top", color: "yellow" });
    expect(text(cues[0])).toBe("Top left");
    expect([cues[1].start, cues[1].end, text(cues[1]), cues[1].an]).toEqual([3603, 3604.5, "xy <z>", 2]);
  });
  it("finds every cue on screen, overlapping ones too, with end times exclusive", () => {
    const ix = new CueIndex(), c = (s: number, e: number) => ({ start: s, end: e, lines: [[{ text: `${s}` }]], an: 2 });
    ix.add([c(5, 6), c(1, 10), c(2, 3)]);
    ix.add([c(2.5, 2.6)]);
    expect(ix.at(0.5)).toEqual([]);
    expect(ix.at(2.55).map(x => x.start)).toEqual([1, 2, 2.5]);
    expect(ix.at(3).map(x => x.start)).toEqual([1]);
    expect(ix.at(5.5).map(x => x.start)).toEqual([1, 5]);
    expect(ix.at(10)).toEqual([]);
  });
  it("names languages from Matroska codes", () => {
    expect(languageName("ger")).toBe("German");
    expect(languageName("eng")).toBe("English");
    expect(languageName("pt-BR")).toBe("Brazilian Portuguese");
    expect(languageName("und")).toBe("Unknown language");
    expect(sameLanguage("en", "eng") && sameLanguage("ger", "de") && sameLanguage("en-US", "eng")).toBe(true);
    expect(sameLanguage("en", "fr") || sameLanguage("", "en")).toBe(false);
  });
});

describe.skipIf(!fs.existsSync(media("subs.mkv")))("embedded subtitles (npm run media)", () => {
  it("reads Matroska subtitle tracks from the Cues alone", async () => {
    const r = fileReader(media("subs.mkv")), e = (await readEmbedded(r))!;
    expect(e.container).toBe("matroska");
    expect(e.tracks.map(t => [t.index, t.codec, t.kind, t.language, t.isDefault, t.packets.length])).toEqual([[3, "S_TEXT/UTF8", "text", "eng", true, 30], [4, "S_TEXT/ASS", "ass", "jpn", false, 30]]);
    expect(e.tracks[1].header).toMatch(/\[V4\+ Styles\][\s\S]*Style: Default/);
    const t = e.tracks[0], p = t.packets[3], got = await readMatroskaPacket(r, t.index, p);
    expect([p.time, p.dur, decodeText(got!.payload)]).toEqual([6.5, 1, "{\\an8}Embedded 3"]);
    const a = e.tracks[1], g = await readMatroskaPacket(r, a.index, a.packets[5]);
    expect(decodeText(g!.payload)).toMatch(/^\d+,0,Default,,0,0,0,,Styled 5\\Nsecond line$/);
    for (const q of t.packets) expect(await readMatroskaPacket(r, t.index, q)).not.toBe(null); // every cue leads to its block
  });
  it("reads MP4 text tracks (tx3g) from the sample tables", async () => {
    const r = fileReader(media("subs.mp4")), e = (await readEmbedded(r))!;
    expect(e.container).toBe("mp4");
    expect(e.tracks.map(t => [t.codec, t.kind, t.language, t.packets.length])).toEqual([["tx3g", "text", "eng", 30]]);
    const p = e.tracks[0].packets[1];
    expect([p.time, p.dur, mp4SampleText("tx3g", await r.read(p.pos, p.len!))]).toEqual([2.5, 1, "Embedded 1"]);
  });
  it("leaves other containers alone", async () => {
    expect(await readEmbedded(fileReader(media("subs.en.srt")))).toBe(null);
  });
});

describe("the ASS picture drawn with a frame (render worker)", () => {
  const fd = 1001 / 24000, still = { t0: 1, end: 3 }, a = { t0: 3, end: 3 + fd - 0.002 }, b = { t0: 3 + fd, end: 3 + 2 * fd - 0.002 };
  const items = [still, a, b];
  it("takes the picture rendered for the frame's time", () => {
    expect(pickItem(items, 2, fd)).toEqual({ it: still, exact: true });
    expect(pickItem(items, 3, fd)).toEqual({ it: a, exact: true });
    expect(pickItem(items, 3 + fd - 0.0008, fd)).toEqual({ it: b, exact: true }); // a frame time rounded to the ms
  });
  it("else the last one before, while under 2.5 frames past its end", () => {
    expect(pickItem(items, 3 + 3 * fd, fd)).toEqual({ it: b, exact: false });
    expect(pickItem(items, 3 + 5 * fd, fd)).toEqual({ it: null, exact: false });
  });
  it("none before the first, nor far after a seek", () => {
    expect(pickItem(items, 0.5, fd)).toEqual({ it: null, exact: false });
    expect(pickItem([], 2, fd)).toEqual({ it: null, exact: false });
  });
});
