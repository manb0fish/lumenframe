// A really hidden tab (Playwright keeps pages "visible", so this drives the browser directly): another tab in front,
// and a minimized window. Sound must go on without a break, the picture must be back within a second.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "../../server/serve.mjs";
import { PATHS, sleep } from "./harness.mjs";

const server = await serve({ root: process.env.WP_DIST ?? path.join(import.meta.dirname, "../../dist") }), profile = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-"));
const ch = spawn("C:/Program Files/Google/Chrome/Application/chrome.exe", [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--disable-sync", "--disable-features=CalculateNativeWinOcclusion" /* only this test hides the tab, not a window in front of it */, "--autoplay-policy=no-user-gesture-required", "--window-size=1300,850", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
let err = "";
const url = await new Promise((res, rej) => { setTimeout(() => rej(new Error("no devtools")), 20000); ch.stderr.on("data", d => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) res(m[1]); }); });
const ws = new WebSocket(url), pending = new Map();
await new Promise(r => ws.onopen = r);
let id = 0;
ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id) { pending.get(d.id)?.(d); pending.delete(d.id); } };
const send = (method, params = {}, sessionId) => new Promise((r, j) => { const n = ++id, limit = setTimeout(() => j(new Error(`no answer to ${method} ${JSON.stringify(params).slice(0, 160)}`)), 60_000); pending.set(n, d => { clearTimeout(limit); if (d.error) j(new Error(d.error.message)); else r(d.result); }); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });
const { targetInfos } = await send("Target.getTargets"), tab = targetInfos.find(t => t.type === "page").targetId;
const { sessionId } = await send("Target.attachToTarget", { targetId: tab, flatten: true });
const ev = async (f, arg) => { const r = await send("Runtime.evaluate", { expression: `(${f})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
await send("Page.enable", {}, sessionId);
await send("Page.navigate", { url: `http://localhost:${server.port}/` }, sessionId);
for (let k = 0; k < 50 && !(await ev(() => !!globalThis.player).catch(() => false)); k++) await sleep(100);
await send("Runtime.evaluate", { expression: fs.readFileSync(path.join(import.meta.dirname, "inpage.js"), "utf8") }, sessionId);
const { windowId } = await send("Browser.getWindowForTarget", { targetId: tab });
let failed = 0;
console.log("start", await ev(() => document.visibilityState));
for (const p of PATHS.filter(x => !process.argv[2] || x === process.argv[2])) for (const how of ["other tab", "minimized"]) for (const away of [1500, 8000, 25000]) {
  try {
  await ev(async p => { document.querySelector("#app").dataset.state = "playing"; player.pause(); if (player.path !== p) { player.src = ""; await player.setPath(p); } await player.open({ url: location.origin + "/media/sync4k.mkv" }, 10); await player.play(); await T.sleep(2000); }, p);
  const a = await ev(async () => { const s = await player.stats(); return { t: player.currentTime, u: s.audio?.underruns, w: performance.now(), k: s.render?.ticks, n: s.render?.shown }; });
  let other;
  if (how === "other tab") { other = (await send("Target.createTarget", { url: "about:blank" })).targetId; await send("Target.activateTarget", { targetId: other }); }
  else await send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
  await sleep(away / 2);
  const hidden = await ev(() => document.visibilityState);
  await sleep(away / 2);
  const c = await ev(async () => { const s = await player.stats(); return { t: player.currentTime, w: performance.now(), paused: player.paused, k: s.render?.ticks, n: s.render?.shown }; });
  if (other) { await send("Target.activateTarget", { targetId: tab }); await send("Target.closeTarget", { targetId: other }); }
  else await send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
  // How long until the picture has caught up with the clock?
  const back = await ev(async () => {
    const t0 = performance.now();
    let lag;
    while (performance.now() - t0 < 10000) {
      const f = await T.frame(), t = player.currentTime;
      lag = f === null ? null : t - f * 1001 / 24000;
      if (lag !== null && lag < 0.2 && lag > -0.1) return { ms: Math.round(performance.now() - t0), lag: +lag.toFixed(3) };
      await T.sleep(20);
    }
    return { ms: 10000, lag };
  });
  const e = await ev(async () => ({ t: player.currentTime, w: performance.now(), u: (await player.stats()).audio?.underruns, err: player.error?.message }));
  const row = { p, how, away, hidden, clockWhileHidden: +((c.t - a.t) / ((c.w - a.w) / 1000)).toFixed(4), clockOverall: +((e.t - a.t) / ((e.w - a.w) / 1000)).toFixed(4), ticksHidden: c.k - a.k, shownHidden: c.n - a.n, pictureBackMs: back.ms, lag: back.lag, underruns: e.u === undefined ? undefined : e.u - a.u, err: e.err };
  row.ok = row.hidden === "hidden" && Math.abs(row.clockWhileHidden - 1) < 0.02 && Math.abs(row.clockOverall - 1) < 0.02 && back.ms < (p === "software" || away > 20000 ? 2500 : 1500) /* after 20 s video is stopped and has to start again */ && !row.underruns && !e.err;
  if (!row.ok) failed++;
  console.log(row.ok ? "ok  " : "FAIL", JSON.stringify(row));
  } catch (e) {
    failed++;
    console.log("FAIL", p, how, away, e.message);
    console.log("  state:", JSON.stringify(await ev(() => { const v = player.nativeVideo; return { vis: document.visibilityState, focus: document.hasFocus(), path: player.path, paused: player.paused, ready: player.readyState, seeking: player.seeking, t: player.currentTime, err: player.error?.message, video: v && { paused: v.paused, ready: v.readyState, net: v.networkState, t: v.currentTime, src: v.src.slice(0, 40) } }; }).catch(x => x.message)));
    console.log("  stats:", JSON.stringify(await ev(async () => Promise.race([player.stats(), T.sleep(3000)])).catch(x => x.message))?.slice(0, 3000));
    console.log("  targets:", JSON.stringify((await send("Target.getTargets", { filter: [{}] }).catch(x => ({ targetInfos: x.message }))).targetInfos)?.slice(0, 1500));
    for (const t of (await send("Target.getTargets")).targetInfos.filter(t => t.type === "page" && t.targetId !== tab)) await send("Target.closeTarget", { targetId: t.targetId });
    await send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await send("Target.activateTarget", { targetId: tab });
  }
}
// Opened in a tab nobody looks at. Chrome may postpone loading until the tab is shown, then it must play without further help.
for (const p of PATHS.filter(x => !process.argv[2] || x === process.argv[2])) {
  const other = (await send("Target.createTarget", { url: "about:blank" })).targetId;
  await send("Target.activateTarget", { targetId: other });
  await sleep(500);
  const vis = await ev(() => document.visibilityState);
  await ev(p => { document.querySelector("#app").dataset.state = "playing"; player.pause(); globalThis.opened = null; (async () => { player.src = ""; if (player.path !== p) await player.setPath(p); await player.open({ url: location.origin + "/media/sync4k.mkv" }, 20); globalThis.opened = "loaded"; await player.play(); globalThis.opened = "playing"; })().catch(e => { globalThis.opened = e.message; }); }, p);
  await sleep(15000);
  const before = await ev(() => ({ opened: globalThis.opened, t: player.currentTime, err: player.error?.message }));
  await send("Target.activateTarget", { targetId: tab });
  await send("Target.closeTarget", { targetId: other });
  const r = await ev(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 10000) { const f = await T.frame(), t = player.currentTime, lag = f === null ? 9 : t - f * 1001 / 24000; if (!player.paused && t > 20.3 && Math.abs(lag) < 0.2) { const a = player.currentTime, w = performance.now(); await T.sleep(2000); return { ms: Math.round(performance.now() - t0 - 2000), speed: (player.currentTime - a) / ((performance.now() - w) / 1000), opened: globalThis.opened }; } await T.sleep(50); }
    return { ms: 10000, t: player.currentTime, paused: player.paused, opened: globalThis.opened, err: player.error?.message };
  });
  const ok = vis === "hidden" && r.ms < 4000 && Math.abs(r.speed - 1) < 0.1;
  if (!ok) failed++;
  console.log(ok ? "ok  " : "FAIL", JSON.stringify({ p, how: "opened in the background", before, after: r }));
}
// The first file ever in a tab that was never looked at (opened with "open in new tab")
for (const p of PATHS.filter(x => !process.argv[2] || x === process.argv[2])) {
  const t2 = (await send("Target.createTarget", { url: "about:blank", background: true })).targetId, s2 = (await send("Target.attachToTarget", { targetId: t2, flatten: true })).sessionId;
  const ev2 = async (f, arg) => { const r = await send("Runtime.evaluate", { expression: `(${f})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true }, s2); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
  await send("Page.navigate", { url: `http://localhost:${server.port}/?src=/media/sync4k.mkv&path=${p}` }, s2);
  await sleep(12000);
  const before = await ev2(() => ({ vis: document.visibilityState, t: player.currentTime, paused: player.paused, ready: player.readyState, err: player.error?.message }));
  await send("Target.activateTarget", { targetId: t2 });
  const r = await ev2(async () => {
    const t0 = performance.now(), wait = ms => new Promise(r => setTimeout(r, ms));
    player.play().catch(() => {}); // the click of the person who has come to watch
    while (performance.now() - t0 < 12000) { const a = player.currentTime; await wait(100); if (player.currentTime > a + 0.05) { const b = player.currentTime, w = performance.now(); await wait(2000); return { ms: Math.round(w - t0), speed: (player.currentTime - b) / ((performance.now() - w) / 1000) }; } }
    return { ms: 12000, ready: player.readyState, err: player.error?.message };
  });
  const ok = before.vis === "hidden" && !before.err && r.ms < 4000 && Math.abs(r.speed - 1) < 0.1;
  if (!ok) failed++;
  console.log(ok ? "ok  " : "FAIL", JSON.stringify({ p, how: "first file in a background tab", before, after: r }));
  await send("Target.activateTarget", { targetId: tab });
  await send("Target.closeTarget", { targetId: t2 });
}
console.log(failed ? `FAILED ${failed}` : "PASSED");
await send("Browser.close").catch(() => {});
ch.kill();
server.close();
await sleep(1000);
fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
process.exit(failed ? 1 : 0);
