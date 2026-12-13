// The final image of the WebGPU paths against mpv (mpv-probe), per pixel, as color difference (delta E ITP, 1 = threshold of visibility).
// node tests/e2e/precision.mjs [case filter]   films and generated clips; film frames are deleted afterwards
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FILM_DIR, FILMS, launch, open, TOOLCHAIN } from "./harness.mjs";

const ROOT = path.join(import.meta.dirname, "..", ".."), WORK = path.join(TOOLCHAIN, "web", "rec", "precision"), MEDIA = FILM_DIR, CLIPS = path.join(TOOLCHAIN, "clips");
const CASES = [
  ["hdr10 film", MEDIA, FILMS.hdr10, 1800.3, ["software", "hardware"]], ["hdr10 film", MEDIA, FILMS.hdr10, 620, ["software", "hardware"]],
  // Dolby Vision 5: a bright scene, then dark shadows where the browser's conversion drives green below zero at 66% of the
  // pixels (hardware: brightness and chroma not both observable there; recovery takes the mean from 11 to 3.2: limit 4)
  ["dolby vision film", MEDIA, FILMS.dv, 720, ["software", "hardware", "hardware, no YCgCo"]], ["dolby vision film", MEDIA, FILMS.dv, 1170, ["software", "hardware", "hardware, no YCgCo"], 4],
  // the streaming service's intro: a logo on black coded far from neutral chroma (hardware: every background pixel clipped),
  // then saturated ribbons (about half of the pixels clipped; recovery brings the mean to 2.2: limit 3)
  ["dolby vision intro, logo", MEDIA, FILMS.dv, 2.5, ["software", "hardware"]], ["dolby vision intro, ribbons", MEDIA, FILMS.dv, 4, ["software", "hardware"], 3],
  // dynamic metadata: Dolby Vision 8.1 level 1 on the hardware path (a dark scene was lifted by 11 delta I without it), HDR10+
  // with libplacebo's max and average PQ Y from the histogram (without them, frames measured, up to 7 delta E off on both paths)
  ["dolby vision 8.1 film", MEDIA, FILMS.dv8, 3675.5, ["software", "hardware"]], ["dolby vision 8.1 film", MEDIA, FILMS.dv8, 1837.7, ["software", "hardware"]],
  ["hdr10+ film", MEDIA, FILMS.hdr10plus, 1548, ["software", "hardware"]], ["hdr10+ film", MEDIA, FILMS.hdr10plus, 1161, ["software", "hardware"]],
  ["sdr 10-bit film", MEDIA, FILMS.sdr, 1801, ["software", "hardware"]],
  ["hdr10 clip", CLIPS, "hdr10_p3_1000.mkv", 1, ["software", "hardware"]], ["hdr10 clip, no metadata", CLIPS, "hdr10_nometa.mkv", 1, ["software", "hardware"]],
  ["hlg clip", CLIPS, "hlg.mkv", 1, ["software", "hardware"]], ["sdr clip", CLIPS, "sdr.mkv", 1, ["software", "hardware"]],
  ["av1 10-bit pq clip", CLIPS, "av1_10.mkv", 1, ["software", "hardware"]], ["vp9 10-bit pq clip", CLIPS, "vp9_10.mkv", 1, ["software", "hardware"]],
  ["h264 8-bit clip", CLIPS, "h264_8.mkv", 1, ["software", "hardware"]],
].filter(c => c[2] && (!process.argv[2] || c[0].includes(process.argv[2])));

fs.mkdirSync(WORK, { recursive: true });
process.env.MEDIA_DIRS = `${MEDIA};${CLIPS}`;
const b = await launch({ onPost: (p, d) => (p.endsWith("/0") ? fs.writeFileSync : fs.appendFileSync)(path.join(WORK, "ours.raw"), d) });
const rows = [];
let failed = 0;
for (const [label, dir, file, t, paths, hwLimit = 1.5] of CASES) for (const p of paths) {
  try {
    // "no YCgCo": Dolby Vision 5 as a browser would show it that ignores the color description the hardware path writes
    await b.page.evaluate(([x, env]) => { globalThis.__lumenframeTest = { ...env, noYcgco: x }; }, [p.includes("no YCgCo"), JSON.parse(process.env.WP_TEST ?? "{}")]);
    await open(b.page, file, p.split(",")[0], t);
    await b.page.evaluate(() => { globalThis.__lumenframeTest = {}; });
    const r = await b.page.evaluate(async () => {
      const c = await player.engine.capture(0, 0, true);
      for (let k = 0; k * 4e6 < c.data.byteLength; k++) await fetch("/post/" + k, { method: "POST", body: new Uint8Array(c.data, k * 4e6, Math.min(4e6, c.data.byteLength - k * 4e6)) });
      return { w: c.width, h: c.height, pts: c.pts };
    });
    const rec = path.join(WORK, "rec");
    fs.rmSync(rec, { recursive: true, force: true });
    execFileSync("python", [path.join(ROOT, "tools/mpv-probe/mpvprobe.py"), "run", rec, path.join(dir, file), "--frames", "0", "--stages", "mapped", "--", `--start=${(r.pts - 0.004).toFixed(4)}`, "--length=0.5", "--hr-seek=yes"], { stdio: "pipe" });
    const out = execFileSync("python", [path.join(import.meta.dirname, "precision.py"), rec, path.join(WORK, "ours.raw"), r.w, r.h, r.pts].map(String)).toString().trim();
    rows.push({ case: label, t, path: p, limit: p === "hardware" ? hwLimit : undefined, ...JSON.parse(out) });
    console.log(JSON.stringify(rows.at(-1)));
  } catch (e) { failed++; console.log(label, t, p, "FAILED", String(e.stderr ?? e.message).slice(-400)); }
}
fs.rmSync(WORK, { recursive: true, force: true });
// The no-YCgCo case only has to show the colors roughly: Chrome then clips a third of the pixels
// landed on the frame that covers the asked time: mpv is run at our frame's time, so a wrong landing alone would pass
const bad = rows.filter(r => !r.same_frame || !(r.pts <= r.t + 1e-3 && r.t - r.pts < 0.0425) || (r.path === "software" ? r.mean > 0.5 || r.p99 > 1.1 : r.mean > (r.path.includes("no YCgCo") ? 12 : r.limit ?? 1.5)));
if (bad.length || failed || b.errors.length) process.exitCode = 1;
console.log("page errors:", b.errors, bad.length || failed || b.errors.length ? `FAILED ${bad.length + failed}` : `PASSED ${rows.length}`);
fs.mkdirSync(path.join(ROOT, "tests/results"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "tests/results/precision.json"), JSON.stringify(rows, null, 1));
await b.close();
