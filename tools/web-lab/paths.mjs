import { serve, run } from "./cdp.mjs"; import fs from "node:fs";
import { FILMS_DIR, TC } from "./where.mjs";
fs.mkdirSync("out", { recursive: true });
const { srv, port } = await serve(import.meta.dirname, { mounts: { "/clips/": TC + "/clips/" }, onPost: (p, b) => fs.writeFileSync("out/" + p.split("/").pop() + ".json", b) });
const jobs = process.argv[2] ? JSON.parse(process.argv[2]) : [["hdr_hw", "chrome", "/clips/hdr10_p3_1000.mkv", "prefer-hardware"]];
for (const [name, browser, f, hw, cs] of jobs) { try { const r = await run(`http://localhost:${port}/paths.html?name=${name}&f=${f}&hw=${hw}${cs ? "&cs=" + encodeURIComponent(JSON.stringify(cs)) : ""}`, { browser, headless: false, timeout: 60000 }); console.log(name, JSON.stringify(r)); } catch (e) { console.log(name, "ERR", e.message); } }
srv.close(); process.exit(0);
