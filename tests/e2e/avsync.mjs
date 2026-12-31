// End-to-end A/V offset, measured outside the player: the browser records its own tab (picture and sound) and the test
// compares the moment the white block appears with the moment the beep is heard. Positive = sound late.
// The capture adds a constant offset of its own, so every path is compared with the browser's plain <video> playing the same clip.
// node tests/e2e/avsync.mjs [seconds] [delay]   delay: only the sound moved by hand (Audio, Delay), against the same path without
import fs from "node:fs";
import path from "node:path";
import { launch, open, percentile, sleep } from "./harness.mjs";

const SEC = +(process.argv[2] ?? 20);
const b = await launch({ headless: false, args: ["--auto-accept-this-tab-capture"] });
await b.page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
await b.page.evaluate(async () => {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 60 }, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, preferCurrentTab: true, selfBrowserSurface: "include" });
  globalThis.C = { video: [], audio: [], on: false };
  const vt = stream.getVideoTracks()[0], at = stream.getAudioTracks()[0], cv = new OffscreenCanvas(64, 36), g = cv.getContext("2d", { willReadFrequently: true });
  (async () => {
    const r = new MediaStreamTrackProcessor({ track: vt }).readable.getReader();
    for (;;) {
      const { done, value: f } = await r.read();
      if (done) return;
      const now = performance.now();
      if (C.on) {
        // the block at the bottom left of the picture; the window shows the video letterboxed
        const W = f.displayWidth, H = f.displayHeight, k = Math.min(W / 16, H / 9), x0 = (W - 16 * k) / 2, y0 = (H - 9 * k) / 2;
        g.drawImage(f, x0 + 16 * k * 0.02, y0 + 9 * k * 0.86, 16 * k * 0.1, 9 * k * 0.08, 0, 0, 8, 8);
        const d = g.getImageData(0, 0, 8, 8).data;
        let s = 0;
        for (let i = 0; i < 64; i++) s += d[4 * i + 1];
        C.video.push([f.timestamp / 1000, s / 64, now]);
      }
      f.close();
    }
  })();
  (async () => {
    if (!at) return;
    const r = new MediaStreamTrackProcessor({ track: at }).readable.getReader();
    for (;;) {
      const { done, value: a } = await r.read();
      if (done) return;
      const now = performance.now();
      if (C.on) {
        const x = new Float32Array(a.numberOfFrames);
        a.copyTo(x, { planeIndex: 0, format: "f32-planar" });
        C.audio.push([a.timestamp / 1000, Array.from(x), a.sampleRate, now]);
      }
      a.close();
    }
  })();
});

