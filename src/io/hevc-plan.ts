// Which HEVC pictures a decoder needs on its way to a seek target. From the slice headers: a picture that only pictures left
// out themselves refer to is left out too. Four of the five 4K films measured (groups of four with a B-frame pyramid) need 25
// to 30% of the pictures on the way, where "nothing refers to it" leaves half; the fifth refers to all of that half.
import { BitReader, unescapeRbsp } from "./bits.ts";
import { rpuStandsAlone } from "./dovi-rpu.ts";
import { profileTierLevel, scalingListData } from "./hevc-sps.ts";
import { isHdr10Plus, nalUnits, seiMessages } from "./nal.ts";

/** A reference picture set: POC distances, those before the picture first; used: the picture may refer to it (else only later ones). */
interface Rps { delta: number[]; used: boolean[] }
interface Sps { separatePlanes: boolean; chroma: boolean; ctbs: number; log2MaxPocLsb: number; rps: Rps[]; longTerm: number[] | null; sao: boolean; mvp: boolean }
interface Pps { sps: number; dependent: boolean; outputFlag: boolean; extraBits: number; active: [number, number]; reorder: boolean }
/** Metadata that stays in force until replaced: a parameter set, an SEI message, an RPU. */
interface Meta { key: string; nal: Uint8Array }
/** set: the POCs its reference picture set names. refs: those in the lists its slices use. plain: too unusual to plan with. */
interface Picture { poc: number; type: number; tid: number; set: number[]; refs: Set<number>; plain: boolean }
/** state: "open" until later pictures show whether one that is sent refers to it. */
interface Unit<P> { p: P; pic: Picture; meta: Meta[]; ends: boolean; state: "send" | "open" | "out" }

/** st_ref_pic_set(i); in a slice header i is the number of sets in the SPS. */
export function readRps(r: BitReader, i: number, sets: Rps[], inSlice: boolean): Rps {
  const out: Rps = { delta: [], used: [] };
  if (i > 0 && r.bit()) { // predicted from another set
    const from = sets[i - 1 - (inSlice ? r.ue() : 0)], sign = r.bit(), d = (r.ue() + 1) * (sign ? -1 : 1), all = [...from.delta, 0], e: [number, boolean][] = [];
    for (const v of all) { const used = !!r.bit(); if (used || r.bit()) e.push([v + d, used]); }
    for (const [v, u] of e) { out.delta.push(v); out.used.push(u); }
    return out;
  }
  const neg = r.ue(), pos = r.ue();
  if (neg + pos > 16) throw new RangeError("too many reference pictures");
  for (const [n, s] of [[neg, -1], [pos, 1]]) for (let k = 0, v = 0; k < n; k++) { v += s * (r.ue() + 1); out.delta.push(v); out.used.push(!!r.bit()); }
  return out;
}
const ceilLog2 = (n: number) => 32 - Math.clz32(n - 1);
function readSps(nal: Uint8Array): [number, Sps] {
  const r = new BitReader(unescapeRbsp(nal.subarray(2)));
  r.bits(4);
  const sub = r.bits(3);
  r.bit();
  if ((r.d[r.pos >> 3] & 31) >= 9) throw new RangeError("screen content: a picture may refer to itself");
  profileTierLevel(r, sub);
  const id = r.ue(), format = r.ue(), separatePlanes = format === 3 && !!r.bit(), w = r.ue(), h = r.ue();
  if (r.bit()) for (let k = 0; k < 4; k++) r.ue(); // conformance window
  r.ue(); r.ue();
  const log2MaxPocLsb = r.ue() + 4;
  for (let i = r.bit() ? 0 : sub; i <= sub; i++) { r.ue(); r.ue(); r.ue(); }
  const ctb = 2 ** (r.ue() + 3 + r.ue());
  for (let k = 0; k < 4; k++) r.ue();
  if (r.bit() && r.bit()) scalingListData(r);
  r.bit(); // asymmetric partitions
  const sao = !!r.bit();
  if (r.bit()) { r.bits(8); r.ue(); r.ue(); r.bit(); } // pcm
  const n = r.ue(), rps: Rps[] = [];
  if (n > 64) throw new RangeError("too many reference picture sets");
  for (let i = 0; i < n; i++) rps.push(readRps(r, i, rps, false));
  let longTerm: number[] | null = null;
  if (r.bit()) { longTerm = []; for (let k = r.ue(); k > 0; k--) { longTerm.push(r.bits(log2MaxPocLsb)); r.bit(); } }
  return [id, { separatePlanes, chroma: format !== 0 && !separatePlanes, ctbs: Math.ceil(w / ctb) * Math.ceil(h / ctb), log2MaxPocLsb, rps, longTerm, sao, mvp: !!r.bit() }];
}
function readPps(nal: Uint8Array): [number, Pps] {
  const r = new BitReader(unescapeRbsp(nal.subarray(2))), id = r.ue(), sps = r.ue(), dependent = !!r.bit(), outputFlag = !!r.bit(), extraBits = r.bits(3);
  r.bits(2); // sign data hiding, cabac_init_present_flag
  const active: [number, number] = [r.ue() + 1, r.ue() + 1];
  r.se(); r.bits(2); // initial QP, constrained intra prediction, transform skip
  if (r.bit()) r.ue(); // QP deltas
  r.se(); r.se(); r.bits(4); // chroma QP offsets, weighted prediction, transform bypass
  const tiles = r.bit();
  r.bit();
  if (tiles) {
    const cols = r.ue(), rows = r.ue();
    if (!r.bit()) for (let k = 0; k < cols + rows; k++) r.ue();
    r.bit();
  }
  r.bit();
  if (r.bit()) { r.bit(); if (!r.bit()) { r.se(); r.se(); } } // deblocking
  if (r.bit()) scalingListData(r);
  return [id, { sps, dependent, outputFlag, extraBits, active, reorder: !!r.bit() }];
}
const same = (a: Uint8Array | undefined, b: Uint8Array) => !!a && a.length === b.length && a.every((v, k) => v === b[k]);
const AUD = Uint8Array.of(35 << 1, 1, 0x50);

