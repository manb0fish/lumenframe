// Edge cases: end, replay, loop, speed, switching, bad files, bad networks, hidden tabs, autoplay rules. One line per check.
// node tests/e2e/edge.mjs [name filter]
import fs from "node:fs";
import path from "node:path";
import { FILMS, launch, open, PATHS, sleep, stats } from "./harness.mjs";

const filter = process.argv[2], results = [];
const MEDIA = path.join(import.meta.dirname, "../media");
fs.writeFileSync(path.join(MEDIA, "broken.mkv"), Buffer.from("this is not a video file".repeat(1000)));
const half = fs.readFileSync(path.join(MEDIA, "short.mkv"));
fs.writeFileSync(path.join(MEDIA, "truncated.mkv"), half.subarray(0, Math.floor(half.length * 0.6)));
const damaged = Buffer.from(half);
for (let k = 200_000; k < damaged.length; k += 9973) damaged[k] ^= 0x5a;
fs.writeFileSync(path.join(MEDIA, "damaged.mkv"), damaged);

let b, page;
async function fresh(o) {
  await b?.close();
  b = await launch(o);
  page = b.page;
  await page.addScriptTag({ path: path.join(import.meta.dirname, "inpage.js") });
}
async function test(name, f) {
  if (filter && !new RegExp(filter).test(name)) return;
  const t = Date.now();
  let r;
  try {
    r = await Promise.race([f(), sleep(120_000).then(async () => {
      const diag = await Promise.race([page.evaluate(() => ({ path: player.path, ready: player.readyState, err: player.error?.message, engine: player.engine?.id, codec: player.info?.video?.codec, seeking: player.seeking, paused: player.paused })), sleep(5000).then(() => "page does not answer")]);
      return { hung: true, diag, workers: page.workers().map(w => w.url().split("/").pop()), errors: b.errors.slice(-4) };
    })]);
    if (r?.hung) await fresh();
  } catch (e) { r = "exception: " + e.message.split("\n")[0].slice(0, 220); }
  const ok = r === undefined || r === true || (typeof r === "object" && r.ok);
  results.push({ name, ok, detail: ok && r === undefined ? undefined : r, ms: Date.now() - t });
  console.log(ok ? "ok  " : "FAIL", name, r === undefined || r === true ? "" : JSON.stringify(r));
  await b.faults({ rate: 0, latency: 0, fail: 0, cut: 0, stallUntil: 0 });
  await leaks(name);
}
/** Only the engine in use may have workers; the old ones get 2.5 s to go away. */
const seenLeaks = new Set();
async function leaks(after) {
  const extra = () => { const l = page.workers().filter(w => /\.worker/.test(w.url()) && !seenLeaks.has(w)); return l.filter((w, k) => l.slice(k + 1).some(x => x.url() === w.url())); };
  for (let k = 0; k < 10 && extra().length; k++) await sleep(250);
  for (const w of extra()) {
    seenLeaks.add(w);
    const alive = await Promise.race([w.evaluate(() => "runs scripts").catch(e => "gone: " + e.message.slice(0, 60)), sleep(3000).then(() => "does not answer")]);
    // Is it alive in the browser, and does it use the processor while the player is paused?
    const cdp = await page.context().browser()?.newBrowserCDPSession().catch(() => null) ?? await page.context().newCDPSession(page);
    const targets = await cdp.send("Target.getTargets", { filter: [{}] }).then(r => r.targetInfos.filter(t => /worker/.test(t.type)).map(t => t.type + ":" + t.url.split("/").pop()), e => e.message.slice(0, 80));
    await ev(() => player.pause());
    await sleep(1500);
    const cpu = async () => cdp.send("SystemInfo.getProcessInfo").then(r => r.processInfo.filter(p => p.type === "renderer").map(p => p.cpuTime), () => []);
    const c0 = await cpu(); await sleep(2000); const c1 = await cpu();
    console.log("    targets", targets, "renderer cpu s in 2 s:", c1.map((v, k) => +(v - c0[k]).toFixed(2)));
    console.log("LEAK", w.url().split("/").pop(), alive, "after", after);
    results.push({ name: "leaked worker after " + after, ok: false, detail: alive });
  }
}
const ev = f => page.evaluate(f);
const advance = async (ms = 1500) => { const a = await ev(() => player.currentTime); await sleep(ms); return (await ev(() => player.currentTime)) - a; };
const each = async (name, f, paths = PATHS) => { for (const p of paths) await test(`${name} [${p}]`, () => f(p)); };

