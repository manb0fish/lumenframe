// Leaving out HEVC pictures on the way to a seek target (src/io/hevc-plan.ts): random coding structures, checked against a model
// of the decoder's picture buffer.
import { describe, expect, it } from "vitest";
import { BitWriter, escapeRbsp } from "../../src/io/bits.ts";
import { HevcPlan, type Planned } from "../../src/io/hevc-plan.ts";

class W extends BitWriter {
  ue(v: number) { const n = Math.floor(Math.log2(v + 1)); this.bits(0, n); this.bits(v + 1, n + 1); }
  se(v: number) { this.ue(v > 0 ? 2 * v - 1 : -2 * v); }
}
const nal = (type: number, w: W, tid = 0) => { w.trailing(); return Uint8Array.from([type << 1, tid + 1, ...escapeRbsp(w.bytes())]); };
const packet = (...nals: Uint8Array[]) => Uint8Array.from(nals.flatMap(n => [0, 0, n.length >> 8, n.length & 255, ...n]));
const POC_BITS = 8;
function sps() {
  const w = new W();
  w.bits(0, 4); w.bits(0, 3); w.bit(1);
  w.bits(1, 8); w.bits(0, 32); w.bits(0, 32); w.bits(0, 16); w.bits(93, 8); // profile, tier, level
  w.ue(0); w.ue(1); w.ue(1920); w.ue(1080); w.bit(0); w.ue(2); w.ue(2); w.ue(POC_BITS - 4);
  w.bit(1); w.ue(8); w.ue(2); w.ue(0);
  w.ue(0); w.ue(3); w.ue(0); w.ue(3); w.ue(1); w.ue(1);
  w.bit(0); w.bit(0); w.bit(1); w.bit(0); // scaling lists, amp, sao, pcm
  w.ue(2); // two sets: { -1 used }, then one predicted from it: { -2 used, -1 not used }
  w.ue(1); w.ue(0); w.ue(0); w.bit(1);
  w.bit(1); w.bit(1); w.ue(0); w.bit(1); w.bit(0); w.bit(1);
  w.bit(0); w.bit(1); w.bit(1); w.bit(0); // long term, temporal mvp, smoothing, VUI
  w.bit(0);
  return nal(33, w);
}
function pps(reorder = true, qp = 0) {
  const w = new W();
  w.ue(0); w.ue(0); w.bit(1); w.bit(1); w.bits(1, 3); w.bits(0, 2); w.ue(1); w.ue(0); w.se(qp); w.bits(0, 2); w.bit(1); w.ue(1);
  w.se(-1); w.se(2); w.bits(0, 4); w.bit(1); w.bit(0); w.ue(1); w.ue(0); w.bit(0); w.ue(3); w.bit(1); // a tile column
  w.bit(1); w.bit(1); w.bit(0); w.bit(0); w.se(1); w.se(-1); w.bit(0); w.bit(reorder ? 1 : 0); w.ue(0); w.bit(0); w.bit(0);
  return nal(34, w);
}
function hvcc(...sets: Uint8Array[]) {
  const d = [...new Uint8Array(23)];
  d[21] = (1 << 3) | 3; d[22] = sets.length;
  for (const s of sets) d.push((s[0] >> 1) & 63, 0, 1, s.length >> 8, s.length & 255, ...s);
  return Uint8Array.from(d);
}
interface Pic { poc: number; type: number; set: { poc: number; used: boolean }[]; lists: [number[], number[]]; ref: boolean; data: Uint8Array; meta?: string }
/** slices: how many; the second one uses the whole lists the other way round, a third one is a dependent one. */
function slice(p: Pick<Pic, "poc" | "type" | "set" | "lists">, second = false, dependent = false) {
  const w = new W();
  w.bit(second || dependent ? 0 : 1);
  if (p.type >= 16) w.bit(0);
  w.ue(0);
  if (second || dependent) { w.bit(dependent ? 1 : 0); w.bits(dependent ? 200 : 100, 9); } // 510 blocks of 64
  if (!dependent) {
    const irap = p.type >= 16, before = p.set.filter(s => s.poc < p.poc).sort((a, b) => b.poc - a.poc), after = p.set.filter(s => s.poc > p.poc).sort((a, b) => a.poc - b.poc);
    w.bit(0); w.ue(irap ? 2 : p.lists[1].length ? 0 : 1); w.bit(1); // reserved bit, type, output flag
    if (p.type !== 19) {
      w.bits(((p.poc % 256) + 256) % 256, POC_BITS); w.bit(0); w.bit(0); // the set is in the slice
      w.ue(before.length); w.ue(after.length);
      for (const [list, s] of [[before, -1], [after, 1]] as const) { let v = p.poc; for (const e of list) { w.ue(s * (e.poc - v) - 1); w.bit(e.used ? 1 : 0); v = e.poc; } }
      w.bit(1);
    }
    w.bit(1); w.bit(1); // sao
    if (!irap) {
      const b = before.filter(s => s.used).map(s => s.poc), a = after.filter(s => s.used).map(s => s.poc), n = a.length + b.length, bits = Math.ceil(Math.log2(n));
      w.bit(1); w.ue(p.lists[0].length - 1); if (p.lists[1].length) w.ue(p.lists[1].length - 1);
      if (n > 1) p.lists.forEach((l, k) => { if (!l.length) return; const all = k ? [...a, ...b] : [...b, ...a], plain = l.every((x, i) => x === all[i % n]); w.bit(plain ? 0 : 1); if (!plain) for (const x of l) w.bits(all.indexOf(x), bits); });
    }
  }
  w.bits(0xabcdef, 24);
  return nal(p.type, w);
}
const rng = (s: number) => () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32;

