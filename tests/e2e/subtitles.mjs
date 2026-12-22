// Subtitles on every path (npm run media first: subs.mkv, subs.mp4 and their sidecar files, anim.mkv, subs-long.mkv, pgs.mkv, pgs-hdr.mkv):
// embedded SRT and ASS tracks read from the Matroska index, MP4 text, sidecar files, timing during playback, overlapping
// cues, delay, track memory, path switches. Cue k of the clips shows from 2k + 0.5 to 2k + 1.5 s ("Embedded k"); two
// overlap at 58-59.5 s. ASS in step with the video frame (anim.mkv's sync mark, read from screenshots) and after rapid
// seeks; PGS on every path (pgs.mkv, pgs.sup) and PGS of HDR video (pgs-hdr.mkv); an embedded track over a slow server.
import { launch, open, sleep } from "./harness.mjs";
import { readPng } from "./png.mjs";
const PATHS = process.argv[2] ? process.argv[2].split(",") : ["native", "hardware", "software"];
const fails = [];
const check = (ok, what, got) => { if (!ok) fails.push(`${what}: ${JSON.stringify(got)}`); console.log(ok ? "  ok  " : "  FAIL", what, ok ? "" : JSON.stringify(got)); };

const b = await launch(), { page } = b;
const st = () => page.evaluate(() => player.subtitleState());
async function at(t, ms = 500) { await page.evaluate(t => { player.currentTime = t; }, t); await sleep(ms); return st(); }

// the server lists sidecar files with their video
const list = await page.evaluate(() => fetch("/media.json").then(r => r.json()));
check(JSON.stringify(list.find(m => m.name === "subs.mkv")?.subs?.sort()) === JSON.stringify(["subs.de.ass", "subs.en.srt", "subs.fr.vtt"]), "media.json lists the sidecar files", list.find(m => m.name === "subs.mkv"));

for (const path of PATHS) {
  console.log(path);
  await page.evaluate(() => localStorage.removeItem("lumenframe.subtitles"));
  await open(page, "subs.mkv", path, 0);
  await sleep(600);
  const tracks = await page.evaluate(() => player.subtitleTracks.map(t => [t.id, t.label, t.kind]));
  check(JSON.stringify(tracks) === JSON.stringify([[3, "English", "text"], [4, "Japanese (ASS)", "ass"]]), "embedded tracks", tracks);
  check((await page.evaluate(() => player.subtitleTrack)) === 3, "the track flagged default is shown", await page.evaluate(() => player.subtitleTrack));

  // timing: every change of the text against the media time, over 16 s of playback (cues 0 to 7)
  await page.evaluate(() => {
    window.__subLog = [];
    let last = "";
    const f = () => { if (!window.__subLog) return; const t = player.subtitleState().text.join("|"); if (t !== last) { __subLog.push([player.currentTime, t]); last = t; } if (window.__subLog) requestAnimationFrame(f); };
    requestAnimationFrame(f);
    return player.play();
  });
  await sleep(16300);
  const log = await page.evaluate(() => { player.pause(); const l = __subLog; window.__subLog = null; return l; });
  // On the native path the cue goes with the frame Chrome is about to show (native-engine.ts, LEAD): up to 63 ms ahead of the clock read here
  const early = path === "native" ? 0.08 : 0.05, late = [];
  for (let k = 0; k < 7; k++) {
    const want = k === 5 ? `Embedded 5\nsecond line` : `Embedded ${k}`, s = 2 * k + 0.5, i = log.findIndex(([, t]) => t === want), on = log[i], off = i >= 0 ? log.slice(i + 1).find(([, x]) => x !== want) : null;
    if (!on || on[0] < s - early || on[0] > s + 0.1 || !off || off[0] < s + 1 - early || off[0] > s + 1.1) late.push({ k, on: on?.[0], off: off?.[0] });
  }
  check(!late.length, "cues appear and go within 0.1 s of their times", late.length ? { early, late } : log.slice(0, 6));
  const s3 = await at(7);
  check(s3.text.join() === "Embedded 3", "a cue placed at the top ({\\an8})", s3);
  const ab = await at(58.7);
  check(ab.text.join("|") === "Embedded A|Embedded B", "overlapping cues both show", ab);
  await page.evaluate(() => { player.subtitleDelay = 1; });
  const d1 = await at(7.1), d2 = await at(7.6);
  check(d1.text.length === 0 && d2.text.join() === "Embedded 3", "delay +1 s", [d1.text, d2.text]);
  await page.evaluate(() => { player.subtitleDelay = 0; });

  // ASS through libass
  await page.evaluate(() => player.setSubtitleTrack(4));
  const a1 = await at(10.9, 1500), a2 = await at(12.0, 1000);
  check(a1.ass?.drawn && !a1.ass.failed && a1.ass.frames > 0 && !a2.ass?.drawn, "ASS drawn inside its cue only", [a1.ass, a2.ass]);
  const pinA = await page.evaluate(() => player.shadowRoot.querySelectorAll(".in-page").length); // src/native/in-page.ts
  check(pinA === (path === "native" ? 1 : 0), "the video kept in the page while the page draws ASS (native only)", pinA);

  // sidecars: WebVTT and SRT files
  const fr = await page.evaluate(() => player.addSubtitleFile({ url: "/media/subs.fr.vtt", name: "subs.fr.vtt" }));
  const v = await at(7.0);
  check(v.track === fr && v.text.join() === "Piste 3", "a WebVTT sidecar", v);
  const pinT = await page.evaluate(() => player.shadowRoot.querySelectorAll(".in-page").length);
  check(pinT === 0, "the video free again with text subtitles", pinT);
  const labels = await page.evaluate(() => player.subtitleTracks.map(t => t.label));
  check(labels.includes("subs.fr.vtt (French)"), "sidecar label", labels);

  // a path switch keeps the track
  const other = path === "hardware" ? "software" : "hardware";
  await page.evaluate(p => player.setPath(p), other);
  await sleep(1500);
  const sw = await at(9.0);
  check(sw.track === fr && sw.text.join() === "Piste 4", `still shown after switching to ${other}`, sw);
}

