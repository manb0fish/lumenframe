// Plays a clip on every path from an already running server, e.g. an unpacked release: node server/serve.mjs 8099
// node tests/e2e/release-check.mjs http://localhost:8099 [clip]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://localhost:8080", clip = process.argv[3] ?? "sync4k.mkv";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-"));
const ctx = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: true, args: ["--no-first-run", "--disable-sync", "--autoplay-policy=no-user-gesture-required"] });
const page = ctx.pages()[0] ?? await ctx.newPage(), errors = [];
page.on("pageerror", e => errors.push(e.message));
let bad = 0;
for (const p of ["native", "hardware", "software"]) {
  await page.goto(`${base}/?src=/media/${clip}&path=${p}`);
  const r = await page.evaluate(async () => {
    const v = document.querySelector("precision-video"), t00 = performance.now();
    while (!globalThis.player) await new Promise(r => setTimeout(r, 50));
    while (v.readyState < 2 && !v.error && performance.now() - t00 < 60000) await new Promise(r => setTimeout(r, 100));
    const loadMs = Math.round(performance.now() - t00);
    try { await v.play(); } catch (e) { return { loadMs, err: v.error?.message ?? String(e) }; }
    const t0 = v.currentTime; await new Promise(r => setTimeout(r, 3000));
    return { loadMs, isolated: crossOriginIsolated, path: v.path, moved: +(v.currentTime - t0).toFixed(2), err: v.error?.message ?? null };
  });
  const ok = !r.err && r.path === p && r.moved > 2.5;
  if (!ok) bad++;
  console.log(ok ? "ok  " : "FAIL", p, JSON.stringify(r));
}
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(bad ? "FAILED" : "PASSED", errors.slice(0, 3));
process.exit(bad ? 1 : 0);
