// The HDR calibration guide (src/calibrate): a display read from the report of Windows' dxdiag; the eye test with a viewer of known eyes,
// its marks and their light measured on the screen; the old and new values compared on the film. No HDR display needed: Chrome is told that
// it has one, and the canvas is shown at 20% opacity, where light above the page's white can be measured in a screenshot (hdr-screen.mjs).
// node tests/e2e/calibrate.mjs   (npm run media first; a clip of tools/mpv-probe)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launch, sleep, TOOLCHAIN } from "./harness.mjs";
import { readPng } from "./png.mjs";
process.env.MEDIA_DIRS = [path.join(import.meta.dirname, "..", "media"), path.join(TOOLCHAIN, "clips")].join(";");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-guide-")), W = 1280, H = 720;
let n = 0, failed = 0; const errors = [];
const check = (what, ok, detail = "") => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : "  " + JSON.stringify(detail)}`); };
const enc = v => v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
// dxdiag's report, as Windows 11 writes it
const card = (name, size, hdr) => `           Card name: Test card\r\n        Current Mode: ${size} (32 bit) (120Hz)\r\n         HDR Support: ${hdr ? "Supported" : "Not Supported"}\r\n Display Color Space: DXGI_COLOR_SPACE_RGB_FULL_${hdr ? "G2084_NONE_P2020" : "G22_NONE_P709"}\r\n     Color Primaries: Red(0.649412,0.340816), Green(0.310548,0.630860), Blue(0.147463,0.050787), White Point(0.313476,0.329101)\r\n   Display Luminance: Min Luminance = ${hdr ? "0.059900" : "0.500000"}, Max Luminance = ${hdr ? "460.000000" : "270.000000"}, MaxFullFrameLuminance = 460.000000\r\n        Monitor Name: Generic PnP Monitor\r\n       Monitor Model: ${name}\r\n   Active Color Mode: DISPLAYCONFIG_ADVANCED_COLOR_MODE_${hdr ? "HDR" : "SDR"}\r\n\r\n`;
const report = (...c) => `------------------\r\nSystem Information\r\n------------------\r\n\r\n---------------\r\nDisplay Devices\r\n---------------\r\n${c.join("")}-------------\r\nSound Devices\r\n-------------\r\n`;
{
  const b = await launch({ width: W, height: H, args: ["--force-color-profile=scrgb-linear"] }), { page } = b;
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => { globalThis.__lumenframeTest = { guide: q => { globalThis.Q = q; } }; const f = Element.prototype.requestFullscreen; Element.prototype.requestFullscreen = function (...a) { globalThis.asked = [this === document.documentElement, navigator.userActivation.isActive]; return f.apply(this, a); }; }); // Chrome may refuse full screen here ("not granted", ui.mjs)
  const head = () => page.textContent("#guide-head"), body = () => page.textContent("#guide-body"), out = () => page.textContent("#guide output"), sum = () => page.$$eval("#guide dd", l => l.map(x => x.textContent));
  const slide = async v => { await page.evaluate(v => { const i = document.querySelector('#guide input[type="range"]'); i.value = v; i.dispatchEvent(new Event("input")); }, v); await sleep(100); };
  const fade = op => page.evaluate(op => { document.querySelector("#guide canvas").style.opacity = op; }, op);
  const shot = async () => { await sleep(120); return readPng(await page.screenshot()); }, at = (s, x, y) => { const k = (Math.round(y) * s.w + Math.round(x)) * s.ch; return [s.px[k], s.px[k + 1], s.px[k + 2]]; };
  const guide = async way => { await page.click("#path-button"); await page.click("#screen-guide"); await page.waitForSelector("#guide[open]"); await page.waitForSelector(`[data-way="${way}"]`, { state: "visible" }); await page.click(`[data-way="${way}"]`); };
  const file = async (name, text) => { const f = path.join(TMP, name); fs.writeFileSync(f, text); await page.setInputFiles('#guide input[type="file"]', f); await sleep(200); };
  const size = await page.evaluate(() => `${Math.round(screen.width * devicePixelRatio)} x ${Math.round(screen.height * devicePixelRatio)}`);
  await page.goto(`${b.base}/?src=/media/hdr10_p3_1000.mkv&path=software`); await page.waitForFunction(() => globalThis.player?.readyState >= 2 && !player.paused); await sleep(400);
  await page.evaluate(() => { player.loop = true; });

  // --- from Windows ---
  await guide("file");
  const t0 = await page.evaluate(() => [player.paused, player.currentTime, globalThis.asked]); await page.keyboard.press("ArrowRight"); await page.keyboard.press("a");
  check("the video waits, its keys rest; no full screen yet, a file could not be dropped then", t0[0] && !t0[2] && await page.evaluate(t => player.currentTime === t && player.loopPart === null, t0[1]), t0);
  check("the line to run", (await page.textContent("#guide code")) === 'dxdiag /t "%USERPROFILE%\\Downloads\\display.txt"' && await page.isHidden("#guide-next"));
  await file("other.txt", "Shopping list"); check("another file: it says so", /not the report/.test(await body()) && await page.isHidden("#guide-next"), await body());
  await file("sdr.txt", report(card("Plain", size, false))); check("no display in HDR: it says what to do", /Turn on “Use HDR”/.test(await body()) && await page.isHidden("#guide-next"), await body());
  await file("two.txt", report(card("Twin A", size, true), card("Twin B", size, true)));
  check("two alike: asked which", /Which display/.test(await body()) && await page.isHidden("#guide-next") && (await page.$$("#guide-displays button")).length === 2, await body());
  await page.click("#guide-displays button:nth-child(2)"); check("and chosen", await page.isVisible("#guide-next") && await page.getAttribute("#guide-displays button:nth-child(2)", "aria-checked") === "true");
  await page.click("#guide-back"); const src = await page.evaluate(() => player.currentSrc);
  await page.evaluate(t => { const d = new DataTransfer(); d.items.add(new File([t], "display.txt")); document.querySelector("#guide").dispatchEvent(new DragEvent("drop", { dataTransfer: d, bubbles: true, cancelable: true })); }, report(card("Upright", "1080 x 1920", false), card("ABC 24", size, true))); await sleep(300);
  check("dropped: found by itself among others, and not opened as a video", /ABC 24/.test(await page.textContent("#guide-displays")) && await page.isVisible("#guide-next") && await page.evaluate(() => player.currentSrc) === src, await page.textContent("#guide-displays"));
  await page.click("#guide-next"); await slide(20); check("Windows' number and its light", (await out()) === "20 (160 cd/m²)", await out());
  await page.click("#guide-next"); check("found exactly", JSON.stringify(await sum()) === JSON.stringify(["160 cd/m²", "460 cd/m²", "0.0599 cd/m²", "Its own (80% DCI-P3)"]), await sum());
  check("the last look says what comes next, and does not doubt the display's own numbers", (await page.textContent("#guide-next")) === "Compare on the film" && /own numbers.*not a wrong number.*old values and with these/.test(await page.textContent("#guide-more")), await page.textContent("#guide-more"));
  await sleep(200); let s = await shot(); const row = k => Array.from({ length: 8 }, (_, i) => at(s, W / 2 + (i - 3.5) * 0.11 * H, H * 0.09 + k * 0.121 * H)), apart = l => Math.min(...l.slice(1).map((c, i) => Math.max(...c.map((v, j) => Math.abs(v - l[i][j])))));
  check("the last look: every step of the dark, red and green rows differs from the next", [0, 1, 2].every(k => apart(row(k)) >= 1), [0, 1, 2].map(k => apart(row(k))));
  await fade(0.2); s = await shot(); check("and of the bright one, up to the peak", apart(row(3)) >= 1 && Math.abs(row(3)[7][1] - 255 * 0.2 * enc(460 / 160)) <= 1.5, [row(3), 255 * 0.2 * enc(460 / 160)]);
  const before = await page.evaluate(() => ({ s: player.hdrScreen, on: player.hdrDisplayOn }));
  await page.click("#guide-next"); await page.waitForSelector("#compare"); await sleep(700);
  const now = () => page.evaluate(() => ({ peak: player.hdrScreen.peak, on: player.hdrDisplayOn, own: Array.isArray(player.hdrScreen.gamut), text: document.querySelector("#compare p")?.textContent, playing: !player.paused, path: player.path, error: player.error?.message, field: document.querySelector("#screen-own").value }));
  const a1 = await now(); await page.click("#compare button:nth-of-type(1)"); await sleep(900); const a2 = await now(); await page.click("#compare button:nth-of-type(1)"); await sleep(900); const a3 = await now();
  check("saved and the film goes on; the old values and the new by turns", a1.peak === 460 && a1.on && a1.own && a1.playing && a1.field.startsWith("0.649412") && a2.peak === before.s.peak && a2.on === before.on && /old values/.test(a2.text) && a3.peak === 460 && a3.on && !a3.error, { a1, a2, a3 });
  await page.click("#compare button:nth-of-type(2)"); await sleep(700); const a4 = await now(); check("Keep old puts all of it back", a4.peak === before.s.peak && a4.on === before.on && a4.text === undefined, a4);

  // --- by eye ---
  await page.evaluate(() => { player.hdrScreen = { ...player.hdrScreen, gamut: "srgb" }; });
  await guide("eye"); await slide(20); await page.click("#guide-next");
  check("full screen for the test, asked of the whole page while the click counts", String(await page.evaluate(() => globalThis.asked)) === "true,true", await page.evaluate(() => globalThis.asked));
  const KEY = { left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown" };
  const ask = async () => { await page.waitForFunction(() => globalThis.Q || !document.querySelector("#guide").hasAttribute("data-asking")); return page.evaluate(() => { const q = globalThis.Q; globalThis.Q = null; return q; }); };
  /** Answers until it is done. sees(level): what the viewer sees. how: keys, or the mouse on the mark. */
  const answer = async (sees, how = "keys") => { const places = []; for (let k = 0; k < 30; k++) { const q = await ask(); if (!q) return { k, places }; places.push(q.place); if (!sees(q)) await page.click("#guide-none"); else if (how === "keys") await page.keyboard.press(KEY[q.place]); else await page.mouse.click(W / 2 + { left: -130, right: 130, up: 0, down: 0 }[q.place], H * 0.31 + { up: -70, down: 70, left: 0, right: 0 }[q.place]); } return { k: 99, places }; };
  // the first question, measured: the mark where it should be, 4% darker than the field, both in the light they stand for
  await fade(0.2); let q = await ask(); s = await shot();
  const { field, levelOf, atPeak, atBlack } = await import("../../src/calibrate/patterns.ts"), f = field("peak", W, H), off = { left: [-f.dx, 0], right: [f.dx, 0], up: [0, -f.dy], down: [0, f.dy] }, v = levelOf.peak(q.level, 160);
  const lit = Object.fromEntries(Object.entries(off).map(([p, [x, y]]) => [p, at(s, f.cx + x, f.cy + y)[1]])), ground = lit[Object.keys(off).find(p => p !== q.place)];
  check("the mark is on the side it is said to be, and only there, in the light it stands for", Math.abs(lit[q.place] - 51 * enc(v / 160)) <= 1.2 && Math.abs(ground - 51 * enc(1.04 * v / 160)) <= 1.2 && Object.entries(lit).every(([p, x]) => p === q.place ? x < ground : x === ground), { q, v, lit, want: [51 * enc(v / 160), 51 * enc(1.04 * v / 160)] });
  await fade(1); await page.keyboard.press(KEY[q.place]);
  const P = atPeak(460), r1 = await answer(q => q.level < P); const peak = parseInt(await out());
  check("a viewer who sees up to 460: about that, in few questions, never twice on one side", Math.abs(peak - 460) <= 20 && r1.k <= 23 && r1.places.every((p, i) => !i || p !== r1.places[i - 1]) && new Set(r1.places).size === 4 && (await head()).includes(`${peak} cd/m²`), { peak, r1 });
  await page.click('#guide [data-by="1"]'); check("changed by hand", parseInt(await out()) > peak && (await head()).includes(await out()), await head()); await page.click('#guide [data-by="-1"]');
  await page.click("#guide-next");
  q = await ask(); s = await shot(); const fb = field("black", W, H), dark = at(s, fb.cx + { left: -fb.dx, right: fb.dx, up: 0, down: 0 }[q.place], fb.cy + { up: -fb.dy, down: fb.dy, left: 0, right: 0 }[q.place])[1];
  check("black: a little light on nothing at all, and dimmed text", dark >= 2 && dark <= 9 && at(s, fb.cx, fb.cy)[1] === 0 && await page.evaluate(() => { const c = new OffscreenCanvas(1, 1).getContext("2d"); c.fillStyle = getComputedStyle(document.querySelector("#guide h2")).color; c.fillRect(0, 0, 1, 1); return c.getImageData(0, 0, 1, 1).data[1]; }) < 110, dark);
  await page.keyboard.press(KEY[q.place]); const B = atBlack(0.06); await answer(q => q.level > B); const black = parseFloat(await out()); check("a viewer who sees from 0.06 on: about that", black > 0.045 && black < 0.075, black);
  await page.click("#guide-next"); const r3 = await answer(q => q.level < 0.27, "mouse"); const colors = await out();
  check("colors, by the mouse: the preset where the mark is gone", colors === "80% DCI-P3" && /80% DCI-P3/.test(await head()), { colors, r3 });
  await page.click("#guide-again"); await answer(() => true); check("seen all the way: it says that it cannot tell, and offers a careful guess", /never went away/.test(await head()) && (await out()) === "80% DCI-P3", [await head(), await out()]);
  await page.click("#guide-next"); const said = await sum(); check("what was found", said[1] === `${peak} cd/m²` && said[3] === "80% DCI-P3", said);
  await page.click("#guide-next"); await page.waitForSelector("#compare"); await page.click("#compare button:nth-of-type(3)"); await sleep(300);
  check("Keep new keeps it, here and for next time", await page.evaluate(p => player.hdrScreen.peak === p && player.hdrScreen.gamut === "p3-80" && player.hdrDisplayOn && JSON.parse(localStorage.getItem("lumenframe.hdrScreen")).screen.peak === p && !document.querySelector("#compare"), peak));
  // its own colors, once known, are not tested away
  await page.evaluate(() => { player.hdrScreen = { ...player.hdrScreen, gamut: [0.649412, 0.340816, 0.310548, 0.63086, 0.147463, 0.050787, 0.313476, 0.329101] }; });
  await guide("eye"); await page.click("#guide-next"); await answer(() => false); await page.click("#guide-next"); await answer(() => false); await page.click("#guide-next");
  check("its own colors are kept where they are known", /known already/.test(await head()) && (await out()) === "Its own (80% DCI-P3)" && (await page.textContent("#guide-again")) === "Test by eye", [await head(), await out()]);
  await page.click("#guide-close"); await sleep(400); check("left early, nothing changes", await page.evaluate(p => player.hdrScreen.peak === p, peak) && !(await page.$("#guide")) && await page.evaluate(() => !player.paused));
  // nothing changed: nothing to compare
  const same = report(card("ABC 24", size, true)), ready = () => page.waitForFunction(() => globalThis.player?.readyState >= 2 && !player.paused), again = async () => { await guide("file"); await file("one.txt", same); await page.click("#guide-next"); await slide(20); await page.click("#guide-next"); };
  await again(); await page.click("#guide-next"); await page.waitForSelector("#compare"); await page.click("#compare button:nth-of-type(3)");
  await again(); const t1 = await page.textContent("#guide-next"); await page.click("#guide-next"); await sleep(300); check("the same values again: saved, without a comparison", t1 === "Save and use" && !(await page.$("#compare")) && /had before/.test(await page.textContent("#notices")), [t1, await page.textContent("#notices")]);
  // from native, which shows none of it: over to Hardware, and compared there
  await page.evaluate(() => { player.hdrScreen = { ...player.hdrScreen, peak: 1000 }; }); await page.goto(`${b.base}/?src=/media/hdr10_p3_1000.mkv&path=native`); await ready();
  await again(); await page.click("#guide-next"); await page.click('#notices button:text("Compare on Hardware")'); await page.waitForSelector("#compare"); const n1 = await now(); await page.click("#compare button:nth-of-type(1)"); await sleep(600); const n2 = await now();
  check("native: compared on Hardware", n1.path === "hardware" && n1.peak === 460 && n2.peak === 1000 && !n2.error, { n1, n2 });
  await page.goto(`${b.base}/?calibrate`); await page.waitForSelector("#guide[open]"); check("it has an address of its own", true);
  errors.push(...b.errors); await b.close();
}
{
  const b = await launch({ width: W, height: H }), { page } = b;
  await page.goto(b.base); await page.click("#picker-guide"); await page.waitForSelector("#guide[open]"); await sleep(500);
  check("no HDR display: it says so and what to do, and does not start", /does not show HDR/.test(await page.textContent("#guide-head")) && await page.isHidden("#guide-next") && await page.isHidden("#guide-ways"), await page.textContent("#guide-head"));
  await page.click("#guide-close"); await sleep(200); check("and can be left", !(await page.$("#guide")));
  errors.push(...b.errors); await b.close();
}
console.log(failed || errors.length ? `FAILED ${failed} ${JSON.stringify(errors.slice(0, 3))}` : `PASSED ${n}`);
if (failed || errors.length) process.exitCode = 1;
fs.rmSync(TMP, { recursive: true, force: true });
