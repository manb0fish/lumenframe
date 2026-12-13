// What a person sees when native playback fails: an offer to switch that can really be clicked, and then plays.
import { FILMS, launch, open, sleep } from "./harness.mjs";
const b = await launch(), { page } = b;
await page.evaluate(() => { const f = MediaSource.isTypeSupported; MediaSource.isTypeSupported = t => /hvc1/.test(t) ? false : f.call(MediaSource, t); });
await open(page, FILMS.hdr10 ?? "sync4k.mkv", "native", 100).catch(() => {});
await sleep(700);
const offers = await page.$$eval(".notice", n => n.map(x => [x.querySelector("p").textContent, ...[...x.querySelectorAll("button")].map(q => q.textContent)]));
await page.click('.notice button:has-text("Switch to Hardware")', { timeout: 5000 });
await sleep(4000);
const s = await page.evaluate(async () => { const a = player.currentTime; await new Promise(r => setTimeout(r, 1500)); return { path: player.path, moved: player.currentTime - a, err: player.error?.message, dialog: !!document.querySelector("video-skin")?.shadowRoot?.querySelector("media-error-dialog[open], media-alert-dialog[open]") }; });
await page.click("#path-button"); await page.click('[data-path="software"]'); await sleep(4000);
const t = await page.evaluate(async () => { const a = player.currentTime; await new Promise(r => setTimeout(r, 1500)); return { path: player.path, moved: player.currentTime - a }; });
const ok = s.path === "hardware" && s.moved > 1 && t.path === "software" && t.moved > 1;
if (!ok || b.errors.length) process.exitCode = 1;
console.log(JSON.stringify({ offers, s, t }), ok ? "PASSED" : "FAILED", b.errors);
await b.close();
