import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scalerWeights } from "../../src/color/renderer.ts";
import { mapChannels, TimeStretch } from "../../src/core/audio.ts";
import { keyFrameLanding } from "../../src/core/landing.ts";
import { MedianFilter, mediaTimeAt, type ClockState } from "../../src/core/shared.ts";
import { avcFormat } from "../../src/io/avc-sps.ts";
import { DtsGenerator } from "../../src/io/dts.ts";
import { encodeFrame, streamInfo } from "../../src/io/flac.ts";
import { configurationOf, lengthPrefixed, startCodeUnits } from "../../src/io/packets.ts";
import { av1C, initSegment, mediaSegment, vpcC, type Sample } from "../../src/io/fmp4.ts";
import { hevcSideInfo, nalUnits, nonReferencePacket } from "../../src/io/nal.ts";

// FFmpeg of the test toolchain (WP_TOOLCHAIN, default ~/mpv-build) or WP_FFMPEG; the tests that need it are skipped without it.
const FF = process.env.WP_FFMPEG ?? path.join(process.env.WP_TOOLCHAIN ?? path.join(os.homedir(), "mpv-build"), "msys64", "ucrt64", "bin", "ffmpeg.exe");
const FP = FF.replace(/ffmpeg(\.exe)?$/, "ffprobe$1"), hasFF = fs.existsSync(FF);
const tmp = (n: string) => path.join(os.tmpdir(), `wp-${process.pid}-${n}`);

describe("mediaTimeAt", () => {
  const c: ClockState = { ctx: 10, media: 100, run: 95, rate: 1, zero: 1e6, running: true };
  it("follows the audible context time", () => {
    expect(mediaTimeAt(1e6 + 10_000, c)).toBeCloseTo(100, 9);
    expect(mediaTimeAt(1e6 + 9_960, c)).toBeCloseTo(99.96, 9); // device latency: the anchor is in the future
    expect(mediaTimeAt(1e6 + 10_016, c)).toBeCloseTo(100.016, 9); // next refresh
  });
  it("scales with the rate", () => expect(mediaTimeAt(1e6 + 10_100, { ...c, rate: 2 })).toBeCloseTo(100.2, 9));
  it("waits for the first audible sample of a run", () => expect(mediaTimeAt(1e6 + 1000, c)).toBe(95));
  it("stops at the anchor when paused, after the device has played out", () => {
    const p = { ...c, running: false };
    expect(mediaTimeAt(1e6 + 9_980, p)).toBeCloseTo(99.98, 9);
    expect(mediaTimeAt(1e6 + 60_000, p)).toBe(100);
  });
  it("does not run away if the worklet stops publishing", () => expect(mediaTimeAt(1e6 + 99_000, c)).toBe(100.5));
  it("never goes backwards as time passes", () => {
    let last = -1;
    for (let t = 0; t < 20_000; t += 7) { const v = mediaTimeAt(1e6 + t, c); expect(v).toBeGreaterThanOrEqual(last); last = v; }
  });
});

describe("MedianFilter", () => {
  it("rejects single outliers and follows a lasting jump", () => {
    const f = new MedianFilter();
    for (const x of [5, 6, 5, 5, 6]) f.push(x);
    expect(f.push(900)).toBeLessThan(10);
    f.push(5);
    for (let k = 0; k < 3; k++) f.push(400);
    expect(f.value).toBe(400);
  });
});

describe("DtsGenerator", () => {
  it("produces increasing decode times for reordered frames", () => {
    const g = new DtsGenerator<number>(), pts: number[] = [];
    for (let gop = 0; gop < 4; gop++) for (const o of [0, 8, 4, 2, 1, 3, 6, 5, 7]) pts.push(gop * 9 + o);
    const out = [...pts.flatMap((p, k) => g.push(p, k)), ...g.flush()];
    expect(out.map(o => o.pts)).toEqual(pts);
    for (let k = 1; k < out.length; k++) expect(out[k].dts).toBeGreaterThan(out[k - 1].dts);
    expect(Math.max(...out.map(o => o.dts - o.pts))).toBe(3); // the shift a muxer has to apply
  });
  it("handles streams shorter than the lookahead", () => {
    const g = new DtsGenerator<string>();
    expect([...g.push(1, "a"), ...g.push(0, "b"), ...g.flush()].map(o => [o.dts, o.item])).toEqual([[0, "a"], [1, "b"]]);
  });
});