// memory of the choice: Japanese chosen above (then the French file): the next file shows French if it has it, else nothing chosen
await page.evaluate(() => player.setSubtitleTrack(4));
await open(page, "subs.mkv", "hardware", 0);
await sleep(600);
check((await page.evaluate(() => player.subtitleTrack)) === 4, "the language chosen last time is chosen again", await page.evaluate(() => player.subtitleTrack));
await page.evaluate(() => player.setSubtitleTrack(null));
await open(page, "subs.mkv", "hardware", 0);
await sleep(600);
check((await page.evaluate(() => player.subtitleTrack)) === null, "off stays off (the default flag no longer counts)", await page.evaluate(() => player.subtitleTrack));

// MP4 text
await open(page, "subs.mp4", "hardware", 0);
await sleep(600);
const mt = await page.evaluate(() => player.subtitleTracks.map(t => [t.label, t.kind]));
check(JSON.stringify(mt) === JSON.stringify([["English", "text"]]), "MP4 text track", mt);
await page.evaluate(() => player.setSubtitleTrack(player.subtitleTracks[0].id));
const m1 = await at(2.9);
check(m1.text.join() === "Embedded 1", "MP4 text cue", m1);

// the menu: choose by clicking, load a file with the file picker (ASS), keys c (on/off) and z (delay)
await open(page, "subs.mkv", "hardware", 0);
await sleep(600);
await page.mouse.move(400, 300);
await page.click("#subs-button");
const items = await page.$$eval("#subs-list button", b => b.map(x => x.textContent));
check(JSON.stringify(items) === JSON.stringify(["Off", "English", "Japanese (ASS)"]), "menu items", items);
await page.click('#subs-list button:has-text("English")');
check((await page.evaluate(() => player.subtitleTrack)) === 3, "chosen in the menu", await page.evaluate(() => player.subtitleTrack));
await page.setInputFiles("#subs-file", new URL("../media/subs.de.ass", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
await sleep(300);
const de = await at(10.9, 1500);
const deLabel = await page.evaluate(() => player.subtitleTracks.find(t => t.id === player.subtitleTrack)?.label);
check(deLabel === "subs.de.ass (German)" && de.ass?.drawn, "an ASS file from the file picker", [deLabel, de.ass]);
await page.keyboard.press("c");
check((await page.evaluate(() => player.subtitleTrack)) === null, "c turns subtitles off", await page.evaluate(() => player.subtitleTrack));
await page.keyboard.press("c");
check((await page.evaluate(() => player.subtitleTrack)) === de.track, "c turns the last track on again", await page.evaluate(() => player.subtitleTrack));
await page.keyboard.press("z");
await page.keyboard.press("z");
check(Math.abs((await page.evaluate(() => player.subtitleDelay)) + 0.2) < 1e-9, "z: subtitles 0.1 s earlier each", await page.evaluate(() => player.subtitleDelay));

// ASS in step with the picture. anim.mkv: a red box in the barcode band that \\move slides from x 100 to 1700 over 4 s
// (5-9 s, 15-19 s, ...) tells the time its picture was rendered for; the barcode the frame shown with it. Each picture is
// rendered for a frame's time (whole frames off, not fractions as round 35: -0.66 to +0.35). The canvas paths draw it into
// the frame it was rendered for (round 38; drawn by the page, rounds 36 and 37, it was one frame behind at a third of the
// frame changes: the page painted just before the render worker presented). Without frame blending there: a blended refresh
// mixes two frames and their pictures, and the box of each is half there. Native video is composited apart from the page:
// from 2 behind to 1 ahead.
const cdp = await page.context().newCDPSession(page);
const FD = 1001 / 24000;
async function syncSamples(n) {
  const rect = await page.evaluate(() => { const r0 = player.getBoundingClientRect(), a = 16 / 9; return r0.width / r0.height > a ? { x: r0.x + (r0.width - r0.height * a) / 2, y: r0.y, w: r0.height * a, h: r0.height } : { x: r0.x, y: r0.y + (r0.height - r0.width / a) / 2, w: r0.width, h: r0.width / a }; });
  const y0 = Math.floor(rect.y + 0.07 * rect.h), y1 = Math.ceil(rect.y + 96 / 1080 * rect.h), clip = { x: rect.x, y: y0, width: rect.w, height: y1 - y0 + 1, scale: 1 };
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = readPng(Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png", clip })).data, "base64")), at = (x, y) => p.px[(y * p.w + Math.min(p.w - 1, Math.round(x))) * p.ch + 1];
    let frame = 0, ok = true;
    for (let k = 0; k < 24; k++) { const v = at((k + 0.5) / 48 * p.w, 0), w = at((k + 24.5) / 48 * p.w, 0); if (Math.abs(v - w) < 40) ok = false; if (v > w) frame |= 1 << k; }
    if (!ok) continue; // the controls' shading over the barcode, or a capture between two pictures
    let left = -1, right = -1;
    for (let x = 0; x < p.w; x++) { const j = ((p.h - 1) * p.w + x) * p.ch; if (p.px[j] > 110 && p.px[j] > 3 * p.px[j + 1] && p.px[j] > 3 * p.px[j + 2]) { if (left < 0) left = x; right = x; } }
    const tv = frame * FD, start = 10 * Math.floor((tv - 5) / 10) + 5, inside = tv >= start && tv < start + 4;
    if (!inside) { out.push(left < 0 ? null : { frame, shownOutside: true, framesAfter: +((tv - start - 4) / FD).toFixed(1) }); continue; }
    if (left < 0) { out.push({ frame, missing: true, framesIn: +((tv - start) / FD).toFixed(1) }); continue; }
    out.push({ frame, off: +((start + ((left + right + 1) / 2 / p.w * 1920 - 20 - 100) / 400 - tv) / FD).toFixed(2) });
  }
  return out.filter(Boolean);
}
for (const path of PATHS) {
  await page.evaluate(() => localStorage.removeItem("lumenframe.subtitles"));
  const testWas = await page.evaluate(() => { const was = JSON.stringify(globalThis.__lumenframeTest ?? null); const t = globalThis.__lumenframeTest ?? {}; globalThis.__lumenframeTest = { ...t, pacing: { ...t.pacing, blend: false } }; return was; });
  await open(page, "anim.mkv", path, 4.4);
  for (let i = 0; i < 50 && !(await page.evaluate(() => player.subtitleState().complete && player.subtitleState().ass)); i++) await sleep(100);
  await page.evaluate(() => player.play());
  await sleep(400);
  const worst = path === "native" ? -2.1 : -0.15, best = path === "native" ? 1.1 : 0.15, lag = path === "native" ? 2.1 : 1.1; // a picture behind by as much at a line's start or end
  const edge = x => x.off === undefined && ((x.missing && x.framesIn < lag) || (x.shownOutside && x.framesAfter < lag));
  const s = (await syncSamples(40)).filter(x => !edge(x)), offs = s.filter(x => x.off !== undefined).map(x => x.off), bad = s.filter(x => x.off === undefined);
  console.log(`  ${path}: frames off ${JSON.stringify(offs.reduce((o, x) => (o[Math.round(x)] = (o[Math.round(x)] ?? 0) + 1, o), {}))}`);
  check(offs.length >= 8 && !bad.length && offs.every(o => o > worst && o < best && Math.abs(o - Math.round(o)) < 0.15), `${path}: ASS pictures rendered for the frame shown (${path === "native" ? "or up to two before, one after" : "drawn with it"})`, { offs, bad });
  // rapid seeks, then into a mark: the picture there, in step
  await page.evaluate(async () => { for (const t of [30, 100, 12, 88, 47, 70, 21]) { player.currentTime = t; await new Promise(r => setTimeout(r, 120)); } player.currentTime = 65.2; });
  await sleep(800);
  const r = (await syncSamples(16)).filter(x => !edge(x)), ro = r.filter(x => x.off !== undefined).map(x => x.off);
  check(ro.length >= 3 && r.every(x => x.off !== undefined && x.off > worst && x.off < best), `${path}: ASS shown and in step after rapid seeks`, r);
  await page.evaluate(() => player.pause());
  await page.evaluate(was => { globalThis.__lumenframeTest = JSON.parse(was) ?? undefined; }, testWas);
}

// PGS (pgs.mkv and pgs.sup from tests/gen_media.py, sets in pgs.json): 11 display sets with epoch starts, two objects, a
// palette-only fade, a cropped and moved object, an object split over segments, an acquisition point, a forced object and
// clears, on a 1920x1080 composition over 720p video. On every path: the set shown after a seek into each, its parts; the
// picture on screen where its set puts it (a label's 8 bars, red 1 and blue 0, give its set's number); forced lines only;
// every set while playing. Then the .sup listed beside the video and loaded as a file.
const pgsSets = (await page.evaluate(() => fetch("/media/pgs.json").then(r => r.json()))).sets;
const controls = on => page.evaluate(on => {
  const r = document.querySelector("video-skin").shadowRoot;
  if (!window.__noControls) { window.__noControls = new CSSStyleSheet(); window.__noControls.replaceSync(".video-controls, .video-controls-backdrop, .video-controls-center { display: none !important; }"); }
  r.adoptedStyleSheets = on ? r.adoptedStyleSheets.filter(x => x !== window.__noControls) : [...r.adoptedStyleSheets, window.__noControls];
}, on);
async function labelNumber(q) {
  const o = await page.evaluate(() => { const r = player.getBoundingClientRect(); return { x: r.x, y: r.y }; });
  const p = readPng(Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: o.x + q.x, y: o.y + q.y, width: q.w, height: q.h, scale: 1 } })).data, "base64"));
  let n = 0;
  for (let k = 0; k < 8; k++) { const j = (Math.round(p.h / 2) * p.w + Math.round((65 + 66 * k) / 600 * p.w)) * p.ch; if (p.px[j] > p.px[j + 2] + 60) n |= 1 << k; else if (p.px[j + 2] < p.px[j] + 60) return -1; }
  return n;
}
async function pgsAt(t, t0) { await page.evaluate(t => { player.currentTime = t; }, t); let p = null; for (let i = 0; i < 60; i++) { await sleep(50); p = (await st()).pgs; if (p && p.shownAt !== null && Math.abs(p.shownAt - t0) < 0.01) break; } return p; }
for (const path of PATHS) {
  await page.evaluate(() => localStorage.removeItem("lumenframe.subtitles"));
  await open(page, "pgs.mkv", path, 0.5);
  await sleep(600);
  const tr = await page.evaluate(() => [player.subtitleTracks.map(t => [t.label, t.kind]), player.subtitleTrack]);
  check(JSON.stringify(tr[0]) === JSON.stringify([["English (PGS)", "pgs"]]) && tr[1] === 3, `${path}: PGS track listed and chosen (flagged default)`, tr);
  await controls(false);
  const wrong = [], labels = [];
  for (const [k, s] of pgsSets.entries()) {
    const p = await pgsAt(s.t + 0.3, s.t);
    if (!p || Math.abs(p.shownAt - s.t) >= 0.01 || p.parts.length !== s.objects || p.drawn !== s.objects > 0) wrong.push({ k, p });
    if (k === 0 || k === 2 || k === 9) { const q = p?.parts.find(x => Math.abs(x.w / x.h - 5) < 0.2); labels.push(q ? await labelNumber(q) : null); }
  }
  check(!wrong.length, `${path}: PGS: the display set shown after a seek into each of 11, with its parts`, wrong);
  check(JSON.stringify(labels) === "[1,2,9]", `${path}: PGS pictures on screen where their set puts them (label numbers read back)`, labels);
  await page.evaluate(() => { player.subtitleForcedOnly = true; });
  const f1 = await pgsAt(1.3, 1.001), f9 = await pgsAt(12.3, 12.012);
  await page.evaluate(() => { player.subtitleForcedOnly = false; });
  check(f1?.parts.length === 0 && f9?.parts.length === 1 && f9.parts[0].forced, `${path}: PGS forced lines only`, [f1, f9]);
  await controls(true);
  await pgsAt(0.5, 0);
  const seen = await page.evaluate(async () => { const out = new Set(); await player.play(); const t0 = performance.now(); while (performance.now() - t0 < 14000) { const p = player.subtitleState().pgs; if (p?.shownAt != null) out.add(Math.round(p.shownAt * 1000)); await new Promise(r => requestAnimationFrame(r)); } player.pause(); return [...out]; });
  const missed = pgsSets.filter(s => !seen.some(x => Math.abs(x / 1000 - s.t) < 0.01)).map(s => s.k);
  check(!missed.length, `${path}: PGS: every display set shown while playing`, { missed, seen });
}
check((list.find(m => m.name === "pgs.mkv")?.subs ?? []).includes("pgs.sup"), "media.json lists a .sup beside its video", list.find(m => m.name === "pgs.mkv"));
const supId = await page.evaluate(() => player.addSubtitleFile({ url: "/media/pgs.sup", name: "pgs.sup" }));
const supTrack = await page.evaluate(id => player.subtitleTracks.find(t => t.id === id), supId), supP = await pgsAt(3.3, 3.003);
check(supTrack?.kind === "pgs" && supTrack.format === "PGS" && supP?.parts.length === 2, "a PGS .sup file", { supTrack, supP });

