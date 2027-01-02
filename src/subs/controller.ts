// Subtitle tracks of the open file (embedded and loaded from files), the chosen one, and its drawing in step with the
// picture: every display refresh, the time of the video frame on screen picks the cues (as mpv: subtitles are drawn for
// the frame shown, not for the audio clock between frames).
import type { MediaInfo, MediaSrc } from "../io/probe.ts";
import type { SubtitleSink } from "../core/engine.ts";
import { byteReader, matroskaBlockSize, matroskaRange, mp4SampleText, readEmbedded, readMatroskaPacket, type ByteReader, type Chapter, type Embedded, type EmbeddedTrack } from "./containers.ts";
import { overlayMap, pqOverlay } from "../color/overlay.ts";
import { HDR_OUTPUTS, type HdrOut, hdrTarget, isScreen, outName, screenPrimaries } from "../color/params.ts";
import { PgsDecoder, splitSup, type PgsColorMap, type PgsPicture } from "./pgs.ts";
import { PgsView } from "./pgs-view.ts";
import { CueIndex, decodeText, markupCue, parseSrt, parseVtt, sniffFormat, vttCue, type TextCue } from "./text.ts";
import { shift, type SubsView, subsView, talkPlace, talkShift, type Turn, type View, zoomOf } from "../core/view.ts";
import { AssView, TextView, viewStyle, type Rect, type TalkBy, type TextLook } from "./view.ts";

export interface SubtitleTrack {
  id: number; label: string; language: string; format: string; kind: "text" | "ass" | "pgs" | "unsupported";
  source: "embedded" | "external"; forced: boolean; isDefault: boolean; hearingImpaired: boolean;
}
export interface SubtitleHost {
  readonly currentTime: number; /** NaN before the first frame */ readonly frameTime: number; readonly paused: boolean; readonly playbackRate: number; readonly info: MediaInfo | null; readonly view: View;
  /** The canvas paths' render worker, which draws ASS pictures with the frames; null: the page draws them. */
  readonly sink: SubtitleSink | null;
  /** The canvas paths' output for HDR video (PGS of HDR video is mapped to it). */
  readonly hdrOut: HdrOut;
  emit(type: "subtitletrackschange" | "subtitlechange" | "chapterschange"): void;
  notice(level: "info" | "warning", message: string): void;
}
interface Prefs { on: boolean | null; language: string; size: number; background: boolean; forcedOnly: boolean; hdrBright: boolean }
/** Everything is laid out in the layer: the player, or, turned with the viewer (view.ts subsView, all), the player turned back. */
const LAYER = "position:absolute;left:0;top:0;width:100%;height:100%;transform-origin:0 0;overflow:hidden";
const PREFS = "lumenframe.subtitles", LOADERS = 2, FONT_LIMIT = 64 << 20;
/** PGS: the display sets' times and, once read, their segments (one Matroska block or a .sup's set each). */
type Loaded = { kind: "text"; index: CueIndex; complete: boolean } | { kind: "ass"; script: string; complete: boolean } | { kind: "pgs"; times: number[]; data: (Uint8Array | null)[]; complete: boolean };
/** An embedded track being read: per packet 0 not read, 1 being read, 2 done; ASS lines so far, and what libass has. */
interface Reading { state: Uint8Array; left: number; running: number; failed: number; lines: [number, string][]; added: number; from: number; to: number; pushedAt: number }
interface Entry { track: SubtitleTrack; emb?: EmbeddedTrack; external?: string; loaded?: Loaded; reading?: Reading }