await fresh();
await each("plays to the end, reports ended once, replays", async p => {
  await open(page, "short.mkv", p, 9);
  const r = await ev(async () => {
    let n = 0; player.addEventListener("ended", () => n++);
    const e = T.event("ended", 15000); await player.play(); await e; await T.sleep(400);
    const at = player.currentTime, paused = player.paused, ended = player.ended;
    await player.play(); await T.sleep(1500);
    return { n, at, paused, ended, d: player.duration, again: player.currentTime, ended2: player.ended };
  });
  return r.n === 1 && r.ended && r.paused && Math.abs(r.at - r.d) < 0.2 && r.again > 0.6 && r.again < 2.5 && !r.ended2 ? true : r;
});
await each("loops without stopping", async p => {
  await open(page, "short.mkv", p, 10);
  const r = await ev(async () => { player.loop = true; await player.play(); await T.sleep(5000); const t = player.currentTime; player.loop = false; return { t, paused: player.paused, ended: player.ended }; });
  return r.t > 0.5 && r.t < 4.5 && !r.paused ? true : r;
});
await each("seeking past the end and before the start is clamped", async p => {
  await open(page, "short.mkv", p, 3);
  const r = await ev(async () => { player.currentTime = -5; await T.sleep(700); const a = player.currentTime; player.currentTime = 9999; await T.sleep(1200); return { a, b: player.currentTime, d: player.duration, err: player.error?.message }; });
  return r.a === 0 && Math.abs(r.b - r.d) < 0.3 && !r.err ? true : r;
});
await each("speeds 0.5 to 2 keep their pace", async p => {
  await open(page, "sync1080.mp4", p, 50);
  await ev(() => player.play());
  const out = [];
  for (const rate of [0.5, 1.25, 2, 1]) { await page.evaluate(r => { player.playbackRate = r; }, rate); await sleep(1200); const v = (await advance(3000)) / 3; out.push([rate, +v.toFixed(3)]); }
  return out.every(([r, v]) => Math.abs(v / r - 1) < 0.06) ? true : out;
});
await each("pause is immediate and exact, resume continues", async p => {
  await open(page, "sync1080.mp4", p, 50);
  const r = await ev(async () => {
    await player.play(); await T.sleep(1500); player.pause(); await T.sleep(120); const a = player.currentTime; await T.sleep(800); const c = player.currentTime;
    await player.play(); await T.sleep(60); const d = player.currentTime; await T.sleep(1000); return { moved: c - a, jump: d - c, after: player.currentTime - d };
  });
  return Math.abs(r.moved) < 0.002 && r.jump > -0.02 && r.jump < 0.2 && Math.abs(r.after - 1) < 0.15 ? true : r;
});
await each("twenty fast seeks end at the last one", async p => {
  await open(page, "sync4k.mkv", p, 5);
  const r = await ev(async () => { await player.play(); for (let k = 0; k < 20; k++) { player.currentTime = 5 + (k * 37) % 160; await T.sleep(30); } player.currentTime = 120; const t0 = performance.now(); while (player.seeking && performance.now() - t0 < 10000) await T.sleep(20); const ms = performance.now() - t0, at = player.currentTime; await T.sleep(1500); return { ms, at, moved: player.currentTime - at }; });
  return Math.abs(r.at - 120) < 5 && r.moved > 1 && r.ms < 5000 ? { ok: true, ms: Math.round(r.ms), at: +r.at.toFixed(2) } : r;
});
// The software path lands on a key frame when the target is far from one. A second seek just behind that key frame
// (as when the last of many quick seeks finds the previous one landed a little past its target) must stay, not jump back a whole key-frame interval.
await each("a seek just behind the current position stays near it", async p => {
  await open(page, "sync4k.mkv", p, 5);
  const r = await ev(async () => {
    const settle = async () => { const t0 = performance.now(); await T.sleep(50); while (player.seeking && performance.now() - t0 < 10000) await T.sleep(20); return player.currentTime; };
    player.currentTime = 117; const a = await settle();
    player.currentTime = a - 0.12; const b = await settle();
    return { a, b };
  });
  return Math.abs(r.b - (r.a - 0.12)) < 1 ? { ok: true, a: +r.a.toFixed(2), b: +r.b.toFixed(2) } : r;
});
await each("sound shorter than picture: plays on to the end", async p => {
  await open(page, "shortaudio.mkv", p, 23);
  await ev(() => player.play());
  await sleep(4500);
  const v = await advance(2000), f = await ev(() => T.frame());
  return Math.abs(v - 2) < 0.3 && f > 24 * 27 ? true : { v, f };
});
await each("no sound track", async p => { await open(page, "noaudio.mp4", p, 2); await ev(() => player.play()); const v = await advance(2500); return Math.abs(v - 2.5) < 0.3 ? true : v; });
await test("switching paths while playing keeps the position", async () => {
  await open(page, "sync4k.mkv", "native", 30);
  await ev(() => player.play());
  const out = [];
  for (const p of ["hardware", "software", "native", "software", "hardware", "native"]) {
    const t0 = Date.now(), a = await ev(() => player.currentTime);
    await page.evaluate(p => player.setPath(p), p);
    const c = await ev(() => player.currentTime), ms = Date.now() - t0;
    await sleep(700);
    const v = await advance(1500), s = await stats(page);
    out.push({ p, ms, jump: +(c - a).toFixed(2), v: +v.toFixed(2), path: s.path });
  }
  return out.every(x => x.path === x.p && x.jump > -0.2 && x.jump < 1.2 && x.v > 1.2) ? { ok: true, ms: out.map(x => x.ms) } : out;
});
await test("switching again before the first switch is done", async () => {
  await open(page, "sync4k.mkv", "native", 30);
  await ev(() => player.play());
  const r = await ev(async () => { const a = player.setPath("hardware"), b = player.setPath("software"), c = player.setPath("native"), d = player.setPath("hardware"); await Promise.allSettled([a, b, c, d]); await T.sleep(2500); return { path: player.path, err: player.error?.message, t: player.currentTime, canvases: player.shadowRoot.querySelectorAll("canvas").length }; });
  return r.path === "hardware" && !r.err && r.t > 31 && r.canvases === 1 ? true : r;
});
await test("switching while paused stays paused at the same frame", async () => {
  await open(page, "sync4k.mkv", "native", 42);
  const out = [];
  for (const p of ["hardware", "software", "native"]) { await page.evaluate(p => player.setPath(p), p); await sleep(700); out.push([p, await ev(() => player.paused), +(await ev(() => player.currentTime)).toFixed(3), await ev(() => T.frame())]); }
  return out.every(x => x[1] && Math.abs(x[2] - 42) < 0.05 && Math.abs(x[3] - 1006.9) < 2) ? true : out;
});
await test("opening another file while one is loading", async () => {
  const r = await ev(async () => { const u = n => ({ url: location.origin + "/media/" + n }); const a = player.open(u("sync4k.mkv")).catch(e => e.name), c = player.open(u("sync1080.mp4")).catch(e => e.name), d = player.open(u("short.mkv"), 2); await d; await Promise.allSettled([a, c]); return { d: player.duration, t: player.currentTime, err: player.error?.message }; });
  return Math.abs(r.d - 12) < 0.3 && Math.abs(r.t - 2) < 0.1 && !r.err ? true : r;
});
await test("fifty file changes leave nothing behind", async () => {
  const before = await page.context().newCDPSession(page);
  const out = await ev(async () => { const u = n => ({ url: location.origin + "/media/" + n }); for (let k = 0; k < 50; k++) { await player.setPath(["native", "hardware", "software"][k % 3]); await player.open(u(["short.mkv", "noaudio.mp4", "vp9.webm"][k % 3]), k % 5); if (k % 4 === 0) { await player.play(); await T.sleep(150); } } await T.sleep(2500); return { canvases: player.shadowRoot.querySelectorAll("canvas").length, err: player.error?.message }; });
  void before;
  const workers = page.workers().length;
  return out.canvases <= 1 && !out.err && workers <= 14 ? { ok: true, workers } : { ...out, workers };
});

