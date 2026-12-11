// Bytes read from the server against bytes the film needs: plays a 4K film at 1x and logs every range request.
//   node tests/e2e/netuse.mjs [native,hardware,software] [seconds]
// Env: FILM (tests/local.json films key, default hdr10), START (s, default 300), WP_TEST (player test switches).
import fs from "node:fs";
import path from "node:path";
import { counters, requestLog } from "../../server/media.mjs";
import { FILM_DIR, FILMS, sleep } from "./harness.mjs";
import { launchRaw } from "./rawchrome.mjs";

const PATHS = (process.argv[2] ?? "native,hardware,software").split(","), SECONDS = Number(process.argv[3] ?? 60);
const FILM = FILMS[process.env.FILM ?? "hdr10"], START = Number(process.env.START ?? 300);
const size = fs.statSync(path.join(FILM_DIR, FILM)).size;

for (const p of PATHS) {
  const t = await launchRaw();
  try {
    requestLog.list = [];
    const c0 = { ...counters };
    const url = new URL("/media/" + encodeURIComponent(FILM), t.base).href;
    const dur = await t.page.evaluate(async ([url, p, s]) => {
      document.querySelector("#app").dataset.state = "playing";
      if (player.path !== p) await player.setPath(p);
      await player.open({ url }, s);
      await player.play();
      return player.duration;
    }, [url, p, START]);
    const t0 = Date.now(), m0 = await t.page.evaluate(() => player.currentTime);
    await sleep(SECONDS * 1000);
    const m1 = await t.page.evaluate(() => player.currentTime);
    await t.page.evaluate(() => player.pause());
    await sleep(1500);
    const log = requestLog.list;
    requestLog.list = null;
    // unique bytes: union of [start, start + sent)
    const iv = log.filter(e => e.sent > 0).map(e => [e.start, e.start + e.sent]).sort((a, b) => a[0] - b[0]);
    let unique = 0, end = -1;
    for (const [a, b] of iv) { if (b > end) { unique += b - Math.max(a, end); end = b; } }
    const sent = log.reduce((s, e) => s + e.sent, 0), mb = x => (x / 1048576).toFixed(1);
    const need = (size / dur) * (m1 - m0); // average bytes for the media time played
    console.log(`${p}: ${log.length} requests (${log.filter(e => e.aborted).length} aborted), sent ${mb(sent)} MB, unique ${mb(unique)} MB, repeated ${mb(sent - unique)} MB; played ${(m1 - m0).toFixed(1)} s ~ ${mb(need)} MB at the average rate; wall ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    console.log("  requests (s, start MB, sent MB):", log.map(e => `${((e.t - t0) / 1000).toFixed(1)}:${(e.start / 1048576).toFixed(0)}+${mb(e.sent)}`).join(" "));
    void c0;
  } finally { requestLog.list = null; await t.close(); }
}