describe.runIf(hasFF)("FLAC and MP4 writers against FFmpeg", () => {
  const SR = 48000, N = SR * 2, L = new Float32Array(N), R = new Float32Array(N);
  for (let k = 0; k < N; k++) { L[k] = Math.sin(k * 0.05) * 0.9; R[k] = ((k * 7919) % 1000) / 1000 - 0.5; }
  const pcm = [L, R];
  it("FLAC in MP4 decodes to the same 24-bit samples, at the right time", () => {
    const samples: Sample[] = [], start = 7.5;
    for (let k = 0; k < N; k += 4096) { const n = Math.min(4096, N - k); samples.push({ data: encodeFrame(pcm, k, n, k), dts: start + k / SR, pts: start + k / SR, duration: n / SR, key: true }); }
    const f = tmp("a.mp4"), o = tmp("a.raw");
    fs.writeFileSync(f, Buffer.concat([initSegment({ kind: "audio", codec: "flac", channels: 2, sampleRate: SR, description: streamInfo(SR, 2) }), mediaSegment(1, samples.slice(0, 10)), mediaSegment(2, samples.slice(10))]));
    execFileSync(FF, ["-y", "-v", "error", "-xerror", "-i", f, "-f", "s32le", o]);
    const b = fs.readFileSync(o), d = new Int32Array(b.buffer, b.byteOffset, b.length / 4);
    expect(d.length).toBe(N * 2);
    let bad = 0;
    for (let k = 0; k < N; k++) for (let c = 0; c < 2; c++) if (d[2 * k + c] >> 8 !== Math.max(-8388608, Math.min(8388607, Math.round(pcm[c][k] * 8388608)))) bad++;
    expect(bad).toBe(0);
    const p = JSON.parse(execFileSync(FP, ["-v", "error", "-show_entries", "packet=pts_time", "-of", "json", f]).toString());
    expect(Number(p.packets[0].pts_time)).toBeCloseTo(start, 5);
    fs.rmSync(f); fs.rmSync(o);
  });
  it("sample numbers beyond one byte are encoded correctly", () => {
    const parts = [0, 200, 70_000, 5_000_000, 900_000_000].map(s => encodeFrame(pcm, 0, 4096, s));
    const head = Buffer.concat([Buffer.from("fLaC"), Buffer.from(streamInfo(SR, 2))]), f = tmp("b.flac");
    for (const p of parts) {
      fs.writeFileSync(f, Buffer.concat([head, p]));
      expect(execFileSync(FF, ["-y", "-v", "error", "-xerror", "-i", f, "-f", "s32le", "-"], { maxBuffer: 1 << 24 }).length).toBe(4096 * 8);
    }
    fs.rmSync(f);
  });
  it("video fragments keep presentation and decode times", () => {
    const clip = path.join(import.meta.dirname, "..", "media", "short.mkv");
    if (!fs.existsSync(clip)) return;
    const raw = tmp("v.mp4");
    execFileSync(FF, ["-y", "-v", "error", "-i", clip, "-an", "-c", "copy", raw]);
    const pk = JSON.parse(execFileSync(FP, ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time,pos,size,flags", "-of", "json", raw], { maxBuffer: 1 << 26 }).toString()).packets;
    const file = fs.readFileSync(raw), at = file.indexOf("hvcC"), hvcC = file.subarray(at + 4, at - 4 + file.readUInt32BE(at - 4));
    const g = new DtsGenerator<any>(), seq = [...pk.flatMap((p: any) => g.push(Number(p.pts_time), p)), ...g.flush()];
    const samples: Sample[] = seq.map(s => ({ data: file.subarray(+s.item.pos, +s.item.pos + +s.item.size), dts: s.dts - 0.5 + 10, pts: s.pts + 10, duration: 1 / 24, key: s.item.flags.includes("K") }));
    const f = tmp("w.mp4");
    fs.writeFileSync(f, Buffer.concat([initSegment({ kind: "video", codec: "hevc", codecString: "hvc1.2.4.L93.B0", width: 1280, height: 720, description: hvcC }), mediaSegment(1, samples.slice(0, 100)), mediaSegment(2, samples.slice(100))]));
    const q = JSON.parse(execFileSync(FP, ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time,dts_time", "-of", "json", f], { maxBuffer: 1 << 26 }).toString()).packets;
    expect(q.length).toBe(pk.length);
    q.forEach((x: any, k: number) => expect(Number(x.pts_time)).toBeCloseTo(Number(pk[k].pts_time) + 10, 3));
    execFileSync(FF, ["-v", "error", "-xerror", "-i", f, "-f", "null", "-"]);
    fs.rmSync(raw); fs.rmSync(f);
  });
});

describe("pixel aspect and rotation in the init segment", () => {
  const head = (t: object) => {
    const b = Buffer.from(initSegment({ kind: "video", codec: "vp9", codecString: "vp09.00.41.08", width: 1440, height: 1080, ...t })), k = b.indexOf("tkhd") + 4 + 4 + 36, p = b.indexOf("pasp");
    return { m: [0, 1, 3, 4, 6, 7].map(i => b.readInt32BE(k + 4 * i) / 65536), size: [b.readUInt32BE(k + 36) / 65536, b.readUInt32BE(k + 40) / 65536], pasp: p < 0 ? null : [b.readUInt32BE(p + 4), b.readUInt32BE(p + 8)] };
  };
  it("square pixels", () => expect(head({ displayWidth: 1440, displayHeight: 1080, rotation: 0 })).toEqual({ m: [1, 0, 0, 1, 0, 0], size: [1440, 1080], pasp: null }));
  it("4:3 stored, 16:9 shown", () => expect(head({ displayWidth: 1920, displayHeight: 1080, rotation: 0 })).toEqual({ m: [1, 0, 0, 1, 0, 0], size: [1920, 1080], pasp: [4, 3] }));
  it("turned: the size before rotation, clockwise", () => {
    expect(head({ displayWidth: 1080, displayHeight: 1440, rotation: 90 })).toEqual({ m: [0, 1, -1, 0, 1080, 0], size: [1440, 1080], pasp: null });
    expect(head({ displayWidth: 1440, displayHeight: 1080, rotation: 180 }).m).toEqual([-1, 0, 0, -1, 1440, 1080]);
    expect(head({ displayWidth: 1080, displayHeight: 1440, rotation: 270 }).m).toEqual([0, -1, 1, 0, 0, 1440]);
  });
});
describe("codec configuration boxes", () => {
  it("vpcC", () => expect(vpcC("vp09.02.51.10.01.09.16.09.00")).toEqual([2, 51, 0xa2, 9, 16, 9, 0, 0]));
  it("av1C", () => expect(av1C("av01.0.12M.10")).toEqual([0x81, 12, 0x4c, 0]));
});

describe("HEVC parsing", () => {
  const nal = (type: number, body: number[]) => { const n = [type << 1, 1, ...body]; return [0, 0, n.length >> 8, n.length & 255, ...n]; };
  it("finds mastering display, light level and Dolby Vision", () => {
    const u16 = (x: number) => [x >> 8, x & 255], u32 = (x: number) => [(x >>> 24) & 255, (x >> 16) & 255, (x >> 8) & 255, x & 255];
    const md = [...[13250, 34500, 7500, 3000, 34000, 16000, 15635, 16450].flatMap(u16), ...u32(10000000), ...u32(50)];
    const esc = (b: number[]) => { const o: number[] = []; let z = 0; for (const x of b) { if (z >= 2 && x <= 3) { o.push(3); z = 0; } o.push(x); z = x === 0 ? z + 1 : 0; } return o; };
    const pkt = Uint8Array.from([...nal(39, esc([137, 24, ...md])), ...nal(39, esc([144, 4, ...u16(1000), ...u16(400)])), ...nal(62, [1, 2, 3])]);
    const i = hevcSideInfo([pkt]);
    expect(i.mastering!.max).toBe(1000);
    expect(i.mastering!.min).toBe(0.005);
    expect(i.mastering!.prim.map(v => +v.toFixed(3))).toEqual([0.68, 0.32, 0.265, 0.69, 0.15, 0.06, 0.313, 0.329]);
    expect(i.cll).toEqual([1000, 400]);
    expect(i.dolbyVision).toBe(true);
  });
  it("survives damaged packets", () => {
    expect([...nalUnits(Uint8Array.from([0, 0, 0, 200, 1, 2]))]).toEqual([]);
    for (let s = 0; s < 200; s++) hevcSideInfo([Uint8Array.from({ length: 60 }, (_, k) => (k * 31 * (s + 3)) & 255)]);
    // SEI cut off inside its payload type or size (0xff runs to the end)
    for (const body of [[0xff, 0xff], [137, 0xff], [137, 0xff, 0xff]]) expect(hevcSideInfo([Uint8Array.from(nal(39, body))])).toEqual({ dolbyVision: false, hdr10plus: false });
  });
  it("finds packets of pictures nothing refers to (left out on the way to a seek target)", () => {
    const h = (type: number, tid = 0) => { const b = [0, 0, 0, 3, type << 1, tid + 1, 0xaf]; return b; }; // length 3: header and one byte
    const pkt = (...n: number[][]) => Uint8Array.from(n.flat());
    expect(nonReferencePacket(pkt(h(0)), 4, "hevc")).toBe(true); // TRAIL_N
    expect(nonReferencePacket(pkt(h(35), h(39), h(8)), 4, "hevc")).toBe(true); // AUD, SEI, RASL_N
    expect(nonReferencePacket(pkt(h(1)), 4, "hevc")).toBe(false); // TRAIL_R
    expect(nonReferencePacket(pkt(h(19)), 4, "hevc")).toBe(false); // IDR
    expect(nonReferencePacket(pkt(h(0), h(1)), 4, "hevc")).toBe(false);
    expect(nonReferencePacket(pkt(h(39)), 4, "hevc")).toBe(false); // no slice
    expect(nonReferencePacket(pkt(h(0, 0)), 4, "hevc", 1)).toBe(false); // a lower temporal layer's may be referred to
    expect(nonReferencePacket(pkt(h(0, 1)), 4, "hevc", 1)).toBe(true);
    expect(nonReferencePacket(pkt(h(0)), 4, "hevc", -1)).toBe(false); // layers unknown
    const a = (b0: number) => [0, 0, 0, 2, b0, 0x88];
    expect(nonReferencePacket(pkt(a(0x09), a(0x01)), 4, "avc")).toBe(true); // AUD, non-reference slice
    expect(nonReferencePacket(pkt(a(0x21)), 4, "avc")).toBe(false); // nal_ref_idc 1
    expect(nonReferencePacket(pkt(a(0x65)), 4, "avc")).toBe(false); // IDR
    expect(nonReferencePacket(pkt(a(0x68), a(0x01)), 4, "avc")).toBe(false); // a picture parameter set later pictures may use
  });
});

describe("mapChannels", () => {
  const ch = (v: number) => new Float32Array(4).fill(v);
  it("downmixes 5.1 with ITU weights and drops LFE", () => {
    const [l, r] = mapChannels([ch(0.1), ch(0.2), ch(0.3), ch(9), ch(0.4), ch(0.5)], 2);
    expect(l[0]).toBeCloseTo(0.1 + Math.SQRT1_2 * 0.7, 6);
    expect(r[0]).toBeCloseTo(0.2 + Math.SQRT1_2 * 0.8, 6);
  });
  it("puts the surrounds of 6.1 and 7.1 on their own side", () => {
    // which outputs one channel alone reaches: 6.1 L R C LFE BC SL SR, 7.1 L R C LFE BL BR SL SR
    const alone = (n: number, c: number, out: number) => mapChannels(Array.from({ length: n }, (_, k) => ch(k === c ? 1 : 0)), out).map(x => +x[0].toFixed(2));
    expect([4, 5, 6].map(c => alone(7, c, 2))).toEqual([[0.5, 0.5], [0.71, 0], [0, 0.71]]);
    expect([4, 5, 6, 7].map(c => alone(8, c, 2))).toEqual([[0.71, 0], [0, 0.71], [0.71, 0], [0, 0.71]]);
    expect([4, 5, 6].map(c => alone(7, c, 6).slice(4))).toEqual([[0.71, 0.71], [1, 0], [0, 1]]);
    expect([4, 5, 6, 7].map(c => alone(8, c, 6).slice(4))).toEqual([[1, 0], [0, 1], [0.71, 0], [0, 0.71]]);
    expect([4, 5, 6].map(c => alone(7, c, 8).slice(4))).toEqual([[0.71, 0.71, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]);
    expect(alone(6, 5, 8)).toEqual([0, 0, 0, 0, 0, 1, 0, 0]);
  });
  it("passes equal layouts through and duplicates mono", () => {
    const x = [ch(1), ch(2)];
    expect(mapChannels(x, 2)).toBe(x);
    expect(mapChannels([ch(3)], 2)[1][0]).toBe(3);
  });
});

describe("TimeStretch", () => {
  for (const rate of [0.5, 0.75, 1.25, 1.5, 2]) it(`${rate}x keeps pitch, length and continuity`, () => {
    const SR = 48000, n = SR * 4, x = new Float32Array(n), f0 = 440;
    for (let k = 0; k < n; k++) x[k] = 0.5 * Math.sin(2 * Math.PI * f0 * k / SR);
    const ts = new TimeStretch(1, SR, rate), out: number[] = [];
    for (let k = 0; k < n; k += 1536) out.push(...ts.push([x.subarray(k, k + 1536)])[0]);
    expect(Math.abs(out.length - n / rate) / (n / rate)).toBeLessThan(0.03);
    let cross = 0, jump = 0, peak = 0;
    const a = out.slice(4800, out.length - 4800);
    for (let k = 1; k < a.length; k++) { if (a[k - 1] < 0 && a[k] >= 0) cross++; jump = Math.max(jump, Math.abs(a[k] - a[k - 1])); peak = Math.max(peak, Math.abs(a[k])); }
    expect(Math.abs(cross / (a.length / SR) - f0)).toBeLessThan(4);
    expect(jump).toBeLessThan(0.5 * 2 * Math.PI * f0 / SR * 1.3); // no clicks
    expect(peak).toBeLessThan(0.56);
    expect(peak).toBeGreaterThan(0.45);
  });
  it("advances the media by rate x output, without drift", () => {
    const SR = 48000, n = SR * 30, x = new Float32Array(n);
    for (let k = 0; k < n; k++) x[k] = k % SR < 400 ? Math.sin(k * 0.13) * 0.8 : 0.0005 * Math.sin(k * 0.01); // a beep every second
    const ts = new TimeStretch(1, SR, 1.5), out: number[] = [];
    for (let k = 0; k < n; k += 2048) out.push(...ts.push([x.subarray(k, k + 2048)])[0]);
    const onsets: number[] = [];
    for (let k = 0; k < out.length; k++) if (Math.abs(out[k]) > 0.3 && (!onsets.length || k - onsets.at(-1)! > SR / 4)) onsets.push(k);
    const err = onsets.slice(2).map((o, j) => (o * 1.5) / SR - (j + 2));
    expect(Math.max(...err.map(Math.abs))).toBeLessThan(0.04);
  });
});

describe("scalerWeights", () => {
  it("one axis reduced, the other enlarged: Hermite on both, nothing negative", () => {
    expect(Math.min(...scalerWeights(1440, 1600, true).data.filter((_, i) => i % 3))).toBeGreaterThanOrEqual(0);
    expect(scalerWeights(1440, 1600, true).taps).toBe(2);
    expect(scalerWeights(1440, 1600).taps).toBe(6);
  });
  for (const [a, b] of [[3840, 1280], [1920, 3840], [2160, 721], [100, 100]]) it(`${a} to ${b}: rows sum to one and are centered`, () => {
    const { taps, data } = scalerWeights(a, b);
    for (const o of [0, 1, b >> 1, b - 1]) {
      const row = data.subarray(o * (taps + 1), (o + 1) * (taps + 1)), c = (o + 0.5) * a / b - 0.5;
      let s = 0, m = 0;
      for (let k = 0; k < taps; k++) { s += row[1 + k]; m += row[1 + k] * (row[0] + k); }
      expect(s).toBeCloseTo(1, 5);
      expect(Math.abs(m - c)).toBeLessThan(0.35);
    }
  });
});

describe("keyFrameLanding", () => {
  // Used only when the target is more than 3 s after the key frame before it.
  const keys = [112.112, 120.12];
  it("takes the nearest key frame", () => expect(keyFrameLanding(119, 60, keys)).toBe(120.12));
  it("never moves forward on a backward seek", () => expect(keyFrameLanding(117, 120.2, keys)).toBe(112.112));
  it("never moves back on a forward seek", () => expect(keyFrameLanding(116, 114.5, [112.112])).toBeNull());
  it("a target next to the current position may stay there", () => expect(keyFrameLanding(120, 120.12, keys)).toBe(120.12));
});

describe("MPEG-TS video as the rest of the player wants it", () => {
  const units = [[0x40, 1, 9, 9], [0x42, 1, ...[1, 2, 32, 0, 0, 3, 0, 0x90, 0, 0, 3, 0, 0, 3, 0, 0x5d, 0xa0, 2, 0x80, 0x80, 0x2d, 0x13, 0x70]], [0x44, 1, 7], [0x26, 1, 0, 0, 3, 1, 5]];
  const ts = new Uint8Array([0, 0, 0, 1, ...units[0], 0, 0, 1, ...units[1], 0, 0, 0, 1, ...units[2], 0, 0, 1, ...units[3], 0, 0]);
  it("start codes become lengths; emulation prevention stays, zeros between units go", () => {
    expect([...startCodeUnits(ts)].map(u => [...u])).toEqual(units);
    expect([...lengthPrefixed(ts)]).toEqual(units.flatMap(u => [0, 0, 0, u.length, ...u]));
    expect([...startCodeUnits(new Uint8Array([5, 5]))]).toEqual([]);
  });
  it("hvcC from the parameter sets: profile as in the SPS, 10 bits, all three arrays", () => {
    const c = configurationOf("hevc", ts)!;
    expect([c[0], ...c.subarray(1, 13)]).toEqual([1, 2, 32, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 0x5d]);
    expect([c[16] & 3, c[17] & 7, c[18] & 7, c[21] & 3, c[22]]).toEqual([1, 2, 2, 3, 3]);
    expect(configurationOf("hevc", ts.subarray(0, 8))).toBeNull();
  });
  it("bit depth and chroma of H.264 from the SPS (avcC of x264 clips)", () => {
    const of = (h: string) => avcFormat(Uint8Array.from(h.match(/../g)!, x => parseInt(x, 16)));
    expect(of("016e0032ffe1001d676e0032a6cd980780227e5c05a808080a000007d2000177001e30633401000668e978233c8ffdfafa00")).toEqual({ depth: 10, chroma: 1 }); // High 10
    expect(of("017a001effe10020677a001eb6cd940d83de6fff050005016a020202800001f480005dc0078b16cb01000668ebe08cb22cfefafa00")).toEqual({ depth: 10, chroma: 2 }); // High 4:2:2
    expect(of("01f4001effe1002167f4001e90d9b281b07bc5fff82800280b5010101400000fa40002ee003c58b65801000768ebe08c448440fffafa00")).toEqual({ depth: 10, chroma: 3 }); // High 4:4:4
    expect(of("0164001effe100206764001eacd940d83de6fff050005016a020202800001f480005dc0078b16cb001000668ebe1b2c8b0fdf8f800")).toEqual({ depth: 8, chroma: 1 }); // High
    expect(of("0142001effe1000467420000")).toEqual(null); // cut short
    expect(of("0142001effe100056742001ef4")).toEqual({ depth: 8, chroma: 1 }); // Baseline: says nothing, it has one format
    expect(of("016e0032ff")).toEqual(null);
  });
  it("avcC from SPS and PPS", () => expect([...configurationOf("avc", new Uint8Array([0, 0, 1, 0x67, 0x64, 0, 0x28, 0xac, 0, 0, 1, 0x68, 0xee, 0, 0, 1, 0x65, 1]))!]).toEqual([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 5, 0x67, 0x64, 0, 0x28, 0xac, 1, 0, 2, 0x68, 0xee]));
});