await each("not a video file: clear error, player still usable", async p => {
  const e = await open(page, "broken.mkv", p).then(() => "", x => x.message);
  if (!/could not be opened/.test(e)) return e || "no error";
  await open(page, "short.mkv", p, 1);
  await ev(() => player.play());
  return (await advance(1200)) > 0.8 ? true : "does not play afterwards";
});
await each("missing file: error, not endless loading", async p => { const t = Date.now(), e = await open(page, "does-not-exist.mkv", p).then(() => "", x => x.message.split("\n")[0]); return e && Date.now() - t < 6000 ? true : { e, ms: Date.now() - t }; });
await each("truncated file plays what is there", async p => {
  await open(page, "truncated.mkv", p, 1);
  await ev(() => player.play());
  const v = await advance(2500);
  await sleep(7000);
  const s = await ev(() => ({ t: player.currentTime, ended: player.ended, err: player.error?.message, paused: player.paused }));
  return v > 2 && (s.ended || s.err || s.t > 5) ? { ok: true, ...s } : { v, ...s };
});
await each("damaged data does not stop playback", async p => {
  await open(page, "damaged.mkv", p, 0).catch(() => {});
  await ev(() => player.play().catch(() => {}));
  await sleep(6000);
  const s = await ev(() => ({ t: player.currentTime, err: player.error?.message }));
  return s.t > 4 || s.err ? { ok: true, ...s } : s;
});

