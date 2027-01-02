// HDR output on an HDR display (params.ts HdrScreen, texture-queue.ts): what comes on the screen. No HDR display needed: Chrome is
// told that it has one (--force-color-profile), and the canvas is shown at 20% opacity, where light above the page's white can be
// seen in a screenshot: 2 x white is 69 of 255, but 51 if it was cut at white on the way. Colors against mpv: precision.mjs
// --hdr=screen:203,1000. node tests/e2e/hdr-screen.mjs   (npm run media first; clips of tools/mpv-probe)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FFMPEG, FILM_DIR, launch, open, sleep, stats, TOOLCHAIN } from "./harness.mjs";
import { readPng } from "./png.mjs";

process.env.MEDIA_DIRS = [path.join(TOOLCHAIN, "clips"), path.join(import.meta.dirname, "..", "media"), FILM_DIR].join(";");
const CLIP = "hdr10_p3_1000.mkv", OP = 0.2, b = await launch({ args: ["--force-color-profile=scrgb-linear"] }), { page } = b;
/** The boxes of pgs-hdr.mkv (Y 133 and 152) on a display of this peak, cd/m2: mpv's (window screenshots, --target-trc=pq --target-prim=display-p3). */
const PGS = { 1000: [128, 294], 460: [71, 151] };
let failed = 0, n = 0;
const check = (name, ok, info) => { n++; if (!ok) failed++; console.log(ok ? "ok    " : "FAILED", name, JSON.stringify(info)); };
await page.evaluate(op => {
  const css = (r, c) => { const s = new CSSStyleSheet(); s.replaceSync(c); r.adoptedStyleSheets = [...r.adoptedStyleSheets, s]; };
  css(document.querySelector("video-skin").shadowRoot, "media-controls, .video-controls-content, .video-controls-primary, .video-controls-secondary, .video-controls-backdrop { display: none !important; }");
  css(document, "#bar, #notices { display: none !important; }");
  css(player.shadowRoot, `canvas { opacity: ${op}; }`);
}, OP);
const screen = (on, white, peak, black, gamut) => page.evaluate(([on, white, peak, black, gamut]) => { if (peak) player.hdrScreen = { white, peak, black, gamut: gamut ?? undefined }; player.hdrDisplayOn = on; }, [on, white, peak, black, gamut]);
/** The player settled, on this kind of canvas. */
const settled = (screen = true) => page.waitForFunction(x => player.engine?.screen === x && player.readyState >= 2 && !player.seeking, screen).then(() => sleep(400));
/** The player's picture on the screen, and the light the canvas should hold (a float capture at the same size). */
async function look() {
  const r = await page.evaluate(async () => {
    const c = player.shadowRoot.querySelector("canvas"), q = c.getBoundingClientRect(), p = player.engine.subtitleSink.picSize;
    const f = await player.engine.capture(p[0], p[1], true);
    return { x: Math.round(q.x + (q.width - p[0]) / 2), y: Math.round(q.y + (q.height - p[1]) / 2), w: p[0], h: p[1], s: (await player.stats()).render, px: Array.from(new Float32Array(f.data).filter((_, i) => i % 4 < 3 && ((i / 4 | 0) % 7) === 0), v => +v.toFixed(7)) };
  });
  return { ...r, png: readPng(await page.screenshot()) };
}
const enc = v => { const a = Math.abs(v); return Math.sign(v) * (a <= 0.0031308 ? 12.92 * a : 1.055 * a ** (1 / 2.4) - 0.055); };
const S = [[1.224940, -0.224940, 0], [-0.042057, 1.042057, 0], [-0.019638, -0.078636, 1.098274]]; // Display P3 to BT.709
function compare(r) { // in steps of the screenshot; not the colors outside BT.709, or near its edge, which it cannot hold
  const d = []; let above = 0, lost = 0;
  for (let k = 0; k < r.px.length / 3; k++) {
    const i = 7 * k, x = r.x + i % r.w, y = r.y + (i / r.w | 0), c = r.px.slice(3 * k, 3 * k + 3), at = (y * r.png.w + x) * r.png.ch;
    const l = S.map(m => m[0] * c[0] + m[1] * c[1] + m[2] * c[2]);
    if (Math.min(...l) < 0.2 * Math.max(...l) || i % r.w < 4 || (i / r.w | 0) < 4) continue;
    l.forEach((lin, j) => {
      const v = enc(lin), e = Math.min(255, Math.max(0, 255 * OP * v)), got = r.png.px[at + j];
      d.push(Math.abs(got - e));
      if (v > 1.15) { above++; if (got <= 52) lost++; }
    });
  }
  d.sort((a, z) => a - z);
  return { mean: +(d.reduce((a, v) => a + v, 0) / d.length).toFixed(2), p99: +d[Math.floor(d.length * 0.99)].toFixed(2), aboveWhite: above, cut: lost };
}
const good = c => c.mean < 0.8 && c.p99 < 2.5 && c.aboveWhite > 1000 && c.cut === 0;

