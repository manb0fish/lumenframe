// Text subtitles: SRT, WebVTT, and the text of Matroska/MP4 subtitle packets, parsed into cues that the DOM renderer
// (view.ts) shows. Markup is parsed into runs here; nothing is ever written as HTML.

/** A piece of text with one style. */
export interface Run { text: string; i?: true; b?: true; u?: true; s?: true; color?: string }
/**
 * A cue: shown from start (inclusive) to end (exclusive), in seconds of the media. an: where, as ASS's numpad
 * alignment (1 bottom left, 2 bottom center, 8 top center, ...).
 */
export interface TextCue { start: number; end: number; lines: Run[][]; an: number }

/** What old subtitle files in a language are mostly written in. */
const LEGACY: Record<string, string> = Object.fromEntries(Object.entries({
  "windows-1250": "pl cs sk hu hr sl ro bs", "windows-1251": "ru uk bg mk be sr", "windows-1253": "el", "windows-1254": "tr", "windows-1255": "he", "windows-1256": "ar fa ur",
  "windows-1257": "lt lv et", "windows-1258": "vi", "windows-874": "th", shift_jis: "ja", "euc-kr": "ko", gb18030: "zh",
}).flatMap(([enc, langs]) => langs.split(" ").map(l => [l, enc])));
/**
 * Text of a file or packet: UTF-8 or UTF-16 by byte-order mark; UTF-8 without one, also with a few bad bytes; else the
 * usual old encoding of its language (two letters, from the file's name), or Windows-1252.
 */
export function decodeText(b: Uint8Array, language = ""): string {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder("utf-8").decode(b.subarray(3));
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b.subarray(2));
  try { return new TextDecoder("utf-8", { fatal: true }).decode(b); } catch { /* not all of it is */ }
  const s = new TextDecoder("utf-8").decode(b), bad = s.match(/\uFFFD/g)?.length ?? 0;
  if ((s.match(/[^\x00-\x7F\uFFFD]/g)?.length ?? 0) >= 10 * bad) return s;
  // A word of the title can look like a language (Space.Jam.srt), and Serbian is written in Latin letters too: a script of its own shows in the bytes
  // of the bytes: its letters stand next to each other, accents alone. Not by their share: English lines and tags count for nothing.
  let high = 0, joined = 0;
  b.forEach((c, k) => { if (c > 127) { high++; if (b[k - 1] > 127 || b[k + 1] > 127) joined++; } });
  const enc = LEGACY[language.toLowerCase()] ?? "windows-1252";
  return new TextDecoder(/125[02478]$/.test(enc) || 2 * joined > high ? enc : "windows-1252").decode(b);
}

export type TextFormat = "srt" | "vtt" | "ass";
/** The format of a subtitle file, from its text (names lie: .txt, .sub). Null: not one of these. */
export function sniffFormat(text: string): TextFormat | null {
  const t = text.replace(/^\uFEFF/, "").trimStart();
  if (/^WEBVTT(\s|$)/.test(t)) return "vtt";
  if (/^\[Script Info\]/i.test(t)) return "ass";
  if (/\d+:\d\d:\d\d[,.]\d{1,3}\s*-->\s*\d+:\d\d:\d\d[,.]\d{1,3}/.test(t.slice(0, 4000))) return "srt";
  return null;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", lrm: "\u200e", rlm: "\u200f" };
const entities = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
  return ENTITIES[e.toLowerCase()] ?? m;
});
/** SSA's legacy \a (1-3 bottom, 5-7 top, 9-11 middle) as \an. */
const legacyAn = (a: number) => a >= 9 ? a - 5 : a >= 5 ? a + 2 : a;
/** An ASS colour (&HBBGGRR&) as CSS. */
const assColor = (h: string) => { const v = h.replace(/[&Hh]/g, "").padStart(6, "0").slice(-6); return `#${v.slice(4, 6)}${v.slice(2, 4)}${v.slice(0, 2)}`; };