await each("slow network (3 MB/s for 22 Mbit/s video)", async p => {
  await b.faults({ rate: 3.2e6, latency: 80 });
  await open(page, "sync4k.mkv", p, 10);
  await ev(() => player.play());
  await sleep(2000);
  const v = await advance(12000);
  return v > 10.5 ? { ok: true, v: +v.toFixed(2) } : v;
});
await each("network stalls 8 s: waits, then goes on", async p => {
  await open(page, "sync4k.mkv", p, 10);
  const log = await page.evaluateHandle(() => { const l = []; for (const t of ["waiting", "playing"]) player.addEventListener(t, () => l.push(t)); return l; });
  await b.faults({ rate: 4e6 });
  await ev(() => player.play());
  await sleep(1500);
  const until = Date.now() + 8000;
  await b.faults({ stallUntil: until });
  await ev(() => { player.currentTime = 100; });
  await sleep(6000);
  const during = await ev(() => player.readyState);
  await sleep(5500);
  await b.faults({ rate: 0, stallUntil: 0 });
  await sleep(2500);
  const v = await advance(2500);
  return v > 2 && during < 3 ? { ok: true, events: await log.evaluate(l => l.length) } : { v, during, err: await ev(() => player.error?.message) };
});
await each("connections that break off are resumed", async p => {
  await b.faults({ cut: 0.7 });
  await open(page, "sync4k.mkv", p, 20);
  await ev(() => player.play());
  await sleep(2500);
  const v = await advance(9000), err = await ev(() => player.error?.message);
  return v > 8 && !err ? { ok: true, v: +v.toFixed(2) } : { v, err };
});
await each("the server is gone for 8 s, seek meanwhile: goes on afterwards", async p => {
  await open(page, "sync4k.mkv", p, 10);
  await ev(() => player.play());
  await sleep(1500);
  const out = b.outage(8000);
  await sleep(500);
  await ev(() => { player.currentTime = 120; });
  await out;
  await sleep(7000);
  const v = await advance(2500), s = await ev(() => ({ t: player.currentTime, err: player.error?.message }));
  return v > 2 && s.t > 115 ? { ok: true, ...s } : { v, ...s };
});
await each("server errors (30% of requests) are retried", async p => {
  await b.faults({ fail: 0.3 });
  await open(page, "sync4k.mkv", p, 20);
  await ev(() => player.play());
  await sleep(2500);
  for (const t of [80, 40, 120]) await page.evaluate(t => T.seek(t), t);
  const v = await advance(5000), err = await ev(() => player.error?.message);
  return v > 4 && !err ? { ok: true, v: +v.toFixed(2) } : { v, err };
}, ["hardware", "software", "native"]);

