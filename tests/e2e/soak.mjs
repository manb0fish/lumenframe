// Plays for a long time without interference and watches smoothness, sync, sound and memory.
// node tests/e2e/soak.mjs film|file path minutes [start] [--ui]   (--ui: moves the mouse now and then so the controls appear)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FFMPEG, FILM_DIR, FILMS, launch, open, percentile, record, since, sleep, smoothness, stats, usable } from "./harness.mjs";

const [film = "hdr10", p = "software", minutes = "10", start = "300"] = process.argv.slice(2);
/** A configured film's frame rate from the file (tests/local.json can name any film); the generated clips' are known. */
function filmFps(name) {
  const r = execFileSync(FFMPEG.replace(/ffmpeg(\.exe)?$/, "ffprobe$1"), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", path.join(FILM_DIR, name)]).toString().trim().split("/").map(Number);
  return r[0] / (r[1] || 1);
}
const fps = FILMS[film] ? filmFps(FILMS[film]) : film === "sync1080.mp4" ? 30 : film === "hevc60.mkv" ? 60000 / 1001 : film === "sync4k.mkv" ? 24000 / 1001 : 24;
const b = await launch(), { page } = b;
await page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
await record(page);
// Refreshes the page itself missed (over 1.6 times the median interval): the presentation log holds the refresh a frame was
// submitted for, so a stall after the submit, or in the compositor, shows only here and in lateChanges.
await page.evaluate(() => {
  const g = globalThis.pageGaps = { n: 0 }, d = [];
  let last = 0;
  const loop = t => { if (last) { d.push(t - last); if (d.length > 61) d.shift(); if (d.length > 10 && t - last > 1.6 * [...d].sort((a, b) => a - b)[d.length >> 1]) g.n++; } last = t; requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
});
/** Memory of this browser's processes in MB, by type. */
function memory() {
  const out = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe'\" | Where-Object { $_.CommandLine -match 'wp-test-' } | ForEach-Object { $t = if ($_.CommandLine -match '--type=(\\S+)') { $Matches[1] } else { 'browser' }; \"$t $([math]::Round($_.PrivatePageCount/1MB))\" }"]).toString();
  const m = {};
  for (const l of out.trim().split(/\r?\n/)) { const [t, v] = l.split(" "); if (v) m[t] = (m[t] ?? 0) + +v; }
  return { renderer: m.renderer, gpu: m["gpu-process"], total: Object.values(m).reduce((s, v) => s + v, 0) };
}
/** Gaps over 100 ms: [media time, absolute time, length]. */
const gaps = l => { const o = []; for (let k = 3; k < l.length; k += 3) if (l[k + 1] - l[k - 2] > 100) o.push([+l[k].toFixed(2), Math.round(l[k + 1]), Math.round(l[k + 1] - l[k - 2])]); return o.slice(0, 5); };
await open(page, FILMS[film] ?? film, p, +start);
await page.evaluate(() => player.play());
await sleep(3000);
const rows = [], t0 = Date.now();
let last = await stats(page, true), lastT = last.clock, lastWall = performance.now(), logEnd = last.render.log.at(-2);
let total = { frames: 0, skipped: 0, over100: 0, gapMax: 0, back: 0, lateChanges: 0, pageGaps: 0 }, lastLate = last.render?.lateChanges ?? 0, lastGaps = await page.evaluate(() => pageGaps.n);
console.log("minute  skipped gapMax judderP99 avMean  drift ms/min  queue underruns  late pageGaps  mem renderer/gpu MB");
let halted = false;
while (Date.now() - t0 < +minutes * 60_000) {
  for (let k = 0; k < 6; k++) { await sleep(10_000); if (process.argv.includes("--ui") && Math.random() < 0.4) { await page.mouse.move(300 + Math.random() * 600, 300 + Math.random() * 300); } }
  const s = await stats(page, true), wall = performance.now(), log = s.render.log;
  // only the part that is new, and the frame before it for the gap between them. A picture that stands still has none: the whole
  // log was counted again then, while the clock went on, and the run passed
  const fresh = since(log, logEnd), part = log.slice(-fresh.length - 3), minute = (wall - lastWall) / 1000, ended = await page.evaluate(() => player.ended);
  if (!ended && (!usable(smoothness(fresh, fps), minute) || !(s.clock - lastT > 0.9 * minute))) { console.log("STOPPED", JSON.stringify({ newFrames: fresh.length / 3, seconds: Math.round(minute), clock: +(s.clock - lastT).toFixed(1) })); halted = true; break; }
  logEnd = log.at(-2);
  const pg = await page.evaluate(() => pageGaps.n), late = (s.render?.lateChanges ?? 0) - lastLate, gapsNow = pg - lastGaps;
  lastLate = s.render?.lateChanges ?? 0; lastGaps = pg;
  const q = smoothness(part, fps), drift = ((s.clock - lastT) * 1000 - (wall - lastWall)) / ((wall - lastWall) / 60_000), mem = memory();
  const row = { minute: rows.length + 1, ...q, drift: +drift.toFixed(1), underruns: s.audio?.underruns, device: s.audio?.device?.underrunEvents, queue: s.render.queue, dropped: s.render.dropped, longTicks: s.render.longTicks, lateChanges: late, pageGaps: gapsNow, mem, wasmMB: s.decode?.wasmMB, t: +s.clock.toFixed(1) };
  lastT = s.clock; lastWall = wall;
  total = { frames: total.frames + q.frames, skipped: total.skipped + q.skippedFrames, over100: total.over100 + q.over100, gapMax: Math.max(total.gapMax, q.gapMax), back: total.back + q.backwards, lateChanges: total.lateChanges + late, pageGaps: total.pageGaps + gapsNow };
  rows.push(row);
  console.log(String(row.minute).padStart(4), String(q.skippedFrames).padStart(8), String(q.gapMax).padStart(8), String(q.judderP99).padStart(8), String(q.avMean).padStart(8), String(row.drift).padStart(10), String(row.queue ?? "").padStart(10), String(row.underruns ?? "").padStart(6), String(late).padStart(6), String(gapsNow).padStart(9), `   ${mem.renderer}/${mem.gpu}`, q.skippedFrames ? JSON.stringify(q.skipped.slice(0, 3)) : "", q.gapMax > 120 ? JSON.stringify(gaps(part)) + JSON.stringify(s.render.slow?.filter(x => gaps(part).some(g => Math.abs(g[1] - x[0]) < 700))) : "");
  const st = await page.evaluate(() => ({ e: player.error?.message, paused: player.paused, ended: player.ended }));
  if (st.e || (st.paused && !st.ended)) { console.log("STOPPED", JSON.stringify(st)); halted = true; break; }
  if (st.ended) break;
}
const ev = await page.evaluate(() => rec.events.filter(e => ["waiting", "error", "pause", "notice"].includes(e[1]))), long = (await page.evaluate(() => rec.long)).map(x => x[1]);
const tail = rows.slice(Math.min(3, rows.length - 1)), grow = k => tail.length > 1 ? tail.at(-1).mem[k] - tail[0].mem[k] : 0;
const sum = { film, path: p, minutes: rows.length, ...total, skippedPercent: +(100 * total.skipped / Math.max(1, total.frames + total.skipped)).toFixed(3), avWorst: Math.max(...rows.map(r => Math.abs(r.avMean))), driftTotal: +rows.reduce((s, r) => s + r.drift, 0).toFixed(0), underruns: rows.at(-1)?.underruns, deviceUnderruns: rows.at(-1)?.device, memGrowth: { renderer: grow("renderer"), gpu: grow("gpu") }, longTasks: long.length, longestTask: Math.max(0, ...long), events: ev.slice(0, 10), errors: b.errors.slice(0, 5) };
console.log("SUMMARY", JSON.stringify(sum));
fs.mkdirSync(path.join(import.meta.dirname, "../results"), { recursive: true });
fs.writeFileSync(path.join(import.meta.dirname, `../results/soak-${film.replace(/\W/g, "_")}-${p}.json`), JSON.stringify({ sum, rows }, null, 1));
void percentile;
await b.close();
// Canvas paths must stay below 0.5 % skipped frames; the native path is judged only on stops, errors and sound
// (on the test machine Chrome's own <video> skips about a quarter of the frames of 4K film, see docs/player-testing.md).
const stopped = halted, problems = [(stopped || !rows.length || !total.frames) && "stopped early", sum.errors.length && "page errors", sum.underruns && "audio underruns", total.back && "frames shown backwards", p !== "native" && sum.skippedPercent > 0.5 && "too many skipped frames", sum.avWorst > 45 && "A/V offset", Math.abs(sum.memGrowth.renderer) > 300 && "memory growth"].filter(Boolean);
console.log(problems.length ? `FAILED ${problems.join(", ")}` : "PASSED");
process.exit(problems.length ? 1 : 0);