interface Style { i?: true; b?: true; u?: true; s?: true; color?: string }
class Builder {
  lines: Run[][] = [[]];
  an = 2;
  style: Style = {};
  colors: (string | undefined)[] = [];
  text(t: string) {
    if (!t) return;
    const line = this.lines[this.lines.length - 1], last = line[line.length - 1], s = this.style;
    if (last && last.i === s.i && last.b === s.b && last.u === s.u && last.s === s.s && last.color === s.color) last.text += t;
    else line.push({ text: t, ...s });
  }
  newline() { this.lines.push([]); }
  set(k: "i" | "b" | "u" | "s", on: boolean) { const s = { ...this.style }; if (on) s[k] = true; else delete s[k]; this.style = s; }
  color(c: string | undefined) { const s = { ...this.style }; if (c) s.color = c; else delete s.color; this.style = s; }
  done(start: number, end: number): TextCue | null {
    const lines = this.lines.map(l => l.filter(r => r.text)).filter((l, k, all) => l.length || (k > 0 && k < all.length - 1));
    while (lines.length && !lines[lines.length - 1].length) lines.pop();
    return lines.length && end > start ? { start, end, lines, an: this.an } : null;
  }
}
/** An ASS override block ({\an8\i1}) inside text subtitles: position and the basic styles; everything else is dropped. */
function overrides(b: Builder, block: string) {
  for (const m of block.matchAll(/\\(an|a|i|b|u|s|c|1c)(?![a-z])(&H[0-9a-fA-F]+&?|\d*)/g)) {
    const [, tag, v] = m, n = Number(v);
    if (tag === "an" && n >= 1 && n <= 9) b.an = n;
    else if (tag === "a" && n >= 1 && n <= 11) b.an = legacyAn(n);
    else if (tag === "c" || tag === "1c") b.color(v.startsWith("&H") ? assColor(v) : undefined);
    else if (tag === "i" || tag === "u" || tag === "s") b.set(tag, n === 1);
    else if (tag === "b") b.set("b", n === 1 || n >= 500);
  }
}

/**
 * The text of an SRT cue or a Matroska S_TEXT/UTF8 packet: <i> <b> <u> <s> <font color>, ASS overrides in braces
 * ({\an8} is common), \N line breaks, HTML entities. Unknown tags are dropped, their text kept.
 */
