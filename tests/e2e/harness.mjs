// Starts the production build in a real browser with a throwaway profile.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { counters, faults } from "../../server/media.mjs";
import { serve } from "../../server/serve.mjs";

const ROOT = path.join(import.meta.dirname, "..", "..");
// Machine-specific settings: environment variables, else tests/local.json (not in the repository, see tests/local.example.json).
const local = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "local.json"), "utf8")); } catch { return {}; } })();
/** Folder with the tools built for testing: FFmpeg, mpv-probe, clips (see tools/mpv-probe). */
export const TOOLCHAIN = process.env.WP_TOOLCHAIN ?? local.toolchain ?? path.join(os.homedir(), "mpv-build");
/** Folder with your own films; the dev and test servers serve it as /media/. */
export const FILM_DIR = process.env.WP_FILM_DIR ?? local.filmDir ?? path.join(os.homedir(), "Downloads", "media");
/** File names of three 4K films in FILM_DIR: HDR10, Dolby Vision profile 5, SDR 10-bit. Tests leave out the ones not set. */
export const FILMS = Object.fromEntries(Object.entries(local.films ?? {}).filter(([k, v]) => ["hdr10", "dv", "sdr", "dv8", "hdr10plus"].includes(k) && v));
process.env.MEDIA_DIRS ??= [FILM_DIR, path.join(ROOT, "tests", "media")].join(";");
export const FFMPEG = [process.env.WP_FFMPEG, path.join(TOOLCHAIN, "msys64", "ucrt64", "bin", "ffmpeg.exe")].find(f => f && fs.existsSync(f)) ?? "ffmpeg";
export const PATHS = ["native", "hardware", "software"];
/** WP_LEAN=1 (or true, yes): the lean renderer. Any value used to turn it on, WP_LEAN=0 too. */
export const LEAN = /^(1|true|yes)$/i.test(process.env.WP_LEAN ?? "");

export async function launch({ browser = process.env.BROWSER ?? "chrome", headless = process.env.HEADED !== "1", width = 1280, height = 800, args = [], viewport, autoplay = true, page: pageName = "/", mounts = {}, onPost } = {}) {
  let server = await serve({ root: process.env.WP_DIST ?? path.join(ROOT, "dist"), allowFaults: true, mounts, onPost }); // WP_DIST: another build (A/B tests)
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wp-test-"));
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: browser === "edge" ? "msedge" : "chrome", headless, viewport: viewport === undefined ? { width, height } : viewport, // viewport null: the window's own size (with --window-size, --force-device-scale-factor) // Playwright normally switches background throttling off; real users have it
    ignoreDefaultArgs: ["--mute-audio", "--hide-scrollbars", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling"],
    args: ["--no-first-run", "--disable-sync", ...(autoplay ? ["--autoplay-policy=no-user-gesture-required"] : []), ...args],
  });
  // WP_TEST='{"pacing":{"lock":true}}' runs any test with player test switches set (tests that set their own replace them)
  if (process.env.WP_TEST) await ctx.addInitScript(x => { globalThis.__lumenframeTest = JSON.parse(x); }, process.env.WP_TEST);
  const page = ctx.pages()[0] ?? await ctx.newPage(), errors = [];
  page.on("pageerror", e => errors.push("pageerror: " + e.message));
  page.on("console", m => { if (m.type() === "error" && !/Failed to load resource|favicon/.test(m.text())) errors.push("console: " + m.text().slice(0, 300)); });
  page.on("crash", () => errors.push("page crashed"));
  await page.goto(`http://localhost:${server.port}${pageName}`);
  await page.waitForFunction(() => globalThis.player);
  const base = `http://localhost:${server.port}`;
  return {
    page, ctx, base, errors, profile,
    /** Takes the server away for a while, like a lost network. */
    async outage(ms) {
      const port = server.port;
      server.close();
      await sleep(ms);
      server = await serve({ port, root: process.env.WP_DIST ?? path.join(ROOT, "dist"), allowFaults: true, mounts, onPost });
    },
    faults: async f => { Object.assign(faults, f); return { faults, counters }; }, // the server runs in this process
    async close() {
      await ctx.close().catch(() => {});
      server.close();
      for (let k = 0; k < 5; k++) { try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(300); } }
    },
  };
}
/** A run whose arguments fit no case checks nothing: an error, where several tests said "PASSED 0". */
export function some(cases, what = "case") { if (!cases.length) throw new Error(`no ${what} fits these arguments: ${process.argv.slice(2).join(" ")}`); return cases; }
export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Opens a file on a path, paused at a position. Returns load time in ms. WP_LEAN=1: the lean renderer (render-lean.worker.ts). */
export function open(page, name, pathId, start = 0) {
  return page.evaluate(async ([url, p, t, lean]) => {
    const t0 = performance.now();
    document.querySelector("#app").dataset.state = "playing";
    player.pause();
    if (player.lean !== lean) await player.setLean(lean);
    if (player.path !== p) { player.src = ""; await player.setPath(p); }
    await player.open({ url: new URL(url, location.href).href }, t);
    return performance.now() - t0;
  }, ["/media/" + encodeURIComponent(name), pathId, start, LEAN]);
}
export const state = page => page.evaluate(() => ({ t: player.currentTime, paused: player.paused, ended: player.ended, seeking: player.seeking, ready: player.readyState, path: player.path, error: player.error?.message ?? null, dur: player.duration }));
export const stats = (page, log = false) => page.evaluate(async l => { const s = await player.stats(l); if (s.render?.log) s.render.log = Array.from(s.render.log); return s; }, log);

