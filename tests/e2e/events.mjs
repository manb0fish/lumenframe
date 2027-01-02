// Pages act inside the player's events: they seek, pause or open the next file there, and the player must end up where they
// asked and settle every promise. And seeks to the very end, which must show the last picture. The frame is read from the
// picture (barcode), not from the clock. node tests/e2e/events.mjs [path] [part: seek|end|play|source|support|mode]
import path from "node:path";
import { launch, PATHS, sleep } from "./harness.mjs";

const [only, part] = process.argv.slice(2);
if (only && only !== "all" && !PATHS.includes(only)) throw new Error("no such path: " + only);
const b = await launch({ width: 960, height: 600 }), { page } = b;
await page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
let failed = 0, n = 0;
const check = (ok, name, info) => { n++; if (!ok) failed++; console.log(ok ? "  ok  " : "  FAIL", name, ok && process.env.VERBOSE !== "1" ? "" : JSON.stringify(info)); };
await page.evaluate(() => {
  const E = globalThis.E = { u: f => ({ url: new URL("/media/" + f, location.href).href }), log: [] };
  E.settle = (p, ms = 12000) => Promise.race([p.then(() => "resolved", e => e.name + ": " + e.message), new Promise(r => setTimeout(() => r("never settled"), ms))]);
  for (const t of ["error", "notice", "seeked"]) player.addEventListener(t, e => E.log.push(e.detail?.message ? `${t}: ${e.detail.message}` : t));
  /** Empty player on a path. */
  E.reset = async p => { document.querySelector("#app").dataset.state = "playing"; player.pause(); player.src = ""; await player.setPath(p); E.log = []; };
  /** The frame on screen once it is the wanted one, else what is there after 2.5 s (Chrome's player reports "seeked" a little early). */
  E.frame = async (want, tol = 0) => { let f; for (const t0 = performance.now(); performance.now() - t0 < 2500; await T.sleep(80)) { f = await T.frame(); if (f !== null && Math.abs(f - want) <= tol) break; } return f; };
  E.state = () => ({ t: +player.currentTime.toFixed(3), paused: player.paused, ready: player.readyState, seeking: player.seeking, error: player.error?.message ?? null, src: player.currentSrc.split("/").pop(), path: player.path, engine: player.engine?.id ?? null });
});
const run = (f, a) => page.evaluate(f, a).catch(e => ({ threw: e.message.split("\n")[0].slice(0, 200) }));