/** A random stream: groups of an anchor and the pictures before it, sets that only ever lose pictures, lists that use part of them. */
function stream(seed: number, n: number): Pic[] {
  const r = rng(seed), pick = (k: number) => Math.floor(r() * k), out: Pic[] = [];
  let base = 0, dpb: number[] = [];
  const add = (poc: number, type: number, ref: boolean) => {
    if (type === 19) dpb = [];
    if (type === 21) dpb = r() < 0.5 ? dpb.filter(p => p > poc - 20) : dpb;
    let set = dpb.filter(() => r() < 0.8 || dpb.length === 1).slice(-8).map(p => ({ poc: p, used: r() < 0.7 }));
    if (type < 16) { if (!set.length) set = [{ poc: dpb.at(-1)!, used: true }]; if (!set.some(s => s.used)) set[pick(set.length)].used = true; } else set = set.map(s => ({ ...s, used: false }));
    const used = set.filter(s => s.used).map(s => s.poc), list = () => Array.from({ length: 1 + pick(Math.min(3, used.length)) }, () => used[pick(used.length)]);
    const p: Omit<Pic, "data"> = { poc, type, set, lists: type >= 16 ? [[], []] : [list(), r() < 0.6 ? list() : []], ref };
    const nals = [slice(p)];
    if (r() < 0.2 && type < 16) { const q = { ...p, lists: [list(), p.lists[1].length ? list() : []] as [number[], number[]] }; nals.push(slice(q, true), slice(q, false, true)); p.lists = [[...p.lists[0], ...q.lists[0]], [...p.lists[1], ...q.lists[1]]]; }
    out.push({ ...p, data: packet(...nals) });
    dpb = [...set.map(s => s.poc), ...(ref ? [poc] : [])];
  };
  add(0, 19, true);
  while (out.length < n) {
    if (r() < 0.05) { base = 0; add(0, 19, true); continue; }
    const size = [1, 2, 3, 4, 8, 8][pick(6)], anchor = base + size, cra = r() < 0.06;
    add(anchor, cra ? 21 : 1, true);
    const mid = (a: number, b: number) => { if (b - a < 2) return; const m = (a + b) >> 1, ref = b - a > 2 && r() < 0.8; add(m, cra ? (ref ? 9 : 8) : ref ? 1 : 0, ref); mid(a, m); mid(m, b); };
    mid(base, anchor);
    base = anchor;
  }
  return out;
}

