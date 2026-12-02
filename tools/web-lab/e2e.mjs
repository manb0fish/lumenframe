import { serve, run } from "./cdp.mjs"; import fs from "node:fs";
import { FILMS_DIR, TC } from "./where.mjs";
const outd = process.argv[3] ?? "out"; fs.mkdirSync(outd, { recursive: true });
const { srv, port } = await serve(import.meta.dirname, { mounts: { "/clips/": TC + "/clips/", "/media/": FILMS_DIR + "/", "/wasm/": TC + "/web/wasm/", "/rec/": TC + "/web/rec/real/" + (process.argv[3] ?? "hdr10") + "/" }, onPost: (p, b) => fs.writeFileSync(outd + "/" + p.split("/").pop() + ".raw", b) });
for (const j of JSON.parse(process.argv[2])) { try { const r = await run(`http://localhost:${port}/e2e.html?` + new URLSearchParams(j), { browser: "chrome", headless: false, timeout: 100000 }); console.log(JSON.stringify({ f: j.f.slice(-24), ...r })); } catch (e) { console.log(j.f, "ERR", e.message); } }
srv.close(); process.exit(0);
