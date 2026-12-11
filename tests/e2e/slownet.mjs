// Open and seek times, and playback at a rate, over a slow link with latency (the test server's faults).
//   node tests/e2e/slownet.mjs [paths] [latency ms] [bytes/s] [rate]
import fs from "node:fs";
import path from "node:path";
import { FILMS, open, percentile, sleep } from "./harness.mjs";
import { launchRaw } from "./rawchrome.mjs";

const PATHS = (process.argv[2] ?? "hardware,native").split(","), LAT = Number(process.argv[3] ?? 80), BPS = Number(process.argv[4] ?? 12e6), RATE = Number(process.argv[5] ?? 2);
const FILM = FILMS[process.env.FILM ?? "hdr10"];
for (const p of PATHS) {
  const b = await launchRaw();
  try {
    await b.page.evaluate(src => { (0, eval)(src); }, fs.readFileSync(path.join(import.meta.dirname, "inpage.js"), "utf8"));
    const { counters } = await b.faults({ latency: LAT, rate: BPS });
    const c0 = { ...counters };
    const opens = [];
    for (const at of [300, 1200]) { await b.page.evaluate(() => { player.src = ""; }); opens.push(Math.round(await open(b.page, FILM, p, at))); }
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const ms = [];
    for (let k = 0; k < 10; k++) { const t = 100 + rnd() * 3000; ms.push((await b.page.evaluate(t => T.seek(t), t)).ms); }
    // playback at RATE for 40 s: time spent waiting
    await b.page.evaluate(r => { globalThis.waits = []; player.addEventListener("waiting", () => waits.push(performance.now())); player.playbackRate = r; return player.play(); }, RATE);
    const m0 = await b.page.evaluate(() => player.currentTime);
    await sleep(40000);
    const [m1, waits] = await b.page.evaluate(() => [player.currentTime, waits.length]);
    console.log(`${p} lat ${LAT} ms ${(BPS / 1e6).toFixed(0)} MB/s: open ${opens.join(" ")} ms; seeks median ${Math.round(percentile(ms, 0.5))} p90 ${Math.round(percentile(ms, 0.9))} max ${Math.round(Math.max(...ms))}; ${RATE}x 40 s advanced ${(m1 - m0).toFixed(1)} s, waiting ${waits}; requests ${counters.requests - c0.requests} aborted ${counters.aborted - c0.aborted} MB ${((counters.bytes - c0.bytes) / 1048576).toFixed(0)}`);
  } finally { await b.close(); }
}