for (const p of ["software", "hardware"]) {
  await screen(true, 100, 1000);
  await open(page, CLIP, p, 1);
  let r = await look(), c = compare(r);
  check(`${p}: the canvas's light on the screen`, r.s.hdrOut === "screen 100/1000" && good(c), c);
  await screen(true, 160, 460, 0.06); await sleep(700);
  r = await look(); c = compare(r);
  check(`${p}: another display, set while paused`, r.s.hdrOut === "screen 160/460/0.06" && good(c), c);
  let dark = Infinity; // luminance (Display P3): its black is the display's, and saturated colors may still have a channel at 0
  for (let k = 0; k < r.px.length; k += 3) dark = Math.min(dark, 160 * (0.22897 * r.px[k] + 0.69174 * r.px[k + 1] + 0.07929 * r.px[k + 2]));
  check(`${p}: the darkest light, cd/m2`, Math.abs(dark - 0.06) < 0.002, +dark.toFixed(4));
  // a display that shows sRGB's colors only, by steps while paused: nothing left outside them (Display P3 to BT.709: no channel under 0), and back
  await screen(true, 160, 460, 0.06, "p3-90"); await screen(true, 160, 460, 0.06, "srgb"); await sleep(900);
  const outside = x => { let most = 0; for (let k = 0; k < x.px.length; k += 3) { const l = S.map(m => m[0] * x.px[k] + m[1] * x.px[k + 1] + m[2] * x.px[k + 2]); most = Math.max(most, -Math.min(...l) / Math.max(...l, 0.05)); } return +most.toFixed(3); };
  const small = await look(), cs = compare(small);
  check(`${p}: a display with sRGB's colors`, small.s.hdrOut === "screen 160/460/0.06 srgb" && good(cs) && outside(small) < 0.01 && outside(r) > 0.1 && !small.s.errors.length, { ...cs, outside: outside(small), before: outside(r) });
  await screen(true, 160, 460, 0.06, "p3"); await sleep(700);
  const back = await look(), most = back.px.reduce((a, v, k) => Math.max(a, Math.abs(v - r.px[k])), 0);
  check(`${p}: and P3's again`, back.s.hdrOut === "screen 160/460/0.06" && most < 1e-3, { most });
  const t = await page.evaluate(() => player.currentTime);
  await screen(false); await settled(false);
  const off = await page.evaluate(async () => ({ t: player.currentTime, screen: player.engine.screen, out: (await player.stats()).render.hdrOut }));
  check(`${p}: switched off, the usual output at the same place`, !off.screen && off.out === "203/bt.1886" && Math.abs(off.t - t) < 0.05, off);
}