await each("resizing the window", async p => {
  await open(page, "sync4k.mkv", p, 10);
  await ev(() => player.play());
  for (const [w, h] of [[700, 900], [1600, 500], [320, 480], [1280, 800]]) { await page.setViewportSize({ width: w, height: h }); await sleep(500); const f = await ev(() => T.frame()); if (f === null) return { w, h, f }; }
  const s = await stats(page);
  return (s.render.errors ?? []).length ? s.render.errors : true;
});
if (FILMS.dv) await test("Dolby Vision profile 5 on the native path suggests the hardware path, and nothing on the canvas paths", async () => {
  await ev(() => { globalThis.N = []; globalThis.onN ??= (player.addEventListener("notice", e => N.push(e.detail)), true); });
  await open(page, FILMS.dv, "native", 100);
  const n = await ev(() => N.splice(0));
  await open(page, FILMS.dv, "hardware", 100);
  const m = await ev(() => N.splice(0).filter(x => /Dolby/.test(x.message)));
  return n.some(x => x.suggest === "hardware" && /Dolby/.test(x.message)) && !m.length ? true : { n, m };
});
await test("failed native playback offers the hardware path and it works", async () => {
  await ev(() => { globalThis.N = []; globalThis.onN ??= (player.addEventListener("notice", e => N.push(e.detail)), true); globalThis.keep = MediaSource.isTypeSupported; MediaSource.isTypeSupported = t => /hvc1/.test(t) ? false : keep.call(MediaSource, t); });
  const e = await open(page, FILMS.hdr10 ?? "sync4k.mkv", "native", 100).then(() => "", x => x.message.split("\n")[0]);
  const n = await ev(() => N);
  await ev(async () => { MediaSource.isTypeSupported = keep; await player.setPath("hardware"); });
  await sleep(800);
  const v = await advance(1500);
  return e && n.some(x => x.suggest === "hardware") && v > 1 ? true : { e, n, v };
});
await test("software path when WebAssembly cannot load: error with a suggestion", async () => {
  await ev(() => { globalThis.N = []; globalThis.onN ??= (player.addEventListener("notice", e => N.push(e.detail)), true); });
  await page.route("**/wasm/hevc.mjs", r => r.abort());
  const e = await open(page, "short.mkv", "software", 1).then(() => "", x => x.message.split("\n")[0]);
  await page.unroute("**/wasm/hevc.mjs");
  const n = await ev(() => N);
  await open(page, "short.mkv", "software", 1);
  return e && n.some(x => x.level === "error") ? true : { e, n };
});
await each("many window sizes: no picture is lost", async p => {
  await open(page, "sync4k.mkv", p, 5);
  await page.evaluate(() => player.play());
  for (let k = 0; k < 30; k++) { await page.setViewportSize({ width: 700 + 17 * k, height: 420 + 11 * k }); await sleep(120); }
  await page.setViewportSize({ width: 1280, height: 800 });
  await sleep(500);
  const s = await stats(page);
  if (s.render?.errors?.length) return "GPU errors: " + s.render.errors.join(" | ");
  const f = await page.evaluate(async () => { const a = player.currentTime, f = await T.frame(); return [a, f === null ? null : f * 1001 / 24000]; });
  return f[1] !== null && Math.abs(f[1] - f[0]) < 0.4 || "picture at " + f;
}, ["hardware", "software"]);
await test("graphics device lost: reported, recoverable", async () => {
  await open(page, "sync4k.mkv", "hardware", 10);
  await ev(() => player.play());
  await sleep(1000);
  const gpu = await b.ctx.newPage();
  await gpu.goto("chrome://gpucrash").catch(() => {});
  await sleep(4000);
  await gpu.close().catch(() => {});
  await page.bringToFront();
  const s = await ev(() => ({ err: player.error?.message, t: player.currentTime }));
  if (s.err) { await ev(() => player.setPath("native")).catch(() => {}); await sleep(1500); }
  const v = await advance(2000);
  return v > 1.3 ? { ok: true, ...s } : { ...s, v };
});