// PGS of HDR video (pgs-hdr.mkv: one display set at 0.5 s with boxes of Y 133 and 152 grey at x 60-360 and 430-730, y
// 800-1000 of the 1920x1080 composition, over HDR10 video): shown as mpv shows them (color/overlay.ts; the values are mpv's,
// tests/unit/overlay.test.ts), at SDR white with "brighter PGS in HDR", mapped to the HDR output (a preset, a custom one) on
// the canvas paths and to the reference output on the native path. Without the mapping they would be 136 and 158.
async function greys() {
  const r = await page.evaluate(() => { const b = player.getBoundingClientRect(), v = player.info.video, k = Math.min(b.width / v.displayWidth, b.height / v.displayHeight); return { x: b.x + (b.width - v.displayWidth * k) / 2, y: b.y + (b.height - v.displayHeight * k) / 2, k: v.displayWidth * k / 1920 }; });
  const p = readPng(Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  return [210, 580].map(cx => { const X = Math.round(r.x + cx * r.k), Y = Math.round(r.y + 900 * r.k), v = []; for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) v.push(p.px[((Y + dy) * p.w + X + dx) * p.ch + 1]); return v.sort((a, b) => a - b)[v.length >> 1]; });
}
const near = (x, y) => x.every((v, i) => Math.abs(v - y[i]) <= 2);
for (const path of PATHS) {
  await page.evaluate(() => { localStorage.removeItem("lumenframe.subtitles"); player.hdrOutput = "reference"; });
  await open(page, "pgs-hdr.mkv", path, 1.5);
  await controls(false);
  await pgsAt(1.5, 0.5); await sleep(400);
  const plain = await greys();
  await page.evaluate(() => { player.subtitleHdrBright = true; }); await sleep(600);
  const bright = await greys();
  await page.evaluate(() => { player.subtitleHdrBright = false; player.hdrOutput = "mpv"; }); await sleep(800);
  const preset = await greys();
  await page.evaluate(() => { player.hdrCustom = { white: 150, transfer: "gamma2.4" }; }); await sleep(800);
  const custom = await greys();
  await page.evaluate(() => { player.hdrOutput = "reference"; });
  await controls(true);
  const canvas = path !== "native";
  check(near(plain, [133, 174]) && near(bright, [214, 255]) && near(preset, canvas ? [139, 178] : [133, 174]) && near(custom, canvas ? [141, 180] : [133, 174]),
    `${path}: PGS of HDR video as mpv shows it, brighter at SDR white, mapped to the HDR output, preset or custom (native: the reference)`, { plain, bright, preset, custom });
}

