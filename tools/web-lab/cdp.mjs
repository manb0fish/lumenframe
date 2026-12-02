// Minimal test driver: serves a folder on localhost, runs a page in a throwaway
// browser profile over the DevTools protocol, and returns window.__result.
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { spawn } from "node:child_process";
const EXE = { chrome: "C:/Program Files/Google/Chrome/Application/chrome.exe", edge: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" };
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wgsl": "text/plain", ".wasm": "application/wasm", ".mp4": "video/mp4", ".npy": "application/octet-stream" };
export function serve(root, { mounts = {}, onPost } = {}) {
  const srv = http.createServer((q, r) => {
    const u = new URL(q.url, "http://x"); let p = decodeURIComponent(u.pathname);
    r.setHeader("Cross-Origin-Opener-Policy", "same-origin"); r.setHeader("Cross-Origin-Embedder-Policy", "require-corp"); r.setHeader("Cache-Control", "no-store");
    if (q.method === "POST") { const c = []; q.on("data", d => c.push(d)); q.on("end", () => { onPost?.(p, Buffer.concat(c), u); r.end("ok"); }); return; }
    let f = path.join(root, p); for (const [k, v] of Object.entries(mounts)) if (p.startsWith(k)) f = path.join(v, p.slice(k.length));
    let st; try { st = fs.statSync(f); } catch { r.statusCode = 404; return r.end(); }
    r.setHeader("Content-Type", MIME[path.extname(f)] ?? "application/octet-stream"); r.setHeader("Accept-Ranges", "bytes");
    const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range ?? "");
    if (m) { const a = +m[1], b = m[2] ? +m[2] : st.size - 1; r.statusCode = 206; r.setHeader("Content-Range", `bytes ${a}-${b}/${st.size}`); r.setHeader("Content-Length", b - a + 1); return fs.createReadStream(f, { start: a, end: b }).pipe(r); }
    r.setHeader("Content-Length", st.size); fs.createReadStream(f).pipe(r);
  });
  return new Promise(res => srv.listen(0, "127.0.0.1", () => res({ srv, port: srv.address().port })));
}
export async function run(url, { browser = "chrome", headless = true, args = [], timeout = 60000, log = true } = {}) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), "lab-"));
  const ch = spawn(EXE[browser], [`--user-data-dir=${prof}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--autoplay-policy=no-user-gesture-required",
    ...(headless ? ["--headless=new"] : ["--window-size=1280,800"]), ...args, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let err = ""; const ws = await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("no devtools: " + err.slice(-400))), 20000); ch.stderr.on("data", d => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) { clearTimeout(t); res(m[1]); } }); });
  const port = new URL(ws).port; let out, e;
  try {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); const s = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
    await new Promise(r => s.onopen = r); let id = 0; const pend = new Map();
    s.onmessage = m => { const d = JSON.parse(m.data); if (d.id) { pend.get(d.id)?.(d); pend.delete(d.id); }
      else if (log && d.method === "Runtime.consoleAPICalled") console.log("  [page]", ...d.params.args.map(a => a.value ?? a.description));
      else if (d.method === "Runtime.exceptionThrown") console.log("  [exception]", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); };
    const cmd = (method, params = {}) => new Promise(r => { pend.set(++id, r); s.send(JSON.stringify({ id, method, params })); });
    await cmd("Runtime.enable"); await cmd("Page.enable"); await cmd("Page.navigate", { url });
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { await new Promise(r => setTimeout(r, 150)); const r = await cmd("Runtime.evaluate", { expression: "window.__result === undefined ? undefined : JSON.stringify(window.__result)", returnByValue: true }); if (r.result?.result?.value) { out = JSON.parse(r.result.result.value); break; } }
    if (out === undefined) e = new Error("timeout");
    await cmd("Browser.close").catch(() => {}); s.close();
  } catch (x) { e = x; }
  ch.kill(); await new Promise(r => setTimeout(r, 400)); try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
  if (e) throw e; return out;
}
