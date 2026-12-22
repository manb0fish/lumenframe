// Debanding switched while playing: its shaders compile while frames go on as they were (0.6 s added to every pipeline here,
// so a frame that waited for them would be missed), and the last of several quick switches is the one that stays.
// node tests/e2e/deband.mjs
import { launch, sleep } from "./harness.mjs";

const SLOW = `{ const make = GPUDevice.prototype.createComputePipelineAsync; GPUDevice.prototype.createComputePipelineAsync = async function (d) { await new Promise(r => setTimeout(r, 600)); return make.call(this, d); }; }\n`;
const b = await launch({ width: 1280, height: 720 }), p = b.page;
let failed = 0;
const check = (ok, name, info) => { if (!ok) failed++; console.log(ok ? "  ok  " : "  FAIL", name, JSON.stringify(info)); };
await b.ctx.route(/render(-lean)?\.worker[^/]*\.js/, async r => { const res = await r.fetch(); await r.fulfill({ response: res, body: SLOW + await res.text() }); });
const render = () => p.evaluate(async () => { const r = (await player.stats()).render; return { dropped: r.dropped, shown: r.shown, deband: !!r.deband, errors: r.errors }; });
/** Switches in turn, 150 ms apart, then the state after ms. */
const change = async (states, ms) => {
  const a = await render(), t = Date.now(); let onAt = null;
  for (const on of states) { await p.evaluate(v => { player.deband = v; }, on); await sleep(150); }
  while (Date.now() - t < ms) { if (onAt === null && (await render()).deband) onAt = Date.now() - t; await sleep(40); }
  const z = await render();
  return { deband: z.deband, onAt, dropped: z.dropped - a.dropped, shown: z.shown - a.shown, errors: z.errors };
};
for (const lean of [false, true]) for (const path of ["hardware", "software"]) {
  const name = `${path}${lean ? ", lean" : ""}`;
  await p.evaluate(async ([path, lean]) => {
    document.querySelector("#app").dataset.state = "playing";
    player.pause(); player.deband = false; await player.setLean(lean); player.src = ""; await player.setPath(path);
    await player.open({ url: new URL("/media/sync1080.mp4", location.href).href }, 10); await player.play();
  }, [path, lean]);
  await sleep(2500);
  const off = await change([true, false], 1500);
  check(!off.deband && off.onAt === null && off.shown > 20, `${name}: on and off again while compiling stays off`, off);
  // a new player element's worth of shaders is compiled only once: the switch that waits for them is measured on a fresh renderer
  await p.evaluate(async lean => { player.pause(); await player.setLean(!lean); await player.setLean(lean); await player.play(); }, lean);
  await sleep(2500);
  const on = await change([true, false, true], 1800);
  check(on.deband && on.onAt > 500 && on.dropped <= 2 && !on.errors.length, `${name}: no frames missed while the shaders compile`, on);
}
await p.evaluate(() => { player.deband = false; });
await b.close();
console.log("page errors:", b.errors, failed || b.errors.length ? `FAILED ${failed}` : "PASSED");
process.exitCode = failed || b.errors.length ? 1 : 0;
