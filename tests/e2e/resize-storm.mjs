// The window dragged by its corner, smaller and larger without a pause: Chrome must not end the page's WebGPU (render.worker.ts takeView),
// and the last size is drawn. Round 74, an HDR display's canvas: lost twice within seconds, then only the native path was left.
// Between the sizes the picture is drawn anew now and then (a setting changed), outside of the refreshes and between any two of them: the last size must come all the same.
// 20 s a case: 7 missed a loss that came in 1 of 10 runs of 20.
// node tests/e2e/resize-storm.mjs [hdr | texture | bitmap] [seconds]
import { FILMS, LEAN, launch, open, sleep, some } from "./harness.mjs";
const [only, secs = "20"] = process.argv.slice(2), [FILE, AT] = FILMS.hdr10 ? [FILMS.hdr10, 60] : ["sync4k.mkv", 1];
const CASES = some([["hdr", "hardware", true], ["hdr", "software", false], ["texture", "hardware", true], ["texture", "hardware", false], ["bitmap", "software", true]].filter(c => (!only || c[0] === only) && (!LEAN || c[0] !== "hdr")));
let failed = 0;
for (const [out, path, playing] of CASES) {
  const b = await launch({ viewport: null, args: ["--window-size=1900,1000", ...(out === "hdr" ? ["--force-color-profile=scrgb-linear"] : [])] }), { page } = b;
  try {
    await page.evaluate(hdr => { player.hdrDisplayOn = hdr; player.muted = true; }, out === "hdr"); // SDR: textures on hardware, bitmaps on software
    await open(page, FILE, path, AT);
    if (playing) await page.evaluate(() => player.play());
    await sleep(1500);
    await page.evaluate(() => { globalThis.sizes = 0; new ResizeObserver(() => sizes++).observe(player); globalThis.redraws = setInterval(() => { player.deband = !player.deband; }, 5); });
    const cdp = await b.ctx.newCDPSession(page), { windowId } = await cdp.send("Browser.getWindowForTarget"), size = (width, height) => cdp.send("Browser.setWindowBounds", { windowId, bounds: { width, height } });
    for (const t0 = performance.now(); performance.now() - t0 < secs * 1000;) { const k = 0.5 + 0.5 * Math.cos((performance.now() - t0) / 160); void size(Math.round(500 + 1400 * k), Math.round(140 + 860 * k)).catch(() => {}); await sleep(10); }
    await size(1301, 803); await sleep(1200);
    const s = await page.evaluate(async () => { clearInterval(redraws); const s = (await player.stats()).render, c = player.shadowRoot.querySelector("canvas").getBoundingClientRect(); return { sizes, want: [Math.round(c.width * devicePixelRatio), Math.round(c.height * devicePixelRatio)], size: s?.size, screen: player.engine?.screen, recoveries: player.recoveries, error: player.error?.message ?? null, errors: s?.errors ?? [], adapter: !!await navigator.gpu.requestAdapter(), shown: s?.shown }; });
    const ok = s.sizes > 100 && !s.error && !s.recoveries && !s.errors.length && !b.errors.length && s.adapter && s.size?.join() === s.want.join() && s.screen === (out === "hdr") && (!playing || s.shown > 50);
    if (!ok) failed++;
    console.log(ok ? "ok    " : "FAILED", out, path, playing ? "playing" : "paused", JSON.stringify(ok ? { sizes: s.sizes, shown: s.shown } : { ...s, page: b.errors.slice(0, 3) }).slice(0, 900));
  } finally { await b.close(); }
}
console.log(failed ? `FAILED ${failed} of ${CASES.length}` : `PASSED ${CASES.length}`);
if (failed) process.exitCode = 1;
