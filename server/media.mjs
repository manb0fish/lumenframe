// Serves local media with byte ranges, and can imitate bad networks for the tests.
// MEDIA_DIRS: directories separated by ";" (default: the Downloads\media folder). Files are available as /media/<name>.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TYPES = { ".mkv": "video/x-matroska", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".hevc": "video/hevc", ".ts": "video/mp2t" };
/** Subtitle files beside a video ("Film.mkv": "Film.srt", "Film.en.srt", "Film.eng.forced.ass", "Film.sup") are listed with it. */
const SUBS = { ".srt": "text/plain", ".vtt": "text/vtt", ".ass": "text/plain", ".ssa": "text/plain", ".sup": "application/octet-stream" };
export function mediaDirs() {
  const d = process.env.MEDIA_DIRS?.split(";").filter(Boolean) ?? [path.join(os.homedir(), "Downloads", "media"), path.join(import.meta.dirname, "..", "tests", "media")];
  return d.filter(x => fs.existsSync(x));
}
/**
 * Faults, adjustable at run time through POST /media-faults (tests only): bytes per second, latency (ms per request), failure
 * probability, stall; seek: ms per read at a new place (a request, or each range of a batch), as a hard disk.
 */
export const faults = { rate: 0, latency: 0, fail: 0, cut: 0, stallUntil: 0, block: "", seek: 0 };
export const counters = { requests: 0, bytes: 0, aborted: 0 };
/** Tests only: when an array, every media request is logged as { t, start, sent, aborted }. */
export const requestLog = { list: null };

function find(name) {
  if (!name || name === "." || name === ".." || /[\\/]/.test(name)) return null;
  for (const d of mediaDirs()) { const f = path.join(d, name); try { if (fs.statSync(f).isFile()) return f; } catch { /* not in this folder */ } }
  return null;
}
export function mediaMiddleware({ allowFaults = false } = {}) {
  return async (q, r, next) => {
    let u, p;
    try { u = new URL(q.url, "http://x"); p = decodeURIComponent(u.pathname); } catch { return next(); } // the server answers 400
    if (allowFaults && p === "/media-faults" && q.method === "POST") {
      let b = ""; for await (const c of q) b += c;
      Object.assign(faults, JSON.parse(b)); r.end(JSON.stringify({ faults, counters })); return;
    }
    if (p === "/media.json") {
      // an entry that cannot be read (a broken link, a file being moved) is left out rather than failing the whole list
      const list = mediaDirs().flatMap(d => {
        let names = [];
        try { names = fs.readdirSync(d); } catch { return []; }
        const subs = names.filter(f => SUBS[path.extname(f).toLowerCase()]);
        return names.filter(f => TYPES[path.extname(f).toLowerCase()]).flatMap(name => {
          const base = name.slice(0, -path.extname(name).length).toLowerCase();
          try { const st = fs.statSync(path.join(d, name)); if (!st.isFile()) return []; return [{ name, size: st.size, subs: subs.filter(s => s.toLowerCase().startsWith(base + ".")) }]; } catch { return []; }
        });
      });
      r.setHeader("Content-Type", "application/json"); r.setHeader("Cache-Control", "no-store"); r.end(JSON.stringify(list)); return;
    }
    if (!p.startsWith("/media/")) return next();
    const f = find(p.slice(7));
    if (!f) { r.statusCode = 404; r.end("not found"); return; }
    counters.requests++;
    if (faults.latency) await new Promise(x => setTimeout(x, faults.latency));
    if (faults.fail && Math.random() < faults.fail) { r.statusCode = 503; r.end("unavailable (simulated)"); return; }
    let size;
    try { size = fs.statSync(f).size; } catch { r.statusCode = 404; r.end("not found"); return; }
    const many = u.searchParams.get("lf-ranges");
    if (many !== null && q.method === "GET") return manyRanges(f, size, many, r);
    if (faults.seek) await new Promise(x => setTimeout(x, faults.seek));
    r.setHeader("Content-Type", TYPES[path.extname(f).toLowerCase()] ?? SUBS[path.extname(f).toLowerCase()] ?? "application/octet-stream");
    r.setHeader("Accept-Ranges", "bytes"); r.setHeader("Cache-Control", "no-store"); r.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const m = /bytes=(\d*)-(\d*)/.exec(q.headers.range ?? "");
    let a = 0, b = size - 1;
    if (m) {
      a = m[1] ? +m[1] : Math.max(0, size - +m[2]);
      b = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
      if (a >= size || a > b) { r.statusCode = 416; r.setHeader("Content-Range", `bytes */${size}`); r.end(); return; }
      r.statusCode = 206; r.setHeader("Content-Range", `bytes ${a}-${b}/${size}`);
    }
    r.setHeader("Content-Length", b - a + 1);
    if (q.method === "HEAD" || b < a) { r.end(); return; } // b < a: an empty file
    const s = fs.createReadStream(f, { start: a, end: b, highWaterMark: 256 << 10 });
    const closed = new Promise(x => r.once("close", x));
    r.on("close", () => { if (!r.writableFinished) counters.aborted++; s.destroy(); });
    s.on("error", () => r.destroy());
    let sent = 0;
    const entry = requestLog.list ? { t: Date.now(), start: a, end: b, sent: 0, aborted: false } : null;
    if (entry) { requestLog.list.push(entry); r.on("close", () => { entry.sent = sent; entry.aborted = !r.writableFinished; entry.closed = Date.now(); }); }
    const t0 = Date.now(), cutAt = faults.cut && Math.random() < faults.cut ? (1 << 20) * (1 + Math.random() * 8) : Infinity;
    try {
      for await (const c of s) {
        while (faults.stallUntil > Date.now()) await new Promise(x => setTimeout(x, 50));
        if (r.destroyed) return;
        sent += c.length; counters.bytes += c.length;
        if (!r.write(c)) await Promise.race([closed, new Promise(x => r.once("drain", x))]);
        if (sent > cutAt) { r.destroy(); return; }
        if (faults.rate) { const due = (sent / faults.rate) * 1000 - (Date.now() - t0); if (due > 4) await new Promise(x => setTimeout(x, due)); }
      }
    } catch { return; } // the client went away, or the file did
    r.end();
  };
}

