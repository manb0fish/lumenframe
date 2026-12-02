// The development server: every path plays. node tests/e2e/dev-check.mjs (with `npx vite --port 5199` running)
import { chromium } from "playwright-core";
const b = await chromium.launch({ channel: "chrome", args: ["--autoplay-policy=no-user-gesture-required"] }), page = await b.newPage(), errors = [];
page.on("pageerror", e => errors.push(e.message)); page.on("console", m => m.type() === "error" && errors.push(m.text().slice(0, 200)));
await page.goto("http://localhost:5199/");
await page.waitForFunction(() => globalThis.player, null, { timeout: 30000 });
for (const p of ["native", "hardware", "software"]) console.log(p, await page.evaluate(async p => { try { await player.setPath(p); await player.open({ url: location.origin + "/media/short.mkv" }, 1); await player.play(); const a = player.currentTime; await new Promise(r => setTimeout(r, 2000)); return player.currentTime - a; } catch (e) { return String(e); } }, p));
console.log("errors", errors); await b.close();
