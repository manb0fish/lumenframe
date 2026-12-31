// Subtitle tracks and chapters inside Matroska and MP4 files. mediabunny (1.66) reads only video and audio tracks, so these are read
// here, from the file's index alone: Matroska Cues name every subtitle block (mkvmerge and FFmpeg both write them; 978
// cue entries for 978 packets in a test film), MP4 sample tables every sample. A track is read by small range reads, without
// scanning the file.
import type { MediaSrc } from "../io/probe.ts";

export interface ByteReader {
  read(pos: number, len: number): Promise<Uint8Array>;
  /** Several ranges at once (each [pos, len]); a range past the end comes back shorter. */
  readMany(ranges: [number, number][]): Promise<Uint8Array[]>;
  size(): Promise<number>;
  /** No more retries: the file is closed. */
  close?(): void;
}
/**
 * Range reads of a URL (206 expected) or a File. readMany asks this player's server for all ranges in one request
 * (?lf-ranges=): a subtitle track is hundreds of 2 KiB reads spread over the file, and one request each cost a file open
 * and a network round trip apiece on a NAS (round 35: tracks there took over 30 s). Another server ignores the parameter
 * and answers the Range header sent along, the first range alone; the rest are then read one by one.
 */
export function byteReader(src: MediaSrc): ByteReader {
  if ("file" in src) {
    const read = async (p: number, n: number) => new Uint8Array(await src.file.slice(p, p + n).arrayBuffer());
    return { read, readMany: rs => Promise.all(rs.map(([p, n]) => read(p, n))), size: async () => src.file.size };
  }
  let total: number | null = null, batch = true, batched = false, closed = false;
  /** An answer with its body (null: not a partial answer, left unread). A connection that drops, before or inside the body, is
   * tried again like the video's reads (probe.ts): half a second without network lost the rest of the track. */
  const get = async (url: string, p: number, n: number): Promise<{ headers: Headers; body: Uint8Array | null }> => {
    for (let k = 0; ; k++) {
      try {
        const r = await fetch(url, { headers: { Range: `bytes=${p}-${p + n - 1}` }, cache: "no-store" }); // as MEDIA_FETCH in probe.ts
        if (r.ok && (r.status === 206 || r.headers.has("X-Range-Lengths"))) return { headers: r.headers, body: new Uint8Array(await r.arrayBuffer()) };
        await r.body?.cancel();
        if (r.ok) return { headers: r.headers, body: null };
        if (r.status < 500 || k > 25) throw new RangeError(`HTTP ${r.status}`);
      } catch (e) { if (e instanceof RangeError || closed || k > 40) throw e; }
      if (closed) throw new Error("closed");
      await new Promise(q => setTimeout(q, Math.min(200 * 1.6 ** k, 4000)));
    }
  };
  const read = async (p: number, n: number) => {
    const { headers, body } = await get(src.url, p, n);
    if (!body) throw new Error("the server does not answer range requests");
    total ??= Number(/\/(\d+)$/.exec(headers.get("Content-Range") ?? "")?.[1]) || null;
    return body;
  };
  return {
    read,
    async readMany(rs) {
      if (rs.length < 2 || !batch) return Promise.all(rs.map(([p, n]) => read(p, n)));
      const u = new URL(src.url, location.href);
      u.searchParams.set("lf-ranges", rs.map(([p, n]) => `${p}-${p + n - 1}`).join(","));
      let r: Awaited<ReturnType<typeof get>>;
      // a signed URL does not take the parameter, this player's server no range over 1 MiB: one by one
      try { r = await get(u.href, rs[0][0], rs[0][1]); } catch (e) { if (!/^HTTP 4/.test((e as Error).message)) throw e; batch = batched; return Promise.all(rs.map(([p, n]) => read(p, n))); }
      const lens = r.headers.get("X-Range-Lengths");
      if (!lens) { // not this player's server: its answer is the first range
        batch = false;
        const first = r.body ?? await read(...rs[0]);
        return [first, ...await Promise.all(rs.slice(1).map(([p, n]) => read(p, n)))];
      }
      batched = true;
      const b = r.body!, out: Uint8Array[] = [];
      let o = 0;
      for (const l of lens.split(",").map(Number)) { out.push(b.subarray(o, o + l)); o += l; }
      if (out.length !== rs.length || o !== b.length) throw new Error("ranges answered wrongly");
      return out;
    },
    async size() { if (total === null) await read(0, 1); return total ?? 0; },
    close() { closed = true; },
  };
}