export function markupCue(start: number, end: number, text: string): TextCue | null {
  const b = new Builder();
  for (const tok of text.replace(/\r\n?/g, "\n").trim().split(/(<[^<>]*>|\{[^{}]*\\[^{}]*\}|\\[Nnh]|\n)/)) {
    if (!tok) continue;
    if (tok === "\n" || tok === "\\N") { b.newline(); continue; }
    if (tok === "\\n") { b.text(" "); continue; }
    if (tok === "\\h") { b.text("\u00a0"); continue; }
    if (/^\{[^{}]*\\[^{}]*\}$/.test(tok)) { overrides(b, tok); continue; } // only blocks with a tag: "{music}" is text
    const tag = /^<\s*(\/?)\s*([a-z]+)([^>]*)>$/i.exec(tok);
    if (!tag) { b.text(entities(tok)); continue; }
    const [, close, name, attrs] = tag, n = name.toLowerCase();
    if (n === "i" || n === "b" || n === "u" || n === "s") b.set(n, !close);
    else if (n === "font") {
      if (close) b.color(b.colors.pop());
      else { b.colors.push(b.style.color); const c = /color\s*=\s*["']?([#\w]+)/i.exec(attrs)?.[1]; if (c) b.color(/^[0-9a-f]{6}$/i.test(c) ? "#" + c : c); }
    } else if (n === "br") b.newline();
  }
  return b.done(start, end);
}

/** WebVTT cue text: <c.class>, <i>, <b>, <u>, <v>, <lang>, <ruby>, timestamps; classes give the default colours. */
const VTT_COLORS = new Set(["white", "lime", "cyan", "red", "yellow", "magenta", "blue", "black"]);
export function vttCue(start: number, end: number, text: string, an = 2): TextCue | null {
  const b = new Builder();
  let ruby = false;
  b.an = an;
  for (const tok of text.replace(/\r\n?/g, "\n").split(/(<[^<>]*>|\n)/)) {
    if (!tok) continue;
    if (tok === "\n") { b.newline(); continue; }
    const tag = /^<\s*(\/?)([a-z]+)([^>]*)>$/i.exec(tok);
    if (!tag) { if (!ruby && !/^<[\d:.]+>$/.test(tok)) b.text(entities(tok)); continue; }
    const [, close, name, rest] = tag, n = name.toLowerCase();
    if (n === "i" || n === "b" || n === "u") b.set(n, !close);
    else if (n === "rt") ruby = !close;
    else if (n === "ruby") ruby = false;
    else if (n === "c") {
      if (close) b.color(b.colors.pop());
      else { b.colors.push(b.style.color); const c = rest.split(".").map(x => x.trim()).find(x => VTT_COLORS.has(x)); if (c) b.color(c); }
    }
    // rt (ruby text) would need layout of its own: its text is dropped, the base text kept
  }
  return b.done(start, end);
}

const SRT_TIME = /(\d+):(\d\d):(\d\d)(?:[,.](\d{1,3}))?\s*-->\s*(\d+):(\d\d):(\d\d)(?:[,.](\d{1,3}))?/;
const secs = (h: string, m: string, s: string, f = "0") => +h * 3600 + +m * 60 + +s + +f.padEnd(3, "0") / 1000;
/** SRT, tolerant: index lines may be missing or wrong, blank lines may be missing between cues, or be inside one: a cue goes on to the next timing line. */
export function parseSrt(text: string): TextCue[] {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n"), out: TextCue[] = [];
  for (let k = 0; k < lines.length; k++) {
    const m = SRT_TIME.exec(lines[k]);
    if (!m) continue;
    const body: string[] = [];
    let j = k + 1;
    for (; j < lines.length && !/^\s*\d.*-->/.test(lines[j]); j++) body.push(lines[j]); // also a timing line that cannot be read ends it, but not an arrow in the text
    let n = body.length - 1; // the next cue's number: right before its timing, or alone after a blank line
    while (n > 0 && !body[n].trim()) n--;
    if (/^\s*\d+\s*$/.test(body[n] ?? "") && (n > 0 && !body[n - 1].trim() || j < lines.length && n === body.length - 1)) body.length = n;
    const c = markupCue(secs(m[1], m[2], m[3], m[4]), secs(m[5], m[6], m[7], m[8]), body.filter(l => l.trim()).join("\n"));
    if (c) out.push(c);
    k = j - 1;
  }
  return out;
}

const VTT_TIME = /^\s*((?:\d+:)?\d\d:\d\d[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d\d:\d\d[.,]\d{1,3})(.*)$/;
const vttSecs = (t: string) => t.replace(",", ".").split(":").reduce((a, x) => a * 60 + Number(x), 0);
/** Where a WebVTT cue goes, from its settings: line (top or bottom) and align (left, center, right). */
function vttPlace(settings: string): number {
  let top = false, h = 2;
  for (const s of settings.trim().split(/\s+/)) {
    const [k, v] = s.split(":");
    if (k === "line" && v) { const x = v.split(",")[0]; top = x.endsWith("%") ? parseFloat(x) < 50 : Number(x) >= 0 && Number(x) < 8; } // line numbers count from the top, about 16 of them
    else if (k === "align") h = v === "start" || v === "left" ? 1 : v === "end" || v === "right" ? 3 : 2;
  }
  return top ? h + 6 : h;
}
export function parseVtt(text: string): TextCue[] {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n"), out: TextCue[] = [], blank = (l: string | undefined) => !l?.trim();
  for (let k = 0; k < lines.length; k++) {
    if (blank(lines[k - 1]) && /^(NOTE|STYLE|REGION)\b/.test(lines[k])) { while (!blank(lines[k])) k++; continue; }
    const m = VTT_TIME.exec(lines[k]);
    if (!m) continue;
    let j = k + 1; // to a blank line, or the next timing line where the blank one is missing
    while (j < lines.length && lines[j] !== "" && (j === k + 1 || !blank(lines[j])) && !VTT_TIME.test(lines[j])) j++; // a first line of one space: YouTube's automatic captions
    const c = vttCue(vttSecs(m[1]), vttSecs(m[2]), lines.slice(blank(lines[k + 1]) ? k + 2 : k + 1, j).join("\n"), vttPlace(m[3]));
    if (c) out.push(c);
    k = j - 1;
  }
  return out;
}

/** Every cue on screen at a time (overlapping ones too), in start order; cues can be added in any order. */
export class CueIndex {
  private cues: TextCue[] = [];
  private maxEnd: number[] = [];
  get size() { return this.cues.length; }
  add(cues: TextCue[]) {
    if (!cues.length) return;
    const inOrder = !this.cues.length || cues[0].start >= this.cues[this.cues.length - 1].start;
    for (const c of cues) this.cues.push(c); // a spread of 125,000 is too many arguments
    if (!inOrder || cues.some((c, k) => k && c.start < cues[k - 1].start)) this.cues.sort((a, b) => a.start - b.start || a.end - b.end);
    let m = -Infinity;
    this.maxEnd = this.cues.map(c => (m = Math.max(m, c.end)));
  }
  at(t: number): TextCue[] {
    let lo = 0, hi = this.cues.length - 1, last = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (this.cues[mid].start <= t) { last = mid; lo = mid + 1; } else hi = mid - 1; }
    const out: TextCue[] = [];
    for (let k = last; k >= 0 && this.maxEnd[k] > t; k--) if (this.cues[k].end > t) out.push(this.cues[k]);
    return out.reverse();
  }
}
