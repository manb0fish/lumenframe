// Production server: the built player plus local media. node server/serve.mjs [port]
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { faults, mediaMiddleware } from "./media.mjs";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".map": "application/json" };

export function serve({ port = 0, root = path.join(import.meta.dirname, "..", "dist"), allowFaults = false, mounts = {}, onPost } = {}) {
  const media = mediaMiddleware({ allowFaults });
  const srv = http.createServer((q, r) => {
    r.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    r.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    media(q, r, () => {
      let p = decodeURIComponent(new URL(q.url, "http://x").pathname);
      if (q.method === "POST" && onPost) { const c = []; q.on("data", d => c.push(d)); q.on("end", () => { onPost(p, Buffer.concat(c)); r.end("ok"); }); return; }
      if (allowFaults && faults.block && p.includes(faults.block)) { r.statusCode = 404; return r.end(); }
      if (p.endsWith("/")) p += "index.html";
      let f = path.join(root, p);
      for (const [k, v] of Object.entries(mounts)) if (p.startsWith(k)) f = path.join(v, p.slice(k.length));
      if (!path.resolve(f).startsWith(path.resolve(root)) && !Object.values(mounts).some(m => path.resolve(f).startsWith(path.resolve(m)))) { r.statusCode = 403; return r.end(); }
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
