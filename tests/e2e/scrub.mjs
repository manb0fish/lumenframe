// Drags the real seek bar back and forth with the mouse, like a person looking for a scene. While dragging, the picture
// must keep changing and the page must stay responsive; after letting go, picture and sound must resume promptly and in sync.
// node tests/e2e/scrub.mjs [file|film|all] [path|all] [rounds]
import fs from "node:fs";
import path from "node:path";
import { FILMS, launch, open, PATHS, percentile, record, since, sleep, smoothness, some, stats, usable } from "./harness.mjs";

const ROUNDS = +(process.argv[4] ?? 8);
const FILES = { "sync4k.mkv": 24000 / 1001, "sync1080.mp4": 30, ...Object.fromEntries([FILMS.hdr10, FILMS.dv].filter(Boolean).map(f => [f, 0])) };
const pick = process.argv[2] && process.argv[2] !== "all" ? [FILMS[process.argv[2]] ?? process.argv[2]] : Object.keys(FILES);
const paths = some(PATHS.filter(x => !process.argv[3] || process.argv[3] === "all" || x === process.argv[3]), "path");
if (!(ROUNDS >= 1)) throw new Error("no rounds");
let seed = 99;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const b = await launch({ width: 1280, height: 800 }), { page } = b, rows = [];
await page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
await record(page);
// Log every position the interface asks for
await page.evaluate(() => {
  let o = player;
  while (o && !Object.getOwnPropertyDescriptor(o, "currentTime")) o = Object.getPrototypeOf(o);
  const d = Object.getOwnPropertyDescriptor(o, "currentTime");
  Object.defineProperty(player, "currentTime", { configurable: true, get() { return d.get.call(player); }, set(v) { rec.events.push([Math.round(performance.now()), "SET", +v.toFixed(2)]); d.set.call(player, v); } });
});

/** The time slider's track in page coordinates (it lives in the skin's shadow DOM). */
async function slider() {
  await page.mouse.move(640, 700);
  await page.mouse.move(660, 720);
  return page.evaluate(() => {
    const find = r => { for (const e of r.querySelectorAll("*")) { if (e.localName === "media-time-slider") return e; if (e.shadowRoot) { const x = find(e.shadowRoot); if (x) return x; } } return null; };
    const s = find(document);
    if (!s) return null;
    const q = s.getBoundingClientRect();
    return { x: q.x, y: q.y + q.height / 2, w: q.width };
  });
}
/** Waits until the media clock really advances and, where possible, new frames appear. */
const resumed = (ms = 12000) => page.evaluate(async ms => {
  const t0 = performance.now();
  let seeked = 0, c0 = player.currentTime;
  while (performance.now() - t0 < ms) {
    await T.sleep(10);
    if (player.seeking) { seeked = 0; c0 = Infinity; } else if (!seeked) { seeked = performance.now() - t0; c0 = player.currentTime; }
    if (!player.seeking && player.currentTime > c0 + 0.1 && player.readyState >= 3 && !player.paused) return { ok: true, ms: performance.now() - t0, seeked };
    if (player.error) return { ok: false, error: player.error.message };
  }
  return { ok: false, ms, seeked, state: [player.seeking, player.paused, player.readyState, player.currentTime] };
}, ms);