// Nothing may be evaluated in the page before the attempt: Playwright evaluates with a user gesture, which allows everything.
// If the page has been activated before the test clicks (input reached the test window from outside), the premise is gone: try once more.
await each("without a click, play() is refused cleanly, then works after one", async p => {
  const first = await refused(p);
  return first.active ? { ...(await refused(p)), outsideInput: true } : first;
});
async function refused(p) {
  await fresh({ autoplay: false, args: ["--autoplay-policy=document-user-activation-required"] });
  await page.addInitScript(() => {
    const t0 = performance.now(), poll = setInterval(() => {
      if (!globalThis.player || performance.now() - t0 < 3000) return; // the page's own attempt (?src=) is over by now
      clearInterval(poll);
      globalThis.before = { active: navigator.userActivation.hasBeenActive, paused: player.paused, t: player.currentTime, error: player.error?.message };
      player.play().then(() => "played", e => e.name).then(r => setTimeout(() => { Object.assign(globalThis.before, { again: r, pausedAfter: player.paused, moved: player.currentTime - globalThis.before.t }); }, 1500));
    }, 50);
  });
  await page.goto(`${b.base}/?src=/media/short.mkv&path=${p}`);
  await sleep(7000);
  const r = await ev(() => globalThis.before);
  await page.mouse.click(640, 300);
  await sleep(1500);
  const clicked = await ev(() => !player.paused), v = await advance(1500);
  if (!r.active && r.paused && !r.error && r.again === "NotAllowedError" && r.pausedAfter && Math.abs(r.moved) < 0.05 && clicked && v > 1) return { ok: true, ...r, v };
  const diag = await Promise.race([ev(async () => ({ ready: player.readyState, err: player.error?.message, visible: document.visibilityState, stats: await player.stats() })), sleep(5000).then(() => "page does not answer")]);
  return { ...r, clicked, v, diag };
}
const errors = b.errors.slice(0, 5);
await b.close();
for (const f of ["broken.mkv", "truncated.mkv", "damaged.mkv"]) fs.rmSync(path.join(MEDIA, f), { force: true });
fs.writeFileSync(path.join(import.meta.dirname, "../results/edge.json"), JSON.stringify(results, null, 1));
const bad = results.filter(r => !r.ok);
console.log(bad.length ? `FAILED ${bad.length} of ${results.length}: ${bad.map(r => r.name).join("; ")}` : `PASSED ${results.length}`, errors);
process.exit(bad.length ? 1 : 0);
