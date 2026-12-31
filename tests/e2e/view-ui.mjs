// What people do with zoom, frame steps, saved frames and the place a video was left at: keys, wheel, dragging, two fingers, the menu.
// node tests/e2e/view-ui.mjs   (npm run media first)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FFMPEG, launch, sleep } from "./harness.mjs";
import { readPng } from "./png.mjs";

const MEDIA = path.join(import.meta.dirname, "..", "media"), TMP = path.join(MEDIA, "tmp"), LONG = path.join(TMP, "long.mkv");
fs.mkdirSync(TMP, { recursive: true });
if (!fs.existsSync(LONG)) execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=320x180:r=10:d=400", "-f", "lavfi", "-i", "sine=300:r=48000:d=400", "-c:v", "libx264", "-preset", "ultrafast", "-g", "50", "-c:a", "aac", "-b:a", "48k", LONG]);
process.env.MEDIA_DIRS = [MEDIA, TMP].join(";");
const b = await launch({ width: 1280, height: 720 }), { page } = b;
let n = 0, failed = 0;
const check = (what, ok, detail = "") => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : "  " + JSON.stringify(detail)}`); };
const now = () => page.evaluate(() => ({ x: player.view.x, y: player.view.y, zoom: player.zoom, z: player.view.zoom, paused: player.paused, t: player.currentTime, frame: player.engine?.frameTime, text: document.querySelector("#view-name").textContent, fullscreen: !!document.fullscreenElement, volume: player.volume }));
const go = async (name, extra = "") => { await page.goto(`${b.base}/?src=/media/${name}${extra}`); await page.waitForFunction(() => globalThis.player?.readyState >= 2 && !player.paused && player.currentTime > 0, null, { timeout: 15000 }); };
const key = async (k, ms = 80) => { await page.keyboard.press(k); await sleep(ms); return now(); };

for (const p of ["native", "software"]) {
  await go("sync1080.mp4", `&path=${p}`);
  // frame by frame: a key while playing pauses; held down it goes on without a backlog
  const s1 = await key(".", 300), s2 = await key(".", 300), s3 = await key(",", 300);
  check(`${p}: . and , step`, s1.paused && s2.frame > s1.frame && Math.abs(s3.frame - s1.frame) < 0.002, [s1, s2, s3]);
  await page.keyboard.down("."); for (let k = 0; k < 40; k++) { await page.keyboard.down("."); await sleep(15); } await page.keyboard.up(".");
  await sleep(250); const h1 = await now(); await sleep(400); const h2 = await now();
  check(`${p}: held down, it stops with the key`, h1.frame > s3.frame + 0.2 && h1.frame === h2.frame, [s3.frame, h1.frame, h2.frame]);
  // the wheel, at the pointer
  await page.mouse.move(320, 180); await page.keyboard.down("Control"); for (let k = 0; k < 4; k++) await page.mouse.wheel(0, -100); await page.keyboard.up("Control"); await sleep(200);
  const w = await now(), page1 = await page.evaluate(() => devicePixelRatio + "," + (window.visualViewport?.scale ?? 1));
  check(`${p}: Ctrl + wheel zooms at the pointer`, Math.abs(w.zoom - 1.25 ** 4) < 0.01 && w.x < 0.5 && w.y < 0.5 && w.text.includes("244") && page1 === "1,1", { w, page1 });
  await page.mouse.wheel(0, -100); await sleep(100);
  check(`${p}: the wheel alone does nothing`, (await now()).zoom === w.zoom);
  // dragging: moves the picture and does not count as a click; a click still does
  await page.mouse.move(640, 300); await page.mouse.down(); await page.mouse.move(700, 330, { steps: 4 }); await page.mouse.up(); await sleep(350);
  const d = await now();
  check(`${p}: a quick drag moves it and is no click`, d.paused && Math.abs((w.x - d.x) * 1280 * w.zoom - 60) < 1 && Math.abs((w.y - d.y) * 720 * w.zoom - 30) < 1, { w, d });
  await page.mouse.click(640, 300); await sleep(500);
  const c = await now(); check(`${p}: a click plays`, !c.paused && c.zoom === d.zoom, c);
  await page.keyboard.press("k"); await sleep(200);
  // limits and keys
  for (let k = 0; k < 14; k++) await page.keyboard.press("+");
  check(`${p}: at most 800%`, (await now()).zoom === 8, await now());
  const v0 = await now(), v1 = await key("Shift+ArrowRight"), v2 = await key("Shift+ArrowLeft");
  check(`${p}: Shift + arrows move it, not the time or volume`, v1.x > v0.x && Math.abs(v2.x - v0.x) < 1e-9 && v1.t === v0.t && v1.volume === v0.volume, [v0, v1]);
  for (let k = 0; k < 14; k++) await page.keyboard.press("-");
  const lo = await now(); check(`${p}: at least the whole picture`, lo.zoom === 1 && lo.x === 0.5 && lo.text === "", lo);
  await key("+"); check(`${p}: Backspace shows the whole picture`, (await key("Backspace")).zoom === 1);
  // unzoomed, a drag is no drag
  await page.mouse.move(640, 300); await page.mouse.down(); await page.mouse.move(690, 300, { steps: 3 }); await page.mouse.up(); await sleep(350);
  check(`${p}: not zoomed, a press is a click`, !(await now()).paused);
  await page.keyboard.press("k");
  // not zoomed, in a tall window: dragged between its black bars, with the keys too, and back to the middle
  await page.setViewportSize({ width: 720, height: 900 }); await sleep(200);
  const bar = () => page.evaluate(() => ({ bar: player.view.bar ?? 0.5, room: player.barRoom, y: player.path === "native" ? new DOMMatrix(getComputedStyle(player.nativeVideo).transform).f : null, paused: player.paused }));
  const drag = async (dy, dx = 0) => { await page.mouse.move(360, 450); await page.mouse.down(); await page.mouse.move(360 + dx, 450 + dy, { steps: 6 }); await page.mouse.up(); await sleep(300); return bar(); };
  const b0 = await bar(), b1 = await drag(-100); check(`${p}: a drag moves it between its black bars, and is no click`, Math.abs(b1.bar - 0.5 + 100 / b0.room) < 0.002 && b1.paused === b0.paused && (p !== "native" || Math.abs(b1.y + 100) < 1), { b0, b1 });
  const b2 = await drag(-1000), b3 = await key("Shift+ArrowDown").then(bar); check(`${p}: up to the top; Shift + arrows`, b2.bar === 0 && b3.bar > 0.1 && b3.bar < 0.4, { b2, b3 });
  await key("Backspace"); const b4 = await bar(); await drag(-60); const b5 = await drag(55); check(`${p}: Backspace puts it back in the middle, letting go close to it too`, b4.bar === 0.5 && b5.bar === 0.5, { b4, b5 });
  // the button that puts it back: there when moved or zoomed, gone otherwise
  const reset = () => page.evaluate(() => { const b = document.querySelector("#view-reset"), r = b.getBoundingClientRect(); return r.width > 0 && !b.hidden; });
  const r0 = await reset(); await drag(-100); const r1 = await reset(); await page.click("#view-reset"); await sleep(150); const r2 = await reset(), r3 = await bar(); await key("+"); const r4 = await reset(); await page.click("#view-reset"); await sleep(150); const r5 = await now();
  check(`${p}: Reset view, while there is something to reset`, !r0 && r1 && !r2 && r3.bar === 0.5 && r4 && r5.zoom === 1 && r5.t !== undefined && !(await reset()), { r0, r1, r2, r3, r4, r5 });
  await page.setViewportSize({ width: 1280, height: 720 }); await sleep(200);
  // fill: the player is made wider than the picture, and follows
  await page.setViewportSize({ width: 1280, height: 540 }); await sleep(200);
  const f = await key("w", 200); check(`${p}: w fills the player`, f.z === "fill" && Math.abs(f.zoom - 4 / 3) < 0.003, f);
  await page.setViewportSize({ width: 1280, height: 480 }); await sleep(200);
  check(`${p}: and follows its shape`, Math.abs((await now()).zoom - 1.5) < 0.003, await now());
  check(`${p}: w again: the whole picture`, (await key("w", 200)).zoom === 1);
  await page.setViewportSize({ width: 1280, height: 720 }); await sleep(200);
  // two fingers
  const cdp = await b.ctx.newCDPSession(page), touch = (type, pts) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
  await touch("touchStart", [[540, 360], [740, 360]]); for (let k = 1; k <= 10; k++) await touch("touchMove", [[540 - 10 * k, 360], [740 + 10 * k, 360]]); await touch("touchEnd", []); await sleep(300);
  const pi = await now(); check(`${p}: two fingers zoom`, Math.abs(pi.zoom - 2) < 0.05 && Math.abs(pi.x - 0.5) < 0.01 && pi.paused, pi);
  await touch("touchStart", [[640, 360]]); for (let k = 1; k <= 5; k++) await touch("touchMove", [[640 + 20 * k, 360]]); await touch("touchEnd", []); await sleep(300);
  const p1 = await now(); check(`${p}: one finger moves it`, Math.abs((pi.x - p1.x) * 1280 * pi.zoom - 100) < 6, [pi, p1]);
  // the menu
  await page.click("#view-button"); await sleep(150);
  if (process.env.WP_SHOT) await page.screenshot({ path: process.env.WP_SHOT });
  await page.click('#view-menu [data-zoom="0"]'); const m0 = await now(); await page.click("#view-fill"); const m1 = await page.evaluate(() => [player.view.zoom, document.querySelector("#view-fill").getAttribute("aria-checked"), document.querySelector("#view-menu").matches(":popover-open")].join());
  await page.click('#view-menu [data-step="1"]'); await sleep(250); const m2 = await now();
  check(`${p}: the menu does the same and stays open`, m0.zoom === 1 && m1 === "fill,true,true" && m2.frame > m0.frame, { m0, m1, m2 });
  // a frame saved: the picture on screen, whole, in the video's size, with its time in the name
  await page.evaluate(() => player.zoomTo(3, 100, 100));
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#view-save")]), file = path.join(TMP, `saved-${p}.png`);
  await dl.saveAs(file); const png = readPng(fs.readFileSync(file)), at = await now(), name = dl.suggestedFilename(), said = /^sync1080 0-(\d\d)\.(\d{3})\.png$/.exec(name);
  check(`${p}: a saved frame`, png.w === 1920 && png.h === 1080 && said && Math.abs(Number(said[1]) + said[2] / 1000 - at.frame) < 0.002, { name, w: png.w, h: png.h, at: at.frame });
  fs.rmSync(file);
}

// the place a video was left at
const left = async () => page.evaluate(() => localStorage.getItem("lumenframe.places"));
await go("long.mkv"); check("a new video starts at the start", (await now()).t < 5);
await page.evaluate(() => new Promise(r => { player.addEventListener("seeked", () => setTimeout(r, 300), { once: true }); player.currentTime = 200; }));
await page.evaluate(() => player.pause()); await sleep(100);
const kept = await left(), stop = (await now()).t;
check("its place is kept, not its name", !!kept && !/long|mkv/i.test(kept), kept);
await page.goto(`${b.base}/?src=/media/long.mkv`); await page.waitForFunction(() => globalThis.player?.readyState >= 2); await sleep(300);
const again = await now(), told = await page.evaluate(() => document.querySelector("#notices").textContent);
check("opened again, it goes on there and says so", Math.abs(again.t - stop) < 2 && /Goes on at 3:2\d.*Start over/.test(told), { again: again.t, stop, told });
await page.click("#notices button"); await sleep(600); check("Start over", (await now()).t < 3, await now());
await sleep(200); check("then there is no place to go back to", !(await left()) || await left() === "{}", await left());
await go("long.mkv", "&t=100"); check("a link's time comes first", Math.abs((await now()).t - 100) < 4, await now());
await page.evaluate(() => new Promise(r => { player.addEventListener("seeked", () => setTimeout(r, 300), { once: true }); player.currentTime = 390; })); check("at the end it is forgotten", !(await left()) || await left() === "{}", await left());
await go("sync1080.mp4"); await sleep(300); check("a few seconds in, none is kept", !(await left()) || await left() === "{}", await left());
const errors = b.errors;
console.log("page errors:", errors, failed || errors.length ? `FAILED ${failed + errors.length}` : `PASSED ${n}`);
if (failed || errors.length) process.exitCode = 1;
await b.close();
