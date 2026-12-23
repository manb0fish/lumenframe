// Every hardware frame becomes an external texture, which keeps 64 KB of GPU memory until it is garbage collected (src/color/external.ts):
// they must not pile up, with few or many small objects made beside them (the frame queue off or on), nor while the window is resized.
// Counted here, not measured: how many are alive. Before external.ts: up to 1800. node tests/e2e/external.mjs
import { launch, open, sleep } from "./harness.mjs";

const b = await launch({ width: 1280, height: 800 }), p = b.page, MOST = 512 + 250; // the limit, and what comes while the collection runs
const WATCH = `{ const refs = [], P = GPUDevice.prototype, make = P.importExternalTexture; let made = 0, most = 0;
P.importExternalTexture = function (d) { const t = make.call(this, d); made++; refs.push(new WeakRef(t)); return t; };
setInterval(() => { for (let i = refs.length; i--;) if (!refs[i].deref()) { refs[i] = refs[refs.length - 1]; refs.pop(); } most = Math.max(most, refs.length); console.log("EXTERNAL " + JSON.stringify([made, refs.length, most])); }, 250); }\n`;
let seen = [0, 0, 0], failed = 0;
p.on("console", m => { if (m.text().startsWith("EXTERNAL ")) seen = JSON.parse(m.text().slice(9)); });
await b.ctx.route(/render(-lean)?\.worker[^/]*\.js$/, async r => { const res = await r.fetch(); await r.fulfill({ response: res, body: WATCH + await res.text() }); });
for (const [lean, queue, resize] of [[true, 0, false], [false, 0, false], [true, 3, true], [false, 3, true]]) {
  await p.evaluate(q => { globalThis.__lumenframeTest = { pacing: { queue: q } }; }, queue);
  await p.evaluate(l => player.setLean(l), lean);
  await open(p, "hevc60.mkv", "hardware", 0);
  await p.evaluate(async l => { if (player.lean !== l) await player.setLean(l); player.loop = true; player.playbackRate = 2; await player.play(); }, lean);
  seen = [0, 0, 0];
  for (let k = 0; k < 40 && seen[0] < 1700; k++) { if (resize) await p.setViewportSize(k % 2 ? { width: 1280, height: 800 } : { width: 640, height: 400 }); await sleep(500); }
  const [made, alive, most] = seen, dropped = await p.evaluate(async () => { const r = (await player.stats(false)).render; return r.dropped; }), ok = made > 1200 && most <= MOST;
  if (!ok) failed++;
  console.log(ok ? "  ok  " : "  FAIL", `${lean ? "low GPU memory" : "standard"}, frame queue ${queue ? "on, window resized" : "off"}: external textures do not pile up`, JSON.stringify({ made, alive, most, dropped }));
}
console.log(failed ? `FAILED ${failed}` : "PASSED");
await b.close();
process.exit(failed ? 1 : 0);
