// Screenshots of the interface with a generated clip. node tests/e2e/shots.mjs outdir
import path from "node:path";
import { launch, open, sleep } from "./harness.mjs";
const out = process.argv[2], b = await launch({ width: 1280, height: 760 }), { page } = b;
await sleep(800);
await page.screenshot({ path: path.join(out, "ui-1-start.png") });
await open(page, "sync4k.mkv", "native", 30);
await page.evaluate(() => { document.querySelector("#title").textContent = "sync4k.mkv"; return player.play(); });
await sleep(1500);
await page.mouse.move(600, 400); await page.mouse.move(640, 420); await sleep(400);
await page.screenshot({ path: path.join(out, "ui-2-native.png") });
await page.click("#path-button"); await sleep(500);
await page.screenshot({ path: path.join(out, "ui-3-menu.png") });
await page.click('[data-path="software"]'); await sleep(3500);
await page.click("#stats-button"); await page.mouse.move(640, 420); await sleep(1200);
await page.screenshot({ path: path.join(out, "ui-4-software-stats.png") });
await page.evaluate(() => player.open({ url: location.origin + "/media/nope.mkv" }).catch(() => {})); await sleep(1500);
await page.screenshot({ path: path.join(out, "ui-5-error.png") });
await b.close();