/** all: every picture. shown: without those nothing refers to (playback that fell behind). way: only what the target needs. */
export type Want = "all" | "shown" | "way";

/** A packet for the decoder. partial: its reference picture set names pictures that were left out, which it does not use. */
export interface Planned<P> { p: P | Uint8Array; partial: boolean }
/** Packets waiting at most: the reference sets of all streams seen settle a picture within one or two. */
const LONGEST = 24;

/**
 * Takes packets in decoding order and gives back the ones to decode, in decoding order. On the way to a target a picture
 * placed before one already taken (a B-frame others refer to) stays open, and what follows waits with it, until a picture
 * that is sent refers to it (it is sent first) or a reference picture set no longer names it (nothing can refer to it any more).
 * Metadata of the packets left out goes along where a later picture would have used it, in a packet of its own.
 */
export class HevcPlan<P extends { data: ArrayBuffer | Uint8Array }> {
  private sps = new Map<number, Sps>();
  private pps = new Map<number, Pps>();
  private known = new Map<string, Uint8Array>(); // parameter sets and static metadata the decoder has
  private owed = new Map<string, Uint8Array>(); // what packets left out would have told it
  private wait: Unit<P>[] = [];
  private out = new Set<number>(); // POCs left out since the last picture that starts anew
  private prev = 0; // POC of the last picture of temporal layer 0 that counts for the next one's
  private top = -Infinity; // highest POC taken to be sent
  private first = true;
  private lost = false; // something could not be read: everything is sent until the next key frame
  private readonly lengthSize: number;
  private readonly layer: number;

  constructor(hvcc: Uint8Array) {
    const ok = hvcc.length > 22;
    this.lengthSize = ok ? (hvcc[21] & 3) + 1 : 4;
    this.layer = ok ? Math.max(0, ((hvcc[21] >> 3) & 7) - 1) : 0;
    for (let a = 0, p = 23; ok && a < hvcc[22] && p + 3 <= hvcc.length; a++) {
      const n = (hvcc[p + 1] << 8) | hvcc[p + 2];
      p += 3;
      for (let k = 0; k < n && p + 2 <= hvcc.length; k++) {
        const len = (hvcc[p] << 8) | hvcc[p + 1], nal = hvcc.slice(p + 2, p + 2 + len);
        p += 2 + len;
        for (const m of this.metaOf(nal)) this.known.set(m.key, m.nal);
      }
    }
  }
  /** At a seek, with the decoder flushed: parameter sets stay, as in the decoder; other metadata does not. */
  reset() {
    this.owed.clear(); this.out.clear(); this.wait = []; this.first = true; this.lost = false; this.top = -Infinity; this.prev = 0;
    for (const k of this.known.keys()) if (k.startsWith("sei")) this.known.delete(k);
  }

