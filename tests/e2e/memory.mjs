// Memory of a 4K film on each path (Chrome started without Playwright, see rawchrome.mjs), measured by Windows per process (memsample.ps1): the page's renderer, the GPU process
// (and GPU memory by process), with network traffic and frame drops per phase.
//   node tests/e2e/memory.mjs [native,hardware,software] [label]
// Env: FILM (key in tests/local.json films, default hdr10), PHASES (comma list, default all), WP_TEST (player test switches).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { counters } from "../../server/media.mjs";
import { FILMS, sleep } from "./harness.mjs";
import { launchRaw } from "./rawchrome.mjs";
import { memoryDump } from "./memdump.mjs";

const PATHS = (process.argv[2] ?? "native,hardware,software").split(","), LABEL = process.argv[3] ?? "run";
const FILM = FILMS[process.env.FILM ?? "hdr10"];
if (!FILM) throw new Error("no film set for " + (process.env.FILM ?? "hdr10") + " in tests/local.json");
const PHASES = (process.env.PHASES ?? "steady,pause,scrub,rates,stop").split(",");
const STEADY_S = Number(process.env.STEADY_S ?? 45);
const OUT = path.join(import.meta.dirname, "..", "results");
fs.mkdirSync(OUT, { recursive: true });

async function runPath(p) {
  const t = await launchRaw(); // not Playwright: its DevTools network tracking keeps response bodies in the renderer
  const samples = path.join(OUT, `mem-${LABEL}-${p}.jsonl`);
  fs.rmSync(samples, { force: true });
  const ps = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(import.meta.dirname, "memsample.ps1"), "-ProfileDir", t.profile, "-Out", samples, "-Ms", "1000"], { stdio: "ignore" });
  const netLog = [], netTimer = setInterval(() => netLog.push([Date.now(), counters.requests, counters.bytes, counters.aborted]), 500);
  const marks = [], net = () => ({ ...counters }), cdp = t.browser;
  /** Chrome's accounting: the busiest renderer and the GPU process, per allocator. */
  let dumpsWork = true;
  const dump = async () => {
    if (!dumpsWork) return null;
    let d = await memoryDump(cdp).catch(e => ({ error: String(e) }));
    if (!d) { dumpsWork = false; return null; } // fails while the software decoder runs (shared WASM memory)
    if (!d || d.error) return d;
    const procs = Object.values(d), gpu = procs.find(x => /GPU/.test(x.name)), rend = procs.filter(x => /Renderer/.test(x.name)).sort((a, b) => (b.alloc.partition_alloc ?? 0) + (b.alloc.v8 ?? 0) - (a.alloc.partition_alloc ?? 0) - (a.alloc.v8 ?? 0))[0];
    return { gpu: gpu?.alloc, rend: rend?.alloc };
  };
  const mark = async (name, extra = {}) => {
    const s = await t.page.evaluate(async () => { try { const x = await player.stats(false); if (x.render) delete x.render.log; return x; } catch (e) { return { error: String(e) }; } });
    marks.push({ name, t: Date.now(), net: net(), stats: s, dump: await dump(), ...extra });
    console.log(p, name, JSON.stringify(net()));
  };
  try {
    await sleep(6000);
    await mark("idle");
    const url = new URL("/media/" + encodeURIComponent(FILM), t.base).href;
    await t.page.evaluate(async ([url, p, lean]) => {
      document.querySelector("#app").dataset.state = "playing";
      if (lean) await player.setLean(true); // WP_LEAN=1: the lean renderer
      if (player.path !== p) await player.setPath(p);
      await player.open({ url }, 300);
      await player.play();
    }, [url, p, !!process.env.WP_LEAN]);
    await mark("opened");
    if (PHASES.includes("steady")) { await sleep(STEADY_S * 1000); await mark("steady"); }
    if (PHASES.includes("pause")) { await t.page.evaluate(() => player.pause()); await sleep(20000); await mark("pause"); await t.page.evaluate(() => player.play()); await sleep(3000); }
    if (PHASES.includes("scrub")) {
      await mark("pre-scrub");
      for (const x of [600, 900, 1500, 300, 1800]) { await t.page.evaluate(x => { player.currentTime = x; }, x); await sleep(800); }
      await sleep(10000);
      await mark("scrub");
    }
    if (PHASES.includes("rates")) for (const r of [1.5, 2, 3]) {
      await t.page.evaluate(r => { player.playbackRate = r; }, r);
      await sleep(15000);
      await mark("rate" + r, { buffered: await t.page.evaluate(() => { const b = player.buffered, c = player.currentTime; for (let k = 0; k < b.length; k++) if (b.start(k) <= c + 0.1 && b.end(k) > c) return b.end(k) - c; return 0; }).catch(() => null) });
    }
    await t.page.evaluate(() => { player.playbackRate = 1; });
    if (PHASES.includes("back")) { await sleep(20000); await mark("back"); } // back at 1x after the rates (the decoder's heap, see renew)
    if (PHASES.includes("stop")) { await t.page.evaluate(() => { player.src = ""; }); await sleep(10000); await mark("stop"); }
  } finally {
    ps.kill(); clearInterval(netTimer);
    await t.close();
  }
  return { path: p, marks, netLog, samples: fs.readFileSync(samples, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) };
}

