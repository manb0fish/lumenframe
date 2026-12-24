// Extended random use through the real interface: keyboard, mouse, seek bar, speed, volume, renderer switches, files,
// hidden tab, resizing. After every action the player must be in the state the action asks for, and really play.
// node tests/e2e/monkey.mjs minutes [seed] [path]   (path: never switch away from it)
import fs from "node:fs";
import path from "node:path";
import { FILMS, launch, open, PATHS, record, sleep, stats } from "./harness.mjs";

const minutes = +(process.argv[2] ?? 10), only = process.argv[4];
let seed = +(process.argv[3] ?? 1);
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, pickOf = a => a[Math.floor(rnd() * a.length)];
const FILES = [FILMS.hdr10, FILMS.hdr10, FILMS.dv, FILMS.sdr, "sync4k.mkv", "sync1080.mp4", "av1.mkv", "hevc60.mkv", "vp9.webm", "shortaudio.mkv", "noaudio.mp4"].filter(Boolean);
const b = await launch(), { page } = b, problems = [], counts = {}, slowest = {};
await page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
await record(page);
await page.evaluate(() => { const f = player.play; player.play = function () { rec.events.push([Math.round(performance.now()), "CALL play", +player.currentTime.toFixed(2), new Error().stack.split(String.fromCharCode(10)).slice(2, 5).map(x => x.replace(/.*assets./, "").slice(0, 40)).join(" < ")]); return f.call(this); }; });
for (const t of ["keydown", "click", "pointerdown"]) await page.evaluate(t => addEventListener(t, e => rec.events.push([Math.round(performance.now()), t, e.key ?? e.composedPath()[0]?.localName]), true), t);
let file = FILMS.hdr10 ?? "sync4k.mkv", p = only ?? "native", playing = true, actions = 0;
const t0 = Date.now(), note = m => { problems.push({ at: Math.round((Date.now() - t0) / 1000), action: actions, file: file.slice(0, 18), path: p, ...m }); console.log("PROBLEM", JSON.stringify(problems.at(-1))); };

