// Zoomed or moved between its black bars: signs (ASS with a place of their own, PGS away from where dialogue goes) go with the picture,
// dialogue keeps its size and goes with the edges of what is seen of it (core/view.ts talkRect), on every path. What the subtitles cover is found as the difference to the same picture without them.
// node tests/e2e/signs.mjs [path]   (npm run media first)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launch, open, PATHS, sleep, some } from "./harness.mjs";
import { readPng } from "./png.mjs";
const only = process.argv[2], TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-signs-")), M = path.join(import.meta.dirname, "..", "media");
const box = (w, h) => `m 0 0 l ${w} 0 ${w} ${h} 0 ${h}`, line = (a, b, t) => `Dialogue: 0,0:00:${a},0:00:${b},Default,,0,0,0,,${t}`;
// a sign at 300, 300 (200 x 120 of 1920 x 1080), a line of dialogue in the style's own place, bottom middle, and one at the top
fs.writeFileSync(path.join(TMP, "signs.ass"), `[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,60,&H00FF00FF,&H00FF00FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,0,0,60,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${line("00.50", "06.00", `{\\an7\\pos(300,300)\\p1}${box(200, 120)}`)}\n${line("03.00", "06.00", "MMMMMMMMMMMM")}\n${line("03.00", "06.00", "{\\an8}MMMMMM")}\n`);
process.env.MEDIA_DIRS = [TMP, M].join(";");
const { place, subsView, talkRect } = await import("../../src/core/view.ts"), { isSign, talkMove } = await import("../../src/subs/signs.ts");
const b = await launch({ width: 1280, height: 800 }), { page } = b;
let n = 0, failed = 0;
const check = (what, ok, detail) => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : "  " + JSON.stringify(detail)}`); };
await page.evaluate(() => { const css = (r, c) => { const s = new CSSStyleSheet(); s.replaceSync(c); r.adoptedStyleSheets = [...r.adoptedStyleSheets, s]; }; css(document.querySelector("video-skin").shadowRoot, ".video-controls-content, .video-controls-backdrop, media-controls { display: none !important; }"); css(document, "#bar, #notices { display: none !important; }"); });
const shot = async () => { await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150))))); return readPng(await page.screenshot({ type: "png" })); };
/** The smallest box around the pixels that differ, among those that keep(x, y). */
function covered(a, c, keep) { let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) { if (!keep(x, y)) continue; const i = (y * a.w + x) * a.ch; if (Math.abs(a.px[i] - c.px[i]) + Math.abs(a.px[i + 1] - c.px[i + 1]) + Math.abs(a.px[i + 2] - c.px[i + 2]) > 60) { x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); } } return x1 < 0 ? null : [x0, y0, x1, y1]; }
const near = (g, w, by) => !!g && g.every((v, k) => Math.abs(v - w[k]) <= by);
for (const p of some(PATHS.filter(p => !only || p === only), "path")) {
  for (const [size, views] of [[[1280, 800], [{ zoom: 1, x: 0.5, y: 0.5 }, { zoom: 2, x: 0.25, y: 0.35 }, { zoom: 2, x: 0.45, y: 0.3 }]], [[700, 900], [{ zoom: 1, x: 0.5, y: 0.5, bar: 0 }, { zoom: 1.5, x: 0.4, y: 0.5, bar: 0.9 }]], [[560, 900], [{ zoom: 1, x: 0.5, y: 0.5 }, { zoom: 1.4, x: 0.35, y: 0.5 }, { zoom: 3, x: 0.25, y: 0.35 }]], [[1280, 800], [{ zoom: 1, x: 0.5, y: 0.5 }, { zoom: 2, x: 0.25, y: 0.35, bar: 0 }, { zoom: 2, x: 0.45, y: 0.3, bar: 1 }]]]) {
    await page.setViewportSize({ width: size[0], height: size[1] });
    await open(page, "sync1080.mp4", p, 4);
    const [sw, sh] = await page.evaluate(() => [player.videoWidth, player.videoHeight]);
    await page.evaluate(async () => { const id = await player.addSubtitleFile({ url: "/media/signs.ass", name: "signs.ass" }); await player.setSubtitleTrack(id); });
    let plain = null;
    for (const v of views) {
      const what = `${p} ASS ${size.join("x")} ${v.zoom} at ${v.x}, ${v.y}${v.bar === undefined ? "" : ", bars " + v.bar}`;
      await page.evaluate(v => { player.view = v; }, v); await sleep(900);
      const on = await shot();
      await page.evaluate(async () => { globalThis.was = player.subtitleTrack; await player.setSubtitleTrack(null); }); await sleep(250);
      const off = await shot();
      await page.evaluate(() => player.setSubtitleTrack(was)); await sleep(500);
      const r = place(...size, sw, sh, v), u = talkRect(subsView(...size, sw, sh, v, true)), k = r.w / 1920, want = [r.x + 300 * k, r.y + 300 * k, r.x + 500 * k, r.y + 420 * k].map((q, i) => Math.min(size[i % 2], Math.max(0, q)));
      const near4 = (x, y) => x >= want[0] - 4 && x < want[2] + 4 && y >= want[1] - 4 && y < want[3] + 4, mid = (u.y + u.top + u.y + u.h + u.bottom) / 2;
      const sign = covered(on, off, near4), talk = covered(on, off, (x, y) => !near4(x, y) && y >= mid), top = covered(on, off, (x, y) => !near4(x, y) && y < mid);
      check(`${what}: the sign goes with the picture`, near(sign, want, 3), { sign, want, talk });
      const rel = [talk?.map((q, i) => q - (i % 2 ? u.y + u.bottom : u.x)), top?.map((q, i) => q - (i % 2 ? u.y + u.top : u.x))]; plain ??= rel; // to where they should be: as without zoom
      check(`${what}: the dialogue at the edges of what is seen, as large as before`, near(rel[0], plain[0], 2) && near(rel[1], plain[1], 2) && talk[3] <= Math.min(size[1], r.y + r.h) && top[1] >= Math.max(0, r.y), { rel, plain, u });
    }
  }
  // PGS, 1920 x 1080 as the video: each display set's parts by the rule (subs/signs.ts), whose place is known without zoom
  await page.setViewportSize({ width: 1280, height: 800 });
  const kinds = new Set();
  for (const t of [1.4, 3.4, 7.4, 12.4]) {
    await open(page, "pgs.mkv", p, t); await sleep(900);
    const [sw, sh] = await page.evaluate(() => [player.videoWidth, player.videoHeight]), u = place(1280, 800, sw, sh, { zoom: 1, x: 0.5, y: 0.5 });
    const parts = await page.evaluate(() => player.subtitleState().pgs?.parts ?? []);
    for (const v of [{ zoom: 1, x: 0.5, y: 0.5 }, { zoom: 2, x: 0.27, y: 0.3 }]) {
      await page.evaluate(v => { player.view = v; }, v); await sleep(500);
      const on = await shot(); await page.evaluate(async () => { globalThis.was = player.subtitleTrack; await player.setSubtitleTrack(null); }); await sleep(250);
      const off = await shot(); await page.evaluate(() => player.setSubtitleTrack(was)); await sleep(700);
      const r = place(1280, 800, sw, sh, v), k = r.w / u.w;
      const want = parts.map(q => { const s = isSign((q.x - u.x) / u.w, (q.y - u.y) / u.h, q.w / u.w, q.h / u.h); const by = talkMove((q.y - u.y) / u.h, q.h / u.h, talkRect(subsView(1280, 800, sw, sh, v, true))); kinds.add(s); return s ? [r.x + (q.x - u.x) * k, r.y + (q.y - u.y) * k, r.x + (q.x + q.w - u.x) * k, r.y + (q.y + q.h - u.y) * k] : [q.x, q.y + by, q.x + q.w, q.y + q.h + by]; }).filter(q => q[2] > 0 && q[3] > 0 && q[0] < 1280 && q[1] < 800);
      const all = [0, 1, 2, 3].map(i => Math.min([1280, 800][i % 2], Math.max(0, (i < 2 ? Math.min : Math.max)(...want.map(q => q[i])))));
      const got = covered(on, off, () => true);
      check(`${p} PGS at ${t} s, ${v.zoom}x: ${parts.length} parts where they belong`, parts.length > 0 && near(got, all, 14), { got, all, parts });
    }
  }
  check(`${p} PGS: both kinds were there`, kinds.size === 2, [...kinds]);
}
const errors = b.errors.filter(e => !/libass: Failed to load fonctconfig fonts/.test(e)); // subtitles.mjs
console.log(failed || errors.length ? `FAILED ${failed} ${JSON.stringify(errors.slice(0, 3))}` : `PASSED ${n}`);
if (failed || errors.length) process.exitCode = 1;
await b.close();
fs.rmSync(TMP, { recursive: true, force: true });