// a brighter page or display while playing, a resize and seeks, then the picture again
await screen(true, 203, 1000);
await open(page, CLIP, "software", 0.2);
await page.evaluate(async () => { player.muted = true; player.loop = true; await player.play(); });
for (const f of [() => screen(true, 203, 600), () => page.setViewportSize({ width: 900, height: 700 }), () => page.evaluate(() => { player.currentTime = 0.5; }), () => page.setViewportSize({ width: 1280, height: 800 }), () => screen(true, 120, 800)]) { await sleep(700); await f(); }
await sleep(1200);
const s = (await stats(page)).render;
await page.evaluate(() => { player.pause(); player.currentTime = 1; }); await sleep(300); await settled();
const r = await look(), c = compare(r);
check("changes while playing", good(c) && !s.errors.length && s.hdrOut === "screen 120/800" && s.shown > 20, { ...c, shown: s.shown, blends: s.outBlends, misses: s.frameQueue.misses, textures: s.outTex, errors: s.errors });
check("textures held", s.outTex <= 7, { outTex: s.outTex });

// SDR video keeps its path; the lean renderer comes back with it
await page.evaluate(() => player.setLean(true));
const lean = await page.evaluate(() => [player.engine.screen, player.engine.lean]);
await open(page, "sync1080.mp4", "hardware", 1);
const sdr = await page.evaluate(() => [player.engine.screen, player.engine.lean]);
await page.evaluate(() => player.setLean(false));
check("SDR video, and the lean renderer", lean.join() === "true,false" && sdr[0] === false, { hdr: lean, sdr });

// a picture taken from it (screenshots, the still between paths) is SDR
await open(page, CLIP, "software", 1);
const pic = async () => page.evaluate(async () => Array.from(new Uint8Array((await player.engine.capture(64, 36)).data)));
const p1 = await pic(); await screen(false); await settled(false); const p2 = await pic();
check("a picture taken is the SDR one", p1.every((v, i) => Math.abs(v - p2[i]) <= 1), { most: Math.max(...p1.map((v, i) => Math.abs(v - p2[i]))) });

