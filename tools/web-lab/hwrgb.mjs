// node hwrgb.mjs FILE_URLPATH TIME OUT [codec]
import { serve, run } from "./cdp.mjs"; import fs from "node:fs";
import { FILMS_DIR, TC } from "./where.mjs";
const [f, t, out, codec = "", cs = ""] = process.argv.slice(2); fs.mkdirSync(out, { recursive: true });
const { srv, port } = await serve(import.meta.dirname, { mounts: { "/clips/": TC + "/clips/", "/media/": FILMS_DIR + "/" }, onPost: (p, b) => fs.writeFileSync(`${out}/${p.split("/").pop()}.raw`, b) });
try { console.log(JSON.stringify(await run(`http://localhost:${port}/hwrgb.html?` + new URLSearchParams({ f, t, codec, cs }), { browser: "chrome", headless: false, timeout: 90000 }))); } catch (e) { console.log("ERR", e.message); }
srv.close(); process.exit(0);
