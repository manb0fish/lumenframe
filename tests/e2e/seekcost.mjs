// Seek latency on the films, or on a generated clip. node tests/e2e/seekcost.mjs [path] [exact seconds]
// exact seconds: how far behind the target a key frame may be on the software path for the seek to go to the target itself
// (default: the player's own). FILM=hdr10,dv: only these; FILM=sync4k.mkv: a clip.
import path from "node:path";
import { FILMS, launch, open, PATHS, percentile } from "./harness.mjs";
const [p = "software", exact] = process.argv.slice(2), names = process.env.FILM?.split(",") ?? Object.keys(FILMS);
if (!PATHS.includes(p) || exact !== undefined && !(+exact >= 0)) throw new Error("usage: seekcost.mjs [native|hardware|software] [seconds]");
const b = await launch();
await b.page.evaluate(x => { if (x !== null) (globalThis.__lumenframeTest ??= {}).seekPlan = { ms: 0, min: x, reach: false }; }, exact === undefined ? null : Math.min(+exact, 1e9));
await b.page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
let seed = 7, failed = 0; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
for (const f of names) {
  if (!FILMS[f] && !/\.\w+$/.test(f)) throw new Error(`no film "${f}" in tests/local.json`);
  await open(b.page, FILMS[f] ?? f, p, 0);
  const span = Math.min(2500, await b.page.evaluate(() => player.duration) - 65); // from 60 s on, or all of a clip
  for (const playing of [false, true]) {
    if (playing) await b.page.evaluate(() => player.play());
    const ms = [], off = [];
    for (let k = 0; k < 14; k++) { const t = (span > 60 ? 60 : 0) + rnd() * Math.max(span, 5), r = await b.page.evaluate(t => T.seek(t), t); ms.push(r.ms); off.push(Math.abs(r.at - t)); }
    if (ms.length < 14 || ms.some(x => !(x > 0))) failed++;
    console.log(f, p, "exact", exact ?? "as shipped", playing ? "playing" : "paused", "median", Math.round(percentile(ms, .5)), "p90", Math.round(percentile(ms, .9)), "max", Math.round(Math.max(...ms)), "exact", off.filter(x => x < 0.1).length, "of 14, off max", Math.max(...off).toFixed(2));
  }
}
await b.close();
if (!names.length || failed || b.errors.length) { console.log("FAILED", b.errors.slice(0, 3)); process.exit(1); }