// subtitles: PGS boxes as mpv maps them to this display, ASS white at the page's white, whatever that is (mpv's --sub-hdr-peak=auto; SRT is on the page)
const light = (p, x, y) => { const v = p.px[(y * p.w + x) * p.ch + 1] / 255 / OP; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; // of the page's white
for (const [white, peak] of [[100, 1000], [160, 460]]) {
  await screen(true, white, peak);
  await open(page, "pgs-hdr.mkv", "software", 1.5); await settled();
  await page.waitForFunction(() => { const s = player.subtitleState().pgs; return s?.where === "render" || s?.drawn; }, null, { timeout: 5000 }).catch(() => {});
  await sleep(500);
  const at = await page.evaluate(() => { const r = player.getBoundingClientRect(), [w, h] = player.engine.subtitleSink.picSize; return { x: r.x + (r.width - w) / 2, y: r.y + (r.height - h) / 2, k: w / 1920 }; });
  const shot = readPng(await page.screenshot()), got = [210, 580].map(x => Math.round(light(shot, Math.round(at.x + x * at.k), Math.round(at.y + 900 * at.k)) * white)), want = PGS[peak];
  check(`PGS at ${white}/${peak}, cd/m2`, got.every((v, k) => Math.abs(v / want[k] - 1) < 0.06), { got, want });
}
// their colors are the display's own: the orange box as mpv shows it on P3 and on sRGB (--target-gamut; cd/m2 in Display P3, cut at
// the display's peak), beside a canvas filled with that color: a screenshot cannot hold it as it is, but shows both alike
const patch = (white, c) => page.evaluate(async ([white, c, op]) => {
  player.shadowRoot.querySelector("#want")?.remove();
  if (!c) return;
  const d = await (await navigator.gpu.requestAdapter()).requestDevice(), v = document.createElement("canvas"), x = v.getContext("webgpu"), e = d.createCommandEncoder();
  v.id = "want"; v.width = v.height = 8; v.style.cssText = `position: fixed; left: 0; top: 0; width: 40px; height: 40px; z-index: 9999; opacity: ${op}`;
  player.shadowRoot.append(v);
  x.configure({ device: d, format: "rgba16float", colorSpace: "display-p3-linear", toneMapping: { mode: "extended" } });
  e.beginRenderPass({ colorAttachments: [{ view: x.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [...c.map(l => l / white), 1] }] }).end();
  d.queue.submit([e.finish()]);
}, [white, c, OP]);
for (const [gamut, want] of [["p3", [1000, 187.8, 0.6]], ["srgb", [855.8, 214.8, 31.2]]]) {
  await screen(true, 100, 1000, 0, gamut);
  await open(page, "pgs-hdr.mkv", "software", 1.5); await settled();
  await page.waitForFunction(() => { const s = player.subtitleState().pgs; return s?.where === "render" || s?.drawn; }, null, { timeout: 5000 }).catch(() => {});
  await patch(100, want); await sleep(500);
  const at = await page.evaluate(() => { const r = player.getBoundingClientRect(), [w, h] = player.engine.subtitleSink.picSize, q = player.shadowRoot.querySelector("#want").getBoundingClientRect(); return { x: r.x + (r.width - w) / 2, y: r.y + (r.height - h) / 2, k: w / 1920, q: [q.x + 20, q.y + 20].map(Math.round) }; });
  const shot = readPng(await page.screenshot()), px = (x, y) => [0, 1, 2].map(c => shot.px[(y * shot.w + x) * shot.ch + c]), got = px(Math.round(at.x + 1690 * at.k), Math.round(at.y + 900 * at.k)), ref = px(...at.q);
  check(`PGS orange on a display with ${gamut}'s colors, beside mpv's`, ref[0] > 60 && got.every((v, k) => Math.abs(v - ref[k]) <= 2), { got, want: ref });
}
await patch(100, null);
await screen(true, 100, 1000);
await open(page, CLIP, "software", 1); await settled();
const ass = "[Script Info]\nScriptType: v4.00+\nPlayResX: 1280\nPlayResY: 720\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: D,Arial,40,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:09.00,D,,0,0,0,,{\\pos(100,100)\\p1}m 0 0 l 200 0 200 100 0 100{\\p0}\n";
await page.evaluate(t => player.addSubtitleFile(new File([t], "box.ass")), ass);
await page.waitForFunction(() => player.subtitleState().ass?.drawn, null, { timeout: 8000 }).catch(() => {});
await sleep(300);
const spot = await page.evaluate(() => { const r = player.getBoundingClientRect(), [w, h] = player.engine.subtitleSink.picSize; return [r.x + (r.width - w) / 2 + 200 * w / 1280, r.y + (r.height - h) / 2 + 150 * h / 720].map(Math.round); });
for (const white of [100, 203, 320]) { // set while paused, the picture on the screen drawn again
  await screen(true, white, 1000); await sleep(700);
  const box = light(readPng(await page.screenshot()), ...spot), out = (await stats(page)).render.hdrOut;
  check(`ASS white with the page's at ${white}, in page whites`, Math.abs(box - 1) < 0.02 && out === `screen ${white}/1000`, { got: +box.toFixed(3), out });
}

// the display's HDR switched off and on again (Windows' switch, another display), as the page sees it
const p2nd = await b.ctx.newPage();
await p2nd.addInitScript(() => {
  const real = matchMedia, q = new EventTarget(); q.matches = true;
  globalThis.matchMedia = m => m === "(dynamic-range: high)" ? q : real(m);
  globalThis.setHdr = v => { q.matches = v; q.dispatchEvent(new Event("change")); };
});
await p2nd.goto(b.base); await p2nd.waitForFunction(() => globalThis.player);
await p2nd.evaluate(() => { player.hdrScreen = { white: 203, peak: 1000 }; player.hdrDisplayOn = true; });
await open(p2nd, CLIP, "hardware", 1);
const on = await p2nd.evaluate(() => player.engine.screen), after = async v => { await p2nd.evaluate(v => setHdr(v), v); return p2nd.waitForFunction(x => player.engine?.screen === x && player.readyState >= 2, v, { timeout: 8000 }).then(() => p2nd.evaluate(() => player.currentTime), () => null); };
const none = await after(false), again = await after(true);
check("the display's HDR off and on", on && Math.abs(none - 1) < 0.05 && Math.abs(again - 1) < 0.05, { on, none, again });

// the menu's row for the display's colors: steps, their ends, and the value kept for next time
const row = await p2nd.evaluate(() => {
  const [less, more] = document.querySelectorAll("[data-screen-gamut]"), out = document.querySelector("#screen-gamut"), seen = [out.textContent];
  document.querySelector("#path-menu").showPopover(); less.click(); more.click(); const end = more.disabled;
  for (let k = 0; k < 3; k++) { less.click(); seen.push(out.textContent); }
  const r = { seen, ends: [end, less.disabled, more.disabled], kept: JSON.parse(localStorage.getItem("lumenframe.hdrScreen")).screen.gamut, now: player.hdrScreen.gamut };
  return r;
});
check("the menu's display colors", row.seen.slice(1).join() === "90% DCI-P3,80% DCI-P3,100% sRGB" && row.ends.join() === "true,true,false" && row.kept === "srgb" && row.now === "srgb", row);

// the display's own values, typed key by key as dxdiag gives them (its letters are the player's shortcuts too), then a step away and
// back, a text that is none, a new visit, and nothing
const OWN = [0.649414, 0.34082, 0.310547, 0.630859, 0.147461, 0.050781, 0.313477, 0.329102], field = p2nd.locator("#screen-own");
const now = () => p2nd.evaluate(async () => { const m = document.querySelector("#path-menu"); return { gamut: player.hdrScreen.gamut, label: document.querySelector("#screen-gamut").textContent, open: m.matches(":popover-open"), invalid: document.querySelector("#screen-own").getAttribute("aria-invalid"), out: (await player.engine?.stats?.())?.render.hdrOut, player: [player.paused, player.muted, player.currentTime, player.deband, player.subtitleDelay, !!document.fullscreenElement].join() }; });
const type = async t => { await field.click(); await p2nd.keyboard.press("Control+A"); await p2nd.keyboard.type(t); await p2nd.keyboard.press("Enter"); await sleep(700); return now(); };
const at0 = await now(), typed = await type("Color Primaries: Red(0.649414,0.340820), Green(0.310547,0.630859), Blue(0.147461,0.050781), White Point(0.313477,0.329102)");
if (process.env.WP_SHOT) await p2nd.locator("#screen-group").screenshot({ path: process.env.WP_SHOT });
check("the display's own values, typed", String(typed.gamut) === String(OWN) && typed.label === "Own (80% P3)" && typed.out === `screen 203/1000 ${OWN}` && typed.open && typed.player === at0.player, { typed, before: at0.player });
const step2 = await p2nd.evaluate(() => { const [less, more] = document.querySelectorAll("[data-screen-gamut]"), out = []; const say = () => out.push(document.querySelector("#screen-gamut").textContent); out.push(more.disabled); less.click(); say(); more.click(); say(); less.click(); return out; });
const wrong = await type("90% P3");
// a paste takes the place of what is there; a digit typed into it by accident is not guessed at
await field.evaluate((f, t) => { f.focus(); f.setSelectionRange(3, 3); const d = new DataTransfer(); d.setData("text", t); f.dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true })); }, OWN.join(", "));
await sleep(300); const pasted = await now();
await field.evaluate(f => { f.focus(); f.setSelectionRange(3, 3); }); await p2nd.keyboard.type("%"); await p2nd.keyboard.press("Enter"); await sleep(200);
const slip = await now();
check("pasted over a wrong text, then a slip", String(pasted.gamut) === String(OWN) && pasted.invalid === "false" && String(slip.gamut) === String(OWN) && slip.invalid === "true", { pasted: [pasted.gamut, pasted.invalid], slip: [slip.gamut, slip.invalid] });
await p2nd.evaluate(() => document.querySelector("[data-screen-gamut]").click()); // a preset, the values kept
check("a step away and back, and a text that is none", step2.join() === "false,80% DCI-P3,Own (80% P3)" /* its place by size, 80.2% */ && wrong.gamut === "p3-80" && wrong.invalid === "true", { step2, wrong: [wrong.gamut, wrong.invalid] });
await p2nd.reload(); await p2nd.waitForFunction(() => globalThis.player);
const visit = await p2nd.evaluate(() => { const [, more] = document.querySelectorAll("[data-screen-gamut]"); const v = document.querySelector("#screen-own").value; more.click(); return { v, gamut: player.hdrScreen.gamut }; });
await p2nd.reload(); await p2nd.waitForFunction(() => globalThis.player);
const kept = await p2nd.evaluate(() => { const f = document.querySelector("#screen-own"), r = [String(player.hdrScreen.gamut), f.value]; f.value = ""; f.dispatchEvent(new Event("change")); return [...r, player.hdrScreen.gamut, localStorage.getItem("lumenframe.displayPrimaries")]; });
check("they are kept for the next visit, and cleared", visit.v === OWN.join(", ") && String(visit.gamut) === String(OWN) && kept[0] === String(OWN) && kept[1] === OWN.join(", ") && kept[2] === "p3" && kept[3] === null, { visit, kept });