  /** What of this NAL unit stays in force; parameter sets are read as well. */
  private metaOf(nal: Uint8Array): Meta[] {
    const type = (nal[0] >> 1) & 63;
    if (nal.length < 3 || ((nal[0] & 1) << 5) | (nal[1] >> 3)) return []; // another layer's
    if (type >= 32 && type <= 34) {
      let id = nal[2] >> 4;
      try {
        if (type === 33) { const [k, s] = readSps(nal); this.sps.set(id = k, s); }
        if (type === 34) { const [k, s] = readPps(nal); this.pps.set(id = k, s); }
      } catch { if (type === 33) this.sps.clear(); else if (type === 34) this.pps.clear(); this.lost = true; }
      return [{ key: `set${type}/${id}`, nal }];
    }
    if (type === 62) { const id = rpuStandsAlone(nal); return [{ key: id === null ? "rpu-leans" : `rpu/${id}`, nal }]; }
    if (type !== 39) return [];
    // Those FFmpeg keeps for later pictures and the player uses: HDR10+, film grain, mastering display, light level, transfer
    const kinds: string[] = [];
    for (const { type: t, payload } of seiMessages(nal)) if (t === 4 ? isHdr10Plus(payload) : t === 19 || t === 137 || t === 144 || t === 147) kinds.push(String(t));
    return kinds.length ? [{ key: `sei${kinds}`, nal }] : [];
  }
  private read(p: P): Unit<P> | null {
    const meta: Meta[] = [];
    let pic: Picture | null = null, ends = false;
    try {
      for (const nal of nalUnits(p.data instanceof Uint8Array ? p.data : new Uint8Array(p.data), this.lengthSize)) {
        const type = (nal[0] >> 1) & 63;
        if (type >= 32) { if (type === 36 || type === 37) ends = true; else for (const m of this.metaOf(nal)) meta.push(m); continue; }
        if (((nal[0] & 1) << 5) | (nal[1] >> 3)) continue; // another layer's
        pic = this.header(nal, type, pic);
      }
    } catch { return null; }
    return pic && { p, pic, meta, ends, state: "send" };
  }
  /** A slice header, as far as its reference lists. pic: the picture so far (its first slice came before). */
  private header(nal: Uint8Array, type: number, pic: Picture | null): Picture {
    const r = new BitReader(unescapeRbsp(nal.subarray(2, 400))), tid = (nal[1] & 7) - 1, first = r.bit();
    if (!!first === !!pic) throw new RangeError("not one picture");
    if (type >= 16) r.bit();
    const pps = this.pps.get(r.ue()), sps = pps && this.sps.get(pps.sps);
    if (!sps || !pps) throw new RangeError("no parameter sets");
    if (!first) { const dependent = pps.dependent && r.bit(); r.bits(ceilLog2(sps.ctbs)); if (dependent) return pic!; }
    r.bits(pps.extraBits);
    const kind = r.ue(); // 0 B, 1 P, 2 I
    if (pps.outputFlag) r.bit();
    if (sps.separatePlanes) r.bits(2);
    const before: number[] = [], after: number[] = [], start = !pic;
    pic ??= { poc: 0, type, tid, set: [], refs: new Set(), plain: false };
    if (type !== 19 && type !== 20) {
      const lsb = r.bits(sps.log2MaxPocLsb), max = 2 ** sps.log2MaxPocLsb, n = sps.rps.length;
      const set = r.bit() ? sps.rps[n > 1 ? r.bits(ceilLog2(n)) : 0] : readRps(r, n, sps.rps, true);
      if (start) {
        const low = ((this.prev % max) + max) % max;
        const msb = this.prev - low + (lsb < low && low - lsb >= max / 2 ? max : lsb > low && lsb - low > max / 2 ? -max : 0);
        pic.poc = (this.first && type >= 16) || (type >= 16 && type <= 18) ? lsb : msb + lsb;
        pic.set = set.delta.map(d => pic!.poc + d);
        if (max < 64) pic.plain = true; // the decoder counts from the last picture it got: that must stay near
      }
      set.delta.forEach((d, k) => { if (set.used[k]) (d < 0 ? before : after).push(pic!.poc + d); });
      if (sps.longTerm && ((sps.longTerm.length > 0 && r.ue() > 0) || r.ue() > 0)) { pic.plain = true; return this.count(pic, start); }
      if (sps.mvp) r.bit();
    }
    if (sps.sao) { r.bit(); if (sps.chroma) r.bit(); }
    const n = before.length + after.length;
    if (kind < 2 && n) {
      const active = [...pps.active];
      if (r.bit()) { active[0] = r.ue() + 1; if (kind === 0) active[1] = r.ue() + 1; }
      for (let l = 0; l < 2 - kind; l++) {
        if (active[l] > 16) throw new RangeError("too many active references");
        const all = l ? [...after, ...before] : [...before, ...after], pick = pps.reorder && n > 1 && r.bit();
        for (let i = 0; i < active[l]; i++) pic.refs.add(all[pick ? r.bits(ceilLog2(n)) % n : i % n]);
      }
    }
    return this.count(pic, start);
  }
  private count(pic: Picture, start: boolean): Picture {
    this.first = false;
    if (start && pic.tid === 0 && !(pic.type >= 6 && pic.type <= 9) && (pic.type > 14 || pic.type & 1)) this.prev = pic.poc;
    return pic;
  }

