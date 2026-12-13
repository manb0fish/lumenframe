// Chrome's GPU process crashes during canvas playback (CDP Browser.crashGpuProcess; chrome://gpucrash is refused under
// automation). The player rebuilds the engine where it was and goes on, playing or paused as before; a second crash
// within a minute shows the error and suggests the native path (Chrome then refuses WebGPU to the page until reload), and
// switching from there takes no 5 s wait for a still picture (round 34). Also with the low GPU memory renderer.
import { FILMS, launch, open, sleep } from "./harness.mjs";
const FILM = FILMS.hdr10 ?? "sync4k.mkv", AT = FILMS.hdr10 ? 60 : 5;
const results = [];
let failed = false;

async function crash(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Browser.crashGpuProcess");
  await cdp.detach().catch(() => {});
}
/** Waits until the player has rebuilt once and is back (playing: the clock moving; paused: a picture). */
async function back(page, playing, ms = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const s = await page.evaluate(() => ({ rec: player.recoveries, err: player.error?.message ?? null, t: player.currentTime, paused: player.paused, ready: player.readyState }));
    if (s.rec >= 1 && !s.err && (playing ? !s.paused && s.ready >= 3 : s.ready >= 2)) {
      if (!playing) return { ...s, ms: Date.now() - t0 };
      await sleep(1000);
      const t = await page.evaluate(() => player.currentTime);
      if (t - s.t > 0.5) return { ...s, moved: +(t - s.t).toFixed(2), ms: Date.now() - t0 };
    }
    await sleep(200);
  }
  return null;
}

for (const [path, playing, lean] of [["hardware", true, false], ["software", true, false], ["hardware", false, false], ["hardware", true, true], ["software", true, true]]) {
  const b = await launch(), { page } = b;
  await open(page, FILM, path, AT);
  if (lean !== await page.evaluate(() => player.lean)) await page.evaluate(l => player.setLean(l), lean); // the low GPU memory renderer
  if (playing) { await page.evaluate(() => player.play()); await sleep(2500); }
  await page.evaluate(() => { window.__errors = 0; player.addEventListener("error", () => __errors++); });
  const before = await page.evaluate(() => player.currentTime);
  await crash(page);
  const r = await back(page, playing);
  const after = r ? await page.evaluate(async () => { const s = (await player.stats()).render; return { t: player.currentTime, path: player.path, lean: player.lean, errors: __errors, shown: s?.shown ?? 0, dropped: s?.dropped ?? 0 }; }) : null;
  // where it went on: within 1.5 s of the crash (playing: it had run a little further before the failure)
  const ok1 = !!r && after.path === path && after.lean === lean && after.errors === 0 && after.t >= before - 0.1 && after.t - before < (playing ? r.ms / 1000 + 3 : 0.5) && (playing ? after.shown > 10 : true);
  const row = { path, playing, lean, before: +before.toFixed(2), resumed: r, after, ok: ok1 };
  if (playing && path === "hardware" && !lean) {
    // a second crash within the minute: the error, then a path switch without the 5 s still
    await crash(page);
    await sleep(3000);
    const e = await page.evaluate(() => ({ err: player.error?.message ?? null, rec: player.recoveries, notice: [...document.querySelectorAll(".notice")].map(n => [n.querySelector("p")?.textContent, ...[...n.querySelectorAll("button")].map(q => q.textContent)]) }));
    const ms = await page.evaluate(async () => { const t = performance.now(); try { await player.setPath("native"); } catch (e) { return String(e.message); } return Math.round(performance.now() - t); });
    await sleep(2500);
    const m = await page.evaluate(async () => { const a = player.currentTime; await new Promise(r => setTimeout(r, 1500)); return { path: player.path, moved: +(player.currentTime - a).toFixed(2), err: player.error?.message ?? null }; });
    const ok2 = !!e.err && e.rec === 1 && e.notice.flat().some(t => /Native/i.test(t ?? "")) && ms < 4000 && m.path === "native" && m.moved > 1 && !m.err;
    Object.assign(row, { second: { ...e, switchMs: ms, then: m }, ok: ok1 && ok2 });
  }
  results.push(row);
  failed ||= !row.ok;
  console.log(JSON.stringify(row), row.ok ? "ok" : "FAILED");
  await b.close();
}
if (failed) process.exitCode = 1;
console.log(failed ? "FAILED" : "PASSED");
