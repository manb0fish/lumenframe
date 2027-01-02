// Quarter turns: the picture on screen is, pixel by pixel, the unturned one turned, on every path, zoomed too; recordings that ask to be
// turned (phones) play on every path; signs turn with the picture and dialogue stays upright where it can be read, or all of it turns;
// saved frames, the menu, the keys, and that a file is found again as it was turned. node tests/e2e/rotate.mjs [path|page]   (npm run media first)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launch, open, PATHS, sleep, some, TOOLCHAIN } from "./harness.mjs";
import { readPng } from "./png.mjs";
const only = process.argv[2], TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-rotate-")), M = path.join(import.meta.dirname, "..", "media");
// a sign: a brown triangle with its right angle at 300, 300 (200 to the right, 120 down, of 1920 x 1080), and a line of dialogue, dark cyan: colors the picture has not
const ass = `[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,60,&H00606000,&H00606000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,0,0,60,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:59.00,Default,,0,0,0,,{\\an7\\pos(300,300)\\c&H004080&\\p1}m 0 0 l 200 0 0 120\nDialogue: 0,0:00:00.00,0:00:59.00,Default,,0,0,0,,MMMMMMMMMMMMMMMM\n`;
fs.writeFileSync(path.join(TMP, "wide.ass"), ass);
fs.writeFileSync(path.join(TMP, "line.srt"), "1\n00:00:00,000 --> 00:00:59,000\nA line of dialogue, as long as they are\nand a second one\n");
process.env.MEDIA_DIRS = [TMP, M, path.join(TOOLCHAIN, "clips")].join(";");
const { place, shapeOf, subsView, talkRect } = await import("../../src/core/view.ts");
const b = await launch({ width: 1280, height: 800 }), { page } = b;
let n = 0, failed = 0;
const check = (what, ok, detail) => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok && process.env.WP_VERBOSE !== "1" ? "" : "  " + JSON.stringify(detail)}`); };
const bare = () => page.evaluate(() => { const css = (r, c) => { const s = new CSSStyleSheet(); s.replaceSync(c); r.adoptedStyleSheets = [...r.adoptedStyleSheets, s]; }; css(document.querySelector("video-skin").shadowRoot, ".video-controls-content, .video-controls-backdrop, media-controls { display: none !important; }"); css(document, "#bar, #notices { display: none !important; }"); });
await bare();
const shot = async () => { await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150))))); return readPng(await page.screenshot({ type: "png" })); };
const set = (turn, v = { zoom: 1, x: 0.5, y: 0.5 }) => page.evaluate(([t, v]) => { player.rotation = t * 90; player.view = v; }, [turn, v]);
/** A picture turned clockwise, cell by cell: nothing of the player's own. */
function turned(s, t) { for (; t > 0; t--) { const o = Buffer.alloc(s.px.length); for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) s.px.copy(o, (x * s.h + s.h - 1 - y) * s.ch, (y * s.w + x) * s.ch, (y * s.w + x + 1) * s.ch); s = { ...s, w: s.h, h: s.w, px: o }; } return s; }
/** How two pictures of one size differ, in the part given. wrong: the share of pixels more than 48 off. */
function differ(a, c, [x0, y0, w, h] = [0, 0, a.w, a.h]) { if (a.w !== c.w || a.h !== c.h) return { max: 999, mean: 999, wrong: 1, size: [a.w, a.h, c.w, c.h] }; let max = 0, sum = 0, m = 0, wrong = 0; for (let y = Math.max(0, y0) + 1; y < Math.min(a.h, y0 + h) - 1; y++) for (let x = Math.max(0, x0) + 1; x < Math.min(a.w, x0 + w) - 1; x++) { const i = (y * a.w + x) * a.ch, j = (y * c.w + x) * c.ch; let d = 0; for (let k = 0; k < 3; k++) { const e = Math.abs(a.px[i + k] - c.px[j + k]); d = Math.max(d, e); sum += e; } max = Math.max(max, d); if (d > 48) wrong++; m++; } return { mean: +(sum / m / 3).toFixed(3), max, wrong: +(wrong / m).toFixed(5) }; }
/** The frame on screen as the path has it, w x h and as it is stored. */
const CAPTURE = async ([w, h]) => { const r = await player.engine.capture(w, h), d = new Uint8Array(r.data); let t = ""; for (let k = 0; k < d.length; k += 30000) t += String.fromCharCode(...d.subarray(k, k + 30000)); return btoa(t); };
const VIEWS = [{ zoom: 1, x: 0.5, y: 0.5 }, { zoom: 2.2, x: 0.3, y: 0.71 }, { zoom: "fill", x: 0.5, y: 0.5 }], seenBy = {};
/** The box around what the subtitles cover (of that color), and in which quarter of that box there is most. */
const ANY = () => true, like = (...c) => (...p) => c.every((v, k) => Math.abs(v - p[k]) < 40), SIGN = like(128, 64, 0), TALK = like(0, 96, 96);
function covered(a, c, keep = ANY, color = ANY) {
  let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; const on = [];
  for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) { if (!keep(x, y)) continue; const i = (y * a.w + x) * a.ch; if (color(a.px[i], a.px[i + 1], a.px[i + 2]) && Math.abs(a.px[i] - c.px[i]) + Math.abs(a.px[i + 1] - c.px[i + 1]) + Math.abs(a.px[i + 2] - c.px[i + 2]) > 60) { x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); on.push([x, y]); } }
  if (x1 < 0) return null;
  const q = [0, 0, 0, 0]; for (const [x, y] of on) q[(y * 2 >= y0 + y1 ? 2 : 0) + (x * 2 >= x0 + x1 ? 1 : 0)]++; // top left, top right, bottom left, bottom right
  return { box: [x0, y0, x1, y1], most: q.indexOf(Math.max(...q)) };
}
const near = (g, w, by) => !!g && g.every((v, k) => Math.abs(v - w[k]) <= by);
const subtitles = (file, kind) => page.evaluate(async ([file, kind]) => { const id = file ? await player.addSubtitleFile({ url: "/media/" + file, name: file }) : player.subtitleTracks.find(t => t.kind === kind).id; await player.setSubtitleTrack(id); }, [file, kind]);
/** On screen with the subtitles and without. */
const both = async () => { const on = await shot(); await page.evaluate(async () => { globalThis.was = player.subtitleTrack; await player.setSubtitleTrack(null); }); await sleep(250); const off = await shot(); await page.evaluate(() => player.setSubtitleTrack(was)); return [on, off]; };

for (const p of only === "page" ? [] : some(PATHS.filter(p => !only || p === only), "path")) {
  for (const file of ["sync1080.mp4", "odd-rotated.mp4"]) {
    await open(page, file, p, 1);
    const [vw, vh, own] = await page.evaluate(() => [player.videoWidth, player.videoHeight, player.info.video.rotation / 90]), plain = await shot();
    for (const t of [1, 2, 3, 0]) for (const v of t || own ? VIEWS : VIEWS.slice(0, 1)) {
      const what = `${p} ${file} turned ${t * 90}, zoom ${v.zoom}`, r = place(1280, 800, ...shapeOf(vw, vh, t), v), c = r.crop ?? { x: 0, y: 0, w: r.w, h: r.h }, part = [r.x + c.x, r.y + c.y, c.w, c.h];
      await set(t, v); if (p !== "native") await sleep(250); // the low-memory renderer decodes the frame again for some
      const s = await shot();
      if (p !== "native") {
        const [w, h] = shapeOf(r.w, r.h, t + own), px = Buffer.from(await page.evaluate(CAPTURE, [w, h]), "base64"), whole = turned({ w, h, ch: 4, px }, (t + own) % 4), cut = { w: 1280, h: 800, ch: 3, px: Buffer.alloc(1280 * 800 * 3) };
        for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) whole.px.copy(cut.px, ((y + part[1]) * 1280 + x + part[0]) * 3, ((y + c.y) * whole.w + x + c.x) * 4, ((y + c.y) * whole.w + x + c.x) * 4 + 3);
        const d = differ(s, cut, part); check(`${what}: the same pixels, turned`, d.max <= 2 && d.mean < 0.6, d);
      }
      if (part[0] > 2) { const i = (400 * s.w + 1) * s.ch; check(`${what}: bars stay black`, s.px[i] + s.px[i + 1] + s.px[i + 2] === 0, [...s.px.subarray(i, i + 3)]); }
      const k = `${file} ${t} ${v.zoom}`;
      if (p === "native") seenBy[k] = s; else if (seenBy[k]) { const d = differ(s, seenBy[k], part); check(`${what}: where the native path has it`, d.mean < 6, d); }
    }
    await set(0); await sleep(p === "native" ? 0 : 300);
    const d = differ(await shot(), plain); check(`${p} ${file}: turned back, as before`, d.max <= 1, d);
  }
  // the native path, by itself: against the picture not turned, in a player of the other shape
  if (p === "native") for (const t of [1, 2, 3]) {
    await open(page, "sync1080.mp4", p, 1); await set(t); const a = await shot();
    await set(0); const [w, h] = shapeOf(1280, 800, t); await page.setViewportSize({ width: w, height: h }); await sleep(200);
    const d = differ(a, turned(await shot(), t)); await page.setViewportSize({ width: 1280, height: 800 });
    check(`native turned ${t * 90}: as the picture in a player turned back`, d.mean < 1.5, d);
  }
  // colors of a recording on its side, as FFmpeg turns it: 90 to the left
  await open(page, "odd-rotated.mp4", p, 1);
  { const s = await shot(), at = (x, y) => { const i = (Math.round(y * 800) * 1280 + Math.round(640 + (x - 0.5) * 600)) * s.ch, [r, g, bl] = s.px.subarray(i, i + 3); return r > 150 ? g > 150 ? bl > 150 ? "white" : "yellow" : "red" : g > 150 ? "green" : bl > 150 ? "blue" : "?"; }, q = [at(0.25, 0.3), at(0.75, 0.3), at(0.25, 0.8), at(0.75, 0.8), at(0.5, 0.015)].join(" "); check(`${p}: a recording on its side is upright`, q === "green white red blue yellow", q); }

  // --- subtitles ---
  for (const size of [[1280, 800], [700, 1000]]) for (const t of [1, 2, 3]) for (const zoom of [1, 1.6]) {
    await page.setViewportSize({ width: size[0], height: size[1] });
    await open(page, "sync1080.mp4", p, 4); await page.evaluate(() => { player.subtitlesTurn = false; }); await subtitles("wide.ass"); await set(t, { zoom, x: 0.5, y: 0.5 }); await sleep(900);
    const [on, off] = await both(), v = { zoom, x: 0.5, y: 0.5, turn: t }, what = `${p} ${size.join("x")} turned ${t * 90}, zoom ${zoom}`, r = place(...size, ...shapeOf(1920, 1080, t), v), k = (t & 1 ? r.h : r.w) / 1920;
    const corner = ([x, y]) => t === 1 ? [r.x + r.w - y * k, r.y + x * k] : t === 2 ? [r.x + r.w - x * k, r.y + r.h - y * k] : [r.x + y * k, r.y + r.h - x * k], want = [1e9, 1e9, -1, -1];
    for (let x = 0; x <= 200; x++) for (let y = 0; y <= 120 - x * 0.6; y++) { const [a, c] = corner([300 + x, 300 + y]); if (a < 0 || c < 0 || a > size[0] || c > size[1]) continue; want[0] = Math.min(want[0], a); want[1] = Math.min(want[1], c); want[2] = Math.max(want[2], a); want[3] = Math.max(want[3], c); } // what of the triangle is in the player
    const all = want[2] - want[0] > 15 && want[3] - want[1] > 15, sign = all ? covered(on, off, (x, y) => x >= want[0] - 12 && x < want[2] + 12 && y >= want[1] - 12 && y < want[3] + 12 /* blurred edges of letters over the picture can be as brown */, SIGN) : null, talk = covered(on, off, ANY, TALK), u = talkRect(subsView(...size, 1920, 1080, v, true)), low = u.y + u.h + u.bottom - 60 * u.h / 1080;
    if (all) check(`${what}: the sign turns with the picture`, near(sign?.box, want, 6) && (zoom > 1 || sign.most === [0, 1, 3, 2][t]), { sign, want });
    check(`${what}: dialogue upright, in the middle, where it is read`, !!talk && talk.box[2] - talk.box[0] > 6 * (talk.box[3] - talk.box[1]) && Math.abs((talk.box[0] + talk.box[2]) / 2 - size[0] / 2) < 6 && talk.box[3] <= low + 3 && talk.box[3] > low - 0.05 * u.h && talk.box[2] - talk.box[0] > 0.2 * u.w, { talk, low, u });
  }
  // a recording on its side without saying so, turned upright: what was written for the upright one stays as it was written
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, "odd-rotated.mp4", p, 1); await subtitles("wide.ass"); await set(1); await sleep(900);
  { const [on, off] = await both(), r = place(1280, 800, 1440, 1080, { zoom: 1, x: 0.5, y: 0.5 }), want = [r.x + 300 / 1920 * r.w, r.y + 300 / 1080 * r.h, r.x + 500 / 1920 * r.w, r.y + 420 / 1080 * r.h], sign = covered(on, off, ANY, SIGN); check(`${p}: on its side, turned upright: its signs stay upright`, near(sign?.box, want, 4) && sign.most === 0, { sign, want }); }

  // turned along: the same as a player of the other shape, not turned, seen by someone lying down
  for (const [name, file, t0, kind] of [["SRT", "sync1080.mp4", 4, "line.srt"], ["ASS", "sync1080.mp4", 4, "wide.ass"], ["PGS", "pgs.mkv", 3.5, null]]) for (const t of [1, 2, 3]) for (const v of [{ zoom: 1, x: 0.5, y: 0.5 }, { zoom: 1.6, x: 0.5, y: 0.5 }]) {
    const back = shapeOf(1280, 800, t);
    await open(page, file, p, t0); await subtitles(kind, "pgs"); await page.evaluate(() => { player.subtitlesTurn = true; }); await set(t, v); await sleep(900);
    const [a, bareA] = await both(), lie = covered(a, bareA);
    await set(0, v); await page.setViewportSize({ width: back[0], height: back[1] }); await sleep(1000);
    const d = differ(a, turned(await shot(), t)); await page.setViewportSize({ width: 1280, height: 800 });
    check(`${p} ${name} turned along ${t * 90}, zoom ${v.zoom}: all of it as if not turned`, !!lie && d.mean < 1.5 && d.wrong < 0.002, { d, lie });
  }
  await page.evaluate(() => { player.subtitlesTurn = false; });

  // --- a frame saved, a path exchanged, turned while it plays ---
  for (const [file, t] of [["odd-rotated.mp4", 0], ["odd-rotated.mp4", 1], ["sync1080.mp4", 3]]) {
    await open(page, file, p, 1); await set(t, { zoom: 2, x: 0.5, y: 0.5 });
    const r = await page.evaluate(async () => { const { png } = await player.snapshot(), m = await createImageBitmap(png), c = new OffscreenCanvas(m.width, m.height), g = c.getContext("2d"); g.drawImage(m, 0, 0); const at = (x, y) => { const [r, gr, b] = g.getImageData(x * m.width | 0, y * m.height | 0, 1, 1).data; return r > 150 ? gr > 150 ? b > 150 ? "white" : "yellow" : "red" : gr > 150 ? "green" : b > 150 ? "blue" : "?"; }; return { size: [m.width, m.height].join("x"), q: [at(0.25, 0.3), at(0.75, 0.3), at(0.25, 0.8), at(0.75, 0.8)].join(" ") }; });
    check(`${p} ${file} turned ${t * 90}: a saved frame is as seen`, file === "sync1080.mp4" ? r.size === "1080x1920" : t ? r.size === "1440x1080" && r.q === "red green blue white" : r.size === "1080x1440" && r.q === "green white red blue", r);
  }
  await open(page, "sync1080.mp4", p, 1); await set(1);
  const run = await page.evaluate(async () => { await player.play(); const t0 = performance.now(), a = player.currentTime; let k = 0; while (performance.now() - t0 < 2500) { player.rotation = 90 * ++k; await new Promise(r => setTimeout(r, 90)); } const moved = player.currentTime - a; player.rotation = 90; const other = player.path === "hardware" ? "software" : "hardware"; await player.setPath(other); await new Promise(r => setTimeout(r, 700)); player.pause(); await new Promise(r => setTimeout(r, 300)); return { k, moved, path: player.path, turn: player.rotation, error: player.error?.message ?? null, errors: (await player.stats()).render?.errors }; });
  check(`${p}: turned ${run.k} times while playing, then another path`, run.moved > 1.8 && run.turn === 90 && !run.error && !run.errors?.length, run);
  { const s = await shot(), [w, h] = [800, 450], px = Buffer.from(await page.evaluate(CAPTURE, [w, h]), "base64"), whole = turned({ w, h, ch: 4, px }, 1), cut = { w: 1280, h: 800, ch: 3, px: Buffer.alloc(1280 * 800 * 3) }; for (let y = 0; y < 800; y++) for (let x = 0; x < 450; x++) whole.px.copy(cut.px, (y * 1280 + x + 415) * 3, (y * 450 + x) * 4, (y * 450 + x) * 4 + 3); const d = differ(s, cut, [415, 0, 450, 800]); check(`${p}: and that one shows it turned`, d.max <= 2, d); }
}
// --- the page: keys, menu, and a file as it was left ---
if (!only || only === "page") {
  const see = () => page.evaluate(() => ({ r: player.rotation, name: document.querySelector("#view-name").textContent, row: document.querySelector("#view-turn").textContent, along: !document.querySelector("#view-along").hidden }));
  await page.goto(`${b.base}/?src=/media/sync1080.mp4&path=native`); await page.waitForFunction(() => globalThis.player?.readyState >= 2);
  await page.keyboard.press("r"); const k1 = await see(); await page.keyboard.press("Shift+R"); await page.keyboard.press("Shift+R"); const k2 = await see();
  check("r turns right, Shift + r left; the button and the menu say so", k1.r === 90 && k1.name === " 90°" && k1.along && k2.r === 270 && k2.row === "270°", { k1, k2 });
  await page.keyboard.press("+"); await page.keyboard.press("Backspace"); check("Backspace: the whole picture, still turned", (await see()).r === 270 && await page.evaluate(() => player.zoom === 1));
  await page.goto(`${b.base}/?src=/media/odd-anamorphic.mkv&path=native`); await page.waitForFunction(() => globalThis.player?.readyState >= 2); const o = await see();
  await page.goto(`${b.base}/?src=/media/sync1080.mp4&path=native`); await page.waitForFunction(() => globalThis.player?.readyState >= 2); const s = await see();
  check("another file is not turned, the same one is as it was left", o.r === 0 && !o.along && s.r === 270, { o, s });
  await page.click("#view-button"); await page.click("#view-along"); const along = await page.evaluate(() => [player.subtitlesTurn, document.querySelector("#view-along").getAttribute("aria-checked")]); await page.click("#view-turn"); const z = await see();
  check("the menu: subtitles too; back to how the file has it", along.join() === "true,true" && z.r === 0 && !z.along, { along, z });
  await page.reload(); await page.waitForFunction(() => globalThis.player?.readyState >= 2); check("and that is kept", (await see()).r === 0 && await page.evaluate(() => player.subtitlesTurn && !localStorage.getItem("lumenframe.turns").includes("270")));
}
const errors = b.errors.filter(e => !/libass: Failed to load fonctconfig fonts/.test(e)); // subtitles.mjs
console.log("page errors:", errors, failed || errors.length ? `FAILED ${failed + errors.length}` : `PASSED ${n}`);
if (failed || errors.length) process.exitCode = 1;
await b.close();
fs.rmSync(TMP, { recursive: true, force: true });