/** One subtitle packet: where it is and when it shows (seconds). */
export interface PacketRef { time: number; dur: number | null; pos: number; len: number | null; rel?: number }
export interface EmbeddedTrack {
  index: number; // Matroska track number, MP4 track id
  codec: string; // S_TEXT/UTF8, S_TEXT/ASS, S_TEXT/SSA, S_TEXT/WEBVTT, tx3g, wvtt, S_HDMV/PGS, ...
  kind: "text" | "ass" | "pgs" | "unsupported";
  language: string; name: string; isDefault: boolean; forced: boolean; hearingImpaired: boolean;
  header: string | null; // ASS/SSA: the script header (CodecPrivate)
  packets: PacketRef[];
  decode: (payload: Uint8Array) => Promise<Uint8Array>;
}
export interface FontRef { name: string; mime: string; pos: number; size: number }
/** Where a part of the film begins (seconds) and what it is called. */
export interface Chapter { time: number; title: string }
export interface Embedded { container: "matroska" | "mp4"; tracks: EmbeddedTrack[]; fonts: FontRef[]; chapters: Chapter[]; unit: number } // unit: seconds per Matroska block duration unit

const KIND: Record<string, EmbeddedTrack["kind"]> = { "S_TEXT/UTF8": "text", "S_TEXT/WEBVTT": "text", "S_TEXT/ASS": "ass", "S_TEXT/SSA": "ass", "S_TEXT/ASCII": "text", tx3g: "text", wvtt: "text", "S_HDMV/PGS": "pgs" };
const same = async (b: Uint8Array) => b;
/** In order, without empty names or two at one moment. */
const inOrder = (l: Chapter[]): Chapter[] => l.filter(c => Number.isFinite(c.time) && c.time >= 0).sort((a, b) => a.time - b.time).filter((c, k, all) => !k || c.time - all[k - 1].time > 0.001).map((c, k) => ({ time: c.time, title: c.title.trim() || `Chapter ${k + 1}` }));
/** One name of several, by the reader's languages, else the first. */
const byLanguage = (names: { title: string; language: string }[]) => {
  const base = (l: string) => { try { return new Intl.Locale(l).maximize().language; } catch { return l; } };
  for (const l of globalThis.navigator?.languages ?? []) { const n = names.find(x => x.language && base(x.language) === base(l)); if (n) return n.title; }
  return names[0]?.title ?? "";
};

// --- Matroska ---
function vint(b: Uint8Array, o: number, keepMarker = false): [number, number] {
  const f = b[o];
  let l = 1;
  while (l <= 8 && !(f & (0x80 >> (l - 1)))) l++;
  if (l > 8 || o + l > b.length) return [NaN, 0];
  let v = keepMarker ? f : f & (0xff >> l), unknown = (f & (0xff >> l)) === (0xff >> l);
  for (let i = 1; i < l; i++) { v = v * 256 + b[o + i]; if (b[o + i] !== 0xff) unknown = false; }
  return [unknown && !keepMarker ? Infinity : v, l];
}
interface El { id: number; start: number; data: number; size: number }
/** Elements in b[from, to) (absolute position base for their offsets). */
function* elements(b: Uint8Array, from: number, to: number, base = 0): Generator<El> {
  for (let p = from; p < to;) {
    const [id, il] = vint(b, p, true), [size, sl] = vint(b, p + il);
    if (!il || !sl) return;
    yield { id, start: base + p, data: base + p + il + sl, size };
    if (size === Infinity) return;
    p += il + sl + size;
  }
}
const uint = (b: Uint8Array, o: number, n: number) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[o + i]; return v; };
const str = (b: Uint8Array, o: number, n: number) => new TextDecoder().decode(b.subarray(o, o + n)).replace(/\0+$/, "");