describe("HevcPlan", () => {
  it("sends a target's pictures and all they refer to, in order, on random structures", () => {
    let sent = 0, all = 0, partial = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const s = stream(seed, 60), plan = new HevcPlan<Pic>(hvcc(sps(), pps())), from = 20 + (seed % 30), out: (Planned<Pic> & { at: number })[] = [];
      s.forEach((x, k) => { for (const q of plan.take(x, k < from ? "way" : "all")) out.push({ ...q, at: k }); });
      for (const q of plan.finish()) out.push({ ...q, at: s.length });
      const got = out.map(q => q.p as Pic);
      expect(got.map(p => s.indexOf(p))).toEqual(got.map(p => s.indexOf(p)).sort((a, b) => a - b)); // decoding order, each once
      for (let k = from; k < s.length; k++) expect(out.find(q => q.p === s[k])?.at).toBe(k); // the target's pictures at once
      let dpb = new Map<number, Pic>(), last = new Map<number, Pic>(); // what the decoder holds; what it would hold with every picture
      const truth = new Map<Pic, Map<number, Pic>>();
      for (const p of s) { last = p.type === 19 ? new Map() : new Map([...last].filter(([poc]) => p.set.some(x => x.poc === poc))); truth.set(p, new Map(last)); last.set(p.poc, p); }
      for (const q of out) {
        const p = q.p as Pic;
        dpb = p.type === 19 ? new Map() : new Map([...dpb].filter(([poc]) => p.set.some(x => x.poc === poc)));
        for (const x of p.lists.flat()) expect(dpb.get(x)).toBe(truth.get(p)!.get(x)); // the very picture the encoder meant
        if (p.set.some(x => !dpb.has(x.poc))) { expect(q.partial).toBe(true); partial++; } else if (q.partial) expect(p.set.length).toBeGreaterThan(0);
        dpb.set(p.poc, p);
      }
      sent += out.filter(q => s.indexOf(q.p as Pic) < from).length; all += from;
    }
    expect(partial).toBeGreaterThan(100);
    expect(sent / all).toBeLessThan(0.75);
  });
  it("plays on without pictures nothing refers to when asked, and everything otherwise", () => {
    const s = stream(7, 80), plan = new HevcPlan<Pic>(hvcc(sps(), pps()));
    expect(s.flatMap(p => plan.take(p, "all")).map(q => q.p)).toEqual(s);
    plan.reset();
    expect(s.flatMap(p => plan.take(p, "shown")).map(q => q.p)).toEqual(s.filter(p => p.type & 1 || p.type > 14));
  });

  const key = { poc: 0, type: 19, set: [], lists: [[], []] } as Pick<Pic, "poc" | "type" | "set" | "lists">;
  const pic = (poc: number, type: number, set: number[], l0: number[], l1: number[] = []) => ({ poc, type, set: set.map(p => ({ poc: p, used: true })), lists: [l0, l1] as [number[], number[]] });
  const sei = (type: number, ...body: number[]) => Uint8Array.from([39 << 1, 1, type, body.length, ...body, 0x80]);
  const h10 = (v: number) => sei(4, 0xb5, 0, 0x3c, 0, 1, 4, 1, v);
  const wrap = (d: Uint8Array) => ({ data: d });
  /** The NAL units of what was sent, by packet, as "type:last byte but one". */
  const units = (out: Planned<{ data: Uint8Array }>[]) => out.map(q => { const d = q.p instanceof Uint8Array ? q.p : q.p.data, l: string[] = []; for (let p = 0; p < d.length;) { const n = d[p + 2] * 256 + d[p + 3]; l.push(`${(d[p + 4] >> 1) & 63}:${d[p + 4 + n - 2]}`); p += 4 + n; } return l.filter(x => !x.startsWith("35")).map(x => +x.split(":")[0] < 32 ? "pic" : x).join(" "); });

  it("passes on metadata of pictures left out where a later one lacks its own", () => {
    const run = (last: Uint8Array[]) => {
      const plan = new HevcPlan<{ data: Uint8Array }>(hvcc(sps(), pps())), light = sei(144, 1, 2, 3, 4);
      const list = [packet(light, h10(1), slice(key)), packet(h10(2), slice(pic(4, 1, [0], [0]))), packet(light, h10(3), slice(pic(2, 0, [0, 4], [0], [4])))];
      const out = list.flatMap(d => plan.take(wrap(d), "way"));
      expect(out.length).toBe(2);
      return units(plan.take(wrap(packet(...last, slice(pic(8, 1, [4], [4])))), "all"));
    };
    expect(run([h10(5)])).toEqual(["39:5 pic"]); // its own counts; the light level is the one the decoder has
    expect(run([])).toEqual(["39:3", "pic"]); // else the last one, in a packet before it
    expect(run([sei(144, 9, 9, 9, 9)])).toEqual(["39:3", "39:9 pic"]);
  });
  it("passes on changed parameter sets and sends all it cannot read", () => {
    const plan = new HevcPlan<{ data: Uint8Array }>(hvcc(sps(), pps())), other = pps(true, 3);
    plan.take(wrap(packet(slice(key))), "way");
    plan.take(wrap(packet(slice(pic(4, 1, [0], [0])))), "way");
    expect(plan.take(wrap(packet(other, slice(pic(2, 0, [0, 4], [0], [4])))), "way")).toEqual([]);
    expect(units(plan.take(wrap(packet(slice(pic(8, 1, [4], [4])))), "way"))).toEqual([`34:${other.at(-2)}`, "pic"]);
    expect(plan.take(wrap(packet(slice(pic(6, 1, [4, 8], [4])))), "way")).toEqual([]); // open
    expect(plan.take(wrap(Uint8Array.of(0, 0, 0, 3, 2, 1, 0)), "way").map(q => (q.p as { data: Uint8Array }).data.length)).toEqual([packet(slice(pic(6, 1, [4, 8], [4]))).length, 7]);
    const none = new HevcPlan<{ data: Uint8Array }>(new Uint8Array(0)), s = stream(3, 30); // no parameter sets at all
    expect(s.flatMap(p => none.take(p, "way")).length).toBe(s.length);
  });
  it("survives damaged packets", () => {
    const r = rng(5);
    for (let seed = 1; seed < 60; seed++) {
      const s = stream(seed, 40), plan = new HevcPlan<{ data: Uint8Array }>(hvcc(sps(), pps()));
      for (const p of s) { const d = p.data.slice(); if (r() < 0.3) for (let k = 0; k < 3; k++) d[Math.floor(r() * d.length)] = Math.floor(r() * 256); plan.take({ data: r() < 0.1 ? d.subarray(0, Math.floor(r() * d.length)) : d }, "way"); }
      plan.finish();
    }
  });
});
