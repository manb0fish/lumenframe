// Production server: the built player plus local media. node server/serve.mjs [port]
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { faults, mediaMiddleware } from "./media.mjs";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".map": "application/json", ".woff2": "font/woff2" };

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
/** f lies in dir (a plain prefix test would also let through a sibling such as dist-old). */
function inside(f, dir) {
  const rel = path.relative(path.resolve(dir), path.resolve(f));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
export function serve({ port = 0, root = path.join(import.meta.dirname, "..", "dist"), allowFaults = false, mounts = {}, onPost } = {}) {
  const media = mediaMiddleware({ allowFaults });
  const srv = http.createServer((q, r) => {
    // Only pages on this machine's own names: a web page whose domain is pointed at 127.0.0.1 (DNS rebinding) would
    // otherwise count as this origin and could read the media list and files.
    if (!LOCAL_HOST.test(q.headers.host ?? "")) { r.statusCode = 421; return r.end("wrong host"); }
    r.setHeader("X-Content-Type-Options", "nosniff");
    r.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    r.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    media(q, r, () => {
      let p;
      try { p = decodeURIComponent(new URL(q.url, "http://x").pathname); } catch { r.statusCode = 400; return r.end("bad request"); }
      if (q.method === "POST" && onPost) { const c = []; q.on("data", d => c.push(d)); q.on("end", () => { onPost(p, Buffer.concat(c)); r.end("ok"); }); return; }
      if (allowFaults && faults.block && p.includes(faults.block)) { r.statusCode = 404; return r.end(); }
      if (p.endsWith("/")) p += "index.html";
      let f = path.join(root, p);
      for (const [k, v] of Object.entries(mounts)) if (p.startsWith(k)) f = path.join(v, p.slice(k.length));
      if (!inside(f, root) && !Object.values(mounts).some(m => inside(f, m))) { r.statusCode = 403; return r.end(); }
      fs.readFile(f, (e, d) => {
        if (e) { r.statusCode = 404; return r.end("not found"); }
        r.setHeader("Content-Type", MIME[path.extname(f)] ?? "application/octet-stream");
        r.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        r.end(d);
      });
    }).catch(() => r.destroy());
  });
  return new Promise(res => srv.listen(port, "127.0.0.1", () => res({ srv, port: srv.address().port, close: () => { srv.closeAllConnections(); srv.close(); } })));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { port } = await serve({ port: Number(process.argv[2] ?? 8080) });
  console.log(`http://localhost:${port}/`);
}
