// Seek latency on the films. node tests/e2e/seekcost.mjs path [exact seconds]
import path from "node:path";
import { FILMS, launch, open, percentile } from "./harness.mjs";
const [p = "software", exact = "4"] = process.argv.slice(2);
const b = await launch({ page: "/?exact=" + exact });
await b.page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
for (const f of Object.keys(FILMS).filter(f => !process.env.FILM || process.env.FILM.split(",").includes(f))) { // FILM: only these
  await open(b.page, FILMS[f], p, 100);
  for (const playing of [false, true]) {
    if (playing) await b.page.evaluate(() => player.play());
    const ms = [], off = [];
    for (let k = 0; k < 14; k++) { const t = 60 + rnd() * 2500, r = await b.page.evaluate(t => T.seek(t), t); ms.push(r.ms); off.push(Math.abs(r.at - t)); }
    console.log(f, p, "exact<", exact, playing ? "playing" : "paused", "median", Math.round(percentile(ms, .5)), "p90", Math.round(percentile(ms, .9)), "max", Math.round(Math.max(...ms)), "landed off: median", percentile(off, .5).toFixed(2), "max", Math.max(...off).toFixed(2));
  }
}
await b.close();
