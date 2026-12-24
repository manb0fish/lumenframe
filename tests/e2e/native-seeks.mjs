// Hammers the native path's feeding logic: random bursts of seeks (often to 0, to the end, or close together) with random
// pauses, on every clip that goes through Media Source Extensions. Every burst must end playing, with the right picture.
// node tests/e2e/native-seeks.mjs [rounds] [clip]
import path from "node:path";
import { FILMS, launch, open, sleep, stats } from "./harness.mjs";

const ROUNDS = +(process.argv[2] ?? 60), CLIPS = { "shortaudio.mkv": [24, 40], "sync4k.mkv": [24000 / 1001, 180], "av1.mkv": [24, 120], "hevc60.mkv": [60000 / 1001, 120], "short.mkv": [24, 12], ...(FILMS.hdr10 ? { [FILMS.hdr10]: [0, 3000] } : {}) };
let seed = 17, failed = 0, done = 0;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const b = await launch(), { page } = b;
await page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
for (const [clip, [fps, dur]] of Object.entries(CLIPS).filter(c => !process.argv[3] || c[0] === process.argv[3])) {
  let worst = 0, pictureWorst = 0;
  for (let r = 0; r < ROUNDS; r++) {
    if (r % 10 === 0) { await open(page, clip, "native", rnd() * dur * 0.8); await page.evaluate(() => player.play()); await sleep(200 + rnd() * 1500); }
    const base = rnd() * dur, list = Array.from({ length: 1 + Math.floor(rnd() * 7) }, () => {
      const k = rnd();
      return [k < 0.25 ? 0 : k < 0.35 ? dur - rnd() * 3 : k < 0.7 ? Math.max(0, base + (rnd() - 0.5) * 12) : rnd() * dur, rnd() * 260];
    });
    const q = await page.evaluate(async ([list, fps, dur]) => {
      for (const [t, w] of list) { player.currentTime = t; await T.sleep(w); if (player.paused) player.play().catch(() => {}); }
      const t0 = performance.now();
      let c = player.currentTime;
      while (performance.now() - t0 < 10000) {
        if (player.error) return { error: player.error.message };
        if (player.ended) return { ended: true, ms: performance.now() - t0 };
        if (!player.seeking && player.readyState >= 3 && player.currentTime > c + 0.15 && player.currentTime < c + 2) break;
        if (player.seeking || player.currentTime > c + 2 || player.currentTime < c) c = player.currentTime;
        await T.sleep(20);
      }
      const ms = performance.now() - t0;
      if (ms >= 10000) return { stuck: true, seeking: player.seeking, ready: player.readyState, paused: player.paused, t: player.currentTime, buffered: Array.from({ length: player.buffered.length }, (_, k) => [player.buffered.start(k), player.buffered.end(k)]) };
      if (!fps) return { ms, pic: 0 };
      const t1 = performance.now();
      for (;;) {
        const a = player.currentTime, f = await T.frame(), z = player.currentTime;
        if (player.ended || (f !== null && f > a * fps - 5 && f < z * fps + 2)) return { ms, pic: performance.now() - t1 };
        if (performance.now() - t1 > 4000) return { ms, wrong: f - a * fps };
        await T.sleep(40);
      }
    }, [list, fps, dur]);
    if (q.stuck || q.wrong || q.error) {
      failed++;
      console.log("FAIL", clip.slice(0, 16), "round", r, JSON.stringify(list.map(x => x.map(v => +v.toFixed(2)))), JSON.stringify(q), JSON.stringify((await stats(page)).feeder));
      await open(page, clip, "native", rnd() * dur * 0.8);
    } else { worst = Math.max(worst, q.ms); pictureWorst = Math.max(pictureWorst, q.pic ?? 0); }
    if (q.ended) await open(page, clip, "native", rnd() * dur * 0.5);
    await page.evaluate(() => player.play().catch(() => {}));
    await sleep(rnd() * 500);
  }
  if (ROUNDS > 0) done++;
  console.log(clip.slice(0, 20), ROUNDS, "rounds, slowest resume", Math.round(worst), "ms, picture right within", Math.round(pictureWorst), "ms");
}
if (!done) failed++; // no such clip, or no rounds
console.log(failed ? `FAILED ${failed}` : "PASSED", b.errors.slice(0, 4));
await b.close();
process.exit(failed ? 1 : 0);
