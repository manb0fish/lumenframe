import { serve, run } from "./cdp.mjs";
const { srv, port } = await serve(import.meta.dirname);
for (const [b, h] of [["chrome", false], ["chrome", true], ["edge", false]]) {
  try { const r = await run(`http://localhost:${port}/caps.html`, { browser: b, headless: h, timeout: 40000 }); console.log("=====", b, h ? "headless" : "window"); if (b === "chrome" && !h) console.log(JSON.stringify(r, null, 1)); else console.log(JSON.stringify({ gpu: r.gpu?.info, n: r.gpu?.features?.length, hevc: r.codecs["hevc main10"], dv: r.codecs["dv p5 dvh1"], canvas: r.canvas, display: r.display })); } catch (e) { console.log(b, h, "ERR", e.message); }
}
srv.close(); process.exit(0);