async function inflate(b: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([b as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

export async function readMatroska(r: ByteReader): Promise<Embedded | null> {
  const head = await r.read(0, 65536);
  let seg: El | null = null;
  for (const e of elements(head, 0, head.length)) { if (e.id === 0x18538067) { seg = e; break; } }
  if (!seg) return null;
  const segData = seg.data, at: Record<number, number> = {};
  /** An element read whole by its position. */
  const element = async (pos: number, max = 64 << 20): Promise<{ el: El; b: Uint8Array } | null> => {
    const h = await r.read(pos, 12), [id, il] = vint(h, 0, true), [size, sl] = vint(h, il);
    if (!il || !sl || !(size <= max)) return null;
    const b = await r.read(pos + il + sl, size);
    return { el: { id, start: pos, data: pos + il + sl, size }, b };
  };
  const seekHead = (b: Uint8Array) => {
    for (const s of elements(b, 0, b.length)) if (s.id === 0x4dbb) {
      let id = 0, pos = -1;
      for (const c of elements(b, s.data, s.data + s.size)) { if (c.id === 0x53ab) id = uint(b, c.data, c.size); if (c.id === 0x53ac) pos = uint(b, c.data, c.size); }
      if (pos >= 0 && !(id in at)) at[id] = segData + pos;
    }
  };
  // top-level elements in the first block: SeekHead, Info, Tracks usually; stop at the first Cluster
  const local: Record<number, El> = {};
  for (const e of elements(head, segData, head.length)) {
    if (e.id === 0x1f43b675) break;
    local[e.id] ??= e;
    if (e.id === 0x114d9b74 && e.data + e.size <= head.length) seekHead(head.subarray(e.data, e.data + e.size));
  }
  if (at[0x114d9b74] !== undefined && at[0x1c53bb6b] === undefined) { const s = await element(at[0x114d9b74], 1 << 20); if (s) seekHead(s.b); } // a second SeekHead (at the end)
  const get = async (id: number) => {
    const l = local[id];
    if (l && l.data + l.size <= head.length) return head.subarray(l.data, l.data + l.size);
    return at[id] !== undefined ? (await element(at[id]))?.b ?? null : null;
  };
  const info = await get(0x1549a966), tracksB = await get(0x1654ae6b);
  if (!tracksB) return null;
  let scale = 1e6;
  if (info) for (const e of elements(info, 0, info.length)) if (e.id === 0x2ad7b1) scale = uint(info, e.data, e.size);
  const tracks: EmbeddedTrack[] = [];
  for (const t of elements(tracksB, 0, tracksB.length)) {
    if (t.id !== 0xae) continue;
    let num = 0, type = 0, codec = "", lang = "eng", bcp = "", name = "", def = true, forced = false, hi = false, priv: Uint8Array | null = null;
    let comp: number | null = null, compSettings: Uint8Array | null = null, encrypted = false;
    for (const c of elements(tracksB, t.data, t.data + t.size)) {
      const d = c.data, n = c.size;
      if (c.id === 0xd7) num = uint(tracksB, d, n);
      else if (c.id === 0x83) type = uint(tracksB, d, n);
      else if (c.id === 0x86) codec = str(tracksB, d, n);
      else if (c.id === 0x22b59c) lang = str(tracksB, d, n);
      else if (c.id === 0x22b59d) bcp = str(tracksB, d, n);
      else if (c.id === 0x536e) name = str(tracksB, d, n);
      else if (c.id === 0x88) def = uint(tracksB, d, n) !== 0;
      else if (c.id === 0x55aa) forced = uint(tracksB, d, n) !== 0;
      else if (c.id === 0x55ab) hi = uint(tracksB, d, n) !== 0;
      else if (c.id === 0x63a2) priv = tracksB.slice(d, d + n);
      else if (c.id === 0x6d80) for (const enc of elements(tracksB, d, d + n)) for (const x of elements(tracksB, enc.data, enc.data + enc.size)) {
        if (x.id === 0x5033 && uint(tracksB, x.data, x.size) === 1) encrypted = true;
        if (x.id === 0x5034) { comp = 0; for (const y of elements(tracksB, x.data, x.data + x.size)) { if (y.id === 0x4254) comp = uint(tracksB, y.data, y.size); if (y.id === 0x4255) compSettings = tracksB.slice(y.data, y.data + y.size); } }
      }
    }
    if (type !== 0x11) continue;
    let kind = KIND[codec] ?? "unsupported";
    const pre = compSettings;
    const decode = comp === null ? same : comp === 0 ? inflate : comp === 3 && pre ? async (b: Uint8Array) => { const o = new Uint8Array(pre.length + b.length); o.set(pre); o.set(b, pre.length); return o; } : null;
    if (!decode || encrypted) kind = "unsupported";
    tracks.push({ index: num, codec, kind, language: bcp || lang, name, isDefault: def, forced, hearingImpaired: hi, header: priv && kind === "ass" ? new TextDecoder().decode(priv) : null, packets: [], decode: decode ?? same });
  }
  const chaptersB = await get(0x1043a770).catch(() => null), chapters = chaptersB ? matroskaChapters(chaptersB) : [];
  if (!tracks.length) return { container: "matroska", tracks, fonts: [], chapters, unit: scale / 1e9 };
  // Cues: every subtitle block, with its cluster and its place in it
  const cues = await get(0x1c53bb6b), byNum = new Map(tracks.map(t => [t.index, t]));
  if (cues) {
    const k = scale / 1e9, seen = new Set<string>();
    for (const cp of elements(cues, 0, cues.length)) {
      if (cp.id !== 0xbb) continue;
      let time = 0;
      for (const c of elements(cues, cp.data, cp.data + cp.size)) {
        if (c.id === 0xb3) { time = uint(cues, c.data, c.size); continue; }
        if (c.id !== 0xb7) continue;
        let tk = 0, cluster = -1, rel: number | undefined, dur: number | null = null;
        for (const x of elements(cues, c.data, c.data + c.size)) {
          if (x.id === 0xf7) tk = uint(cues, x.data, x.size);
          else if (x.id === 0xf1) cluster = uint(cues, x.data, x.size);
          else if (x.id === 0xf0) rel = uint(cues, x.data, x.size);
          else if (x.id === 0xb2) dur = uint(cues, x.data, x.size) * k;
        }
        const t = byNum.get(tk), key = `${tk}:${cluster}:${rel}`;
        if (t && cluster >= 0 && rel !== undefined && !seen.has(key)) { seen.add(key); t.packets.push({ time: time * k, dur, pos: segData + cluster, len: null, rel }); }
      }
    }
  }
  for (const t of tracks) t.packets.sort((a, b) => a.time - b.time);
  // Attachments: fonts for ASS
  const fonts: FontRef[] = [];
  if (at[0x1941a469] !== undefined) {
    const h = await r.read(at[0x1941a469], 12), [, il] = vint(h, 0, true), [size, sl] = vint(h, il), base = at[0x1941a469] + il + sl;
    // only the file headers are needed: read the element, but no more than 1 MiB per walk step
    for (let p = base; p < base + size;) {
      const fh = await r.read(p, 12), [fid, fil] = vint(fh, 0, true), [fsize, fsl] = vint(fh, fil);
      if (!fil || !fsl || !Number.isFinite(fsize)) break;
      if (fid === 0x61a7) {
        // FileName, FileMediaType come before FileData in practice; read up to 4 KiB of the entry to find them
        const eb = await r.read(p + fil + fsl, Math.min(fsize, 4096));
        let name = "", mime = "", dpos = -1, dlen = 0;
        for (const e of elements(eb, 0, eb.length, p + fil + fsl)) {
          const o = e.data - (p + fil + fsl);
          if (e.id === 0x466e) name = str(eb, o, e.size);
          else if (e.id === 0x4660) mime = str(eb, o, e.size);
          else if (e.id === 0x465c) { dpos = e.data; dlen = e.size; break; }
        }
        if (dpos >= 0 && (/font|truetype|opentype/i.test(mime) || /\.(ttf|otf|ttc|woff2?)$/i.test(name))) fonts.push({ name, mime, pos: dpos, size: dlen });
      }
      p += fil + fsl + fsize;
    }
  }
  return { container: "matroska", tracks, fonts, chapters, unit: scale / 1e9 };
}
/** The chapters of the edition the file names as its own (the first of several without a word), its top level only, as mpv. Not ordered ones: they cut the film anew. */
export function matroskaChapters(b: Uint8Array): Chapter[] {
  let best: { rank: number; list: Chapter[] } | null = null;
  for (const ed of elements(b, 0, b.length)) {
    if (ed.id !== 0x45b9) continue;
    let rank = 1;
    const list: Chapter[] = [];
    for (const c of elements(b, ed.data, ed.data + ed.size)) {
      if (c.id === 0x45db && uint(b, c.data, c.size)) rank = 2; // default
      if (c.id === 0x45dd && uint(b, c.data, c.size) || c.id === 0x45bd && uint(b, c.data, c.size)) { rank = 0; break; } // ordered, hidden
      if (c.id !== 0xb6) continue;
      let time = NaN, off = false;
      const names: { title: string; language: string }[] = [];
      for (const x of elements(b, c.data, c.data + c.size)) {
        if (x.id === 0x91) time = uint(b, x.data, x.size) / 1e9;
        else if (x.id === 0x98 && uint(b, x.data, x.size) || x.id === 0x4598 && !uint(b, x.data, x.size)) off = true; // hidden, not enabled
        else if (x.id === 0x80) {
          let title = "", language = "", bcp = "";
          for (const y of elements(b, x.data, x.data + x.size)) { if (y.id === 0x85) title = str(b, y.data, y.size); else if (y.id === 0x437c) language ||= str(b, y.data, y.size); else if (y.id === 0x437d) bcp = str(b, y.data, y.size); }
          names.push({ title, language: bcp || language });
        }
      }
      if (!off) list.push({ time, title: byLanguage(names) });
    }
    if (rank && list.length && (!best || rank > best.rank)) best = { rank, list };
  }
  return inOrder(best?.list ?? []);
}

/**
 * The payload of the block a Matroska cue points at. The cue gives the cluster and the block's offset from the start of
 * the cluster's data, which follows the cluster's ID (4 bytes) and its size (1 to 8 bytes): the block's track number tells
 * which of the 8 places is right.
 */
/** Where a block's first bytes are read from, and how many (enough for a dialogue line; a longer block is read again). */
export const matroskaRange = (p: PacketRef): [number, number] => [p.pos + 5 + p.rel!, 2048 + 8];
/**
 * From a block's first bytes (matroskaRange): how many bytes from the same start hold it whole, when that is more than
 * was read; null when they hold it, or it is not there. Lets a batch read its longer blocks again in one request (PGS
 * display sets: half of a Blu-ray track's are over 2 KiB, up to 50 KB).
 */
export function matroskaBlockSize(b: Uint8Array, track: number): number | null {
  for (let k = 0; k < 8; k++) {
    if (b[k] !== 0xa3 && b[k] !== 0xa0) continue;
    const [size, sl] = vint(b, k + 1);
    if (!sl || !Number.isFinite(size) || size > 16 << 20) continue;
    let blk = k + 1 + sl;
    if (b[k] === 0xa0) { blk = -1; for (const e of elements(b, k + 1 + sl, Math.min(b.length, k + 1 + sl + size))) if (e.id === 0xa1) { blk = e.data; break; } }
    if (blk < 0 || blk >= b.length || vint(b, blk)[0] !== track) continue;
    const need = k + 1 + sl + size;
    return need > b.length ? need : null;
  }
  return null;
}
export async function readMatroskaPacket(r: ByteReader, track: number, p: PacketRef, got?: Uint8Array): Promise<{ payload: Uint8Array; dur: number | null } | null> {
  const [from, first] = matroskaRange(p);
  let b = got ?? await r.read(from, first);
  for (let k = 0; k < 8; k++) {
    if (b[k] !== 0xa3 && b[k] !== 0xa0) continue;
    const [size, sl] = vint(b, k + 1);
    if (!sl || !Number.isFinite(size)) continue;
    if (k + 1 + sl + size > b.length) { if (size > 16 << 20) continue; b = await r.read(from, k + 1 + sl + size); }
    let blk = k + 1 + sl, end = blk + size, dur: number | null = null;
    if (b[k] === 0xa0) {
      let found = -1, fend = -1;
      for (const e of elements(b, blk, end)) { if (e.id === 0xa1) { found = e.data; fend = e.data + e.size; } if (e.id === 0x9b) dur = uint(b, e.data, e.size); }
      if (found < 0) continue;
      blk = found; end = fend;
    }
    const [tn, tl] = vint(b, blk);
    if (tn !== track || !tl) continue;
    const flags = b[blk + tl + 2];
    if (flags & 0x06) return null; // laced: not used for subtitles
    return { payload: b.slice(blk + tl + 3, end), dur };
  }
  return null;
}

// --- MP4 ---
interface Box { type: string; start: number; data: number; end: number }
function* boxes(b: Uint8Array, from: number, to: number, base = 0): Generator<Box> {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let p = from; p + 8 <= to;) {
    let size = v.getUint32(p), hl = 8;
    const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    if (size === 1) { size = Number(v.getBigUint64(p + 8)); hl = 16; } else if (size === 0) size = to - p;
    if (size < hl) return;
    yield { type, start: base + p, data: base + p + hl, end: base + p + size };
    p += size;
  }
}
const MAC_LANG = (code: number) => code < 0x400 ? "und" : String.fromCharCode(((code >> 10) & 31) + 0x60, ((code >> 5) & 31) + 0x60, (code & 31) + 0x60);

export async function readMp4(r: ByteReader): Promise<Embedded | null> {
  const size = await r.size();
  let moov: Uint8Array | null = null, moovStart = 0;
  for (let p = 0; p + 8 <= size;) {
    const h = await r.read(p, 16), v = new DataView(h.buffer, h.byteOffset);
    let s = v.getUint32(0);
    const type = String.fromCharCode(...h.subarray(4, 8));
    if (s === 1) s = Number(v.getBigUint64(8)); else if (s === 0) s = size - p;
    if (s < 8) return null;
    if (type === "moov") { if (s > 256 << 20) return null; moov = await r.read(p, s); moovStart = p; break; }
    p += s;
  }
  if (!moov) return null;
  const v = new DataView(moov.buffer, moov.byteOffset, moov.byteLength), child = (b: Box, t: string) => { for (const c of boxes(moov!, b.data - moovStart, b.end - moovStart, moovStart)) if (c.type === t) return c; return null; };
  const at = (x: number) => x - moovStart;
  const tracks: EmbeddedTrack[] = [], chapterIds = new Set<number>();
  let chapters: Chapter[] = [];
  const root: Box = { type: "moov", start: moovStart, data: moovStart + 8, end: moovStart + moov.length };
  // chapters: a text track that another names as its own (QuickTime, FFmpeg), or a list of names (Nero)
  for (const trak of boxes(moov, at(root.data), at(root.end), moovStart)) {
    const chap = trak.type === "trak" && child(trak, "tref"), ids = chap && child(chap, "chap");
    if (ids) for (let p = at(ids.data); p + 4 <= at(ids.end); p += 4) chapterIds.add(v.getUint32(p));
  }
  const udta = child(root, "udta"), chpl = udta && child(udta, "chpl");
  if (chpl) chapters = neroChapters(moov.subarray(at(chpl.data), at(chpl.end)));
  for (const trak of boxes(moov, at(root.data), at(root.end), moovStart)) {
    if (trak.type !== "trak") continue;
    const tkhd = child(trak, "tkhd"), mdia = child(trak, "mdia"), hdlr = mdia && child(mdia, "hdlr"), mdhd = mdia && child(mdia, "mdhd");
    const minf = mdia && child(mdia, "minf"), stbl = minf && child(minf, "stbl");
    if (!tkhd || !hdlr || !mdhd || !stbl) continue;
    const handler = String.fromCharCode(...moov.subarray(at(hdlr.data) + 8, at(hdlr.data) + 12));
    if (handler !== "sbtl" && handler !== "text" && handler !== "subt") continue;
    const tv = moov[at(tkhd.data)], id = v.getUint32(at(tkhd.data) + (tv === 1 ? 20 : 12));
    const mv = moov[at(mdhd.data)], o = at(mdhd.data) + (mv === 1 ? 20 : 12), timescale = v.getUint32(o), lang = MAC_LANG(v.getUint16(o + (mv === 1 ? 12 : 8)));
    const stsd = child(stbl, "stsd");
    const entry = stsd ? String.fromCharCode(...moov.subarray(at(stsd.data) + 12, at(stsd.data) + 16)) : "";
    if (entry === "text" && !chapterIds.has(id)) continue; // QuickTime text that is not
    const kind = KIND[entry] ?? "unsupported";
    // sample table: times (stts), sizes (stsz), chunk offsets (stco/co64), samples per chunk (stsc)
    const stts = child(stbl, "stts"), stsz = child(stbl, "stsz"), stsc = child(stbl, "stsc"), stco = child(stbl, "stco") ?? child(stbl, "co64");
    const packets: PacketRef[] = [];
    if (stts && stsz && stsc && stco) {
      const n = v.getUint32(at(stsz.data) + 8), fixed = v.getUint32(at(stsz.data) + 4), sizes = Array.from({ length: n }, (_, k) => fixed || v.getUint32(at(stsz.data) + 12 + 4 * k));
      const times: [number, number][] = [];
      let t = 0;
      for (let k = 0, e = v.getUint32(at(stts.data) + 4); k < e; k++) {
        const cnt = v.getUint32(at(stts.data) + 8 + 8 * k), d = v.getUint32(at(stts.data) + 12 + 8 * k);
        for (let j = 0; j < cnt; j++) { times.push([t, d]); t += d; }
      }
      const co64 = stco.type === "co64", nc = v.getUint32(at(stco.data) + 4), chunk = (k: number) => co64 ? Number(v.getBigUint64(at(stco.data) + 8 + 8 * k)) : v.getUint32(at(stco.data) + 8 + 4 * k);
      const sc: [number, number][] = [];
      for (let k = 0, e = v.getUint32(at(stsc.data) + 4); k < e; k++) sc.push([v.getUint32(at(stsc.data) + 8 + 12 * k) - 1, v.getUint32(at(stsc.data) + 12 + 12 * k)]);
      for (let c = 0, s = 0, e = 0; c < nc && s < n; c++) {
        while (e + 1 < sc.length && sc[e + 1][0] <= c) e++;
        let pos = chunk(c);
        for (let j = 0; j < sc[e][1] && s < n; j++, s++) {
          const [time, d] = times[s] ?? [0, 0];
          if (sizes[s] > 2) packets.push({ time: time / timescale, dur: d / timescale, pos, len: sizes[s] }); // tx3g: 2 bytes = empty (a gap)
          pos += sizes[s];
        }
      }
    }
    if (chapterIds.has(id)) {
      const got = await r.readMany(packets.map(p => [p.pos, p.len!])).catch(() => []);
      if (got.length) chapters = inOrder(packets.map((p, k) => ({ time: p.time, title: chapterText(got[k]) })));
      continue;
    }
    tracks.push({ index: id, codec: entry, kind, language: lang, name: "", isDefault: false, forced: false, hearingImpaired: false, header: null, packets, decode: same });
  }
  return { container: "mp4", tracks, fonts: [], chapters, unit: 1 };
}
/** A name in a QuickTime text sample: its length in 16 bits, then UTF-8, or UTF-16 with a mark. */
function chapterText(b: Uint8Array): string {
  const t = b.subarray(2, 2 + ((b[0] << 8) | b[1]));
  return new TextDecoder(t[0] === 0xfe && t[1] === 0xff ? "utf-16be" : t[0] === 0xff && t[1] === 0xfe ? "utf-16le" : "utf-8").decode(t);
}
/** Nero's list: times in 100 ns, names with their length in 8 bits. */
export function neroChapters(b: Uint8Array): Chapter[] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out: Chapter[] = [];
  let p = b[0] ? 8 : 4; // version 1 has four more bytes
  for (let n = b[p++] ?? 0; n && p + 9 <= b.length; n--) { const len = b[p + 8]; out.push({ time: Number(v.getBigUint64(p)) / 1e7, title: new TextDecoder().decode(b.subarray(p + 9, p + 9 + len)) }); p += 9 + len; }
  return inOrder(out);
}

/** The text of an MP4 subtitle sample: tx3g (16-bit length, then UTF-8), or wvtt (vttc boxes with a payl box). */
export function mp4SampleText(codec: string, b: Uint8Array): string {
  if (codec === "tx3g") { const n = (b[0] << 8) | b[1]; return new TextDecoder().decode(b.subarray(2, 2 + n)); }
  const out: string[] = [];
  for (const c of boxes(b, 0, b.length)) if (c.type === "vttc") for (const p of boxes(b, c.data, c.end)) if (p.type === "payl") out.push(new TextDecoder().decode(b.subarray(p.data, p.end)));
  return out.join("\n");
}

/** The subtitle tracks of a Matroska/WebM or MP4/MOV file, told apart by their first bytes. Null: another container. */
export async function readEmbedded(r: ByteReader): Promise<Embedded | null> {
  const b = await r.read(0, 12);
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return readMatroska(r);
  if (/^(ftyp|moov|free|skip|wide|mdat)$/.test(String.fromCharCode(...b.subarray(4, 8)))) return readMp4(r);
  return null;
}
