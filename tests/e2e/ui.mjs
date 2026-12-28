// The page around the player: keys after opening a file and after a click, the bar, menus and file pickers by keyboard, and all
// of it in fullscreen, where only the top layer is above the skin. node tests/e2e/ui.mjs
// Chrome may refuse fullscreen here ("not granted"): then the skin's container goes to the top layer as a popover, as fullscreen puts it there.
import { launch, sleep } from "./harness.mjs";

const b = await launch({ width: 1280, height: 720 }), p = b.page;
let failed = 0;
const check = (ok, name, info) => { if (!ok) failed++; console.log(ok ? "  ok  " : "  FAIL", name, ok ? "" : JSON.stringify(info)); };
const ev = f => p.evaluate(f), focus = () => ev(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; return e?.id || e?.localName; });

// the start page, by keyboard
const stops = [];
for (let k = 0; k < 4; k++) { await p.keyboard.press("Tab"); stops.push(await focus()); }
check(stops.includes("file-button"), "the file picker can be reached with Tab", stops);
const chooser = p.waitForEvent("filechooser", { timeout: 3000 }).catch(() => null);
await ev(() => document.querySelector("#file-button")?.focus()); await p.keyboard.press("Enter");
check(!!await chooser, "Enter opens it");

// opened from the list with the mouse: the player has the keys
await p.locator("#library button", { hasText: "sync1080.mp4" }).click();
await p.waitForFunction(() => player.readyState >= 3 && !player.paused, null, { timeout: 15000 }).catch(() => ev(() => player.play()));
await sleep(500);
await p.keyboard.press("Space"); await sleep(400);
check(await ev(() => player.paused), "Space pauses right after opening", await focus());
await p.keyboard.press("Space"); await sleep(400);
check(!await ev(() => player.paused), "and plays again");
await p.click("#stats-button"); await sleep(200);
await p.keyboard.press("Space"); await sleep(400);
const s = await ev(() => ({ paused: player.paused, stats: !document.querySelector("#stats").hidden }));
check(s.paused && s.stats, "after a click on Stats, Space still belongs to the player", s);
await p.keyboard.press("Space");
await p.mouse.move(640, 500); await sleep(4000);
check(await ev(() => Number(getComputedStyle(document.querySelector("#bar")).opacity)) === 0, "the bar goes away again");
// The controls' glass: as it is until they have faded out, then gone. A blur that shrinks along needs a shader for every few px
// (60 to 170 ms each on Chrome's GPU thread, when first drawn); one that stays keeps native video off its own plane.
const glass = await ev(async () => {
  const root = document.querySelector("video-skin").shadowRoot, el = root.querySelector(".video-controls-content"), out = [];
  root.querySelector("media-container").dispatchEvent(new PointerEvent("pointermove", { bubbles: true, composed: true, pointerType: "mouse", clientX: 640, clientY: 400 }));
  for (const t0 = performance.now(); performance.now() - t0 < 4000;) { await new Promise(requestAnimationFrame); const c = getComputedStyle(el); out.push([+c.opacity, c.backdropFilter]); }
  return { fading: [...new Set(out.filter(x => x[0] > 0.01 && x[0] < 1).map(x => x[1]))], n: out.filter(x => x[0] > 0.01 && x[0] < 1).length, end: out.at(-1) };
});
check(glass.n > 2 && glass.fading.length === 1 && /^blur\(16px\)/.test(glass.fading[0]) && glass.end[0] === 0 && glass.end[1] === "none", "the controls' glass stays the same while they fade and is gone afterwards", glass);
// The controls follow the time without being written anew at every refresh (src/controls-clock.ts): not at all while hidden,
// and while they show never more than a pixel of the slider or a moment of the clock behind.
const pace = await ev(async () => {
  const root = document.querySelector("video-skin").shadowRoot, slider = root.querySelector("media-time-slider"), clock = root.querySelector("media-time"), box = root.querySelector("media-container"), wait = ms => new Promise(r => setTimeout(r, ms));
  let n = 0; const o = new MutationObserver(l => { n += l.length; }); o.observe(slider, { attributes: true, subtree: true, childList: true, characterData: true }); await wait(3000); const hidden = n / 3, wasHidden = !root.querySelector(".video-controls-content").hasAttribute("data-visible"); o.disconnect();
  const off = () => Math.abs(parseFloat(slider.style.getPropertyValue("--media-slider-fill")) / 100 - player.currentTime / player.duration) * slider.clientWidth;
  const up = setInterval(() => box.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, composed: true, pointerType: "mouse", clientX: 640, clientY: 400 })), 500); // its first is in 500 ms
  while (!root.querySelector(".video-controls-content").hasAttribute("data-visible")) await wait(1); // the first moment they show
  const back = off(); await wait(400); let writes = 0; const w = new MutationObserver(l => { writes += l.some(r => r.attributeName === "datetime") ? 1 : 0; }); w.observe(clock, { attributes: true });
  let far = 0, late = 0, worst = 0; const t0 = performance.now(), secs = s => s.split(":").reduce((a, x) => a * 60 + +x, 0);
  while (performance.now() - t0 < 4000) {
    await new Promise(requestAnimationFrame); const t = player.currentTime; far = Math.max(far, Math.abs(parseFloat(slider.style.getPropertyValue("--media-slider-fill")) / 100 - t / player.duration) * slider.clientWidth);
    if (secs(clock.textContent.trim()) === Math.floor(t)) late = 0; else worst = Math.max(worst, performance.now() - (late ||= performance.now()));
  }
  w.disconnect(); player.pause(); await wait(200); const t = player.currentTime, end = Math.abs(parseFloat(slider.style.getPropertyValue("--media-slider-fill")) / 100 * player.duration - t); clearInterval(up); await player.play();
  return { wasHidden, hidden: +hidden.toFixed(1), back: +back.toFixed(1), writes: writes / 4, farPx: +far.toFixed(1), clockLateMs: Math.round(worst), pausedOff: +end.toFixed(3), pxPerSecond: +(slider.clientWidth / player.duration).toFixed(1) };
});
check(pace.wasHidden && pace.hidden === 0 && pace.back < 1 + pace.pxPerSecond * 0.08, "hidden controls are not written, and are right as soon as they show", pace);
check(pace.writes < 3 + 2 * pace.pxPerSecond, "while they show, they are written only for a pixel or a second", pace);
check(pace.farPx < 1 + pace.pxPerSecond * 0.08 && pace.clockLateMs < 80 && pace.pausedOff < 0.02, "while they show, the slider and the clock keep up", pace);
console.log("       ", JSON.stringify(pace));
await p.click("#stats-button");

