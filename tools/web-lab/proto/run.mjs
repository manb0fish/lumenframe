// node run.mjs REC_DIR FRAME OUT_DIR [query]
import { serve, run } from "../cdp.mjs"; import fs from "node:fs";
const [rec, frame, out, query = ""] = process.argv.slice(2); fs.mkdirSync(out, { recursive: true });
const { srv, port } = await serve(import.meta.dirname, { mounts: { "/rec/": rec + "/", "/rgb8/": (process.env.RGB8 ?? ".") + "/" }, onPost: (p, b, u) => {
  const [w, h, bpp] = ["w", "h", "bpp"].map(k => u.searchParams.get(k)); let hd = `{'descr': '<f${bpp / 4}', 'fortran_order': False, 'shape': (${h}, ${w}, 4), }`; hd += " ".repeat(63 - (hd.length + 10) % 64) + "\n";
  const l = Buffer.alloc(10); l.write("\x93NUMPY\x01\x00", "latin1"); l.writeUInt16LE(hd.length, 8); fs.writeFileSync(`${out}/${p.split("/").pop()}.npy`, Buffer.concat([l, Buffer.from(hd, "latin1"), b])); } });
try { console.log(JSON.stringify(await run(`http://localhost:${port}/run.html?frame=${frame}&${query}`, { browser: "chrome", headless: false, timeout: 100000 }))); } catch (e) { console.log("ERR", e.message); }
srv.close(); process.exit(0);
