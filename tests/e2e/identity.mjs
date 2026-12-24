// Is the frame on screen the right one? Every generated clip on every path: after loading, after random seeks, after play and pause.
// node tests/e2e/identity.mjs [clip] [path] [seeks]
import fs from "node:fs";
import path from "node:path";
import { launch, open, PATHS, percentile, sleep, some } from "./harness.mjs";

const CLIPS = { "sync4k.mkv": [24000 / 1001, 180], "sync1080.mp4": [30, 600], "av1.mkv": [24, 120], "vp9.webm": [25, 60], "hevc60.mkv": [60000 / 1001, 120], "noaudio.mp4": [24, 40], "shortaudio.mkv": [24, 40], "short.mkv": [24, 12] };
const N = +(process.argv[4] ?? 12), rows = [];
let seed = +(process.env.SEED ?? 42);
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const any = (x, k) => !process.argv[k] || process.argv[k] === "all" || x === process.argv[k], clips = some(Object.entries(CLIPS).filter(c => any(c[0], 2)), "clip"), paths = some(PATHS.filter(x => any(x, 3)), "path");
const b = await launch();
await b.page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
for (const [clip, [fps, dur]] of clips) for (const p of paths) {
  const row = { clip, path: p, problems: [] };
  const check = async (what, expectExact) => {
    // Chrome's own player reports "seeked" a little before the picture is there: give it up to 1.5 s
    let r, want, ok;
    for (const t0 = Date.now(); ; await sleep(60)) {
      r = await b.page.evaluate(async () => ({ f: await T.frame(), t: player.currentTime }));
      want = r.t * fps;
      // A frame is right if it covers the current time. One millisecond container rounding can move the edge.
      ok = r.f !== null && r.f <= want + (expectExact ? 0.1 : fps / 34) && r.f > want - 1 - 0.1 * (fps / 24) - (expectExact ? 0 : 1) - (p === "native" ? 1 : 0); // and its seeks are sometimes one frame early
      if (ok || p !== "native" || Date.now() - t0 > 1500) break;
    }
    const err = r.f === null ? null : r.f - Math.floor(want + 1e-3);
    if (!ok && process.env.TRACE) console.log(what, JSON.stringify((await b.page.evaluate(() => player.stats())).feeder));
    if (!ok) row.problems.push(`${what}: frame ${r.f}, expected ${want.toFixed(2)} (t ${r.t.toFixed(3)})`);
    return err;
  };
  try {
    row.load = Math.round(await open(b.page, clip, p, 0));
    await check("load", true);
    const ms = [], snaps = [];
    const targets = [dur / 2, 1, dur - 1.5, 0, dur - 0.2, ...Array.from({ length: N }, () => rnd() * (dur - 1))];
    for (const t of targets) {
      const r = await b.page.evaluate(t => T.seek(t), t);
      ms.push(r.ms);
      if (Math.abs(r.at - t) > 0.05) snaps.push(+(r.at - t).toFixed(2));
      await sleep(p === "native" ? +(process.env.SETTLE ?? 120) : 20);
      await check(`seek ${t.toFixed(3)}`, true);
    }
    row.seekMedian = Math.round(percentile(ms, 0.5)); row.seekMax = Math.round(Math.max(...ms)); row.landedElsewhere = snaps;
    if (p !== "software" && snaps.length) row.problems.push(`seeks that landed elsewhere, by seconds: ${snaps.join(" ")}`); // the software path goes to key frames where they are far apart
    const from = (await b.page.evaluate(() => T.seek(3.3))).at; // the software path may land on a key frame
    await b.page.evaluate(() => player.play());
    await sleep(1500);
    const t1 = await b.page.evaluate(() => player.currentTime);
    if (t1 - from < 0.9 || t1 - from > 1.9) row.problems.push(`after 1.5 s of play: ${t1}`);
    await b.page.evaluate(() => player.pause());
    await sleep(400);
    await check("paused", false);
  } catch (e) { row.problems.push(e.message.slice(0, 200)); }
  rows.push(row);
  console.log(JSON.stringify(row));
}
console.log("page errors:", b.errors.slice(0, 5));
const bad = rows.filter(r => r.problems.length);
console.log(bad.length ? `FAILED ${bad.length} of ${rows.length}` : `PASSED ${rows.length}`);
fs.mkdirSync(path.join(import.meta.dirname, "../results"), { recursive: true });
fs.writeFileSync(path.join(import.meta.dirname, "../results/identity.json"), JSON.stringify(rows, null, 1));
await b.close();
process.exit(bad.length || b.errors.length ? 1 : 0);