/** Values of one process kind in a time window: last (mean of the last 3 samples) and peak. */
function window(samples, from, to, kind, field) {
  const v = samples.filter(s => s.t >= from && s.t <= to).map(s => {
    const ps = s.procs.filter(x => kind === "all" ? true : x.type === kind);
    if (field === "adapter") return s.adapter;
    return kind === "renderer" ? Math.max(0, ...ps.map(x => x[field])) : ps.reduce((a, x) => a + x[field], 0);
  });
  if (!v.length) return { last: NaN, peak: NaN };
  const tail = v.slice(-3);
  return { last: Math.round(tail.reduce((a, x) => a + x, 0) / tail.length), peak: Math.round(Math.max(...v)) };
}

const all = [];
for (const p of PATHS) all.push(await runPath(p));
fs.writeFileSync(path.join(OUT, `mem-${LABEL}.json`), JSON.stringify(all));
for (const r of all) {
  console.log(`\n== ${r.path} (${LABEL})`);
  console.log("phase       rendPriv rendPWS | gpuPriv | gpuMem(all) adapter | MB net req abort | peaks rendPriv gpuMem");
  let prev = r.marks[0];
  for (const m of r.marks) {
    const from = prev === m ? m.t - 3000 : prev.t, w = f => window(r.samples, from, m.t + 500, f[0], f[1]);
    const rp = w(["renderer", "priv"]), rw = w(["renderer", "privWS"]), gp = w(["gpu-process", "priv"]), gl = w(["all", "gpuLocal"]), ad = w(["all", "adapter"]);
    const dn = { mb: ((m.net.bytes - prev.net.bytes) / 1048576).toFixed(0), req: m.net.requests - prev.net.requests, ab: m.net.aborted - prev.net.aborted };
    const rs = m.stats?.render?.counts ?? m.stats?.render ?? {};
    console.log(`${m.name.padEnd(11)} ${String(rp.last).padStart(8)} ${String(rw.last).padStart(7)} | ${String(gp.last).padStart(7)} | ${String(gl.last).padStart(11)} ${String(ad.last).padStart(7)} | ${String(dn.mb).padStart(6)} ${String(dn.req).padStart(3)} ${String(dn.ab).padStart(5)} | ${String(rp.peak).padStart(8)} ${String(gl.peak).padStart(6)}  drop ${rs.dropped ?? "-"}${m.buffered != null ? " ahead " + m.buffered.toFixed(1) : ""}`);
    prev = m;
  }
}
console.log("\nChrome's accounting at each mark (MB): renderer partition_alloc malloc v8 blink_gc webgl canvas | GPU process gpu shared_images dawn skia malloc");
for (const r of all) for (const m of r.marks) {
  const R = m.dump?.rend ?? {}, G = m.dump?.gpu ?? {}, f = v => String(Math.round(v ?? 0)).padStart(5);
  console.log(`${r.path.padEnd(9)} ${m.name.padEnd(10)} ${f(R.partition_alloc)}${f(R.malloc)}${f(R.v8)}${f(R.blink_gc)}${f(R.webgl)}${f(R.canvas)} | ${f(G.gpu)}${f(G["gpu/shared_images"])}${f(G["gpu/dawn"])}${f(G.skia)}${f(G.malloc)}`);
}