for (const p of PATHS.filter(x => !only || only === "all" || x === only)) {
  const near = p === "native" ? 1 : 0; // its seeks are sometimes one frame early
  if (!part || part === "seek") {
    // a seek in an event of the opening goes there, not to open()'s start (30 fps, a key frame every 5 s)
    for (const type of ["loadstart", "infochange", "durationchange", "loadedmetadata", "resize", "loadeddata"]) for (const start of type === "loadedmetadata" ? [3.177, 0] : [3.177]) {
      const r = await run(async ([p, type, start, near]) => {
        await E.reset(p);
        player.addEventListener(type, () => { player.currentTime = 31.245; }, { once: true });
        const opened = await E.settle(player.open(E.u("sync1080.mp4"), start)), frame = await E.frame(937, near);
        return { opened, frame, ...E.state() };
      }, [p, type, start, near]);
      check(r.opened === "resolved" && Math.abs(r.frame - 937) <= near && Math.abs(r.t - 31.245) < 0.01 && !r.error, `${p}: a seek in ${type} (opened at ${start}) is where it ends`, r);
    }
    const r = await run(async p => {
      await E.reset(p); await player.open(E.u("sync1080.mp4"), 3.177);
      player.addEventListener("play", () => { player.currentTime = 31.245; }, { once: true });
      const played = await E.settle(player.play()); await T.sleep(500); player.pause();
      return { played, ...E.state() };
    }, p);
    check(r.played === "resolved" && r.t > 31.2 && r.t < 33.5, `${p}: a seek in play plays from there`, r);
  }
  if (!part || part === "end") {
    // seconds, frames: what the last picture is. longaudio: 10 s of video under 14 s of sound
    for (const [file, last, end] of [["short.mkv", 287, 12], ["sync1080.mp4", 17999, 600], ["sync4k.mkv", 4315, 180], ["longaudio.mkv", 239, 14]]) {
      const r = await run(async ([p, file, last, near]) => {
        const out = [];
        await E.reset(p); await player.open(E.u(file), 1.2);
        for (const to of ["duration", "beyond", "just before"]) {
          await T.seek(1.2); await T.sleep(100);
          const d = player.duration, e = await E.settle(T.seek(to === "duration" ? d : to === "beyond" ? d + 5 : d - 0.01));
          out.push([to, await E.frame(last, near), e, +(player.currentTime - d).toFixed(3)]);
        }
        const paused = E.state();
        await T.seek(player.duration); await player.play(); await T.sleep(600); player.pause(); // paused at the end, play() starts again, as after "ended"
        out.push(["again", player.currentTime]);
        // dragged to the end while playing: the last picture stays, and play() starts again
        await T.seek(1.2); await player.play(); await T.sleep(300);
        const ended = T.event("ended", 11000); player.currentTime = player.duration;
        const e = await E.settle(ended);
        out.push(["playing", await E.frame(last, near), e, player.ended]);
        await player.play(); await T.sleep(600); player.pause();
        out.push(["again", player.currentTime]);
        // and back: the data at the end harms nothing before it
        await T.seek(5); out.push(["back", await E.frame(Math.floor(5 * (last === 17999 ? 30 : last === 4315 ? 24000 / 1001 : 24) + 1e-3), near), player.currentTime]);
        if (file === "longaudio.mkv") { await T.seek(12); out.push(["past the video", await E.frame(last, near), player.currentTime]); }
        if (file === "longaudio.mkv") { await T.seek(9.2); await player.play(); const e = await E.settle(T.event("ended", 9000)); out.push(["played out", await E.frame(last, near), Math.abs(player.currentTime - 14) < 0.1 ? e : player.currentTime]); }
        return { out, ...paused };
      }, [p, file, last, near]);
      const ok = r.out?.every(([what, f, e]) => what === "again" ? f > 0.2 && f < 1.5 : what === "back" ? p === "software" && e !== 5 || Math.abs(f - (last === 17999 ? 150 : last === 4315 ? 119 : 120)) <= near : f !== null && Math.abs(f - last) <= near && (e === "resolved" || what === "past the video" && Math.abs(e - 12) < 0.01));
      check(ok && r.t > end - 0.1, `${p}: ${file}: a seek to the end shows the last picture (${last})`, r);
    }
  }
  if (!part || part === "play") for (const phase of ["loading", "ready"]) for (const act of ["pause", "empty", "next"]) {
    // what play()'s own event stops must settle play()'s promise
    const r = await run(async ([p, phase, act]) => {
      await E.reset(p);
      const opening = E.settle(player.open(E.u("sync1080.mp4"), 2.45));
      if (phase === "ready") await opening;
      let next, fired = 0;
      player.addEventListener("play", () => { fired++; if (act === "pause") player.pause(); else if (act === "empty") player.src = ""; else next = E.settle(player.open(E.u("short.mkv"), 3)); }, { once: true });
      const play = await E.settle(player.play(), 3000);
      return { play, fired, opened: await opening, next: await next, ...E.state() };
    }, [p, phase, act]);
    // a native player that is ready may have resolved play() before its event is there
    const settled = /^AbortError/.test(r.play) || p === "native" && phase === "ready" && r.play === "resolved";
    check(settled && r.fired === 1 && r.paused && !r.error && (act !== "next" || r.next === "resolved" && r.src === "short.mkv" && r.ready === 4), `${p}, ${phase}: ${act === "pause" ? "pause()" : act === "empty" ? "no source" : "another file"} in play`, r);
  }
  if (!part || part === "source") {
    // the file replaced or taken away in an event of its opening: the first open() ends without an error, the second plays
    for (const type of ["emptied", "loadstart", "infochange", "loadedmetadata", "loadeddata"]) for (const act of ["next", "empty"]) {
      const r = await run(async ([p, type, act]) => {
        await E.reset(p); await player.open(E.u("noaudio.mp4")).catch(() => {});
        E.log = [];
        let next;
        player.addEventListener(type, () => { if (act === "empty") player.src = ""; else next = E.settle(player.open(E.u("sync1080.mp4"), 13.245)); }, { once: true });
        let fired = 0; player.addEventListener(type, () => fired++, { once: true });
        const first = await E.settle(player.open(E.u("short.mkv"), 1));
        for (let k = 0; k < 30 && !fired; k++) await T.sleep(100); // native: open() may resolve just before loadeddata
        const second = await next, frame = act === "next" ? await E.frame(397, 1) : null;
        return { first, second, frame, log: E.log.filter(x => x !== "seeked"), ...E.state() };
      }, [p, type, act]);
      const quiet = /^(resolved|AbortError)/.test(r.first) && !r.error && !r.log?.some(x => x.startsWith("error"));
      check(quiet && (act === "next" ? r.second === "resolved" && Math.abs(r.frame - 397) <= 1 && r.src === "sync1080.mp4" : !r.src && r.ready === 0 && !r.engine), `${p}: ${act === "next" ? "another file" : "no source"} in ${type}`, r);
    }
    // the next file opened in "error" or in the notice before it, as a playlist does
    for (const type of ["notice", "error"]) {
      const r = await run(async ([p, type]) => {
        await E.reset(p);
        let next;
        const V = VideoDecoder, has = () => { globalThis.VideoDecoder = V; };
        player.addEventListener(type, () => { has(); next = E.settle(player.open(E.u("sync1080.mp4"), 13.245)); }, { once: true });
        if (type === "notice") delete globalThis.VideoDecoder; // a browser without WebCodecs: the canvas paths say so
        const first = await E.settle(player.open(E.u(type === "notice" ? "short.mkv" : "nothing-here.mkv"))), second = await next; has();
        return { first, second, frame: second ? await E.frame(397, 1) : null, ...E.state() };
      }, [p, type]);
      if (type === "notice" && r.second === undefined) continue; // no notice for this file here (native plays it)
      check(r.second === "resolved" && Math.abs(r.frame - 397) <= 1 && !r.error, `${p}: the next file opened in ${type}`, r);
    }
    // another path chosen, or the file taken away, in the events of a switch
    const other = p === "hardware" ? "software" : "hardware";
    for (const [type, act] of [["pathchange", "path"], ["pathchange", "empty"], ["waiting", "empty"], ["waiting", "next"]]) {
      const r = await run(async ([p, other, type, act]) => {
        await E.reset(p); await player.open(E.u("sync1080.mp4"), 13.245);
        E.log = [];
        let next;
        player.addEventListener(type, () => { next = act === "path" ? E.settle(player.setPath(p)) : act === "next" ? E.settle(player.open(E.u("short.mkv"), 3)) : void (player.src = ""); }, { once: true });
        const first = await E.settle(player.setPath(other)), second = await next;
        return { first, second, log: E.log.filter(x => x !== "seeked"), ...E.state() };
      }, [p, other, type, act]);
      const quiet = /^(resolved|AbortError)/.test(r.first) && !r.error && !r.log?.some(x => x.startsWith("error"));
      check(quiet && (act === "empty" ? !r.engine && !r.src : r.second === "resolved" && r.ready === 4 && r.engine === r.path && r.path === (act === "path" ? p : other)), `${p}: ${act === "path" ? "back to this path" : act === "next" ? "another file" : "no source"} in ${type} of a switch`, r);
    }
  }
  if (!part || part === "support") {
    // 10-bit H.264: no hardware decodes it; the hardware path must say so at once and name one that works
    const r = await run(async p => {
      await E.reset(p);
      const t0 = performance.now(), opened = await E.settle(player.open(E.u("high10.mkv"), 2)), ms = Math.round(performance.now() - t0);
      return { opened, ms, frame: opened === "resolved" ? await E.frame(48, 1) : null, support: player.support, log: E.log, backend: opened === "resolved" ? (await player.stats()).backend : null, ...E.state() };
    }, p);
    const hw = await page.evaluate(async () => (await VideoDecoder.isConfigSupported({ ...player.info.video.config, hardwareAcceleration: "prefer-hardware" })).supported);
    check(p === "hardware" && !hw ? /cannot play|does not/.test(r.opened) && r.ms < 1500 && !r.support.hardware.ok && r.support.software.ok && r.log.some(x => x.startsWith("notice")) : r.opened === "resolved" && Math.abs(r.frame - 48) <= 1 && r.support.hardware.ok === hw && (p !== "software" || r.backend === "wasm"), `${p}: 10-bit H.264 (hardware decoder: ${hw})`, r);
  }
  if (!part || part === "mode") {
    // 24 fps, a key frame every 8.008 s: 20.5 s is 4.5 s behind one and 3.5 s before the next, 17 s is near one
    const r = await run(async ([p, near]) => {
      await E.reset(p); const was = player.seekMode, out = {}; await player.open(E.u("sync4k.mkv"), 1.2);
      for (const mode of ["fast", "exact", "fast"]) { player.seekMode = mode; await T.seek(1.2); const got = []; for (const [t, frame] of [[20.5, 491], [17, 407]]) { await T.seek(t); const want = mode === "fast" && p === "software" && t === 20.5 ? 576 : frame; got.push([+player.currentTime.toFixed(2), await E.frame(want, near), want]); } (out[mode] ??= []).push(got); }
      return { was, ...out, ...E.state() };
    }, [p, near]);
    check(r.was === "fast" && [...r.fast ?? [0], ...r.exact ?? [0]].every(g => g && g.every(x => Math.abs(x[1] - x[2]) <= near)), `${p}: seeks are fast by default, exact when asked for, and fast again`, r);
  }
}
if (!part || part === "mode") {
  const r = await run(async () => {
    const button = document.querySelector("#seek-toggle"), made = attr => { const e = document.createElement(player.localName); if (attr) e.setAttribute("seek-mode", attr); return e.seekMode; }, seen = () => [player.seekMode, button.getAttribute("aria-checked"), made(), made("fast"), made("exact")].join();
    player.seekMode = "fast"; button.click(); const on = seen(); button.click(); const off = seen(); player.seekMode = "nonsense";
    return { on, off, bad: player.seekMode };
  });
  check(r.on === "exact,true,exact,fast,exact" && r.off === "fast,false,fast,fast,exact" && r.bad === "fast", "the menu's switch is remembered; the attribute seek-mode is for its element only", r);
  await page.goto(b.base + "/?seek=exact"); await page.waitForFunction(() => globalThis.player); await sleep(300);
  const q = await page.evaluate(() => ({ mode: player.seekMode, shown: document.querySelector("#seek-toggle").getAttribute("aria-checked"), saved: localStorage.getItem("lumenframe.seekMode") }));
  check(q.mode === "exact" && q.shown === "true" && q.saved === "fast", "?seek=exact is for this visit only", q);
}
if (b.errors.length) { failed++; console.log("  FAIL page errors", b.errors.slice(0, 6)); }
console.log(failed || !n ? `FAILED ${failed} of ${n}` : `PASSED ${n}`);
await b.close();
process.exit(failed || !n ? 1 : 0);