// a saved frame: HDR as mastered, against FFmpeg's own conversion of the frame to PQ in Display P3; the display's peak changes nothing; SDR if asked for
await screen(true, 203, 460); await open(page, CLIP, "software", 1); await settled();
const snap = await page.evaluate(async () => { const { png, hdr } = await player.snapshot(), u = new Uint8Array(await png.arrayBuffer()); let t = ""; for (let k = 0; k < u.length; k += 30000) t += String.fromCharCode(...u.subarray(k, k + 30000)); return { hdr, png: btoa(t), sdr: (await player.snapshot({ sdr: true })).hdr, at: player.engine.frameTime, turned: await (async () => { player.rotation = 270; const r = await player.snapshot(); player.rotation = 0; const v = new Uint8Array(await r.png.arrayBuffer()); let s = ""; for (let k = 0; k < v.length; k += 30000) s += String.fromCharCode(...v.subarray(k, k + 30000)); return btoa(s); })() }; });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-snap-")), file = path.join(TMP, "a.png"), rgb = args => new Uint16Array(new Uint8Array(execFileSync(FFMPEG, ["-v", "error", ...args, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb48le", "-"], { maxBuffer: 1 << 28 })).buffer);
fs.writeFileSync(file, Buffer.from(snap.png, "base64"));
const mine = rgb(["-i", file]), film = [path.join(TOOLCHAIN, "clips", CLIP), path.join(import.meta.dirname, "..", "media", CLIP)].find(f => fs.existsSync(f));
const real = rgb(["-ss", String(Math.max(0, snap.at - 0.005)), "-i", film, "-vf", "zscale=p=smpte432:t=smpte2084:m=gbr:r=full:f=bicubic:npl=203,format=gbrp16le"]);
const off = Array.from(mine, (v, k) => { const o = k - k % 3; return Math.min(real[o], real[o + 1], real[o + 2]) > 6400 ? Math.abs(v - real[k]) / 65535 * 1023 : -1; }).filter(v => v >= 0).sort((x, y) => x - y); // of 1023; colors on the edge of P3 are fitted into it, not cut off
check("a saved frame is HDR as mastered", snap.hdr && !snap.sdr && mine.length === real.length && off.length > 50000 && off[off.length >> 1] < 1 && off[Math.floor(off.length * 0.95)] < 3, { size: [mine.length, real.length], median: off[off.length >> 1], p95: off[Math.floor(off.length * 0.95)], max: off.at(-1), kB: Math.round(snap.png.length * 0.75 / 1024) });
fs.writeFileSync(file, Buffer.from(snap.turned, "base64"));
const back = rgb(["-i", file, "-vf", "transpose=clock"]), same = back.length === mine.length && back.every((v, k) => v === mine[k]);
check("turned, the same HDR pixels turned", same && snap.turned !== snap.png, { size: [back.length, mine.length] });
fs.rmSync(TMP, { recursive: true, force: true });

const errors = b.errors.filter(e => !/libass: Failed to load fonctconfig fonts/.test(e)); // subtitles.mjs
console.log("page errors:", errors, failed || errors.length ? `FAILED ${failed + errors.length}` : `PASSED ${n}`);
if (failed || errors.length) process.exitCode = 1;
await b.close();