// an embedded track over a slow server (100 ms a request, 10 ms a read at a new place, as a NAS: round 35 measured over 30 s a
// track there): read nearest the frame on screen first and again after a seek, in batches (round 35: one request a line, the
// order fixed at the start; here 3.2 s to the first cue, nothing within 30 s after a seek to 8:20, 76 s and 611 requests in all)
await page.evaluate(() => localStorage.removeItem("lumenframe.subtitles"));
await b.faults({ latency: 100, seek: 10 });
const req0 = (await b.faults({})).counters.requests;
await open(page, "subs-long.mkv", "native", 10);
const cueShown = from => page.evaluate(async from => { const a = performance.now(); while (performance.now() - a < 30000) { const k = +(/Cue (\d+)/.exec(player.subtitleState().text.join(" "))?.[1] ?? -1); if (k >= from && k < from + 15) return Math.round(performance.now() - a); await new Promise(r => setTimeout(r, 20)); } return null; }, from);
await page.evaluate(() => player.play());
const slow1 = await cueShown(10);
await sleep(1000);
await page.evaluate(() => { player.currentTime = 500; });
const slow2 = await cueShown(500);
const slow3 = await page.evaluate(async () => { const a = performance.now(); while (performance.now() - a < 40000) { if (player.subtitleState().complete) return Math.round(performance.now() - a); await new Promise(r => setTimeout(r, 50)); } return null; });
const slowReq = (await b.faults({})).counters.requests - req0, slowN = (await st()).loaded;
await b.faults({ latency: 0, seek: 0 });
check(slow1 !== null && slow1 < 1500 && slow2 !== null && slow2 < 3000 && slow3 !== null && slowN === 600 && slowReq < 150, "slow server: first cue, after a seek far away, the whole track, few requests", { firstMs: slow1, afterSeekMs: slow2, restMs: slow3, cues: slowN, requests: slowReq });
await page.evaluate(() => player.pause());

// native: an HDR video is kept drawn into the page (src/native/in-page.ts), an SDR one without ASS is not
await open(page, "inband-pq.mkv", "native", 0);
const pinH = await page.evaluate(() => [player.info?.video?.hdr, player.shadowRoot.querySelectorAll(".in-page").length]);
await open(page, "short.mkv", "native", 0);
await page.evaluate(() => player.setSubtitleTrack(null));
const pinS = await page.evaluate(() => [player.info?.video?.hdr, player.shadowRoot.querySelectorAll(".in-page").length]);
check(pinH[0] === "hdr10" && pinH[1] === 1 && pinS[0] === "sdr" && pinS[1] === 0, "native: HDR video kept in the page, SDR not", { hdr: pinH, sdr: pinS });

// libass prints this as a console error on every start: it has no fontconfig font folder (fonts come from the file or its default)
const errors = b.errors.filter(e => !/libass: Failed to load fonctconfig fonts/.test(e));
check(!errors.length, "no page errors", errors);
console.log(fails.length ? `FAILED (${fails.length})` : "PASSED");
if (fails.length) process.exitCode = 1;
await b.close();