  take(p: P, want: Want): Planned<P>[] {
    const u = this.read(p), out: Planned<P>[] = [];
    if (!u) {
      for (const w of this.wait) if (w.state === "open") w.state = "send";
      this.settle(out);
      this.lost = true;
      out.push({ p, partial: false });
      return out;
    }
    const { pic } = u, key = pic.type >= 16;
    if (key) this.lost = false;
    if (key && pic.type <= 20) { // nothing after it refers past it
      for (const w of this.wait) if (w.state === "open") w.state = "out";
      this.settle(out);
      this.top = -Infinity; this.out.clear();
    }
    if (want !== "all" && !u.ends && !key && pic.type <= 14 && !(pic.type & 1) && pic.tid === this.layer) u.state = "out";
    else if (want === "way" && !u.ends && !key && !this.lost && !pic.plain && pic.poc < this.top) u.state = "open";
    else this.top = Math.max(this.top, pic.poc);
    this.wait.push(u);
    // The target's pictures wait for nothing: whatever their set names and is still here goes with them.
    const now = u.state === "send" && (want !== "way" || this.lost || pic.plain) || this.wait.length > LONGEST;
    const named = new Set(pic.set), need = new Set(now ? pic.set : []), maybe = new Set<number>();
    for (let k = this.wait.length - 1; k >= 0; k--) {
      const w = this.wait[k];
      if (w.state === "open" && (need.has(w.pic.poc) || (now && (pic.plain || this.lost)))) w.state = "send";
      if (w.state === "send") for (const r of w.pic.refs) need.add(r);
      else if (w.state === "open") {
        if (w !== u && (now || !(named.has(w.pic.poc) || maybe.has(w.pic.poc)))) w.state = "out"; // a later one may still need it only by way of an open one
        else for (const r of w.pic.refs) maybe.add(r);
      }
    }
    this.settle(out);
    return out;
  }
  /** At the end of the file: what is still open is not needed. */
  finish(): Planned<P>[] {
    const out: Planned<P>[] = [];
    for (const w of this.wait) if (w.state === "open") w.state = "out";
    this.settle(out);
    return out;
  }
  /** Hands out the packets before the first open one. */
  private settle(out: Planned<P>[]) {
    let n = 0;
    for (; n < this.wait.length && this.wait[n].state !== "open"; n++) {
      const w = this.wait[n];
      if (w.state === "send") { this.send(w, out); continue; }
      this.out.add(w.pic.poc);
      for (const m of w.meta) { this.owed.delete(m.key); if (!same(this.known.get(m.key), m.nal)) this.owed.set(m.key, m.nal.slice()); }
    }
    this.wait.splice(0, n);
  }
  private send(u: Unit<P>, out: Planned<P>[]) {
    const own = new Set(u.meta.map(m => m.key)), rpu = [...own].some(k => k.startsWith("rpu/"));
    const rpus: Uint8Array[] = [], rest: Uint8Array[] = [];
    for (const [k, nal] of this.owed) {
      if (own.has(k) || (rpu && k === "rpu-leans")) continue; // replaced
      if (k.startsWith("rpu")) rpus.push(nal); else { rest.push(nal); this.known.set(k, nal); }
    }
    this.owed.clear();
    // The decoder takes one RPU a packet
    if (rest.length) out.push({ p: this.packet(rest), partial: false });
    for (const nal of rpus) out.push({ p: this.packet([nal]), partial: false });
    for (const m of u.meta) if (!m.key.startsWith("rpu") && !same(this.known.get(m.key), m.nal)) this.known.set(m.key, m.nal.slice());
    out.push({ p: u.p, partial: u.pic.set.some(v => this.out.has(v)) });
  }
  private packet(nals: Uint8Array[]): Uint8Array {
    const L = this.lengthSize, all = [AUD, ...nals], d = new Uint8Array(all.reduce((s, n) => s + L + n.length, 0));
    let p = 0;
    for (const n of all) { for (let k = 0; k < L; k++) d[p + k] = (n.length >>> (8 * (L - 1 - k))) & 255; d.set(n, p + L); p += L + n.length; }
    return d;
  }
}