/** Waits for the state the last action asked for. */
async function settle(what, limit = 15000) {
  const r = await page.evaluate(async ([want, limit]) => {
    const t0 = performance.now();
    let why = "";
    while (performance.now() - t0 < limit) {
      if (player.error) return { error: player.error.message };
      if (player.seeking) why = "seeking";
      else if (player.ended) return { ended: true, ms: performance.now() - t0 };
      else if (player.paused === want) why = `paused ${player.paused}`;
      else if (player.readyState < 2) why = "readyState " + player.readyState;
      else if (want) {
        const c = player.currentTime, t = performance.now();
        await T.sleep(400);
        const v = (player.currentTime - c) / ((performance.now() - t) / 1000) / player.playbackRate;
        if (v > 0.7 && v < 1.3) return { ok: true, ms: performance.now() - t0 - 400 };
        why = "rate " + v.toFixed(2);
        continue;
      } else {
        const c = player.currentTime;
        await T.sleep(150);
        if (Math.abs(player.currentTime - c) < 0.001) return { ok: true, ms: performance.now() - t0 - 150 };
        why = "moves while paused";
        continue;
      }
      await T.sleep(20);
    }
    return { timeout: true, why, t: player.currentTime, d: player.duration };
  }, [playing, limit]);
  const events = r.error || r.timeout ? await page.evaluate(() => [Math.round(performance.now()), ...rec.events.slice(-30)]) : null;
  if (r.error) note({ what, error: r.error, events });
  else if (r.timeout) note({ what, stuck: r.why, want: playing, t: r.t, d: r.d, events });
  else slowest[what] = Math.max(slowest[what] ?? 0, Math.round(r.ms));
  return r;
}
/** A closer look: the picture follows the clock and the sound does not run dry. */
let underruns = 0, slowSeen = 0;
const transient = [];
async function inspect(what) {
  const t = Date.now(), s = await stats(page, true), late = Date.now() - t, rate = await page.evaluate(() => player.playbackRate);
  if (p !== "native" && s.decode !== undefined) { // the workers must answer at once, whatever else they do
    const slow = (s.render?.slow ?? []).filter(x => x[0] > slowSeen && x[2] > 150);
    if (s.render) slowSeen = Math.max(slowSeen, ...s.render.slow.map(x => x[0]));
    if (late > 700 || !s.render || !s.decode) note({ what, statsMs: late, render: !!s.render, decode: !!s.decode, slow: slow.slice(-12) });
    const stall = slow.filter(x => x[1] === "tick gap" && x[2] > 1000);
    if (stall.length && !["hide", "file", "path"].includes(what)) note({ what, stall });
  }
  if (!s.render) return;
  if (p !== "native" && playing) {
    const now = s.render.clock;
    // Faster than real time, 4K software decoding may lag behind (it then leaves out frames)
    if (s.running && Math.abs(now - s.render.lastPts) > (p === "software" && rate > 1 ? 1.5 : 0.35) && now < (await page.evaluate(() => player.duration)) - 0.5) {
      // Right after fast seeking the GPU may need a moment. Such moments are listed; one that lasts is a problem.
      await sleep(1000);
      const r = (await stats(page)).render, again = +(r.clock - r.lastPts).toFixed(2), lag = +(now - s.render.lastPts).toFixed(2);
      if (Math.abs(again) <= 0.35) { transient.push({ action: actions, file: file.slice(0, 18), path: p, what, rate, lag, secondLater: again }); console.log("TRANSIENT", JSON.stringify(transient.at(-1))); }
      else note({ what, picture: s.render.lastPts, clock: now, rate, queue: s.render.queue, view: page.viewportSize(), slow: s.render.slow.filter(x => x[0] > s.render.at - 3000).map(x => [Math.round(x[0] - s.render.at), x[1], x[2]]), log: s.render.log.slice(-60).map((v, k) => +(v - (k % 3 === 1 ? s.render.at : 0)).toFixed(2)), dropped: s.render.dropped, events: await page.evaluate(() => [Math.round(performance.now()), ...rec.events.slice(-12)]), behind: s.decode?.behind, again: await page.evaluate(async () => { const o = []; for (let k = 0; k < 4; k++) { const t = performance.now(), q = await player.stats(); o.push([+q.render.lastPts.toFixed(2), +q.render.clock.toFixed(2), Math.round(performance.now() - t)]); await T.sleep(250); } return o; }) });
    }
    if (s.audio.underruns > underruns) note({ what, underruns: s.audio.underruns - underruns });
    for (const e of s.render.errors) note({ what, gpu: e.slice(0, 150) });
  }
  underruns = s.audio?.underruns ?? 0;
}
/** The seek bar, if it can be hit (the controls may be hidden or rearranged in small windows; a click beside it would toggle playback). */
async function slider() {
  for (let k = 0; k < 4; k++) {
    const { width, height } = page.viewportSize();
    await page.mouse.move(width / 2 + rnd() * 20, height / 2); await page.mouse.move(width / 2 + 30, height / 2 + 10);
    await sleep(250);
    const q = await page.evaluate(() => {
      const find = r => { for (const e of r.querySelectorAll("*")) { if (e.localName === "media-time-slider") return e; if (e.shadowRoot) { const x = find(e.shadowRoot); if (x) return x; } } return null; };
      const s = find(document), q = s?.getBoundingClientRect();
      if (!q?.width) return null;
      const deep = (x, y) => { let e = document.elementFromPoint(x, y); while (e?.shadowRoot) { const i = e.shadowRoot.elementFromPoint(x, y); if (!i || i === e) break; e = i; } return e; };
      const hit = x => { const e = deep(x, q.y + q.height / 2); return !!e && (s === e || s.contains(e)); };
      return hit(q.x + q.width * 0.1) && hit(q.x + q.width * 0.9) ? { x: q.x, y: q.y + q.height / 2, w: q.width } : null;
    });
    if (q) return q;
  }
  return null;
}
const focus = () => page.evaluate(() => { document.activeElement?.blur?.(); const c = document.querySelector("video-skin"); (c.shadowRoot?.querySelector("[tabindex]") ?? c).focus?.(); });
const setPlaying = async v => { await page.evaluate(v => v ? player.play().catch(() => {}) : player.pause(), v); playing = v; };
async function load(f, newPath, start) {
  file = f; p = newPath; underruns = 0;
  await open(page, f, p, start).catch(e => note({ what: "open", error: e.message.slice(0, 200) }));
  await setPlaying(true);
}
const ACTIONS = {
  watch: [10, async () => { await sleep(2000 + rnd() * 9000); }],
  space: [8, async () => { await focus(); await page.keyboard.press("k"); playing = !playing; }],
  arrows: [10, async () => { await focus(); const key = rnd() < 0.5 ? "ArrowRight" : "ArrowLeft"; for (let k = 0; k < 1 + rnd() * 6; k++) { await page.keyboard.press(key); await sleep(40 + rnd() * 250); } }],
  click: [8, async () => { const s = await slider(); if (!s) { counts.noSlider = (counts.noSlider ?? 0) + 1; return; } await page.mouse.click(s.x + (0.02 + rnd() * 0.9) * s.w, s.y); }],
  drag: [10, async () => {
    const s = await slider(); let x = 0.05 + rnd() * 0.85;
    if (!s) { counts.noSlider = (counts.noSlider ?? 0) + 1; return; }
    await page.mouse.move(s.x + x * s.w, s.y); await page.mouse.down();
    for (let m = 0; m < 2 + rnd() * 5; m++) { const to = 0.05 + rnd() * 0.85, n = 4 + rnd() * 15; for (let k = 1; k <= n; k++) { await page.mouse.move(s.x + (x + (to - x) * k / n) * s.w, s.y); await sleep(10 + rnd() * 25); } x = to; }
    await page.mouse.up();
  }],
  burst: [4, async () => { await page.evaluate(async n => { for (let k = 0; k < n; k++) { player.currentTime = Math.random() * (player.duration - 5); await T.sleep(Math.random() * 120); } }, 10 + Math.floor(rnd() * 20)); }],
  toggles: [3, async () => { for (let k = 0; k < 6; k++) { await setPlaying(!playing); await sleep(rnd() * 120); } }],
  rate: [4, async () => { await page.evaluate(r => { player.playbackRate = r; }, pickOf([0.5, 0.75, 1, 1, 1.25, 1.5, 2])); await sleep(1500 + rnd() * 2500); }],
  volume: [3, async () => { await page.evaluate(v => { player.volume = v; player.muted = v < 0.15; }, rnd()); }],
  resize: [4, async () => { await page.setViewportSize({ width: 500 + Math.floor(rnd() * 1000), height: 350 + Math.floor(rnd() * 600) }); await sleep(300); }],
  hide: [4, async () => { const q = await b.ctx.newPage(); await q.bringToFront(); await sleep(1000 + rnd() * 6000); await page.bringToFront(); await q.close(); await sleep(1500); }],
  path: [5, async () => { if (only) return; const n = pickOf(PATHS.filter(x => x !== p)); p = n; underruns = 0; await page.evaluate(n => player.setPath(n), n).catch(e => note({ what: "switch", error: e.message.slice(0, 200) })); }],
  file: [3, async () => { await load(pickOf(FILES), only ?? pickOf(PATHS), rnd() < 0.3 ? 0 : rnd() * 10); }],
  end: [2, async () => {
    const r = await page.evaluate(async () => { player.playbackRate = 1; const e = T.event("ended", 25000); player.currentTime = player.duration - 1.2; await player.play().catch(() => {}); try { await e; return { ended: player.ended, t: player.currentTime, d: player.duration }; } catch (x) { return { error: x.message, t: player.currentTime, d: player.duration }; } });
    if (r.error) note({ what: "end", ...r });
    await sleep(500);
    await setPlaying(true); // replay from the start
  }],
};
const bag = Object.entries(ACTIONS).flatMap(([k, [w]]) => Array(w).fill(k));
await page.setViewportSize({ width: 1280, height: 800 });
await load(file, p, 200);
await settle("start");
while (Date.now() - t0 < minutes * 60_000) {
  const a = pickOf(bag);
  actions++;
  counts[a] = (counts[a] ?? 0) + 1;
  try { await ACTIONS[a][1](); } catch (e) { note({ what: a, exception: e.message.slice(0, 200) }); }
  const r = await settle(a);
  if (r.ended) { await setPlaying(true); await settle("replay"); }
  if (r.error || r.timeout) { await load(FILMS.hdr10 ?? "sync4k.mkv", only ?? "native", 100); await settle("recover"); }
  await inspect(a);
  if (actions % 25 === 0) console.log(`${Math.round((Date.now() - t0) / 60000)} min, ${actions} actions, ${problems.length} problems, errors ${b.errors.length}`);
  if (problems.length > 60) break;
}
const long = (await page.evaluate(() => rec.long)).map(x => x[1]);
const sum = { minutes, seed0: process.argv[3] ?? 1, only, actions, counts, problems: problems.length, transient: transient.length, slowest, longTasks: long.length, longestTask: Math.max(0, ...long), errors: b.errors.slice(0, 8) };
if (problems.length || b.errors.length || !actions) process.exitCode = 1;
console.log("SUMMARY", JSON.stringify(sum));
fs.writeFileSync(path.join(import.meta.dirname, `../results/monkey-${only ?? "all"}-${process.argv[3] ?? 1}.json`), JSON.stringify({ sum, problems, transient }, null, 1));
await b.close();
