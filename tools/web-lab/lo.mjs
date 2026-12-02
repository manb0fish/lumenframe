import http from "node:http"; import fs from "node:fs"; import { run } from "./cdp.mjs";
const S = 24883200, N = 60, b = Buffer.alloc(S, 7);
const srv = http.createServer(async (q, r) => { if (q.url === "/stream") { r.setHeader("Content-Type", "application/octet-stream"); r.setHeader("Content-Length", S * N); for (let i = 0; i < N; i++) if (!r.write(b)) await new Promise(k => r.once("drain", k)); r.end(); } else { r.setHeader("Content-Type", "text/html"); r.end(fs.readFileSync("lo.html")); } });
srv.listen(0, "127.0.0.1", async () => { console.log(JSON.stringify(await run(`http://localhost:${srv.address().port}/`, { headless: false, timeout: 60000 }))); process.exit(0); });
