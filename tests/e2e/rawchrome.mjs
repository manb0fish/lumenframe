// Chrome without Playwright, for memory measurements: Playwright enables DevTools' Network domain, and Chrome then keeps
// every response body up to 10 MB (200 MB in all) in the page's renderer, which counts the player's 8 MiB range reads.
// Only Runtime is used on the page; memory dumps go through the browser target.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { counters, faults } from "../../server/media.mjs";
import { serve } from "../../server/serve.mjs";
import { sleep } from "./harness.mjs";

const ROOT = path.join(import.meta.dirname, "..", "..");
export const CHROME = process.env.WP_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";

export async function launchRaw({ args = [], page = "/" } = {}) {
  const server = await serve({ root: process.env.WP_DIST ?? path.join(ROOT, "dist"), allowFaults: true }); // WP_DIST: another build (A/B tests)
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-"));
  const ch = spawn(CHROME, [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--disable-sync", "--autoplay-policy=no-user-gesture-required",
    "--disable-features=CalculateNativeWinOcclusion", `--window-size=${process.env.WP_WINDOW ?? "1280,800"}`, ...args, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  const wsUrl = await new Promise((res, rej) => { setTimeout(() => rej(new Error("no devtools")), 20000); ch.stderr.on("data", d => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) res(m[1]); }); });
  const ws = new WebSocket(wsUrl), pending = new Map(), listeners = new Map();
  await new Promise(r => ws.onopen = r);
  let id = 0;
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id) { pending.get(d.id)?.(d); pending.delete(d.id); return; }
    if (!d.sessionId) for (const f of [...(listeners.get(d.method) ?? [])]) f(d.params);
  };
  const send = (method, params = {}, sessionId) => new Promise((r, j) => { const n = ++id; pending.set(n, d => d.error ? j(new Error(d.error.message)) : r(d.result)); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });
  const tab = (await send("Target.getTargets")).targetInfos.find(t => t.type === "page").targetId;
  const { sessionId } = await send("Target.attachToTarget", { targetId: tab, flatten: true });
  const evaluate = async (f, arg) => {
    const r = await send("Runtime.evaluate", { expression: `(${f})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const base = `http://localhost:${server.port}`;
  // WP_TEST='{"pacing":{"holdMax":8}}': player test switches, as in harness.mjs
  // (Page.enable is needed for the script to run; it does not track the network)
  const testSwitches = process.env.WP_TEST ? `globalThis.__lumenframeTest = ${JSON.stringify(JSON.parse(process.env.WP_TEST))};` : null;
  if (testSwitches) { await send("Page.enable", {}, sessionId); await send("Page.addScriptToEvaluateOnNewDocument", { source: testSwitches }, sessionId); }
  await send("Page.navigate", { url: base + page }, sessionId);
  for (let k = 0; k < 100 && !(await evaluate(() => !!globalThis.player).catch(() => false)); k++) await sleep(100);
  if (testSwitches && !(await evaluate(() => !!globalThis.__lumenframeTest))) throw new Error("WP_TEST did not reach the page");
  // browser-level session in the shape memdump.mjs expects (on/once/off/send)
  const browser = {
    send: (m, p) => send(m, p),
    on: (e, f) => { if (!listeners.has(e)) listeners.set(e, new Set()); listeners.get(e).add(f); },
    off: (e, f) => listeners.get(e)?.delete(f),
    once: (e, f) => { const g = x => { browser.off(e, g); f(x); }; browser.on(e, g); },
  };
  return {
    page: { evaluate }, browser, base, profile, pid: ch.pid,
    faults: async f => { Object.assign(faults, f); return { faults, counters }; },
    async close() {
      try { await send("Browser.close"); } catch { /* gone */ }
      await sleep(1000);
      try { ch.kill(); } catch { /* gone */ }
      server.close();
      for (let k = 0; k < 10; k++) { try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(500); } }
    },
  };
}
