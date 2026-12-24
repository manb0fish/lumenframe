// A decoder that never delivers a first picture must end in an error with a suggestion to switch (hardware → software,
// software → native), and the suggested path must play after one click. A slow network must not count as a stuck decoder.
// node tests/e2e/first-picture.mjs [rate in bytes/s for the slow-network check, default 400000] [name filter]
import { launch, open, sleep } from "./harness.mjs";

const RATE = Number(process.argv[2] ?? 400_000), results = [];
const b = await launch(), { page } = b;
const ev = f => page.evaluate(f);
await ev(() => { globalThis.N = []; player.addEventListener("notice", e => N.push(e.detail)); });

const only = process.argv[3] ? new RegExp(process.argv[3]) : null;
async function check(name, f) {
  if (only && !only.test(name)) return;
  console.log("...", new Date().toISOString().slice(11, 19), name);
  let r;
  try { r = await f(); } catch (e) { r = "exception: " + e.message.split("\n")[0].slice(0, 200); }
  const ok = typeof r === "object" && r?.ok;
  results.push({ name, ok, r });
  console.log(ok ? "ok  " : "FAIL", name, JSON.stringify(r));
  await ev(() => { globalThis.__lumenframeTest = {}; N.length = 0; });
  await b.faults({ rate: 0, latency: 0, fail: 0, cut: 0, stallUntil: 0 });
}

// The decoder takes one packet and then nothing more, as a hung hardware decoder does.
for (const [clip, path, next, label] of [["sync1080.mp4", "hardware", "software", "Software"], ["sync4k.mkv", "hardware", "software", "Software"], ["sync4k.mkv", "software", "native", "Native"], ["sync1080.mp4", "software", "native", "Native"]]) {
  await check(`stuck ${path} decoder (${clip}): error, offer of the ${next} path, which plays`, async () => {
    await open(page, "short.mkv", "native", 0);
    await ev(() => { globalThis.__lumenframeTest = { stallDecoder: true }; N.length = 0; });
    const t0 = Date.now();
    const err = await open(page, clip, path, 20).then(() => null, e => e.message.split("\n")[0]);
    const ms = Date.now() - t0;
    await ev(() => { globalThis.__lumenframeTest = {}; });
    const n = await ev(() => N.filter(x => x.level === "error").map(x => ({ message: x.message, suggest: x.suggest })));
    const offer = await page.$$eval(".notice button", bs => bs.map(x => x.textContent));
    if (!offer.includes(`Switch to ${label}`)) return { err, ms, n, offer };
    await page.click(`.notice button:has-text("Switch to ${label}")`, { timeout: 5000 });
    await sleep(3000);
    const s = await ev(async () => { await player.play(); const a = player.currentTime; await new Promise(r => setTimeout(r, 1500)); return { path: player.path, moved: +(player.currentTime - a).toFixed(2), at: +a.toFixed(1), err: player.error?.message ?? null }; });
    const good = err && ms > 9_000 && ms < 16_000 && n.some(x => x.suggest === next && /no picture within 10 s/.test(x.message)) && s.path === next && s.moved > 1 && !s.err && Math.abs(s.at - 20) < 6;
    return good ? { ok: true, ms, message: n[0].message, after: s } : { err, ms, n, offer, s };
  });
}

// Slow network: the first picture takes longer than the limit, but the decoder is only waiting for data.
for (const path of ["hardware", "software"]) {
  await check(`slow network (${RATE / 1000} kB/s) on the ${path} path: loads, no error`, async () => {
    await open(page, "short.mkv", "native", 0);
    await b.faults({ rate: RATE });
    const t0 = Date.now();
    const err = await open(page, "sync4k.mkv", path, 120.12) // a key frame: little data before the first picture
   .then(() => null, e => e.message.split("\n")[0]);
    const ms = Date.now() - t0;
    await b.faults({ rate: 0 });
    const n = await ev(() => N.filter(x => x.level === "error").map(x => x.message));
    const s = await ev(async () => { await player.play(); const a = player.currentTime; await new Promise(r => setTimeout(r, 2500)); return { path: player.path, moved: +(player.currentTime - a).toFixed(2), err: player.error?.message ?? null }; });
    // The check means something only if loading really took longer than the limit
    return !err && !n.length && ms > 12_000 && s.moved > 1.5 ? { ok: true, ms } : { err, ms, n, s, note: ms <= 12_000 ? "loaded too fast to test the limit: lower the rate" : undefined };
  });
}

await b.close();
const bad = results.filter(r => !r.ok);
const failed = bad.length || !results.length || b.errors.length;
console.log(failed ? `FAILED ${bad.length} of ${results.length}` : `PASSED ${results.length}`, b.errors.slice(0, 4));
process.exit(failed ? 1 : 0);
