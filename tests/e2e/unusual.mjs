// Files that are valid but out of the ordinary, on every path: pixels that are not square, a turned picture, 192 kHz sound,
// tracks that start late, damaged or unreadable sound, and 5.1 sound left paused; and the player's own awkward moments: a
// second switch or a pause while a path is exchanged. node tests/e2e/unusual.mjs [files|gap|slow|switch|paused]   (clips: python tests/gen_media.py)
import { launch, PATHS, sleep } from "./harness.mjs";

const b = await launch({ width: 960, height: 600 });
let failed = 0, checks = 0;
const part = p => !process.argv[2] || process.argv[2] === p;
const check = (ok, name, info) => { checks++; if (!ok) failed++; console.log(ok ? "  ok  " : "  FAIL", name, ok && process.env.VERBOSE !== "1" ? "" : JSON.stringify(info)); };
const settle = (p, ms) => Promise.race([p, sleep(ms).then(() => "still waiting")]);
/** Opens a file; "" or what went wrong. */
const open = (page, file, path, t = 0) => settle(page.evaluate(async ([file, path, t]) => {
  document.querySelector("#app").dataset.state = "playing"; player.pause(); player.src = ""; await player.setPath(path);
  try { await player.open({ url: "/media/" + file }, t); return ""; } catch (e) { return String(e.message); }
}, [file, path, t]), 9000);
/** The colors at the middle of each quarter and at the right edge, of the picture as the path has it (before aspect, on canvas paths). */
const colors = page => settle(page.evaluate(async () => {
  let g, w = 480, h = 360;
  const c = new OffscreenCanvas(w, h); g = c.getContext("2d");
  if (player.path === "native") g.drawImage(player.nativeVideo, 0, 0, w, h); else { const r = await player.engine.capture(w, h); g.putImageData(new ImageData(new Uint8ClampedArray(r.data), w, h), 0, 0); }
  const name = (x, y) => { const [r, gr, bl] = g.getImageData(x * w | 0, y * h | 0, 1, 1).data; return r > 150 ? gr > 150 ? bl > 150 ? "white" : "yellow" : "red" : gr > 150 ? "green" : bl > 150 ? "blue" : "?"; };
  return { q: [name(0.25, 0.25), name(0.7, 0.25), name(0.25, 0.7), name(0.7, 0.7)].join(" "), edge: [name(0.98, 0.5), name(0.02, 0.5), name(0.5, 0.02), name(0.5, 0.98)].indexOf("yellow"), size: [player.videoWidth, player.videoHeight] };
}).catch(e => ({ size: [], error: e.message })), 6000);
const page = b.page;
await page.addScriptTag({ path: new URL("inpage.js", import.meta.url).pathname.slice(1) });
const state = () => page.evaluate(() => ({ t: +player.currentTime.toFixed(2), path: player.path, paused: player.paused, error: player.error?.message ?? null, notice: document.querySelector("#notices").textContent.trim() }));
const advance = async ms => { await page.evaluate(() => { player.play().catch(() => {}); }); await sleep(300); const a = await page.evaluate(() => player.currentTime); await sleep(ms); return +((await page.evaluate(() => player.currentTime)) - a).toFixed(2); };

// 5.1 sound left paused on a 5.1 device (native: FLAC in Chrome's 12 MiB): in a page of its own, while the rest runs
const quiet = part("paused") && (async () => {
  const p = await b.ctx.newPage();
  await p.goto(b.base); await p.waitForFunction(() => globalThis.player);
  await p.evaluate(() => Object.defineProperty(AudioDestinationNode.prototype, "maxChannelCount", { configurable: true, get: () => 6 }));
  const e = await open(p, "odd-paused51.mkv", "native");
  await sleep(48000);
  const s = await p.evaluate(async () => { const err = player.error?.message ?? null, t0 = player.currentTime; await player.play().catch(() => {}); await new Promise(r => setTimeout(r, 2500)); return { err, plays: player.currentTime - t0 }; });
  await p.close();
  return { e, ...s };
})();
await page.bringToFront();

