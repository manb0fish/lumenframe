// Speed against accuracy of seeks on the software path, for several plans over the same targets.
// node tests/e2e/seekplans.mjs [plans=all] [targets=12] ; FILM=hdr10,dv or a clip's name. One line of JSON per plan, kind and clip.
// Kinds: jump (a random place, as a click on the progress bar) and step (10 s on or back, the arrow keys), each paused and playing.
//   first    ms until a picture from the new place is on screen (any: the key frame on the way counts); where that ends the seek, settled
//   settled  ms until the seek is over ("seeked")
//   resumed  playing: ms until picture and sound go on ("playing")
//   off      seconds between the target and where it ended; for steps also moved: how far a step of 10 s went
import { FILMS, launch, open, percentile, some } from "./harness.mjs";
export const PLANS = {
  own: {},                                                                         // the player's: r600 for jumps, r1200 for steps
  key: { ms: 0, min: 0, reach: false },                                            // always the nearest key frame
  old: { ms: 0, min: 3, reach: false },                                            // up to b69fb45: the target within 3 s of its key frame, else a key frame
  b600: { ms: 600, min: 0, reach: false }, b1200: { ms: 1200, min: 3, reach: false }, // the target where that should take so many ms, else a key frame
  r300: { ms: 300, min: 0 }, r600: { ms: 600, min: 0 }, r1200: { ms: 1200, min: 0 }, // else as far towards it as gets done in that time
  exact: { ms: 0, min: 1e9 },
};
const [plans = "all", targets = "12"] = process.argv.slice(2), names = process.env.FILM?.split(",") ?? Object.keys(FILMS);
const chosen = some(plans === "all" ? Object.keys(PLANS) : plans.split(",").filter(p => PLANS[p]), "plan"), n = +targets;
if (!(n >= 4) || !names.length) throw new Error("usage: seekplans.mjs [plans] [targets >= 4]");
const b = await launch(), rows = [];
for (const f of names) {
  if (!FILMS[f] && !/\.\w+$/.test(f)) throw new Error(`no film "${f}" in tests/local.json`);
  await open(b.page, FILMS[f] ?? f, "software", 0);
  // twice, the second time in the other order: the measured pace favours no plan. Before that every target once, unmeasured: the
  // plan that found the file not yet in memory was 50 to 90 ms slower
  const measured = [chosen, [...chosen].reverse()].flatMap((order, round) => order.flatMap(plan => ["jump", "step"].flatMap(kind => [false, true].map(playing => ({ plan, kind, playing, round })))));
  const warm = [0, 1].flatMap(round => ["jump", "step"].map(kind => ({ plan: "exact", kind, playing: false, round, warm: true })));
  for (const { plan, kind, playing, round, warm: unmeasured } of [...warm, ...measured]) {
    const got = await b.page.evaluate(async ([f, plan, set, kind, playing, n, round]) => {
      const T = globalThis.__lumenframeTest ??= {}, sleep = ms => new Promise(r => setTimeout(r, ms)), out = [], e = player.engine;
      const seek = t => new Promise((res, rej) => {
        const t0 = performance.now(), ep = e.vEpoch, r = { first: null }, done = () => { if (r.settled !== undefined && (player.paused || r.resumed !== undefined)) { clearTimeout(late); e.ren.removeEventListener("message", pic); player.removeEventListener("playing", go); res(r); } };
        const pic = m => { if (r.first === null && (m.data.type === "preview" || m.data.type === "first") && m.data.epoch === e.vEpoch && m.data.epoch > ep) r.first = performance.now() - t0; };
        const go = () => { r.resumed = performance.now() - t0; done(); }, late = setTimeout(() => rej(new Error("a seek did not end")), 20000);
        e.ren.addEventListener("message", pic); player.addEventListener("playing", go);
        player.addEventListener("seeked", () => { r.settled = performance.now() - t0; r.at = e.bufferedStart; done(); }, { once: true });
        player.currentTime = t;
      });
      let s = 7 + 1000 * round + (kind === "step" ? 5 : 0); const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647; for (let k = 0; k < 5; k++) rnd();
      const span = Math.min(2500, player.duration - 30);
      if (playing) await player.play(); else player.pause();
      for (let k = 0; k < n; k++) {
        const from = 12 + rnd() * span; let to = from, start = 0;
        if (kind === "step") { T.seekPlan = { ms: 0, min: 1e9 }; await seek(from); await sleep(150); start = player.currentTime; to = start + (k % 2 ? -10 : 10); }
        T.seekPlan = set; const r = await seek(to);
        out.push({ f, plan, kind, playing, first: r.first, settled: r.settled, resumed: r.resumed ?? null, off: r.at - to, moved: kind === "step" ? Math.abs(r.at - start) : null });
        await sleep(200);
      }
      player.pause(); return out;
    }, [f, plan, PLANS[plan], kind, playing, Math.ceil(n / 2), round]);
    if (!unmeasured) rows.push(...got);
  }
}
await b.close();
let failed = 0;
const med = (a, q) => a.length ? Math.round(percentile(a, q)) : null;
for (const f of names) for (const kind of ["jump", "step"]) for (const playing of [false, true]) for (const plan of chosen) {
  const r = rows.filter(x => x.f === f && x.kind === kind && x.playing === playing && x.plan === plan), off = r.map(x => Math.abs(x.off));
  if (r.length < n || r.some(x => !(x.settled > 0)) || plan === "exact" && off.some(x => x > 0.1)) failed++;
  console.log(JSON.stringify({ clip: FILMS[f] ? f : "clip", kind, playing, plan, first: med(r.map(x => x.first ?? x.settled), .5), settled: med(r.map(x => x.settled), .5), p90: med(r.map(x => x.settled), .9), max: med(r.map(x => x.settled), 1),
    ...(playing ? { resumed: med(r.map(x => x.resumed), .5) } : {}), exact: `${off.filter(x => x < 0.1).length}/${r.length}`, offMean: +(off.reduce((a, x) => a + x, 0) / off.length).toFixed(2), offMax: +Math.max(...off).toFixed(2), ...(kind === "step" ? { moved: [Math.min(...r.map(x => x.moved)), Math.max(...r.map(x => x.moved))].map(x => +x.toFixed(1)) } : {}) }));
}
if (failed || b.errors.length) { console.log("FAILED", failed, b.errors.slice(0, 3)); process.exit(1); }
