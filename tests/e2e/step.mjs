// Frame by frame on every path: each step shows exactly the next or previous frame (its time and its picture), playing goes on from
// there with sound, and what a user may do in between. node tests/e2e/step.mjs [path]   (npm run media first)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FFMPEG, FILM_DIR, FILMS, launch, open, PATHS, sleep, state } from "./harness.mjs";

const only = process.argv[2], TMP = path.join(import.meta.dirname, "..", "media", "tmp");
fs.mkdirSync(TMP, { recursive: true });
process.env.MEDIA_DIRS = [TMP, FILM_DIR].join(";");
/** 12 s, 1280x720: every frame has its number as a row of 10 black or white blocks. B-frames, key frames 2 s apart. */
const make = (name, extra) => { const f = path.join(TMP, name); if (!fs.existsSync(f)) execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=gray:s=1280x720:r=24:d=12,geq=lum='if(gt(Y,320)*lt(Y,400)*lt(X,1280),if(mod(floor(N/pow(2,floor(X/128))),2),235,16),110)':cb=128:cr=128", "-f", "lavfi", "-i", "sine=440:r=48000:d=12", ...extra, "-c:a", "aac", f]); return f; };
const X264 = ["-c:v", "libx264", "-preset", "veryfast", "-bf", "3", "-g", "48", "-pix_fmt", "yuv420p"], X265 = ["-c:v", "libx265", "-preset", "veryfast", "-x265-params", "log-level=error:keyint=48:bframes=4:open-gop=1", "-pix_fmt", "yuv420p10le"];
make("step-avc.mkv", X264); make("step-avc.mp4", X264); make("step-hevc.mkv", X265);
make("step-vfr.mkv", ["-vf", "settb=1/1000,setpts='(N+if(gt(N,60),(N-60)*0.7,0)+if(gt(N,100),12,0))/24/TB'", "-fps_mode", "passthrough", "-enc_time_base", "1:1000", ...X264]); // longer frames from 60 on, a hold of half a second at 100
const vfr = n => (n + (n > 60 ? (n - 60) * 0.7 : 0) + (n > 100 ? 12 : 0)) / 24;
const b = await launch({}), { page } = b;
let n = 0, failed = 0;
const check = (what, ok, detail = "") => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok && process.env.WP_VERBOSE !== "1" ? "" : "  " + JSON.stringify(detail)}`); };
/** The number in the picture on screen, and its time. */
const seen = () => page.evaluate(async () => {
  if (player.path === "native") await new Promise(r => setTimeout(r, 60)); // the browser reports a picture a little after the seek
  const w = 160, h = 90, c = new OffscreenCanvas(w, h), g = c.getContext("2d", { willReadFrequently: true });
  if (player.path === "native") g.drawImage(player.nativeVideo, 0, 0, w, h);
  else { const r = await player.engine.capture(w, h); g.putImageData(new ImageData(new Uint8ClampedArray(r.data), w, h), 0, 0); }
  const d = g.getImageData(0, 45, w, 1).data; let v = 0;
  for (let k = 0; k < 10; k++) if (d[4 * (16 * k + 8)] > 128) v |= 1 << k;
  return { frame: v, time: player.engine.frameTime, at: player.currentTime, paused: player.paused };
});
const step = d => page.evaluate(async d => { const t = performance.now(); await player.step(d); return performance.now() - t; }, d);

for (const p of PATHS.filter(p => !only || p === only)) for (const [file, time] of [["step-avc.mkv", k => k / 24], ["step-avc.mp4", k => k / 24], ["step-hevc.mkv", k => k / 24], ["step-vfr.mkv", vfr]]) {
  const what = `${p} ${file}`;
  await page.evaluate(() => { player.seekMode = "fast"; }); // must not matter
  await open(page, file, p, time(95) + 0.001);
  await sleep(300);
  const at = [], ms = { 1: [], [-1]: [] }, walk = [[1, 8], [-1, 10], [1, 3], [-1, 1]]; // over the hold at 100 and the key frame at 96, both ways
  let want = 95, bad = [];
  const look = async () => { const s = await seen(); at.push(s.frame); if (s.frame !== want || Math.abs(s.time - time(want)) > 0.0015 || Math.abs(s.at - time(want)) > (p === "native" ? 0.02 : 0.0015) || !s.paused) bad.push([want, s]); };
  await look();
  for (const [d, k] of walk) for (let i = 0; i < k; i++) { ms[d].push(await step(d)); want += d; await look(); }
  check(`${what}: every step is the next or the previous frame`, !bad.length, { bad: bad.slice(0, 4), at: at.join(" ") });
  const med = a => Math.round([...a].sort((x, y) => x - y)[a.length >> 1]);
  console.log(`     ms a step, median: forward ${med(ms[1])}, back ${med(ms[-1])}`);

  // a burst without waiting; then playing goes on from the frame, picture and sound together
  want = await page.evaluate(async () => { for (let k = 0; k < 5; k++) void player.step(1); await player.step(1); }).then(() => want + 6);
  await (bad = [], look());
  check(`${what}: six at once`, !bad.length, bad);
  const from = time(want), played = await page.evaluate(async () => { const t0 = performance.now(), c0 = player.currentTime; await player.play(); const t1 = performance.now(); await new Promise(r => setTimeout(r, 1500)); return { wait: t1 - t0, went: player.currentTime - c0, wall: performance.now() - t1, frame: player.engine.frameTime, clock: player.currentTime, under: (await player.stats()).audio?.underruns ?? 0 }; });
  check(`${what}: playing goes on from there`, played.went > 1.0 && played.went < played.wall / 1000 + 0.25 && played.wait < 1500 && Math.abs(played.frame - played.clock) < 0.6 && played.clock > from + 1, played);

  // while playing: it pauses, one frame on from where it was
  const mid = await page.evaluate(async () => { await player.step(1); const a = player.engine.frameTime; await player.step(-1); const b = player.engine.frameTime; await player.step(1); return { a, b, c: player.engine.frameTime, paused: player.paused }; });
  check(`${what}: while playing, it pauses and steps`, mid.paused && mid.b < mid.a && mid.c === mid.a, mid);

  // the first and the last frame
  await page.evaluate(async t => { player.currentTime = 0; await new Promise(r => player.addEventListener("seeked", r, { once: true })); }, 0);
  want = 0; bad = []; await look(); await step(-1); await look(); await step(1); want = 1; await look();
  check(`${what}: at the first frame`, !bad.length, bad);
  await page.evaluate(async t => { player.currentTime = t; await new Promise(r => player.addEventListener("seeked", r, { once: true })); }, time(286) + 0.001);
  want = 286; bad = []; await look(); await step(1); want = 287; await look(); await step(1); await look(); await step(-1); want = 286; await look();
  check(`${what}: at the last frame`, !bad.length, bad);
  // to the end, then back
  const end = await page.evaluate(async () => { const e = new Promise(r => player.addEventListener("ended", r, { once: true })); await player.play(); await Promise.race([e, new Promise(r => setTimeout(r, 4000))]); return player.ended; });
  await step(-1); want = 286; bad = []; await look();
  const st = await state(page);
  check(`${what}: back from the end`, end && !bad.length && !st.ended && st.paused, { end, bad, st });
  // a seek right after steps, and a seek while a step runs
  const jump = await page.evaluate(async t => { void player.step(-1); player.currentTime = t; await new Promise(r => setTimeout(r, 1500)); return player.engine.frameTime; }, time(30) + 0.001);
  check(`${what}: a seek wins over a step`, Math.abs(jump - time(30)) < 0.05, { jump, want: time(30) });
}
// the first step right after opening, mid-frame: also where the browser has not reported its picture yet
for (const p of PATHS.filter(p => !only || p === only)) {
  const lost = [];
  for (let k = 0; k < 8; k++) {
    await open(page, "step-avc.mkv", p, 62.9 / 24);
    const r = await page.evaluate(async blind => { if (blind && player.path === "native") { player.engine.still = NaN; } await player.step(-1); return player.engine.frameTime; }, k % 2);
    await sleep(60); const t = await page.evaluate(() => player.engine.frameTime);
    if (Math.abs(t - 61 / 24) > 0.0015) lost.push([k, r, t]);
  }
  check(`${p}: a step right after opening`, !lost.length, lost);
}
// a 4K film: frames come faster than they are measured, and a step back once waited for ever
for (const p of PATHS.filter(p => FILMS.hdr10 && (!only || p === only))) {
  await open(page, FILMS.hdr10, p, 1803.3);
  const r = await page.evaluate(async () => { const t = [], ms = []; for (let k = 0; k < 16; k++) { const a = performance.now(), ok = await Promise.race([player.step(k < 11 ? -1 : 1).then(() => true), new Promise(r => setTimeout(r, 6000))]); if (!ok) return { hung: k }; ms.push(Math.round(performance.now() - a)); t.push(player.engine.frameTime); } return { t, ms }; });
  const d = r.t?.slice(1).map((x, k) => +((x - r.t[k]) * 24000 / 1001).toFixed(1));
  check(`${p} 4K film: 11 back, 5 forward`, d?.join() === [...Array(10).fill(-1), ...Array(5).fill(1)].join(), { d, ...r });
  console.log(`     ms: ${r.ms?.join(" ")}`);
}
// a slow step on the native path (a seek, decoded from the last key frame) is explained once a file; the clip here has one key frame
if (!only || only === "native") {
  make("step-far.mkv", ["-c:v", "libx264", "-preset", "veryfast", "-bf", "3", "-g", "1000", "-sc_threshold", "0", "-vf", "scale=3840:2160", "-pix_fmt", "yuv420p"]);
  await open(page, "step-far.mkv", "native", 11);
  const said = () => page.evaluate(() => [...document.querySelectorAll(".notice")].filter(n => /Every step on Native/.test(n.textContent)).map(n => [...n.querySelectorAll("button")].map(b => b.textContent)));
  const ms = [await step(-1), await step(-1)], a = await said(); await page.evaluate(() => { for (const n of document.querySelectorAll(".notice")) n.remove(); }); const c = await (ms.push(await step(-1)), said());
  check("native: a slow step is explained, once, with the way out", Math.max(...ms.slice(0, 2)) > 300 ? a.length === 1 && a[0].includes("Switch to Hardware") && !c.length : !a.length, { ms, a, c });
  console.log(`     ms: ${ms.map(Math.round).join(" ")}`);
}
const errors = b.errors;
console.log("page errors:", errors, failed || errors.length ? `FAILED ${failed + errors.length}` : `PASSED ${n}`);
if (failed || errors.length) process.exitCode = 1;
await b.close();