/** Onsets of flash and beep on a common time axis (arrival-corrected capture timestamps). */
async function measure(seconds) {
  await b.page.evaluate(() => { C.video = []; C.audio = []; C.on = true; });
  await sleep(seconds * 1000);
  const { video, audio } = await b.page.evaluate(() => { C.on = false; return { video: C.video, audio: C.audio }; });
  if (!audio.length || !video.length) throw new Error(`captured ${video.length} frames, ${audio.length} audio chunks`);
  // Capture timestamps of the two tracks may have different origins. Both are tied to the page clock by their smallest arrival delay.
  const vo = Math.min(...video.map(v => v[2] - v[0])), ao = Math.min(...audio.map(a => a[3] - a[0] - a[1].length / a[2] * 1000));
  const flashes = [], beeps = [];
  for (let k = 1; k < video.length; k++) if (video[k][1] > 128 && video[k - 1][1] <= 128) flashes.push(video[k][0] + vo);
  let env = 0, quiet = 1e9;
  for (const [t, x, sr] of audio) {
    // 1 kHz energy in 1 ms steps
    const n = Math.round(sr / 1000);
    for (let i = 0; i + n <= x.length; i += n) {
      let c = 0, s = 0;
      for (let j = 0; j < n; j++) { c += x[i + j] * Math.cos(2 * Math.PI * 1000 * j / sr); s += x[i + j] * Math.sin(2 * Math.PI * 1000 * j / sr); }
      env = Math.hypot(c, s) / n;
      if (env > 0.06) { if (quiet > 300) beeps.push(t + ao + i / sr * 1000); quiet = 0; } else quiet++;
    }
  }
  const d = beeps.map(q => { const f = flashes.reduce((m, x) => Math.abs(x - q) < Math.abs(m - q) ? x : m, Infinity); return q - f; }).filter(x => Math.abs(x) < 400);
  return { n: d.length, median: +percentile(d, 0.5).toFixed(1), p10: +percentile(d, 0.1).toFixed(1), p90: +percentile(d, 0.9).toFixed(1), flashes: flashes.length, beeps: beeps.length };
}
const rows = [];
const add = (what, r, base) => { const row = { what, ...r, ...(base !== undefined ? { relative: +(r.median - base).toFixed(1) } : {}) }; rows.push(row); console.log(JSON.stringify(row)); return r.median; };
const DELAY = process.argv[3] === "delay";
if (DELAY) for (const p of ["native", "hardware", "software"]) {
  const set = v => b.page.evaluate(async v => { player.audioDelay = v; await new Promise(r => setTimeout(r, 1500)); if (player.readyState < 2) await new Promise(r => player.addEventListener("canplay", r, { once: true })); }, v);
  await b.page.evaluate(() => { player.audioDelay = 0; });
  await open(b.page, "sync1080.mp4", p, 60); await b.page.evaluate(() => player.play()); await sleep(1500);
  const base = add(`${p}, as the file has it`, await measure(SEC));
  for (const [what, act, want] of [
    ["0.2 s later, while playing", () => set(0.2), 200],
    ["after a seek", async () => { await b.page.evaluate(() => T.seek(100)); await sleep(1200); }, 200],
    ["0.15 s earlier, while playing", () => set(-0.15), -150],
    ["set while paused", async () => { await b.page.evaluate(() => player.pause()); await set(0.1); await b.page.evaluate(() => player.play()); await sleep(1500); }, 100],
    ["the next file has it too, from its start", async () => { await open(b.page, "sync4k.mkv", p, 0); await b.page.evaluate(() => player.play()); await sleep(1500); }, 100],
    ["back to 0", () => set(0), 0],
  ]) { await act(); add(`  ${p} ${what}`, await measure(SEC), base); rows.at(-1).want = want; }
  await b.page.evaluate(() => player.pause());
}
if (DELAY) {
  const wrong = rows.filter(r => r.want !== undefined && !(Math.abs(r.relative - r.want) <= 45 && r.n > SEC / 3));
  if (wrong.length || b.errors.length) process.exitCode = 1;
  console.log("page errors:", b.errors.slice(0, 5), wrong.length ? `FAILED ${wrong.map(r => `${r.what}: ${r.relative}, not ${r.want}`).join("; ")}` : `PASSED ${rows.length}`);
  await b.close();
  process.exit();
}
for (const [clip, at] of [["sync1080.mp4", 60], ["sync4k.mkv", 20]]) {
  // Reference: the browser's own player, opened directly, nothing of ours in between
  let base;
  if (clip.endsWith(".mp4")) {
    await open(b.page, clip, "native", at);
    await b.page.evaluate(() => player.play());
    await sleep(1500);
    base = add(`${clip} native (reference)`, await measure(SEC));
  }
  for (const p of clip.endsWith(".mp4") ? ["hardware", "software"] : ["native", "hardware", "software"]) {
    await open(b.page, clip, p, at);
    await b.page.evaluate(() => player.play());
    await sleep(2000);
    const m = add(`${clip} ${p}`, await measure(SEC), base);
    base ??= m;
    for (const [what, act, wait] of [
      ["after 5 seeks", async () => { for (const t of [100, 30, 70, 25, 60]) { await b.page.evaluate(t => T.seek(t), t); await sleep(300); } }, 1200],
      ["after 4 pauses", async () => { for (let k = 0; k < 4; k++) { await b.page.evaluate(() => player.pause()); await sleep(300 + 170 * k); await b.page.evaluate(() => player.play()); await sleep(700); } }, 1200],
      ["at 1.5x", () => b.page.evaluate(() => { player.playbackRate = 1.5; }), 2500],
      ["back at 1x", () => b.page.evaluate(() => { player.playbackRate = 1; }), 2500],
    ]) { await act(); await sleep(wait); add(`  ${p} ${what}`, await measure(Math.max(8, SEC / 2)), base); }
    await b.page.evaluate(() => player.pause());
  }
}
fs.writeFileSync(path.join(import.meta.dirname, "../results/avsync.json"), JSON.stringify(rows, null, 1));
// Viewers notice sound that is 45 ms early or 125 ms late (ITU-R BT.1359); both canvas paths must stay within 45 ms either way.
const off = rows.filter(r => !/native/.test(r.what) && !(Math.abs(r.median) <= 45));
if (off.length || b.errors.length) process.exitCode = 1;
console.log("page errors:", b.errors.slice(0, 5), off.length ? `FAILED ${off.map(r => r.what).join("; ")}` : `PASSED ${rows.length}`);
await b.close();
