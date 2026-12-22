// Does anything stay behind when files and paths change, also in the middle of loading and on bad networks?
// Drives Chrome directly. Playwright attaches a debugger to every worker, which can itself keep dead workers around;
// --attach does the same here, as a control.
// node tests/e2e/leaks.mjs [cycles] [--attach] [--headless] [--early=0.25]   (early: share of files replaced while loading)
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { faults } from "../../server/media.mjs";
import { serve } from "../../server/serve.mjs";
import { FILMS, PATHS, sleep } from "./harness.mjs";

const opt = (n, d) => process.argv.find(a => a.startsWith(`--${n}=`))?.split("=")[1] ?? d, ONLY = opt("paths", "").split(",").filter(Boolean), EVERY = +opt("every", 5), NET = opt("net", "1") === "1";
const CYCLES = +(process.argv[2] ?? 60), ATTACH = process.argv.includes("--attach"), EARLY = +(process.argv.find(a => a.startsWith("--early="))?.slice(8) ?? 0.25);
const server = await serve({ root: process.env.WP_DIST ?? path.join(import.meta.dirname, "../../dist"), allowFaults: true }), profile = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-"));
const ch = spawn("C:/Program Files/Google/Chrome/Application/chrome.exe", [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--disable-sync", ...(process.argv.includes("--headless") ? ["--headless=new"] : []), "--autoplay-policy=no-user-gesture-required", "--window-size=1300,850", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
let err = "";
const url = await new Promise((res, rej) => { setTimeout(() => rej(new Error("no devtools")), 20000); ch.stderr.on("data", d => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) res(m[1]); }); });
const ws = new WebSocket(url), pending = new Map();
await new Promise(r => ws.onopen = r);
let id = 0;
const urls = new Map(); // with --attach: the script of every worker from its creation
const AUTO = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
ws.onmessage = m => {
  const d = JSON.parse(m.data);
  if (d.id) { pending.get(d.id)?.(d); pending.delete(d.id); }
  if (ATTACH && d.method === "Target.attachedToTarget" && d.params.targetInfo.type !== "page") {
    const s = d.params.sessionId;
    urls.set(d.params.targetInfo.targetId, d.params.targetInfo.url);
    for (const [k, p] of [["Runtime.enable", {}], ["Network.enable", {}], ["Target.setAutoAttach", AUTO], ["Runtime.runIfWaitingForDebugger", {}]]) send(k, p, s).catch(() => {});
  }
};
const send = (method, params = {}, sessionId) => new Promise((r, j) => { const n = ++id; pending.set(n, d => d.error ? j(new Error(d.error.message)) : r(d.result)); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });
const tab = (await send("Target.getTargets")).targetInfos.find(t => t.type === "page").targetId;
const { sessionId } = await send("Target.attachToTarget", { targetId: tab, flatten: true });
const ev = async (f, arg) => { const r = await send("Runtime.evaluate", { expression: `(${f})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
if (ATTACH) await send("Target.setAutoAttach", AUTO, sessionId);
await send("Page.navigate", { url: `http://localhost:${server.port}/` }, sessionId);
for (let k = 0; k < 50 && !(await ev(() => !!globalThis.player).catch(() => false)); k++) await sleep(100);
await send("Runtime.evaluate", { expression: fs.readFileSync(path.join(import.meta.dirname, "inpage.js"), "utf8") }, sessionId);

const workers = async () => (await send("Target.getTargets", { filter: [{}] })).targetInfos.filter(t => t.type === "worker");
const proc = async () => {
  const pid = await send("SystemInfo.getProcessInfo").then(r => r.processInfo.filter(p => p.type === "renderer").sort((a, b) => b.cpuTime - a.cpuTime)[0].id);
  const [threads, mb] = execFileSync("powershell.exe", ["-NoProfile", "-Command", `$p = Get-Process -Id ${pid}; "$($p.Threads.Count) $([math]::Round($p.WorkingSet64 / 1MB))"`]).toString().trim().split(" ").map(Number);
  return { threads, mb };
};
let seed = 5, now;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, any = a => a[Math.floor(rnd() * a.length)];
const CLIPS = ["sync4k.mkv", "sync4k.mkv", "sync1080.mp4", "av1.mkv", "hevc60.mkv", "short.mkv", FILMS.hdr10].filter(Boolean), known = new Set(), leaks = [];
let first, base;
for (let k = 1; k <= CYCLES; k++) {
  const p = any(ONLY.length ? ONLY : PATHS), clip = any(CLIPS), fault = NET ? any(["none", "none", "cut", "stall", "slow"]) : "none", early = rnd() < EARLY;
  Object.assign(faults, { cut: fault === "cut" ? 0.7 : 0, rate: fault === "slow" ? 3e6 : 0, stallUntil: 0 });
  const start = rnd() * 8, wait = early ? 50 + rnd() * 900 : 1500 + rnd() * 2500;
  // "early": the next cycle replaces this one while it is still loading
  await ev(async ([p, clip, start, wait, early]) => {
    document.querySelector("#app").dataset.state = "playing";
    const go = globalThis.going = (async () => { if (player.path !== p) await player.setPath(p); await player.open({ url: location.origin + "/media/" + encodeURIComponent(clip) }, start); await player.play(); globalThis.played = (globalThis.played ?? 0) + 1; })().catch(() => {});
    if (!early) await Promise.race([go, T.sleep(8000)]);
    await T.sleep(wait);
  }, [p, clip, start, wait, early]);
  if (fault === "stall") { faults.stallUntil = Date.now() + 5000; await ev(() => { player.currentTime = 100 + Math.random() * 50; }); await sleep(800); }
  if (k % EVERY && k !== CYCLES) continue;
  // Checkpoint: close everything, give it 10 s, then nothing may be left
  Object.assign(faults, { cut: 0, rate: 0, stallUntil: 0 });
  await ev(async () => { await Promise.race([globalThis.going, T.sleep(10000)]); player.pause(); player.src = ""; }); // an open that is still going on would start after this
  await sleep(10000); // workers are stopped by force after 9 s at the latest
  for (let n = 0; n < 3; n++) { await send("HeapProfiler.collectGarbage", {}, sessionId); await sleep(150); }
  const heap = (await send("Runtime.getHeapUsage", {}, sessionId)), dom = await send("Memory.getDOMCounters", {}, sessionId);
  const left = (await workers()).filter(w => !known.has(w.targetId)).map(w => { known.add(w.targetId); return w.url.split("/").pop(); });
  const s = await proc();
  first ??= s; base ??= { listeners: dom.jsEventListeners, nodes: dom.nodes, buffers: heap.backingStorageSize ?? 0 };
  now = { listeners: dom.jsEventListeners, nodes: dom.nodes, buffers: heap.backingStorageSize ?? 0 };
  if (left.length) leaks.push(...left);
  console.log(`${k} cycles: left over ${left.length ? left.join(" ") : "nothing"}, threads ${s.threads}, ${s.mb} MB; page heap ${(heap.usedSize / 1e6).toFixed(1)} MB, buffers ${((heap.backingStorageSize ?? 0) / 1e6).toFixed(0)} MB, nodes ${dom.nodes}, listeners ${dom.jsEventListeners}`);
}
await sleep(10000);
for (const w of await workers()) console.log("    still there:", JSON.stringify(w));
const last = await proc(), zombies = (await workers()).map(w => (w.url || urls.get(w.targetId) || "").split("/").pop() || "(starting)");
const grown = now.listeners > base.listeners + 5 || now.nodes > base.nodes + 60 || now.buffers > base.buffers + 4e6, played = await ev(() => globalThis.played ?? 0);
const failed = zombies.length > 0 || grown || played < CYCLES * (1 - EARLY) * 0.6; // nothing leaks if nothing plays
console.log(failed ? "FAILED" : "PASSED", ATTACH ? "(with debugger attached)" : "", JSON.stringify({ cycles: CYCLES, played, zombies, late: leaks.length, first, last, base, now }));
await send("Browser.close").catch(() => {});
ch.kill();
server.close();
await sleep(1000);
fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
process.exit(failed ? 1 : 0);