for (const name of pick) for (const p of paths) {
  const row = { file: name.slice(0, 20), path: p, problems: [] }, resume = [], changes = [], stale = [], right = [], repeats = [];
  try {
    await open(page, name, p, 30);
    await page.evaluate(() => player.play());
    await sleep(1500);
    const s = await slider();
    if (!s) throw new Error("time slider not found");
    const l0 = await page.evaluate(() => rec.long.length);
    for (let r = 0; r < ROUNDS; r++) {
      // Dropped near the end and played to it: start again
      if (await page.evaluate(() => player.ended)) { await page.evaluate(() => player.play()); await sleep(800); }
      // Keep the controls awake, then drag: sweeps of different speed and direction, with hesitations
      await page.mouse.move(640, 400); await page.mouse.move(650, 420);
      let x = 0.1 + rnd() * 0.8;
      await page.mouse.move(s.x + x * s.w, s.y);
      await page.mouse.down();
      const watch = page.evaluate(async () => {
        globalThis.dragging = true;
        // how often the presented position changes while dragging
        const seen = [], shown = new Set();
        let last = null, again = 0;
        const t0 = performance.now();
        while (globalThis.dragging) {
          const q0 = performance.now();
          const v = player.path === "native" ? player.nativeVideo.currentTime : (await player.stats()).render?.lastPts;
          globalThis.answer = Math.max(globalThis.answer ?? 0, performance.now() - q0);
          if (v !== undefined && v !== last) { seen.push(performance.now() - t0); if (shown.has(v)) again++; shown.add(v); last = v; }
          await T.sleep(30);
        }
        return { seen, again, total: performance.now() - t0 };
      });
      const moves = 3 + Math.floor(rnd() * 5);
      for (let m = 0; m < moves; m++) {
        const to = Math.min(0.97, Math.max(0.02, x + (rnd() - 0.5) * 0.7)), steps = 4 + Math.floor(rnd() * 25);
        for (let k = 1; k <= steps; k++) { await page.mouse.move(s.x + (x + (to - x) * k / steps) * s.w, s.y + (rnd() - 0.5) * 8); await sleep(8 + rnd() * 25); }
        x = to;
        if (rnd() < 0.4) await sleep(150 + rnd() * 500);
      }
      // pictures while dragging only: counted on past the release, playback after it was taken for scrubbing
      await page.evaluate(() => { globalThis.dragging = false; });
      const w = await watch;
      await page.mouse.up();
      const rs = await resumed();
      const answer = await page.evaluate(() => { const a = globalThis.answer ?? 0; globalThis.answer = 0; return Math.round(a); });
      if (answer > 1000) row.problems.push(`round ${r}: the engine took ${answer} ms to answer`), console.log(JSON.stringify(await page.evaluate(async () => { const s = await player.stats(true); return { now: Math.round(performance.now()), slow: s.render?.slow?.slice(-20), events: rec.events.slice(-40) }; })));
      const gaps = [...w.seen, w.total].map((t, k) => t - (k ? w.seen[k - 1] : 0)); // to the release too: a picture that stopped changing had no gap
      changes.push(w.seen.length / (w.total / 1000)); repeats.push(w.seen.length ? w.again / w.seen.length : 0);
      stale.push(Math.max(...gaps, 0));
      if (!rs.ok) row.problems.push(`round ${r}: did not resume ${JSON.stringify(rs)}`);
      else resume.push(rs.ms);
      if (rs.ms > 2200) { console.log("slow", r, JSON.stringify(rs), JSON.stringify(await page.evaluate(() => [performance.now() | 0, ...rec.events.slice(-10)]))); console.log(JSON.stringify((await stats(page, true)).render?.slow?.slice(-14))); }
      // What the bar asked for last. (Computing it from the mouse position fails: the bar changes width with the time labels.)
      // Playback goes on while the pointer rests on the bar, so the time since that request counts.
      const [want, since] = await page.evaluate(() => { const e = rec.events.findLast(e => e[1] === "SET"); return [e[2], (performance.now() - e[0]) / 1000]; }), at = await page.evaluate(() => player.currentTime);
      const tolerance = p === "software" ? 12 : 4;
      if (at - want > tolerance + since || want - at > tolerance) { row.problems.push(`round ${r}: at ${at.toFixed(1)}, dropped at ${want.toFixed(1)}`); console.log(JSON.stringify(await page.evaluate(() => [Math.round(performance.now()), ...rec.events.filter(e => ["SET", "seeked", "seeking"].includes(e[1])).slice(-12)]))); }
      // Right frame for the clock, where frames carry numbers
      if (FILES[name]) {
        const c = await page.evaluate(async fps => {
          const t0 = performance.now(), seen = [];
          for (;;) {
            const a = player.currentTime, f = await T.frame(), z = player.currentTime, ok = f !== null && f > a * fps - 4 && f < z * fps + 2;
            if (ok || performance.now() - t0 > 6000) return { ok, ms: Math.round(performance.now() - t0), seen: seen.slice(0, 12), n: seen.length };
            seen.push([Math.round(performance.now() - t0), f === null ? null : Math.round(f - a * fps)]);
            await T.sleep(60);
          }
        }, FILES[name]);
        right.push(c.ms);
        if (!c.ok || c.ms > 1500) row.problems.push(`round ${r}: picture wrong for ${c.ms} ms ${JSON.stringify(c.seen)}`);
      }
      await sleep(600 + rnd() * 1500);
    }
    // Smooth and in sync again after all that
    // (dropped near the end, the film would end within these seconds: goes on from earlier, which row.moved says)
    if (await page.evaluate(() => player.ended || player.duration - player.currentTime < 8)) { row.moved = true; await page.evaluate(async () => { await T.seek(Math.max(0, player.duration / 2)); await player.play(); }); await sleep(1500); }
    const s0 = await stats(page, true), last = s0.render?.log?.at(-2) ?? 0;
    await sleep(5000);
    const st = await stats(page, true), log = since(st.render.log, last);
    row.after = smoothness(log, FILES[name] || 24000 / 1001);
    if (!usable(row.after, 5) && p !== "native" || !(st.clock - s0.clock > 4)) row.problems.push(`${row.after.frames} frames in the 5 s afterwards, clock ${(st.clock - s0.clock).toFixed(2)} s on`);
    row.underruns = st.audio?.underruns;
    row.resumeMedian = Math.round(percentile(resume, 0.5)); row.resumeMax = Math.round(Math.max(...resume));
    row.pictureRight = [Math.round(percentile(right, 0.5)), Math.round(Math.max(0, ...right))]; row.picturesPerSecond = +percentile(changes, 0.5).toFixed(1); row.repeatedPictures = +(repeats.reduce((x, y) => x + y, 0) / Math.max(1, repeats.length)).toFixed(2); row.longestStale = Math.round(Math.max(...stale));
    const long = (await page.evaluate(n => rec.long.slice(n), l0)).map(x => x[1]);
    row.longTasks = long.length; row.longestTask = Math.max(0, ...long);
    if (row.resumeMax > 4000) row.problems.push("slow resume");
    if (p !== "native" && row.after.skippedFrames > ((FILES[name] || 24) > 25 ? 5 : 2)) // 30 fps does not fit this 41 Hz display
      row.problems.push("not smooth afterwards");
    if (p !== "native" && Math.abs(row.after.avMean) > 25) row.problems.push("picture and clock apart");
    if (row.longestTask > 400) row.problems.push("page unresponsive");
  } catch (e) { row.problems.push(e.message.slice(0, 300)); }
  rows.push(row);
  console.log(JSON.stringify(row));
}
fs.writeFileSync(path.join(import.meta.dirname, "../results/scrub.json"), JSON.stringify(rows, null, 1));
if (rows.some(r => r.problems.length) || b.errors.length) process.exitCode = 1;
console.log("page errors:", b.errors.slice(0, 5), rows.every(r => !r.problems.length) ? `PASSED ${rows.length}` : `FAILED ${rows.filter(r => r.problems.length).length} of ${rows.length}`);
await b.close();
