// The HDR calibration guide (src/calibrate): its screens in turn, the light they put on the screen, and what it saves. No HDR display
// needed: Chrome is told that it has one, and the canvas is shown at 20% opacity, where light above the page's white can be measured in
// a screenshot (hdr-screen.mjs). node tests/e2e/calibrate.mjs   (npm run media first)
import path from "node:path";
import { launch, sleep } from "./harness.mjs";
import { readPng } from "./png.mjs";
process.env.MEDIA_DIRS = path.join(import.meta.dirname, "..", "media");
let n = 0, failed = 0; const errors = [];
const check = (what, ok, detail = "") => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : "  " + JSON.stringify(detail)}`); };
const enc = v => v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
{
  const b = await launch({ width: 1280, height: 720, args: ["--force-color-profile=scrgb-linear"] }), { page } = b;
  page.setDefaultTimeout(8000);
  const head = () => page.textContent("#guide-head"), slide = async v => { await page.evaluate(v => { const i = document.querySelector("#guide input"); i.value = v; i.dispatchEvent(new Event("input")); }, v); await sleep(150); }, out = () => page.textContent("#guide output");
  const fade = op => page.evaluate(op => { document.querySelector("#guide canvas").style.opacity = op; }, op);
  const shot = async () => { await sleep(150); return readPng(await page.screenshot()); }, at = (s, x, y) => { const k = (Math.round(y) * s.w + Math.round(x)) * s.ch; return [s.px[k], s.px[k + 1], s.px[k + 2]]; };
  await page.goto(`${b.base}/?src=/media/sync1080.mp4`); await page.waitForFunction(() => globalThis.player?.readyState >= 2 && !player.paused); await sleep(400);
  // Chrome may refuse full screen here ("not granted", ui.mjs): then that it was asked for, of the whole page, while the click counted
  await page.evaluate(() => { const f = Element.prototype.requestFullscreen; Element.prototype.requestFullscreen = function (...a) { globalThis.asked = [this === document.documentElement, navigator.userActivation.isActive]; return f.apply(this, a); }; });
  await page.click("#path-button"); await page.click("#screen-guide"); await page.waitForSelector("#guide[open]"); await sleep(500);
  const start = await page.evaluate(() => ({ paused: player.paused, full: document.fullscreenElement === document.documentElement || String(globalThis.asked) === "true,true" }));
  check("the video waits, the page goes full screen", start.paused && start.full && /Set up your HDR display/.test(await head()), { start, head: await head() });
  const t0 = await page.evaluate(() => player.currentTime); await page.keyboard.press("ArrowRight"); await page.keyboard.press("a"); check("the player's keys rest", await page.evaluate(() => player.currentTime) === t0 && await page.evaluate(() => player.loopPart) === null);
  await page.click("#guide-next"); await slide(40);
  check("1: Windows' number and its light", (await out()) === "40 (240 cd/m²)" && (await page.textContent("#guide-at")) === "1 of 5", await out());
  await page.click("#guide-next"); await fade(0.2);
  // the field is clipped at the top of what a screenshot holds; the mark has its light by the slider
  const W = 1280, H = 720, cy = H * 0.33;
  for (const v of [60, 200]) {
    await slide(v); const nits = parseInt(await out()), s = await shot(), mark = at(s, W / 2, cy)[1], field = at(s, W / 2 + 0.29 * W / 2, cy)[1], want = 255 * 0.2 * enc(nits / 240);
    check(`2: the mark at ${nits} cd/m², the field brighter than any display`, Math.abs(mark - want) <= 1.5 && field >= 250 && mark < 200, { mark, want, field });
  }
  const p1 = parseInt(await out()); await page.click('#guide [data-by="1"]'); const p2 = parseInt(await out()); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("ArrowLeft"); await page.keyboard.press("ArrowLeft"); const p3 = parseInt(await out());
  check("2: + and the arrow keys take small steps", p2 > p1 && p2 < p1 * 1.03 && p3 < p2, { p1, p2, p3 });
  await slide(150); const peak = parseInt(await out());
  await page.click("#guide-next"); await fade(1); await slide(200);
  let s = await shot(); const lit = at(s, W / 2, cy)[1], beside = at(s, W / 2 + 105, cy)[1]; await slide(0); s = await shot(); const gone = at(s, W / 2, cy)[1];
  check("3: the mark is a little light on nothing, and none at 0", lit >= 5 && lit <= 9 && beside === 0 && gone === 0, { lit, beside, gone, want: 255 * enc(0.5 / 240) });
  const text = await page.evaluate(() => { const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true }); const lum = q => { c.fillStyle = getComputedStyle(document.querySelector(q)).color; c.fillRect(0, 0, 1, 1); return c.getImageData(0, 0, 1, 1).data[1]; }; return lum("#guide h2"); });
  check("3: the text is dimmed", text < 110, text);
  await slide(100); const black = parseFloat(await out());
  await page.click("#guide-next"); const marks = [];
  for (let v = 0; v < 4; v++) { await slide(v); s = await shot(); const w = 0.44 * H, x = W / 2 - 0.5 * (w * 1.12); const m = at(s, x, cy), f = at(s, x + 0.45 * w, cy); marks.push(Math.max(...m.map((q, k) => Math.abs(q - f[k])))); }
  check("4: the mark in the red gets fainter and is gone at P3", marks[0] > 0 && marks.every((v, k) => !k || v <= marks[k - 1]) && marks[3] === 0, marks);
  await slide(1); const colors = await out();
  await page.click("#guide-next");
  const sum = await page.$$eval("#guide dd", l => l.map(x => x.textContent)); check("5: what was found", JSON.stringify(sum) === JSON.stringify(["240 cd/m²", `${peak} cd/m²`, `${black} cd/m²`, colors]) && await page.isHidden("#guide-slide"), sum);
  await page.click("#guide-back"); check("back keeps it", (await out()) === colors); await page.click("#guide-next"); await page.click("#guide-next"); await sleep(700);
  const after = await page.evaluate(() => ({ screen: player.hdrScreen, on: player.hdrDisplayOn, open: !!document.querySelector("#guide"), full: !!document.fullscreenElement, playing: !player.paused, kept: JSON.parse(localStorage.getItem("lumenframe.hdrScreen")), notice: document.querySelector(".notice")?.textContent, path: player.path }));
  check("saved, HDR output on, the video goes on; another path is offered, not taken", after.on && after.screen.white === 240 && after.screen.peak === peak && after.screen.black === black && after.screen.gamut === "p3-80" && after.kept.on && !after.open && !after.full && after.playing && after.path === "native" && /Switch to Hardware/.test(after.notice), after);
  await page.click("#path-button"); await page.click("#screen-guide"); await page.waitForSelector("#guide[open]"); await sleep(400); await page.click("#guide-next"); await slide(90); await page.click("#guide-close"); await sleep(400);
  check("left early, nothing changes", await page.evaluate(() => player.hdrScreen.white) === 240 && !(await page.$("#guide")));
  await page.goto(`${b.base}/?calibrate`); await page.waitForSelector("#guide[open]"); check("it has an address of its own", true);
  errors.push(...b.errors); await b.close();
}
{
  const b = await launch({ width: 1280, height: 720 }), { page } = b;
  await page.goto(b.base); await page.click("#picker-guide"); await page.waitForSelector("#guide[open]"); await sleep(500);
  check("no HDR display: it says so and what to do, and does not start", /does not show HDR/.test(await page.textContent("#guide-head")) && await page.isHidden("#guide-next"), await page.textContent("#guide-head"));
  await page.click("#guide-close"); await sleep(200); check("and can be left", !(await page.$("#guide")));
  errors.push(...b.errors); await b.close();
}
console.log(failed || errors.length ? `FAILED ${failed} ${JSON.stringify(errors.slice(0, 3))}` : `PASSED ${n}`);
if (failed || errors.length) process.exitCode = 1;