if (part("files")) for (const path of PATHS) {
  console.log(path);
  let e = await open(page, "odd-anamorphic.mkv", path), c = await colors(page);
  check(!e && c.q === "red green blue white" && c.edge === 0 && c.size.join() === "1920,1080", "pixels that are not square: the whole picture, 16:9", { e, ...c });
  e = await open(page, "odd-rotated.mp4", path);
  if (path === "native") { c = await colors(page); check(!e && c.size.join() === "1080,1440" && c.edge > 1, "a turned picture is shown turned", { e, ...c }); }
  else { const s = await state(); check(/rotated/.test(e) && /native/i.test(s.notice), "a turned picture: refused with the reason, native offered", { e, notice: s.notice }); }
  e = await open(page, "odd-192k.mkv", path);
  if (path !== "native") {
    await sleep(500);
    const tone = await page.evaluate(() => { const r = player.engine.ring, rate = player.engine.ctx.sampleRate, x = new Float32Array(r.data).slice(2000, 2000 + rate / 2); let z = 0, step = 0; for (let i = 1; i < x.length; i++) { if (x[i - 1] < 0 && x[i] >= 0) z++; step = Math.max(step, Math.abs(x[i] - x[i - 1])); } return { hz: z * rate / x.length, step: +step.toFixed(3) }; });
    check(!e && Math.abs(tone.hz - 1000) < 5 && tone.step < 0.05, "192 kHz sound: the right pitch, no clicks", { e, ...tone });
  } else { const v = await advance(1000); check(!e && v > 0.7, "192 kHz sound plays", { e, v }); }
  e = await open(page, "odd-latevideo.mkv", path);
  let v = await advance(1500);
  check(!e && v > 1, "video that starts 2 s late opens and plays", { e, v, ...await state() });
  e = await open(page, "odd-lateaudio.mkv", path);
  const e2 = await settle(page.evaluate(async () => { await player.setAudioTrack(player.info.audio[1].id); player.currentTime = 0; return ""; }).catch(x => String(x.message)), 9000);
  v = await advance(1500);
  check(!e && !e2 && v > 1, "a second sound track that starts 1.5 s late plays", { e, e2, v, ...await state() });
  e = await open(page, "odd-badaudio.mkv", path);
  v = await advance(6000);
  // and there is sound again behind them: in the ring, or in what the browser's own player has decoded (the file's first two packets are bad as well)
  const loud = await page.evaluate(() => player.path === "native" ? player.nativeVideo.webkitAudioDecodedByteCount > 50000 : new Float32Array(player.engine.ring.data).slice().some(x => Math.abs(x) > 0.1));
  check(!e && v > 5 && loud, "damaged sound packets do not stop playback, nor silence the rest", { e, v, loud, ...await state() });
  for (const [f, fps, dur] of [["odd-hevc.ts", 24, 12], ["odd-avc.ts", 30, 20]]) {
    e = await open(page, f, path, 5);
    const r = await page.evaluate(async fps => { await new Promise(r => setTimeout(r, 300)); const f = await T.frame(); return { frame: f, wanted: Math.floor(player.currentTime * fps + 0.01), dur: player.duration, hdr: player.info?.video?.hdr }; }, fps).catch(x => ({ e: x.message }));
    v = await advance(1500);
    check(!e && Math.abs(r.frame - r.wanted) <= 1 && Math.abs(r.dur - dur) < 0.3 && v > 1, `a recording (${f.slice(4, -3)} in MPEG-TS, from 10:00:00 on): starts at 0, right frame`, { e, v, ...r });
  }
  e = await open(page, "odd-twoaudio.mkv", path);
  v = await advance(800);
  check(!e && v > 0.4, "a sound track that cannot be read does not keep the file from opening", { e, v });
}
if (part("files")) for (const path of ["hardware", "software"]) {
  await open(page, "hevc60.mkv", path, 118.4);
  const r = await page.evaluate(() => new Promise(r => { player.addEventListener("ended", () => setTimeout(() => r({ frame: +player.engine.frameTime.toFixed(3), dur: player.duration }), 0), { once: true }); setTimeout(() => r({ late: true }), 9000); player.play().catch(() => {}); }));
  check(!r.late && r.dur - r.frame < 0.04, `${path}: the last frame has been shown when "ended" comes`, r);
}
console.log("sound with a hole of 3 s");
if (part("gap")) for (const path of PATHS) {
  const e = await open(page, "odd-gap.mkv", path);
  const e2 = await settle(page.evaluate(async () => { await player.setAudioTrack(player.info.audio[1].id); return ""; }).catch(x => String(x.message)), 9000);
  const v = await advance(6500);
  check(!e && !e2 && v > 6, `${path}: plays through it`, { e, e2, v, ...await state() });
}
console.log("a network slower than the video, nothing to hear");
if (part("slow")) for (const path of ["hardware", "software"]) {
  const e = await open(page, "odd-silent.mkv", path, 5); // reads 12 s ahead, which 2x uses up in 6
  await b.faults({ rate: 8e5 });
  const r = await page.evaluate(async () => {
    let waits = 0, ahead = 0; player.addEventListener("waiting", () => waits++); player.playbackRate = 2; player.play().catch(() => {});
    const t0 = player.currentTime;
    for (const s = performance.now(); performance.now() - s < 16000;) { await new Promise(r => setTimeout(r, 50)); const f = player.engine?.frameTime; if (!player.engine.seekState && f > 0) ahead = Math.max(ahead, player.currentTime - f); }
    player.pause(); player.playbackRate = 1;
    return { waits, ahead: +ahead.toFixed(2), moved: +(player.currentTime - t0).toFixed(1) };
  });
  await b.faults({ rate: 0 });
  check(!e && r.ahead < 1.8 && r.waits >= 1 && r.waits < 12 && r.moved > 1, `${path}: time waits with the picture`, { e, ...r });
}
console.log("switching paths");
if (part("switch")) for (const how of ["renderer", "path"]) {
  await open(page, "sync1080.mp4", "hardware", 60); await advance(300);
  const r = await page.evaluate(async how => {
    let low = Infinity;
    void player.setPath("software").catch(() => {});
    for (const t0 = performance.now(); performance.now() - t0 < 3000;) { low = Math.min(low, player.currentTime); if (player.currentTime === 0 || player.readyState === 0 && performance.now() - t0 > 90) break; await new Promise(r => setTimeout(r, 1)); }
    await (how === "path" ? player.setPath("native") : player.setLean(!player.lean)).catch(() => {});
    await new Promise(r => setTimeout(r, 1000));
    return { low, t: player.currentTime };
  }, how);
  check(r.low > 59 && r.t > 59, `a second switch (${how}) during the first keeps the position`, r);
}
await page.evaluate(() => player.setLean(false));
if (part("switch")) for (const what of ["pause", "seek"]) {
  await open(page, "sync1080.mp4", "hardware", 60); await advance(300);
  const r = await page.evaluate(async what => { const a = player.setPath("software"); if (what === "pause") player.pause(); else player.currentTime = 120; await a.catch(() => {}); await new Promise(r => setTimeout(r, 800)); return { paused: player.paused, t: player.currentTime }; }, what);
  check(what === "pause" ? r.paused : r.t > 119, `a ${what} right after choosing a path holds`, r);
}
if (quiet) {
  const s = await quiet;
  check(!s.e && !s.err && s.plays > 1.5, "native: 5.1 sound paused for 48 s plays on", s);
}
await b.close();
if (!checks) failed++; // no such part
console.log("page errors:", b.errors.slice(0, 5), failed || b.errors.length ? `FAILED ${failed}` : "PASSED");
process.exitCode = failed || b.errors.length ? 1 : 0;