/** Installs event and main-thread recorders in the page. */
export function record(page) {
  return page.evaluate(() => {
    const r = globalThis.rec = { events: [], long: [], t0: performance.now() };
    for (const t of ["play", "playing", "pause", "waiting", "seeking", "seeked", "ended", "error", "notice", "pathchange", "loadstart", "emptied", "ratechange"])
      player.addEventListener(t, e => r.events.push([Math.round(performance.now()), t, +player.currentTime.toFixed(3), e.detail?.message]));
    new PerformanceObserver(l => { for (const e of l.getEntries()) r.long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: "longtask" });
  });
}
export const percentile = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN; };

/** The part of a presentation log after absolute time at (ms). Empty if nothing new was shown. */
export function since(log, at) { let k = log.length; while (k >= 3 && log[k - 2] > at) k -= 3; return log.slice(k); }
/** Smoothness of a presentation log (triples pts, absolute ms, media clock). Judge a stretch of it with usable(). */
export const usable = (q, seconds) => q.frames >= 5 * seconds && Number.isFinite(q.avMean) && Number.isFinite(q.gapMax); // no frames have no gaps, and passed
export function smoothness(log, fps = 23.976) {
  const n = log.length / 3, gaps = [], err = [], skipped = [], back = [];
  for (let k = 1; k < n; k++) {
    const dp = log[3 * k] - log[3 * k - 3], dt = log[3 * k + 1] - log[3 * k - 2];
    if (dp <= 0) { back.push(k); continue; }
    gaps.push(dt);
    err.push(dt - dp * 1000);
    const frames = Math.round(dp * fps);
    if (frames > 1) skipped.push([+log[3 * k].toFixed(3), frames - 1]);
  }
  const off = Array.from({ length: n }, (_, k) => (log[3 * k + 2] - log[3 * k]) * 1000);
  return { frames: n, skippedFrames: skipped.reduce((s, x) => s + x[1], 0), skipped: skipped.slice(0, 8), backwards: back.length, gapMax: +Math.max(...gaps).toFixed(1), gapP99: +percentile(gaps, 0.99).toFixed(1), over100: gaps.filter(g => g > 100).length,
    judderP99: +percentile(err.map(Math.abs), 0.99).toFixed(1), avMean: +(off.reduce((s, v) => s + v, 0) / n).toFixed(2), avP1: +percentile(off, 0.01).toFixed(1), avP99: +percentile(off, 0.99).toFixed(1) };
}
