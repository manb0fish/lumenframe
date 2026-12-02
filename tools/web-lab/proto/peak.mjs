import { serve, run } from "../cdp.mjs";
const { srv, port } = await serve(import.meta.dirname, { mounts: { "/rec/": process.argv[2] + "/" } });
try { console.log(JSON.stringify(await run(`http://localhost:${port}/peak.html`, { browser: process.argv[3] ?? "chrome", headless: false, timeout: 100000 })).replaceAll('},"', '},\n"')); } catch (e) { console.log("ERR", e.message); }
srv.close(); process.exit(0);
