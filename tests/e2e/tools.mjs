// Chapters, a part repeated, the sound moved far, and the page of keys: by keys, menus and the seek bar.
// node tests/e2e/tools.mjs [path]   (npm run media first)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FFMPEG, launch, PATHS, sleep, some } from "./harness.mjs";

const only = process.argv[2], MEDIA = path.join(import.meta.dirname, "..", "media"), TMP = path.join(MEDIA, "tmp"), LIST = [[0, "Opening"], [12.3, "The harbour at night"], [30, "Überfahrt"], [45, "Credits"]];
fs.mkdirSync(TMP, { recursive: true });
const meta = path.join(TMP, "chapters.txt");
fs.writeFileSync(meta, ";FFMETADATA1\n" + LIST.map(([t, n], k) => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${t * 1000}\nEND=${(LIST[k + 1]?.[0] ?? 60) * 1000}\ntitle=${n}\n`).join(""));
for (const x of ["mkv", "mp4"]) execFileSync(FFMPEG, ["-v", "error", "-y", "-i", path.join(MEDIA, "subs." + x), "-i", meta, "-map", "0", "-map_chapters", "1", "-c", "copy", path.join(TMP, "chapters." + x)]);
process.env.MEDIA_DIRS = [MEDIA, TMP].join(";");
const b = await launch({ width: 1280, height: 720 }), { page } = b;
let n = 0, failed = 0;
const check = (what, ok, detail = "") => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : "  " + JSON.stringify(detail)}`); };
const go = async (name, p) => { await page.goto(`${b.base}/?src=/media/${name}&path=${p}`); await page.waitForFunction(() => globalThis.player?.readyState >= 2 && !player.paused && player.currentTime > 0, null, { timeout: 20000 }); };
const now = () => page.evaluate(() => ({ t: player.currentTime, frame: player.engine?.frameTime, paused: player.paused, part: player.loopPart, seeking: player.seeking }));
const settled = () => page.waitForFunction(() => !player.seeking && player.readyState >= 2, null, { timeout: 15000 }).then(() => sleep(150));
const key = async k => { await page.keyboard.press(k); await sleep(60); await settled(); return now(); };
const segments = () => page.evaluate(() => document.querySelector("video-skin").shadowRoot.querySelectorAll(".media-time-slider-chapter").length);

