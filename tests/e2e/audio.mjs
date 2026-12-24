// What is really played, sample by sample, against the original sound decoded by FFmpeg.
// node tests/e2e/audio.mjs [file|film] [path] [seconds]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FFMPEG, FILM_DIR, FILMS, launch, open, PATHS, sleep, some, stats } from "./harness.mjs";

const SEC = +(process.argv[4] ?? 30), raw = path.join(os.tmpdir(), `wp-audio-${process.pid}.f32`);
const CASES = [["sync4k.mkv", 20], ["sync1080.mp4", 100], ["av1.mkv", 30], ["vp9.webm", 10], ["hevc60.mkv", 20], [FILMS.hdr10, 900], [FILMS.dv, 1500], [FILMS.sdr, 2000]]
  .filter(c => c[0] && (!process.argv[2] || process.argv[2] === "all" || c[0] === process.argv[2] || c[0] === FILMS[process.argv[2]]));
const paths = PATHS.filter(x => !process.argv[3] || process.argv[3] === "all" || x === process.argv[3]);
some(CASES, "file"); some(paths, "path");
const file = n => [path.join(import.meta.dirname, "../media", n), path.join(FILM_DIR, n)].find(f => fs.existsSync(f));
// sample-exact comparison: display sync (on by default with blend "auto") plays about 0.1 % fast to fit the display, which
// this test would count as wrong samples; the resampler's own accuracy is tests/unit/resample.test.ts
process.env.WP_TEST ??= JSON.stringify({ pacing: { blend: false } });
const b = await launch({ onPost: (p, d) => (p.endsWith("/0") ? fs.writeFileSync : fs.appendFileSync)(raw, d) });
await b.page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
const rows = [];
for (const [name, start] of CASES) for (const p of paths) {
  const row = { file: name.slice(0, 24), path: p };
  try {
    await open(b.page, name, p, start);
    await b.page.evaluate(() => T.tap());
    await b.page.evaluate(() => player.play());
    await sleep(SEC * 1000);
    const t = await b.page.evaluate(() => player.currentTime);
    await b.page.evaluate(() => player.pause());
    await sleep(400);
    await b.page.evaluate(() => T.untap());
    const r = await b.page.evaluate(() => T.recorded());
    const a = JSON.parse(execFileSync("python", [path.join(import.meta.dirname, "audio.py"), file(name), start, SEC + 3, raw, r.frames].map(String), { env: { ...process.env, WP_FFMPEG: FFMPEG } }).toString());
    const s = await stats(b.page);
    Object.assign(row, { played: +(t - start).toFixed(2), startError: +((a.begin - start) * 1000).toFixed(1), jumps: a.jumpCount, jumpList: a.jumps.slice(0, 4), damaged: a.damaged, matched: a.matched, gain: a.gain, residual: a.residual, holes: r.holes, underruns: s.audio?.underruns, device: s.audio?.device?.underrunEvents });
    // Sound begins within 60 ms of the start position (a lossy frame is 21 to 32 ms), no jumps, nothing damaged, and nearly all of it recorded
    row.ok = a.jumpCount === 0 && a.damaged === 0 && a.matched > (SEC - 3) * 48000 / 4096 && Math.abs(row.played - SEC) < 1.5 && Math.abs(row.startError) < 60;
  } catch (e) { row.ok = false; row.error = e.message.slice(0, 300); }
  rows.push(row);
  console.log(JSON.stringify(row));
}
fs.rmSync(raw, { force: true });
fs.writeFileSync(path.join(import.meta.dirname, "../results/audio.json"), JSON.stringify(rows, null, 1));
if (!rows.every(r => r.ok) || b.errors.length) process.exitCode = 1;
console.log("page errors:", b.errors.slice(0, 5), rows.every(r => r.ok) ? `PASSED ${rows.length}` : `FAILED ${rows.filter(r => !r.ok).length} of ${rows.length}`);
await b.close();
