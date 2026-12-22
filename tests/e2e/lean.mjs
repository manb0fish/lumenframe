// The lean renderer against the standard one, picture row by row: it works in bands, and a band's planes in
// strips (Renderer.stripPrepass), so a wrong margin shows in a few rows only, too few for precision.mjs's percentiles.
// Then its reason to exist: a smaller window never takes more GPU memory (a 4K film under 960 pixels wide once took 60 MB more).
// node tests/e2e/lean.mjs
import { FILMS, launch, open, sleep } from "./harness.mjs";

// Largest difference of a channel in any row, 1 = white. The same numbers unless planes are merged and scaled in one pass (up to
// 24 times smaller), whose 16-bit rounding differs: 0.009 in a few of a test pattern's strongest colors, 0.003 elsewhere. A
// strip one row short: 0.002 at the seams in SDR; in HDR the measured peak moves, and the whole picture with it.
const LIMIT = 0.0005, FUSED = 0.01;
const b = await launch({ width: 1280, height: 800 }), p = b.page;
let failed = 0;
// the render worker's live textures, in MB
const COUNT = `{ const live = new Map(), bytes = { rgba32float: 16, rgba16float: 8, rg32float: 8, r16uint: 2, r16float: 2, rg8uint: 2, r8uint: 1 }, P = GPUDevice.prototype, make = P.createTexture, end = GPUTexture.prototype.destroy;
P.createTexture = function (d) { const t = make.call(this, d); live.set(t, t.width * t.height * t.depthOrArrayLayers * (bytes[t.format] ?? 4)); return t; };
GPUTexture.prototype.destroy = function () { live.delete(this); return end.call(this); };
setInterval(() => console.log("TEXTURES " + [...live.values()].reduce((a, v) => a + v, 0) / 1e6), 200); }\n`;
let mb = 0;
p.on("console", m => { if (m.text().startsWith("TEXTURES ")) mb = Number(m.text().slice(9)); });
await b.ctx.route(/render-lean\.worker[^/]*\.js/, async r => { const res = await r.fetch(); await r.fulfill({ response: res, body: COUNT + await res.text() }); });
const files = [["sync4k.mkv", 30], ["pgs-hdr.mkv", 1], ["inband-pq.mkv", 1], ["hevc60.mkv", 1], ...(FILMS.dv ? [["Dolby Vision 5 film", 600, FILMS.dv]] : [])];
for (const path of ["hardware", "software"]) for (const [file, t, name = file] of files) {
  await p.evaluate(() => player.setLean(false));
  await open(p, name, path, t);
  // each size at which the lean renderer works differently: whole frame, fused with 16 to 2 columns a workgroup (mergeScaleCols), a low window, enlarged
  const sizes = await p.evaluate(() => { const v = player.info.video, w = v.width, h = v.height; return [[w, h], [w >> 1, h >> 1], [Math.round(w / 2.81), Math.round(h / 2.81)], [Math.ceil(w / 4), Math.round(h / 9)], [Math.round(w / 6.1), Math.round(h / 6.1)], [w >> 3, h >> 3], [Math.round(w / 12.7), Math.round(h / 12.7)], [Math.round(w / 21), Math.round(h / 21)], [Math.round(w / 30), Math.round(h / 30)], [Math.round(w * 1.25), Math.round(h * 1.25)]]; });
  const take = lean => p.evaluate(async ([lean, sizes]) => {
    if (player.lean !== lean) await player.setLean(lean);
    await new Promise(r => setTimeout(r, 500));
    globalThis.__caps ??= {};
    const out = __caps[lean] = [];
    for (const [w, h] of sizes) { const c = await player.engine.capture(w, h, true); out.push({ pts: c.pts, px: new Float32Array(c.data) }); }
  }, [lean, sizes]);
  await take(false); await take(true);
  const rows = await p.evaluate(([sizes, path]) => sizes.map(([w, h], k) => {
    const a = __caps.false[k], z = __caps.true[k];
    let max = 0, row = -1;
    for (let i = 0; i < a.px.length; i++) { const d = Math.abs(a.px[i] - z.px[i]); if (!(d <= max)) { max = d; row = Math.floor(i / 4 / w); } }
    return { size: `${w}x${h}`, fused: w < player.info.video.width, max: +max.toFixed(5), row, same: a.pts === z.pts && a.px.length === 4 * w * h && player.path === path };
  }), [sizes, path]);
  for (const r of rows) { const ok = r.same && r.max <= (r.fused ? FUSED : LIMIT); if (!ok) failed++; console.log(ok ? "  ok  " : "  FAIL", path, file, JSON.stringify(r)); }
}
for (const path of ["hardware", "software"]) for (const deband of [false, true]) {
  await p.evaluate(async d => { await player.setLean(true); player.deband = d; }, deband);
  await open(p, "sync4k.mkv", path, 5);
  await p.evaluate(async () => { if (!player.lean) await player.setLean(true); await player.play(); });
  const seen = [];
  for (const [width, height] of [[1920, 1080], [1280, 800], [900, 520], [640, 400], [426, 260]]) { await p.setViewportSize({ width, height }); await sleep(1500); seen.push(Math.round(mb)); }
  await p.evaluate(() => { player.pause(); player.deband = false; });
  await p.setViewportSize({ width: 1280, height: 800 });
  const ok = seen[0] > 0 && seen.every((x, i) => !i || x <= seen[i - 1] + 1);
  if (!ok) failed++;
  console.log(ok ? "  ok  " : "  FAIL", `${path}${deband ? ", debanding" : ""}: MB of textures as the window shrinks`, JSON.stringify(seen));
}
// Paused after playing only the small staged picture of the frame is left: it is decoded again when the window grows or a
// setting changes it. Frames paused right after opening or a seek still have their source, and never came to that.
await p.evaluate(async () => { await player.setLean(true); });
for (const path of ["hardware", "software"]) {
  await p.setViewportSize({ width: 1280, height: 800 });
  await open(p, "sync4k.mkv", path, 8.5);
  await p.evaluate(async () => { if (!player.lean) await player.setLean(true); await player.play(); });
  await sleep(2500);
  const mb0 = Math.round(mb);
  await p.setViewportSize({ width: 640, height: 400 }); await sleep(1200); await p.setViewportSize({ width: 1280, height: 800 }); await sleep(2000);
  const mb1 = Math.round(mb);
  const say = (ok, name, info) => { if (!ok) failed++; console.log(ok ? "  ok  " : "  FAIL", `${path}: ${name}`, JSON.stringify(info)); };
  say(mb0 > 0 && mb1 <= mb0 + 1, "a resize leaves no texture behind", [mb0, mb1]);
  await p.evaluate(() => player.pause()); await sleep(400);
  const deband = await p.evaluate(async () => {
    const take = async () => new Float32Array((await player.engine.capture(1280, 720, true)).data), a = await take();
    player.deband = true; await new Promise(r => setTimeout(r, 3500));
    const z = await take(); player.deband = false; await new Promise(r => setTimeout(r, 3000));
    const back = await take(), differ = (x, y) => x.reduce((n, v, i) => n + (Math.abs(v - y[i]) > 1e-4 ? 1 : 0), 0) / x.length;
    return { on: +differ(a, z).toFixed(3), off: +differ(a, back).toFixed(3) };
  });
  say(deband.on > 0.02 && deband.off < 0.01, "debanding changes a picture paused after playing, and back", deband);
  await p.evaluate(() => player.play()); await sleep(1500); await p.evaluate(() => player.pause()); await sleep(300);
  await p.setViewportSize({ width: 1900, height: 1060 }); await sleep(150);
  const run = await p.evaluate(async () => {
    let gap = 0, waited = false, played = false; player.addEventListener("waiting", () => { waited = true; }, { once: true }); player.addEventListener("playing", () => { played = true; }, { once: true });
    const t0 = player.currentTime; void player.play();
    for (const s = performance.now(); performance.now() - s < 5000;) { await new Promise(r => setTimeout(r, 20)); gap = Math.max(gap, player.currentTime - player.engine.frameTime); }
    player.pause(); return { gap: +gap.toFixed(2), moved: +(player.currentTime - t0).toFixed(1), waited, played };
  });
  say(run.gap < 0.25 && run.moved > 1 && run.waited && run.played, "paused, enlarged and played on at once: sound and picture together", run);
}
await b.close();
console.log("page errors:", b.errors, failed || b.errors.length ? `FAILED ${failed}` : "PASSED");
process.exitCode = failed || b.errors.length ? 1 : 0;