for (const p of some(PATHS.filter(p => !only || p === only), "path")) {
  for (const file of p === "native" ? ["chapters.mkv", "chapters.mp4"] : ["chapters.mkv"]) {
    await go(file, p); await page.waitForFunction(() => player.chapters.length, null, { timeout: 5000 }).catch(() => {}); await page.keyboard.press("k"); await sleep(300);
    const got = await page.evaluate(() => player.chapters);
    check(`${p} ${file}: the chapters`, got.length === 4 && got.every((c, k) => Math.abs(c.time - LIST[k][0]) < 0.002 && c.title === LIST[k][1]), got);
    check(`${p} ${file}: on the seek bar`, await segments() === 4, await segments());
    const next = await key("PageUp"), third = await key("PageUp"), back = await key("PageDown");
    check(`${p} ${file}: Page Up and Page Down`, Math.abs(next.frame - 12.3) < 0.05 && Math.abs(third.frame - 30) < 0.05 && Math.abs(back.frame - 12.3) < 0.05, { next, third, back });
    await page.evaluate(() => { player.currentTime = 20; }); await settled();
    const start = await key("PageDown"); check(`${p} ${file}: well into one, Page Down goes to its start`, Math.abs(start.frame - 12.3) < 0.05, start);
    await page.click("#chapters-button"); await sleep(150);
    const menu = await page.$$eval("#chapters-menu button", l => l.map(x => [x.textContent, x.getAttribute("aria-checked")]));
    await page.click("#chapters-menu button:nth-child(4)"); await sleep(100); await settled();
    const last = await now(); check(`${p} ${file}: the menu`, menu.length === 4 && menu[1][1] === "true" && menu[2][0] === "0:30Überfahrt" && Math.abs(last.frame - 45) < 0.05, { menu, last });
  }
  // another file without any
  await page.evaluate(() => player.open({ url: "/media/short.mkv" })); await settled(); await sleep(300);
  check(`${p}: none in the next file`, await page.isHidden("#chapters-button") && await segments() <= 1 && await page.evaluate(() => player.chapters.length === 0), await segments());

  // a part repeated, from a place that is no key frame
  await go("sync1080.mp4", p); await key("k"); await page.evaluate(() => player.seekExact(33.37)); await settled();
  const a = await key("a"); await page.evaluate(() => player.seekExact(34.61)); await settled(); const z = await key("a");
  check(`${p}: a sets its start, then its end, and goes back`, a.part?.b === null && Math.abs(z.part.a - 33.37) < 0.05 && Math.abs(z.part.b - 34.61) < 0.05 && Math.abs(z.frame - z.part.a) < 0.05, { a, z });
  const band = await page.evaluate(() => { const r = document.querySelector("video-skin").shadowRoot, s = r.querySelector(".media-time-slider").getBoundingClientRect(), q = r.querySelector(".loop-band").getBoundingClientRect(); return { left: (q.left - s.left) / s.width * player.duration, right: (q.right - s.left) / s.width * player.duration }; });
  check(`${p}: marked on the seek bar`, Math.abs(band.left - 33.37) < 1.5 && Math.abs(band.right - 34.61) < 2.5, band);
  const seen = await page.evaluate(async () => { const l = []; let on = true; const f = () => { if (!player.seeking) l.push([player.currentTime, player.engine.frameTime]); if (on) requestAnimationFrame(f); }; await player.play(); f(); await new Promise(r => setTimeout(r, 6500)); on = false; let rounds = 0; for (let k = 1; k < l.length; k++) if (l[k][0] < l[k - 1][0] - 0.5) rounds++; return { rounds, lo: Math.min(...l.map(x => x[0])), hi: Math.max(...l.map(x => x[0])), first: Math.min(...l.map(x => x[1])), paused: player.paused }; });
  check(`${p}: it repeats, from its start to its end`, seen.rounds >= 3 && seen.lo > 33.3 && seen.lo < 33.5 && seen.hi > 34.5 && seen.hi < 34.8 && seen.first > 33.3 && !seen.paused, seen);
  await page.evaluate(async () => { player.pause(); player.seekExact(player.loopPart.b - 0.1); }); await settled(); for (let k = 0; k < 6; k++) { await page.keyboard.press("."); await sleep(250); }
  const over = await now(); check(`${p}: stepped past its end while paused, it stays there`, over.t > over.part.b && over.paused, over);
  await page.evaluate(() => { player.currentTime = 40; void player.play(); }); await settled(); await sleep(1200);
  const past = await now(); check(`${p}: past it by hand, it plays on`, past.t > 40.5 && past.t < 43, past);
  await key("a"); check(`${p}: a a third time ends it`, (await now()).part === null && await page.evaluate(() => document.querySelector("video-skin").shadowRoot.querySelector(".loop-band").hidden));
  // up to the very end of the file
  const end = await page.evaluate(async () => { const d = player.duration; let ended = 0; player.addEventListener("ended", () => ended++); player.setLoop(d - 1.5, d + 5); player.seekExact(d - 1); await player.play(); await new Promise(r => setTimeout(r, 3500)); return { ended, t: player.currentTime - d, paused: player.paused, tooShort: player.setLoop(5, 5.1), part: player.loopPart.b - d }; });
  check(`${p}: a part at the end of the file repeats too; too short a one is refused`, !end.paused && end.t > -1.6 && end.t < 0 && end.tooShort === false && end.part < 0, end);
  await page.evaluate(() => player.open({ url: "/media/short.mkv" })); check(`${p}: over with the next file`, (await now()).part === null);

  // the sound moved by seconds: at the start it has silence before it, at the end it must not make the file longer
  await page.evaluate(() => { player.audioDelay = 2; }); await go("short.mkv", p);
  await page.evaluate(async () => { player.audioDelay = 2; await new Promise(r => setTimeout(r, 1200)); player.currentTime = 0; }); await settled();
  const far = await page.evaluate(async () => { const t0 = performance.now(); await player.play(); await new Promise(r => setTimeout(r, 2500)); const a = player.currentTime, took = (performance.now() - t0) / 1000, d = player.duration; let ended = false; player.addEventListener("ended", () => { ended = true; }, { once: true }); player.currentTime = d - 1; await new Promise(r => setTimeout(r, 3500)); return { a, took, ended, over: player.duration - player.info.duration, error: player.error?.message }; });
  check(`${p}: the sound 2 s later: it plays from the start and ends on time`, far.a > 1.7 && far.ended && Math.abs(far.over) < 0.05 && !far.error, far);
  await page.evaluate(() => { player.audioDelay = 9; }); check(`${p}: 5 s at most`, await page.evaluate(() => player.audioDelay) === 5);
  await page.evaluate(() => { player.audioDelay = 0; }); await sleep(500);
  await page.click("video-skin", { position: { x: 640, y: 200 } }); await sleep(300); await page.keyboard.press("Shift+X"); await page.keyboard.press("Shift+X"); await page.keyboard.press("Shift+Z"); await sleep(400);
  check(`${p}: Shift + X and Shift + Z move the sound, not the subtitles`, await page.evaluate(() => player.audioDelay === 0.05 && player.subtitleDelay === 0 && document.querySelector("#audio-name").textContent === " +0.05 s"), await page.evaluate(() => [player.audioDelay, player.subtitleDelay]));
}
// the page of keys; the player's own keys rest while it is open
await go("sync1080.mp4", "native"); await key("k");
const before = await now(); await page.keyboard.press("?"); await sleep(200);
const open = await page.evaluate(() => ({ open: document.querySelector("#keys").open, rows: document.querySelectorAll("#keys dt").length, focus: document.activeElement.textContent }));
await page.keyboard.press("ArrowRight"); await page.keyboard.press("a"); await page.keyboard.press("."); await sleep(300);
const during = await now(); await page.keyboard.press("Escape"); await sleep(200);
check("? opens the page of keys, Escape closes it, no key reaches the player meanwhile", open.open && open.rows > 20 && open.focus === "Close" && during.t === before.t && during.part === null && !(await page.evaluate(() => document.querySelector("#keys").open)), { open, before, during });
await page.keyboard.press("ArrowRight"); await sleep(400); check("then the player has them again", (await now()).t > before.t + 1);
const known = await page.evaluate(() => [...document.querySelector("video-skin").shadowRoot.querySelectorAll("media-hotkey")].map(h => h.getAttribute("keys")));
const listed = await page.evaluate(() => [...document.querySelectorAll("#keys dt")].map(x => x.textContent).join(" "));
const shown = { ArrowRight: "→", ArrowLeft: "←", ArrowUp: "↑", ArrowDown: "↓", "0-9": "0 to 9" };
check("every key of the player's own controls is on it", known.length > 10 && known.every(k => listed.toLowerCase().includes((shown[k] ?? k).toLowerCase())), known.filter(k => !listed.toLowerCase().includes((shown[k] ?? k).toLowerCase())));
console.log(failed || b.errors.length ? `FAILED ${failed} ${JSON.stringify(b.errors.slice(0, 3))}` : `PASSED ${n}`);
if (failed || b.errors.length) process.exitCode = 1;
await b.close();
