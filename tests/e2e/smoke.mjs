// Every path opens every film, shows a picture, plays, seeks. node tests/e2e/smoke.mjs [film] [path]
import { FILMS, launch, open, PATHS, record, sleep, smoothness, state, stats } from "./harness.mjs";
const films = process.argv[2] ? [process.argv[2]] : Object.keys(FILMS), paths = process.argv[3] ? [process.argv[3]] : PATHS;
const b = await launch();
await record(b.page);
for (const f of films) for (const p of paths) {
  try {
    const ms = await open(b.page, FILMS[f] ?? f, p, 600);
    await b.page.evaluate(() => player.play());
    await sleep(8000);
    const s = await stats(b.page, true), st = await state(b.page), log = s.render?.log ?? [];
    delete s.render?.log;
    console.log(f, p, "load", Math.round(ms), "ms  t", st.t.toFixed(2), st.error ?? "", JSON.stringify(smoothness(log)));
    if (process.argv[2]) console.log(JSON.stringify(s));
    const t0 = Date.now();
    await b.page.evaluate(() => new Promise((r, j) => { player.addEventListener("seeked", r, { once: true }); player.addEventListener("error", () => j(player.error), { once: true }); player.currentTime = 1800; setTimeout(() => j(new Error("seek timeout")), 20000); }));
    console.log("   seek to 1800:", Date.now() - t0, "ms, at", (await state(b.page)).t.toFixed(3));
    if (process.argv[2]) await b.page.screenshot({ path: `${process.env.SHOT ?? process.cwd()}/shot-${f}-${p}.png` });
  } catch (e) { console.log(f, p, "FAILED", e.message.slice(0, 300)); console.log(JSON.stringify(await b.page.evaluate(() => rec.events.slice(-12)))); }
}
console.log("errors:", b.errors);
await b.close();
