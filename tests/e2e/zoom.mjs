// Zoom and pan: the part shown is, pixel by pixel, that part of the whole picture drawn at the zoomed size; every path puts it in the same
// place; HDR brightness does not change with it; subtitles stay. node tests/e2e/zoom.mjs [path]   (npm run media first)
import path from "node:path";
import { FILM_DIR, launch, open, PATHS, sleep, TOOLCHAIN } from "./harness.mjs";
import { readPng } from "./png.mjs";

const only = process.argv[2];
process.env.MEDIA_DIRS = [path.join(TOOLCHAIN, "clips"), path.join(import.meta.dirname, "..", "media"), FILM_DIR].join(";");
const b = await launch({ width: 1280, height: 800 }), { page } = b;
let n = 0, failed = 0;
const check = (what, ok, detail = "") => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok && process.env.WP_VERBOSE !== "1" ? "" : "  " + JSON.stringify(detail)}`); };
await page.evaluate(() => { const css = (r, c) => { const s = new CSSStyleSheet(); s.replaceSync(c); r.adoptedStyleSheets = [...r.adoptedStyleSheets, s]; }; css(document.querySelector("video-skin").shadowRoot, ".video-controls-content, .video-controls-backdrop, media-controls { display: none !important; }"); css(document, "#bar, #notices { display: none !important; }"); });
const shot = async () => { await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))))); return readPng(await page.screenshot({ type: "png" })); };
const px = (s, x, y) => { const k = (s.w * y + x) * s.ch; return [s.px[k], s.px[k + 1], s.px[k + 2]]; };
/** Differences of two pictures (pixel functions) over the page. */
const differ = (a, c, x0, y0, w, h) => { let max = 0, sum = 0, m = 0; for (let y = y0 + 1; y < y0 + h - 1; y += 3) for (let x = x0 + 1; x < x0 + w - 1; x += 3) { const p = a(x, y), q = c(x, y); for (let k = 0; k < 3; k++) { const d = Math.abs(p[k] - q[k]); max = Math.max(max, d); sum += d; m++; } } return { mean: +(sum / m).toFixed(3), max }; };
const VIEWS = [{ zoom: 1, x: 0.5, y: 0.5 }, { zoom: 1.4, x: 0.5, y: 0.5 }, { zoom: 3, x: 0.2, y: 0.71 }, { zoom: 2.2, x: 0, y: 1 }, { zoom: "fill", x: 0.5, y: 0.5 }];
const { place } = await import("../../src/core/view.ts");
const pictures = {};
/** The part c of the frame on screen drawn at w x h. */
const PART = async ([w, h, c]) => { const r = await player.engine.capture(w, h), d = new Uint8Array(r.data), o = new Uint8Array(c.w * c.h * 4); for (let y = 0; y < c.h; y++) o.set(d.subarray(((y + c.y) * w + c.x) * 4, ((y + c.y) * w + c.x + c.w) * 4), y * c.w * 4); let t = ""; for (let k = 0; k < o.length; k += 30000) t += String.fromCharCode(...o.subarray(k, k + 30000)); return btoa(t); };
const inPart = (whole, r, c) => (x, y) => { const k = ((y - r.y - c.y) * c.w + x - r.x - c.x) * 4; return [whole[k], whole[k + 1], whole[k + 2]]; };
for (const p of PATHS.filter(p => !only || p === only)) {
  for (const [file, t] of [["sync1080.mp4", 1], ["odd-anamorphic.mkv", 1]]) {
    await open(page, file, p, t);
    const [sw, sh] = await page.evaluate(() => [player.videoWidth, player.videoHeight]), plain = await shot();
    for (const v of VIEWS) {
      const what = `${p} ${file} ${v.zoom} at ${v.x}, ${v.y}`, r = place(1280, 800, sw, sh, v), c = r.crop ?? { x: 0, y: 0, w: r.w, h: r.h };
      await page.evaluate(v => { player.view = v; }, v);
      const s = await shot();
      pictures[`${p} ${file} ${v.zoom}`] = s;
      if (p !== "native") {
        const whole = Buffer.from(await page.evaluate(PART, [r.w, r.h, c]), "base64");
        const d = differ((x, y) => px(s, x, y), inPart(whole, r, c), r.x + c.x, r.y + c.y, c.w, c.h);
        check(`${what}: the same pixels as of the whole at that size`, d.max <= 2 && d.mean < 0.6, d);
      }
      if (r.x + c.x > 2) check(`${what}: bars stay black`, px(s, 1, 400).join() === "0,0,0", px(s, 1, 400));
      const o = pictures[`native ${file} ${v.zoom}`];
      if (o && p !== "native") { const d = differ((x, y) => px(s, x, y), (x, y) => px(o, x, y), r.x + c.x, r.y + c.y, c.w, c.h); check(`${what}: where the native path has it`, d.mean < 6, d); }
    }
    await page.evaluate(() => { player.view = { zoom: 1, x: 0.5, y: 0.5 }; });
    const back = await shot(), d = differ((x, y) => px(back, x, y), (x, y) => px(plain, x, y), 0, 0, 1280, 800);
    check(`${p} ${file}: without zoom as before`, d.max <= 1, d);
  }
  if (p === "native") continue;
  // HDR: its brightness is measured from the whole picture, zoomed or not: paused, and after a seek while zoomed. In a small window: mpv
  // measures a picture made smaller at that size, and zoomed a little it still is
  await page.setViewportSize({ width: 560, height: 360 });
  const map = () => page.evaluate(async () => { const m = (await player.stats()).render.map; return JSON.stringify({ e: m.exposure, i: m.inputMax, k: m.kneeIn, p: m.peak }); });
  for (const [file, t] of [["hdr10_nometa.mkv", 1], ["hlg.mkv", 1]]) {
    await open(page, file, p, t); await sleep(300);
    const plain = await map();
    await page.evaluate(() => { player.view = { zoom: 1.5, x: 0.4, y: 0.4 }; }); await shot();
    const paused = await map();
    const seek = () => page.evaluate(async t => { const s = new Promise(r => player.addEventListener("seeked", r, { once: true })); player.currentTime = 0.2; await s; const q = new Promise(r => player.addEventListener("seeked", r, { once: true })); player.currentTime = t; await q; }, t);
    await seek(); const zoomed = await map(), a = await shot();
    check(`${p} ${file}: the brightness of HDR does not follow the zoom`, plain === paused && plain === zoomed, { plain, paused, zoomed });
    await page.evaluate(() => { player.view = { zoom: 1, x: 0.5, y: 0.5 }; }); await seek();
    await page.evaluate(() => { player.view = { zoom: 1.5, x: 0.4, y: 0.4 }; });
    const c = await shot(), d = differ((x, y) => px(a, x, y), (x, y) => px(c, x, y), 0, 0, 560, 360);
    check(`${p} ${file}: zoomed before or after the frame came, the same picture`, d.max <= 2, d);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  // playing: views come faster than frames; nothing breaks, frames go on, and a new file starts whole
  await open(page, "sync1080.mp4", p, 1);
  const run = await page.evaluate(async () => { await player.play(); const a = (await player.stats()).render; let k = 0; const t0 = performance.now(); while (performance.now() - t0 < 2500) { const z = 1 + 3.5 * Math.abs(Math.sin(k / 40)); player.zoomTo(z, 300 + k % 500, 200); player.panBy(5, -3); k++; await new Promise(r => setTimeout(r, 4)); } const s = (await player.stats()).render; player.pause(); return { views: k, shown: s.shown - a.shown, dropped: s.dropped - a.dropped, errors: s.errors, error: player.error?.message ?? null, zoom: player.zoom }; });
  check(`${p}: ${run.views} views while playing`, !run.errors.length && !run.error && run.shown > 30, run);
  await page.evaluate(() => player.zoomTo(2.5, 900, 500)); await sleep(1200); // paused: the low-memory renderer decodes the frame again for it
  const v = await page.evaluate(() => player.view), r = place(1280, 800, 1920, 1080, v), s = await shot(), whole = Buffer.from(await page.evaluate(PART, [r.w, r.h, r.crop]), "base64"), d = differ((x, y) => px(s, x, y), inPart(whole, r, r.crop), 0, 0, 1280, 800);
  check(`${p}: paused after playing, zoomed on`, d.max <= 2, d);
  // ASS stays where it is and as large as it is
  await open(page, "subs.mkv", p, 3);
  const subs = await page.evaluate(async () => { const t = player.subtitleTracks.find(t => t.kind === "ass"); await player.setSubtitleTrack(t.id); await new Promise(r => setTimeout(r, 1200)); const k = player.engine.subtitleSink, a = [...k.picSize]; player.zoomTo(3, 100, 100); await new Promise(r => setTimeout(r, 300)); return { a, z: [...k.picSize], drawn: k.drawn }; });
  check(`${p}: subtitles keep their size`, subs.a.join() === subs.z.join() && subs.drawn, subs);
}
await open(page, "sync1080.mp4", only ?? "software", 1);
check("a new file starts whole", await page.evaluate(() => player.zoom === 1 && player.view.zoom === 1));
// a frame stepped to looks as it does after a seek to it, subtitles too: over the start of a line at 2.5 s, zoomed and not
for (const p of PATHS.filter(p => !only || p === only)) for (const zoom of [1, 3]) {
  await open(page, "subs.mkv", p, 2.62);
  await page.evaluate(async z => { await player.setSubtitleTrack(player.subtitleTracks.find(t => t.kind === "ass").id); await new Promise(r => setTimeout(r, 1200)); player.zoomTo(z, 640, 760); }, zoom);
  const stepped = [], walk = [-1, -1, -1, -1, 1, 1];
  for (const d of walk) { await page.evaluate(d => player.step(d), d); await sleep(350); stepped.push([await page.evaluate(() => player.engine.frameTime), await shot()]); }
  const bad = [];
  for (const [t, s] of stepped) {
    // The picture sought may have to be sought twice: headless Chrome now and then leaves the <video> element's last one in the page after
    // a seek while paused, though the element has the new one. A stepped picture that is wrong never fits.
    let d, at;
    for (let k = 0; k < 5 && !(d?.max <= 3); k++) {
      for (const x of [5, t + 0.005]) await page.evaluate(async x => { const s = new Promise(r => player.addEventListener("seeked", r, { once: true })); player.currentTime = x; await s; }, x);
      await sleep(450);
      at = await page.evaluate(() => player.engine.frameTime);
      const o = await shot(); d = differ((x, y) => px(s, x, y), (x, y) => px(o, x, y), 0, 0, 1280, 800);
    }
    if (Math.abs(at - t) > 0.002 || d.max > 3) bad.push({ t, at, ...d });
  }
  const line = differ((x, y) => px(stepped[3][1], x, y), (x, y) => px(stepped[5][1], x, y), 340, 600, 600, 160); // where the line comes
  check(`${p} at ${zoom}x: a stepped frame looks as after a seek, subtitles too`, !bad.length && line.mean > 1, { bad, times: stepped.map(x => x[0]), line });
}
const errors = b.errors.filter(e => !/libass: Failed to load fonctconfig fonts/.test(e)); // subtitles.mjs
console.log("page errors:", errors, failed || errors.length ? `FAILED ${failed + errors.length}` : `PASSED ${n}`);
if (failed || errors.length) process.exitCode = 1;
await b.close();