// ISO 639-2 bibliographic codes (Matroska uses them) that Intl knows by their terminology code
const B2T: Record<string, string> = { alb: "sq", arm: "hy", baq: "eu", bur: "my", chi: "zh", cze: "cs", dut: "nl", fre: "fr", geo: "ka", ger: "de", gre: "el", ice: "is", mac: "mk", mao: "mi", may: "ms", per: "fa", rum: "ro", slo: "sk", tib: "bo", wel: "cy", fil: "fil" };
const names = new Intl.DisplayNames(["en"], { type: "language" });
export function languageName(code: string): string {
  if (!code || code === "und") return "Unknown language";
  try { const n = names.of(B2T[code] ?? code); return n && n !== code ? n : code; } catch { return code; }
}
/** The two-letter code where there is one: rus is ru. */
function shortLanguage(code: string): string { try { return new Intl.Locale(B2T[code.toLowerCase()] ?? code).language; } catch { return ""; } }
/** Two languages are the same: en, eng and en-US all are English. */
export function sameLanguage(a: string, b: string) {
  const base = (x: string) => { const c = x.toLowerCase().split("-")[0]; return B2T[c] ?? c; };
  if (!a || !b) return false;
  try { return new Intl.Locale(base(a)).maximize().language === new Intl.Locale(base(b)).maximize().language; } catch { return base(a) === base(b); }
}
const assTime = (t: number) => { const c = Math.max(0, Math.round(t * 100)), h = Math.floor(c / 360000), m = Math.floor(c / 6000) % 60, s = Math.floor(c / 100) % 60; return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c % 100).padStart(2, "0")}`; };

export class Subtitles {
  private box = document.createElement("div");
  private layer = document.createElement("div");
  private entries: Entry[] = [];
  private reader: ByteReader | null = null;
  private embedded: Embedded | null = null;
  private gen = 0;
  private cur: Entry | null = null;
  private text: TextView | null = null;
  private ass: AssView | null = null;
  private pgs: PgsView | null = null;
  /** PGS of the track shown: the decoder where it stopped (display sets e to k decoded), and recent pictures by set. */
  private pgsDec: { dec: PgsDecoder; e: number; k: number } | null = null;
  private pgsPics = new Map<number, PgsPicture | null>();
  /** How palette colors are shown (updatePgsMap), and what it was made for. */
  private pgsMap: { key: string; map: PgsColorMap | null } = { key: "", map: null };
  private fonts: string[] | null = null;
  private fontsReady = false;
  private raf = 0;
  private dirty = true;
  private chosen = false; // the user picked a track (or off) for this file: no automatic choice any more
  private nextExternal = 1000;
  private prefs: Prefs;
  private ro = new ResizeObserver(() => { this.dirty = true; });
  offset = 0; // seconds; positive: subtitles later
  lift = 0; // CSS pixels the controls cover at the bottom of the player

  constructor(root: ShadowRoot, private host: SubtitleHost) {
    this.layer.className = "subs";
    this.box.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden";
    this.layer.style.cssText = LAYER;
    this.box.append(this.layer);
    root.append(viewStyle(), this.box);
    this.ro.observe(this.box);
    let p: Partial<Prefs> = {};
    try { p = JSON.parse(localStorage.getItem(PREFS) ?? "{}"); } catch { /* defaults */ }
    this.prefs = { on: typeof p.on === "boolean" ? p.on : null, language: p.language ?? "", size: p.size ?? 1, background: !!p.background, forcedOnly: !!p.forcedOnly, hdrBright: !!p.hdrBright };
  }
  private save() { try { localStorage.setItem(PREFS, JSON.stringify(this.prefs)); } catch { /* private mode */ } }

  get tracks(): SubtitleTrack[] { return this.entries.map(e => e.track); }
  /** The file's chapters: read with its subtitle tracks, from the same index. */
  get chapters(): Chapter[] { return this.embedded?.chapters ?? []; }
  get current(): number | null { return this.cur?.track.id ?? null; }
  get size() { return this.prefs.size; }
  set size(v: number) { this.prefs.size = Math.min(2, Math.max(0.5, v)); this.save(); this.dirty = true; }
  get background() { return this.prefs.background; }
  set background(v: boolean) { this.prefs.background = v; this.save(); this.dirty = true; }
  /** PGS: only the lines a disc marks as forced (foreign dialogue, signs), as mpv's sub-forced-events-only. */
  get forcedOnly() { return this.prefs.forcedOnly; }
  set forcedOnly(v: boolean) { if (v === this.prefs.forcedOnly) return; this.prefs.forcedOnly = v; this.save(); this.pgs?.flush(); }
  /** PGS of HDR video at SDR white (203 cd/m2) instead of a 1000 cd/m2 peak: mpv's --image-subs-hdr-peak=sdr. */
  get hdrBright() { return this.prefs.hdrBright; }
  set hdrBright(v: boolean) { if (v === this.prefs.hdrBright) return; this.prefs.hdrBright = v; this.save(); } // applied by updatePgsMap
  setLift(px: number) { if (px !== this.lift) { this.lift = px; this.dirty = true; } }
  setOffset(s: number) { this.offset = Math.round(s * 1000) / 1000; }

  /** A new file (or none): its embedded tracks are read in the background. */
  reset(src: MediaSrc | null) {
    this.gen++;
    this.stop();
    this.entries = [];
    this.cur = null;
    const had = this.chapters.length > 0;
    this.embedded = null;
    for (const u of this.fonts ?? []) URL.revokeObjectURL(u);
    this.fonts = null;
    this.fontsReady = false;
    this.chosen = false;
    this.offset = 0;
    this.reader?.close?.();
    this.reader = src ? byteReader(src) : null;
    this.host.emit("subtitletrackschange");
    this.host.emit("subtitlechange");
    if (had) this.host.emit("chapterschange");
    if (!src) return;
    const gen = this.gen;
    readEmbedded(this.reader!).then(e => {
      if (gen !== this.gen || !e) return;
      this.embedded = e;
      if (e.chapters.length) this.host.emit("chapterschange");
      if (gen !== this.gen) return;
      const label = new Map<string, number>();
      for (const t of e.tracks) {
        const kind = t.kind !== "unsupported" && !t.packets.length ? "unsupported" : t.kind, fmt = FORMAT[t.codec] ?? t.codec;
        let l = languageName(t.language) + (t.name && !/^(sdh|forced|cc)$/i.test(t.name) ? ` – ${t.name}` : "") + (t.forced ? " (forced)" : "") + (t.hearingImpaired || /\b(sdh|cc)\b/i.test(t.name) ? " (SDH)" : "");
        const n = (label.get(l) ?? 0) + 1;
        label.set(l, n);
        if (n > 1) l += ` ${n}`;
        if (kind === "ass" || kind === "pgs") l += ` (${fmt})`;
        if (kind === "unsupported") l += ` (${fmt}${t.kind !== "unsupported" ? ": no index" : ""}, not supported)`;
        this.entries.push({ track: { id: t.index, label: l, language: t.language, format: fmt, kind, source: "embedded", forced: t.forced, isDefault: t.isDefault, hearingImpaired: t.hearingImpaired }, emb: t });
      }
      this.host.emit("subtitletrackschange");
      this.needFonts();
      this.autoSelect();
    }).catch(err => { if (gen === this.gen) console.warn("subtitles: the file's subtitle tracks could not be read:", err); });
  }

  /** A subtitle file (SRT, WebVTT, ASS/SSA) for the open video; chosen at once unless select is false. Returns its id. */
  async addFile(f: File | { url: string; name: string }, select = true): Promise<number> {
    const gen = this.gen;
    const bytes = f instanceof File ? new Uint8Array(await f.arrayBuffer()) : new Uint8Array(await (await fetch(f.url)).arrayBuffer());
    if (gen !== this.gen) throw new DOMException("The source changed.", "AbortError");
    if (bytes[0] === 0x50 && bytes[1] === 0x47) return this.addSup(f.name, bytes, select); // "PG": a PGS .sup file
    const tag = /\.([a-z]{2,3})(?:-[a-z]{2,4})?(?:\.(?:forced|sdh|cc|hi))?\.[a-z0-9]+$/i.exec(f.name)?.[1] ?? "", text = decodeText(bytes, shortLanguage(tag)), fmt = sniffFormat(text);
    if (!fmt) throw new Error(`${f.name}: not a subtitle file this player reads (SRT, WebVTT, ASS, SSA)`);
    const m = /\.([a-z]{2,3}(?:-[a-z]{2,4})?)(?:\.(forced|sdh|cc|hi))?\.[a-z0-9]+$/i.exec(f.name), lang = m && languageName(m[1]) !== m[1] ? m[1] : "";
    const id = this.nextExternal++, kind = fmt === "ass" ? "ass" : "text";
    const track: SubtitleTrack = { id, label: `${f.name}${lang ? ` (${languageName(lang)})` : ""}`, language: lang, format: fmt.toUpperCase(), kind, source: "external", forced: /forced/i.test(m?.[2] ?? ""), isDefault: false, hearingImpaired: /sdh|cc|hi/i.test(m?.[2] ?? "") };
    const e: Entry = { track, external: text };
    if (kind === "text") { const index = new CueIndex(); index.add(fmt === "vtt" ? parseVtt(text) : parseSrt(text)); e.loaded = { kind: "text", index, complete: true }; }
    else e.loaded = { kind: "ass", script: text, complete: true };
    this.entries.push(e);
    this.host.emit("subtitletrackschange");
    if (select) await this.select(id);
    else this.autoSelect();
    return id;
  }

  private async addSup(name: string, bytes: Uint8Array, select: boolean): Promise<number> {
    const sets = splitSup(bytes);
    if (!sets.length) throw new Error(`${name}: no PGS display sets in it`);
    const m = /\.([a-z]{2,3}(?:-[a-z]{2,4})?)(?:\.(forced|sdh|cc|hi))?\.[a-z0-9]+$/i.exec(name), lang = m && languageName(m[1]) !== m[1] ? m[1] : "";
    const id = this.nextExternal++;
    const track: SubtitleTrack = { id, label: `${name}${lang ? ` (${languageName(lang)})` : ""}`, language: lang, format: "PGS", kind: "pgs", source: "external", forced: /forced/i.test(m?.[2] ?? ""), isDefault: false, hearingImpaired: /sdh|cc|hi/i.test(m?.[2] ?? "") };
    this.entries.push({ track, loaded: { kind: "pgs", times: sets.map(x => x.t), data: sets.map(x => x.data), complete: true } });
    this.host.emit("subtitletrackschange");
    if (select) await this.select(id);
    else this.autoSelect();
    return id;
  }

  /** On a new file, before the user picks: the language picked last time, else a forced track in the audio's language or a track flagged default (as mpv). */
  private autoSelect() {
    if (this.chosen || this.cur) return;
    const ok = this.entries.filter(e => e.track.kind !== "unsupported");
    let pick: Entry | undefined;
    if (this.prefs.on === true && this.prefs.language) pick = ok.find(e => sameLanguage(e.track.language, this.prefs.language) && !e.track.forced) ?? ok.find(e => sameLanguage(e.track.language, this.prefs.language));
    if (!pick) {
      const audio = this.host.info?.audio.find(a => a.id === this.host.info?.defaultAudio)?.language ?? "";
      pick = ok.find(e => e.track.forced && audio && sameLanguage(e.track.language, audio)) ?? (this.prefs.on === false ? undefined : ok.find(e => e.track.isDefault));
    }
    if (pick) void this.select(pick.track.id, false);
  }

  /** Chooses a track (null: off). user: a choice to remember. */
  async select(id: number | null, user = true): Promise<void> {
    if (user) {
      this.chosen = true;
      const lang = id === null ? "" : this.entries.find(e => e.track.id === id)?.track.language ?? "";
      this.prefs.on = id !== null;
      if (lang) this.prefs.language = lang;
      this.save();
    }
    const e = id === null ? null : this.entries.find(x => x.track.id === id) ?? null;
    if (e === this.cur) return;
    this.stop();
    this.cur = e;
    this.pgsDec = null; this.pgsPics.clear();
    this.host.emit("subtitlechange");
    if (!e || e.track.kind === "unsupported") { this.cur = null; return; }
    this.start();
    if (e.emb && !e.loaded?.complete) this.load(e, this.gen);
    this.needFonts();
  }
  /** The file's fonts for the ASS track shown. The track may have been chosen before the file's index was read (a file dropped with the video): read then. */
  private needFonts() { if (this.cur?.track.kind === "ass" && this.embedded?.fonts.length && !this.fonts) void this.loadFonts(this.gen); }

  private async loadFonts(gen: number) {
    this.fonts = [];
    let total = 0;
    for (const f of this.embedded!.fonts) {
      if ((total += f.size) > FONT_LIMIT) break;
      try { const b = await this.reader!.read(f.pos, f.size); if (gen !== this.gen) return; this.fonts.push(URL.createObjectURL(new Blob([b as BlobPart], { type: f.mime || "font/ttf" }))); } catch { /* without it */ }
    }
    if (gen !== this.gen) return;
    this.fontsReady = true; // libass reads its fonts when it starts: ASS waits for them
    this.ass?.destroy(); this.ass = null; // one started before they were known: anew
  }

  /** The time of the video frame on screen (the clock before the first frame). */
  private time() { const f = this.host.frameTime; return Number.isFinite(f) ? f : this.host.currentTime; }
  /**
   * Reads an embedded track while it is the one shown: its packets nearest the frame on screen first, and after a seek
   * nearest the new place (an order fixed when reading began left the lines after a seek far away minutes late on a slow
   * NAS). Two readers, each asking for a batch of packets at once (4, then up to 32; 4 again after a seek), so a track on a
   * NAS or a hard disk is not hundreds of requests, and the video's own reads keep their connections. Cues show as they
   * arrive. Switching to another track leaves this one where it is, to go on when it is shown again.
   */
  private load(e: Entry, gen: number) {
    const t = e.emb!, ass = t.kind === "ass";
    const st = e.reading ??= { state: new Uint8Array(t.packets.length), left: t.packets.length, running: 0, failed: 0, lines: [], added: 0, from: Infinity, to: -Infinity, pushedAt: 0 };
    e.loaded ??= ass ? { kind: "ass", script: "", complete: false } : t.kind === "pgs" ? { kind: "pgs", times: t.packets.map(p => p.time), data: t.packets.map(() => null), complete: false } : { kind: "text", index: new CueIndex(), complete: false };
    if (!st.left) { this.finish(e, st); return; }
    while (st.running < LOADERS) { st.running++; void this.reader1(e, st, gen).finally(() => { st.running--; if (gen === this.gen && !st.left && !st.running) this.finish(e, st); }); }
  }
  /** Up to n unread packets nearest the frame on screen, the ones ahead first. */
  private pick(t: EmbeddedTrack, st: Reading, n: number): number[] {
    const P = t.packets, now = this.time(), out: number[] = [];
    const first = (x: number) => { let lo = 0, hi = P.length; while (lo < hi) { const m = (lo + hi) >> 1; if (P[m].time < x) lo = m + 1; else hi = m; } return lo; };
    const lo = first(now - 3), take = (k: number) => { if (!st.state[k]) { st.state[k] = 1; out.push(k); } return out.length >= n; };
    // on screen now and next; started a little earlier (may still show: lines end unknown until read); the next two minutes;
    // the half minute before; the rest. take() skips what is read already, so the ranges may overlap
    for (let k = lo; k < P.length && P[k].time < now + 15; k++) if (take(k)) return out;
    for (let k = lo - 1; k >= 0 && P[k].time >= now - 12; k--) if (take(k)) return out;
    for (let k = lo; k < P.length && P[k].time < now + 120; k++) if (take(k)) return out;
    for (let k = lo - 1; k >= 0 && P[k].time > now - 30; k--) if (take(k)) return out;
    for (let k = lo; k < P.length; k++) if (take(k)) return out;
    for (let k = lo - 1; k >= 0; k--) if (take(k)) return out;
    return out;
  }
  private async reader1(e: Entry, st: Reading, gen: number) {
    const t = e.emb!, emb = this.embedded!, r = this.reader!, ass = t.kind === "ass", L = e.loaded!;
    for (let n = 4, at = this.time(); gen === this.gen && this.cur === e && st.left; n = Math.min(32, n * 2)) {
      if (Math.abs(this.time() - at) > 20) n = 4; // a seek: the lines there first, in a small batch
      at = this.time();
      const batch = this.pick(t, st, n);
      if (!batch.length) return;
      let got: Uint8Array[] | null = null;
      try {
        got = await r.readMany(batch.map(k => emb.container === "matroska" ? matroskaRange(t.packets[k]) : [t.packets[k].pos, t.packets[k].len!]));
        if (emb.container === "matroska") {
          // blocks longer than the first read (PGS display sets often are), read again together
          const more = got.map((b, i) => [i, matroskaBlockSize(b, t.index)] as const).filter(([, n]) => n !== null) as [number, number][];
          if (more.length) { const b2 = await r.readMany(more.map(([i, n]) => [matroskaRange(t.packets[batch[i]])[0], n])); more.forEach(([i], j) => { got![i] = b2[j]; }); }
        }
      } catch { /* counted below */ }
      if (gen !== this.gen) return;
      const cues: TextCue[] = [], now = this.time();
      let near = false;
      for (let i = 0; i < batch.length; i++) {
        const k = batch[i], p = t.packets[k];
        st.state[k] = 2; st.left--;
        try {
          if (!got) throw new Error("not read");
          const pk = emb.container === "matroska" ? await readMatroskaPacket(r, t.index, p, got[i]) : { payload: got[i], dur: null };
          if (!pk) { st.failed++; continue; }
          const payload = await t.decode(pk.payload), start = p.time;
          if (L.kind === "pgs") { L.data[k] = payload; continue; }
          const end = start + (p.dur ?? (pk.dur !== null ? pk.dur * emb.unit : (t.packets[k + 1]?.time ?? start + 4) - start));
          if (ass) {
            const s = decodeText(payload), c1 = s.indexOf(","), c2 = s.indexOf(",", c1 + 1);
            if (c1 < 0 || c2 < 0) { st.failed++; continue; }
            st.lines.push([/^\d+$/.test(s.slice(0, c1)) ? Number(s.slice(0, c1)) : k, `Dialogue: ${s.slice(c1 + 1, c2)},${assTime(start)},${assTime(end)},${s.slice(c2 + 1)}`]);
            st.added++; st.from = Math.min(st.from, start); st.to = Math.max(st.to, end);
            if (end > now - 5 && start < now + 60) near = true;
          } else {
            const s = emb.container === "mp4" ? mp4SampleText(t.codec, payload) : decodeText(payload);
            const c = /WEBVTT|wvtt/.test(t.codec) ? vttCue(start, end, s) : markupCue(start, end, s);
            if (c) cues.push(c);
          }
        } catch { st.failed++; }
      }
      if (L.kind === "text") L.index.add(cues);
      else if (L.kind === "ass" && st.added && (!L.script || (near && performance.now() - st.pushedAt > 250) || (st.added >= 300 && performance.now() - st.pushedAt > 2000))) this.push(e, st);
    }
  }
  /** Gives libass the ASS lines read so far (it reads the whole script again: not after every batch). */
  private push(e: Entry, st: Reading) {
    const L = e.loaded as { kind: "ass"; script: string };
    L.script = withEvents(e.emb!.header ?? "") + st.lines.sort((a, b) => a[0] - b[0]).map(x => x[1]).join("\n") + "\n";
    if (this.cur === e) this.ass?.setScript(L.script, st.from, st.to);
    st.added = 0; st.from = Infinity; st.to = -Infinity; st.pushedAt = performance.now();
  }
  private finish(e: Entry, st: Reading) {
    if (!e.loaded || e.loaded.complete) return;
    if (e.loaded.kind === "ass" && (st.added || !e.loaded.script)) this.push(e, st);
    e.loaded.complete = true;
    if (st.failed) console.warn(`subtitles: ${st.failed} of ${e.emb!.packets.length} packets of track ${e.emb!.index} could not be read`);
  }

  private start() { this.dirty = true; if (!this.raf) this.raf = requestAnimationFrame(this.frame); }
  private stop() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.text?.destroy(); this.text = null;
    this.ass?.destroy(); this.ass = null;
    this.pgs?.destroy(); this.pgs = null;
  }
  /** How subtitles lie now (core/view.ts), for a script made for a picture wider than high or not; the layer with them. */
  private plan(wide: boolean): SubsView {
    const v = this.host.info?.video, W = this.box.clientWidth, H = this.box.clientHeight, p = subsView(W, H, v?.displayWidth || 16, v?.displayHeight || 9, this.host.view, wide);
    this.layer.style.cssText = LAYER + (p.all ? `;width:${p.W}px;height:${p.H}px;transform:translate(${p.all === 3 ? 0 : W}px,${p.all === 1 ? 0 : H}px) rotate(${p.all * 90}deg)` : "");
    return p;
  }
  /** Where the picture is while zoomed or turned, which signs go with (signs.ts); null: where the dialogue has it. */
  private seen({ W, H, lay, seen, v, sign }: SubsView): { to: Rect; turn: Turn } | null {
    if (!W || !H) return null;
    const at = shift(v, W, H, ...seen), z = zoomOf(v, W, H, ...seen), k = Math.min(W / seen[0], H / seen[1]) * z, w = seen[0] * k, h = seen[1] * k;
    return z === 1 && !sign && lay[0] === seen[0] && lay[1] === seen[1] ? null : { to: { x: (W - w) / 2 + at.x, y: (H - h) / 2 + at.y, w, h }, turn: sign };
  }
  /** How far a zoom or a turn moves dialogue: whole pixels of the display, or the text would blur. */
  private talk(p: SubsView): TalkBy {
    const t = talkShift(p), d = devicePixelRatio, px = (v: number) => Math.round(v * d) / d;
    return { top: px(t.top), bottom: px(t.bottom) };
  }
  /** The picture was zoomed or moved. */
  viewChanged() { this.dirty = true; }
  private frame = () => {
    this.raf = requestAnimationFrame(this.frame);
    const e = this.cur, L = e?.loaded;
    if (!e || !L) return;
    const t = this.time() - this.offset, look: TextLook = { size: this.prefs.size, background: this.prefs.background, lift: this.host.view.along && (this.host.view.turn ?? 0) & 1 ? 0 : this.lift }; // turned, the controls lie along a side
    if (L.kind === "text") {
      if (!this.text) { this.text = new TextView(this.layer); this.dirty = true; }
      if (this.dirty) { const p = this.plan(true); this.text.place(talkPlace(p), look, this.talk(p)); this.dirty = false; }
      this.text.show(L.index.at(t));
    } else if (L.kind === "pgs") {
      if (!this.pgs) { this.pgs = new PgsView(this.layer, this.host.sink); this.dirty = true; }
      else this.pgs.setSink(this.host.sink); // another path, or the engine rebuilt
      this.updatePgsMap();
      if (this.dirty) { const p = this.plan(true); this.pgs.place(talkPlace(p), { w: p.W, h: p.H }, devicePixelRatio); this.pgs.zoom(this.seen(p), this.talk(p)); this.dirty = false; }
      const fps = this.host.info?.video?.fps ?? 0, dur = this.host.info?.duration;
      this.pgs.show(Math.max(0, t), 1 / (fps > 5 && fps < 250 ? fps : 24), !this.host.paused, this.offset, L.times, k => this.pgsPicture(L, k), dur && Number.isFinite(dur) ? dur + 1 : Infinity);
    } else {
      if (!this.ass) {
        if (!L.script || (this.embedded?.fonts.length && !this.fontsReady)) return;
        this.ass = new AssView(this.layer, L.script, this.fonts ?? [], err => this.host.notice("warning", `ASS subtitles could not be shown: ${err}`), this.host.sink);
        this.dirty = true;
      } else this.ass.setSink(this.host.sink); // another path, or the engine rebuilt
      if (this.dirty) { const p = this.plan(this.ass.wide); this.ass.place(talkPlace(p), devicePixelRatio); this.ass.zoom(this.seen(p), this.talk(p)); this.dirty = false; }
      const fps = this.host.info?.video?.fps ?? 0;
      this.ass.show(Math.max(0, t), 1 / (fps > 5 && fps < 250 ? fps : 24), this.host.playbackRate, !this.host.paused, this.offset);
    }
  };
  /**
   * PGS of HDR (PQ) video as mpv shows it (color/overlay.ts): the palette read in the video's colors with a peak of 1000
   * cd/m2, or 203 with hdrBright, mapped to the canvas paths' output, or over the browser's own HDR picture (native) to the
   * reference output. SDR and HLG video: the palette as it is. A change decodes the pictures again.
   */
  private updatePgsMap() {
    const v = this.host.info?.video, pq = !!v && v.hdr !== "sdr" && v.hdr !== "hlg" && (v.colorSpace.transfer as string) !== "hlg";
    const out: HdrOut = this.host.sink ? this.host.hdrOut : HDR_OUTPUTS.reference, peak = this.prefs.hdrBright ? 203 : 1000;
    const key = pq ? `${peak}:${outName(out)}` : "";
    const light = pq && isScreen(out) ? out.peak : 203; // on an HDR display 255 stands for its peak
    // its RGB values stay as they are, in the display's primaries (saturation gamut mapping): sRGB's, as before, made colors pale
    if (this.pgs) { this.pgs.light = light; this.pgs.prim = pq && isScreen(out) ? screenPrimaries(out.gamut) : undefined; }
    if (key === this.pgsMap.key) return;
    let map: PgsColorMap | null = null;
    if (pq) {
      const f = overlayMap(pqOverlay(peak), hdrTarget(isScreen(out) ? { ...out, white: out.peak } : out)), seen = new Map<number, [number, number, number]>();
      map = (r, g, b) => { const i = r | g << 8 | b << 16; let c = seen.get(i); if (!c) seen.set(i, c = f(r, g, b)); return c; };
    }
    this.pgsMap = { key, map };
    this.pgsDec = null; this.pgsPics.clear(); this.pgs?.flush();
  }
  /**
   * Display set k's picture: decoded from the start of its epoch (the last epoch start or acquisition point at or before
   * it: objects and palettes last for an epoch), continuing where the decoder stopped when it can. Null while a set it
   * needs is not read yet (or could not be). Forced-only keeps the parts marked forced.
   */
  private pgsPicture(L: Extract<Loaded, { kind: "pgs" }>, k: number): PgsPicture | null {
    let pic = this.pgsPics.get(k);
    if (pic === undefined) {
      pic = null;
      const head = L.data[k] && pgsHead(L.data[k]!);
      if (head && !head.objects) pic = { t: L.times[k], w: head.w, h: head.h, rects: [] }; // a clear needs nothing before it
      else if (head) {
        let e = k;
        for (; e > 0; e--) { const d = L.data[e]; if (!d) return null; const st = pgsHead(d)?.state ?? 0; if (st & 0xc0) break; }
        if (!L.data[e]) return null;
        let d = this.pgsDec;
        if (!d || d.e !== e || d.k >= k) d = { dec: new PgsDecoder(this.pgsMap.map), e, k: e - 1 };
        for (let j = d.k + 1; j <= k; j++) {
          if (!L.data[j]) { this.pgsDec = d; return null; }
          const out = d.dec.push(L.data[j]!, L.times[j])[0] ?? null;
          d.k = j;
          if (j === k) pic = out;
        }
        this.pgsDec = d;
      }
      if (this.pgsPics.size > 12) this.pgsPics.delete(this.pgsPics.keys().next().value!);
      if (pic || head) this.pgsPics.set(k, pic);
    }
    return pic && this.prefs.forcedOnly ? { ...pic, rects: pic.rects.filter(r => r.forced) } : pic;
  }
  /** For the tests: what is shown. */
  state() {
    const L = this.cur?.loaded, R = this.cur?.reading, P = this.cur?.emb?.packets, t = this.time();
    // an embedded track: its packets from 5 s before the frame on screen to 60 s after, and how many of them are read
    let near: { loaded: number; total: number } | null = null;
    if (R && P) { near = { loaded: 0, total: 0 }; for (let k = 0; k < P.length; k++) if (P[k].time >= t - 5 && P[k].time < t + 60) { near.total++; if (R.state[k] === 2) near.loaded++; } }
    return {
      near,
      track: this.current, offset: this.offset, text: this.text?.text ?? [], loaded: L?.kind === "text" ? L.index.size : L?.kind === "pgs" ? L.data.filter(Boolean).length : L ? L.script.split("\nDialogue:").length - 1 : 0, complete: !!L?.complete,
      pgs: this.pgs ? { where: this.pgs.where, drawn: this.pgs.drawn, shownAt: this.pgs.shownAt, late: this.pgs.late, parts: this.pgs.parts } : null,
      ass: this.ass ? { where: this.ass.where, drawn: this.ass.drawn, shownAt: this.ass.shownAt, late: this.ass.late, frames: this.ass.frames, capped: this.ass.cappedNow, caps: this.ass.caps, avgMs: this.ass.avgMs, peakMs: this.ass.peakMs, size: this.ass.size, failed: this.ass.failed } : null,
    };
  }
  destroy() { this.reset(null); this.ro.disconnect(); this.box.remove(); }
}

const FORMAT: Record<string, string> = { "S_TEXT/UTF8": "SRT", "S_TEXT/ASCII": "SRT", "S_TEXT/ASS": "ASS", "S_TEXT/SSA": "SSA", "S_TEXT/WEBVTT": "WebVTT", tx3g: "MP4 text", wvtt: "WebVTT", "S_HDMV/PGS": "PGS", "S_VOBSUB": "VobSub", "S_DVBSUB": "DVB", "S_HDMV/TEXTST": "TextST", "S_KATE": "Kate" };
/** A PGS display set's composition (its first segment, PCS): size, state (0x80 epoch start, 0x40 acquisition point), objects shown. */
function pgsHead(d: Uint8Array): { w: number; h: number; state: number; objects: number } | null {
  if (d.length < 14 || d[0] !== 0x16) return null;
  return { w: d[3] << 8 | d[4], h: d[5] << 8 | d[6], state: d[10], objects: d[13] };
}
/** A Matroska ASS/SSA header (CodecPrivate) with its [Events] section and Format line. */
function withEvents(h: string) {
  h = h.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  if (!/\[Events\]/i.test(h)) h += "\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text";
  else if (!/\[Events\][^[]*Format:/i.test(h)) h += "\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text";
  return h + "\n";
}