/**
 * ?lf-ranges=a-b,c-d,...: several small ranges in one answer, read from one open file in file order (a subtitle track is
 * hundreds of 2 KiB blocks spread over a film; one request each cost an open and a round trip apiece on a NAS). The body is
 * the ranges one after another, X-Range-Lengths their lengths (shorter at the end of the file).
 */
async function manyRanges(f, size, spec, r) {
  const asked = spec.split(",").slice(0, 512).map(x => /^(\d+)-(\d+)$/.exec(x)).map(m => m && [+m[1], +m[2]]);
  if (!asked.length || asked.some(x => !x || x[0] > x[1] || x[1] - x[0] >= 1 << 20)) { r.statusCode = 400; r.end("bad ranges"); return; }
  if (asked.reduce((a, [p, e]) => a + e - p + 1, 0) > 16 << 20) { r.statusCode = 413; r.end("too much"); return; }
  const rs = asked.map(([p, e]) => [p, Math.min(e, size - 1)]); // past the end: shorter, or empty
  const parts = new Array(rs.length);
  let fh;
  try {
    fh = await fs.promises.open(f, "r");
    for (const k of rs.map((_, k) => k).sort((a, b) => rs[a][0] - rs[b][0])) {
      if (faults.seek) await new Promise(x => setTimeout(x, faults.seek));
      const [p, e] = rs[k], b = Buffer.alloc(Math.max(0, e - p + 1));
      const { bytesRead } = b.length ? await fh.read(b, 0, b.length, p) : { bytesRead: 0 };
      parts[k] = b.subarray(0, bytesRead);
    }
  } catch { if (!r.headersSent) { r.statusCode = 500; r.end("read failed"); } return; }
  finally { await fh?.close(); }
  const body = Buffer.concat(parts);
  counters.bytes += body.length;
  r.statusCode = 200;
  r.setHeader("Content-Type", "application/octet-stream"); r.setHeader("Cache-Control", "no-store"); r.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  r.setHeader("X-Range-Lengths", parts.map(b => b.length).join(",")); r.setHeader("Access-Control-Expose-Headers", "X-Range-Lengths");
  r.setHeader("Content-Length", body.length);
  r.end(body);
}