// the menu by keyboard
await ev(() => document.querySelector("#path-button").focus()); await p.keyboard.press("Enter"); await sleep(300);
const first = await ev(() => document.activeElement?.dataset.path); await p.keyboard.press("ArrowDown");
const next = await ev(() => document.activeElement?.dataset.path); await p.keyboard.press("End");
check(first === "native" && next === "hardware" && await ev(() => !!document.activeElement?.closest("#path-menu")), "arrow keys walk through the menu", { first, next });
await p.keyboard.press("Escape"); await sleep(200);
check(await focus() === "path-button", "Escape closes it and goes back to its button", await focus());

// fullscreen
await p.mouse.move(640, 300); await ev(() => document.querySelector("video-skin").shadowRoot.querySelector("media-container").focus());
const toggle = async () => {
  await p.keyboard.press("f"); await sleep(1200);
  if (await ev(() => globalThis.stand !== undefined || !document.fullscreenElement)) await ev(() => {
    const c = document.querySelector("video-skin").shadowRoot.querySelector("media-container"), on = globalThis.stand = !globalThis.stand;
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => globalThis.stand ? document.querySelector("video-skin") : null });
    if (on) { c.popover = "manual"; c.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:0"; c.showPopover(); } else { c.hidePopover(); c.popover = null; c.style.cssText = ""; }
    document.dispatchEvent(new Event("fullscreenchange"));
  });
  await sleep(300);
};
await toggle();
check(await ev(() => document.querySelector("video-player").contains(document.elementFromPoint(640, 300))), "(the skin covers the page)", await ev(() => document.elementFromPoint(640, 300)?.outerHTML.slice(0, 80)));
const reach = sel => p.evaluate(sel => { const e = document.querySelector(sel), r = e.getBoundingClientRect(), h = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!document.fullscreenElement && (h === e || e.contains(h)); }, sel);
check(await ev(() => !!document.fullscreenElement), "f: fullscreen");
await p.mouse.move(640, 200); await sleep(200);
check(await reach("#path-button"), "fullscreen: the bar can be used");
await p.click("#path-button"); await sleep(400);
check(await reach('[data-path="hardware"]'), "fullscreen: its menu too", await ev(() => { const e = document.querySelector('[data-path="hardware"]'), r = e.getBoundingClientRect(); return [document.querySelector("#path-menu").matches(":popover-open"), [r.x, r.y, r.width, r.height].map(Math.round), document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.outerHTML.slice(0, 90)]; }));
await p.click('[data-path="hardware"]'); await p.waitForFunction(() => player.path === "hardware" && player.readyState >= 3, null, { timeout: 15000 }).catch(() => {});
check(await ev(() => player.path === "hardware" && !!document.fullscreenElement), "fullscreen: a path chosen there");
await p.keyboard.press("z"); await sleep(200);
check(await reach(".notice"), "fullscreen: messages show");
await ev(() => player.dispatchEvent(new CustomEvent("notice", { detail: { level: "error", message: "A failure.", suggest: "native" } }))); await sleep(300);
check(await reach(".notice[data-level=error] button"), "fullscreen: the offer to switch after a failure can be clicked");
const box = await ev(() => { const r = document.querySelector("#bar").getBoundingClientRect(); return [r.x, r.y, r.width, innerWidth]; });
check(box[0] === 0 && box[1] === 0 && box[2] === box[3], "fullscreen: the bar spans the top", box);
await toggle();
check(await ev(() => !document.fullscreenElement && ["#bar", "#notices", "#stats"].every(s => !document.querySelector(s).popover)), "back in the window all is as before");
await p.mouse.move(640, 210); await sleep(300);
check(await ev(() => { const r = document.querySelector("#path-button").getBoundingClientRect(); return !!document.elementFromPoint(r.x + 5, r.y + 5)?.closest("#path-button"); }), "and the bar works there");
await b.close();
console.log("page errors:", b.errors.slice(0, 5), failed || b.errors.length ? `FAILED ${failed}` : "PASSED");
process.exitCode = failed || b.errors.length ? 1 : 0;
