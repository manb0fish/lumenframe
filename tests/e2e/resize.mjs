// After a resize the render worker's garbage is collected soon (src/canvas/reclaim.ts), or GPU memory from before it stays: on real
// hardware up to 27 MB each time a window was made small and large again. The test VM does not count that memory; what shows here is
// whether the canvas textures of the frames before the resize, which nothing holds any more, are gone. Without reclaim.ts nearly all
// are still there after 3 s, unless a collection happens to come by itself. node tests/e2e/resize.mjs
import { launch, open, sleep } from "./harness.mjs";

const b = await launch({ width: 1280, height: 800 }), p = b.page;
const WATCH = `{ const refs = [], P = GPUCanvasContext.prototype, get = P.getCurrentTexture; let last = null, on = true;
P.getCurrentTexture = function () { const t = get.call(this); if (on && t !== last) refs.push(new WeakRef(t)); last = on ? t : null; return t; };
new BroadcastChannel("watch").onmessage = e => { if (e.data === "stop") on = false; else if (e.data === "ask") new BroadcastChannel("watched").postMessage([refs.length, refs.filter(r => r.deref()).length]); }; }\n`;
await b.ctx.route(/render(-lean)?\.worker[^/]*\.js$/, async r => { const res = await r.fetch(); await r.fulfill({ response: res, body: WATCH + await res.text() }); });
const say = m => p.evaluate(m => { new BroadcastChannel("watch").postMessage(m); }, m);
const ask = () => p.evaluate(() => new Promise((r, j) => { const c = new BroadcastChannel("watched"); c.onmessage = e => { c.close(); r(e.data); }; new BroadcastChannel("watch").postMessage("ask"); setTimeout(() => j(new Error("the render worker does not answer")), 3000); }));
let failed = 0;
for (const [lean, path] of [[false, "hardware"], [true, "hardware"], [false, "software"], [true, "software"]]) {
  await p.evaluate(l => player.setLean(l), lean);
  await open(p, "sync4k.mkv", path, 5);
  await p.evaluate(async l => { if (player.lean !== l) await player.setLean(l); await player.play(); }, lean);
  await sleep(3000);
  await p.setViewportSize({ width: 640, height: 400 }); await sleep(100); await p.setViewportSize({ width: 1280, height: 800 });
  await sleep(100); await say("stop");
  const [made, before] = await ask(); await sleep(3000); const [, after] = await ask();
  const playing = await p.evaluate(async () => { const a = player.currentTime; await new Promise(r => setTimeout(r, 300)); return player.currentTime > a && !player.error; });
  const ok = before > 30 && after <= 5 && playing;
  if (!ok) failed++;
  console.log(ok ? "  ok  " : "  FAIL", `${path}${lean ? ", low GPU memory" : ""}: old frames' textures gone after a resize`, JSON.stringify({ made, before, after, playing }));
}
console.log(failed ? `${failed} FAILED` : "PASSED");
await b.close();
process.exit(failed ? 1 : 0);
