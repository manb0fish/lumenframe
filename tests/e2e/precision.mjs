// The final image of the WebGPU paths against mpv (mpv-probe), per pixel, as color difference (delta E ITP, 1 = threshold of visibility).
// node tests/e2e/precision.mjs [case filter] [--hdr=brighter|mpv|WHITE,GAMMA]   films and generated clips; film frames are
// deleted afterwards. --hdr: the HDR cases with that output (a preset of color/params.ts HDR_OUTPUTS, or custom: 150,gamma2.4),
// mpv given the same target; then the output switched while paused: the frame on screen drawn again, and back to the same picture.
// --hdr=screen:WHITE,PEAK[,BLACK[,GAMUT]] (cd/m2): HDR output on an HDR display (params.ts HdrScreen; Chrome is told it has one), in
// Display P3 with mpv's target the same: --target-prim=display-p3 --target-peak=PEAK, compared by the light each stands for. GAMUT: the
// display's colors, a preset (srgb, p3-80, p3-90) or its primaries as x/y/x/y..., red green blue white; mpv's --target-gamut.
// --deband: debanding on both sides (mpv's --deband; ours with mpv's PRNG seed for the first frame it renders, 1) and mpv's
// 16-bit float rounding emulated (test switch emulate): mpv renders debanded chroma to a 16-bit float texture, a step of 1/8
// of a code at 8 bits, which ours keeps in 32-bit float; without it the 8-bit H.264 clip was 0.44 mean, 1.33 p99 off (with it
// 0.08, 0.47). Limits: software p99 2.5, hardware 0.5 more. On films with top-left chroma (UHD) mpv's own rounding is the floor:
// debanded chroma lands exactly on the 16-bit grid, where its filter's float noise at the rows it copies drops a step (half a
// code at 10 bits; mpv against an exact model of itself on a film crop: Cb p99 0.5 code, max 1; ours matches the model), so p99
// came to 0.8-2.4, part of it pixels exactly 3 codes from the mean of their samples (color/deband.ts); the hardware path debands planes recovered from Chrome's 8-bit RGB (one film at 1.70 against 1.33).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { screenPrimaries } from "../../src/color/params.ts";
import { FILM_DIR, FILMS, launch, open, sleep, some, TOOLCHAIN } from "./harness.mjs";

const args = process.argv.slice(2), filter = args.find(a => !a.startsWith("--")), HDR = args.find(a => a.startsWith("--hdr="))?.slice(6), DEBAND = args.includes("--deband");
const PRESETS = { brighter: { white: 100, transfer: "gamma2.2" }, mpv: { white: 80, transfer: "gamma2.2" } }; // as HDR_OUTPUTS
const SCREEN = HDR?.startsWith("screen:") ? (([white, peak, black = 0, gamut = "p3"]) => ({ white: Number(white), peak: Number(peak), black: Number(black), gamut: gamut.includes("/") ? gamut.split("/").map(Number) : gamut }))(HDR.slice(7).split(",")) : null;
const SPEC = SCREEN ? { white: SCREEN.white, transfer: "pq" } : !HDR ? null : PRESETS[HDR] ?? (([w, t]) => ({ white: Number(w), transfer: t }))(HDR.split(","));
if (SPEC && !SCREEN && !(SPEC.white >= 40 && SPEC.white <= 400 && /^(bt\.1886|gamma(1\.8|2\.0|2\.2|2\.4|2\.6))$/.test(SPEC.transfer))) throw new Error("--hdr: brighter, mpv or WHITE,GAMMA (150,gamma2.4)");
/** The output for HDR video in the page: a preset by name, or custom "white,gamma". */
const setHdr = (page, h) => page.evaluate(([h, screen]) => { if (screen) { player.hdrScreen = screen; player.hdrDisplayOn = true; } else if (h.includes(",")) { const [w, t] = h.split(","); player.hdrCustom = { white: Number(w), transfer: t }; } else player.hdrOutput = h; }, [h, h === HDR ? SCREEN : null]);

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
  ["h264 8-bit clip", CLIPS, "h264_8.mkv", 1, ["software", "hardware"]], // 10 bits: FFmpeg, no hardware decoder
  ["h264 10-bit clip", CLIPS, "h264_10.mkv", 1, ["software"]], ["h264 10-bit pq clip", CLIPS, "h264_10pq.mkv", 1, ["software"]],
  // banding (tools/mpv-probe/build/mkdeband.py): steps of 1 code (8-bit) and 2 (10-bit) in ramps and a radial gradient, detail, edges
  ["sdr deband clip, 8-bit", CLIPS, "deband8.mkv", 1, ["software", "hardware"]], ["deband 10-bit hdr10 clip", CLIPS, "deband10.mkv", 1, ["software", "hardware"]],
].filter(c => c[2] && (!filter || c[0].includes(filter)) && (!HDR || !c[0].startsWith("sdr") && !c[0].startsWith("h264"))); // presets leave SDR as it is
some(CASES);

fs.mkdirSync(WORK, { recursive: true });
process.env.MEDIA_DIRS = `${MEDIA};${CLIPS}`;
const b = await launch({ ...(SCREEN ? { args: ["--force-color-profile=scrgb-linear"] } : {}), onPost: (p, d) => (p.endsWith("/0") ? fs.writeFileSync : fs.appendFileSync)(path.join(WORK, "ours.raw"), d) });
const rows = [];
let failed = 0;
for (let [label, dir, file, t, paths, hwLimit = 1.5] of CASES) for (const p of paths) {
  try {
    // "no YCgCo": Dolby Vision 5 as a browser would show it that ignores the color description the hardware path writes
    await b.page.evaluate(([x, env, db]) => { globalThis.__lumenframeTest = { ...env, noYcgco: x, ...(db ? { debandSeed: 1, emulate: true } : {}) }; player.deband = db; }, [p.includes("no YCgCo"), JSON.parse(process.env.WP_TEST ?? "{}"), DEBAND]);
    await setHdr(b.page, HDR ?? "reference");
    await open(b.page, file, p.split(",")[0], t);
    await b.page.evaluate(() => { globalThis.__lumenframeTest = {}; });
    const r = await b.page.evaluate(async () => {
      const c = await player.engine.capture(0, 0, true);
      for (let k = 0; k * 4e6 < c.data.byteLength; k++) await fetch("/post/" + k, { method: "POST", body: new Uint8Array(c.data, k * 4e6, Math.min(4e6, c.data.byteLength - k * 4e6)) });
      return { w: c.width, h: c.height, pts: c.pts };
    });
    const rec = path.join(WORK, "rec");
    fs.rmSync(rec, { recursive: true, force: true });
    execFileSync("python", [path.join(ROOT, "tools/mpv-probe/mpvprobe.py"), "run", rec, path.join(dir, file), "--frames", "0", "--stages", "mapped", "--", `--start=${(r.pts - 0.004).toFixed(4)}`, "--length=0.5", "--hr-seek=yes", ...(SPEC ? [`--target-trc=${SPEC.transfer}`, `--target-peak=${SCREEN?.peak ?? SPEC.white}`, ...(SCREEN ? ["--target-prim=display-p3", ...(SCREEN.gamut === "p3" ? [] : [`--target-gamut=${screenPrimaries(SCREEN.gamut)}`]), `--target-contrast=${SCREEN.black ? Math.round(SCREEN.peak / SCREEN.black) : "inf"}`] : [])] : []), ...(DEBAND ? ["--deband"] : [])], { stdio: "pipe", timeout: 90000 }); // mpv hung once at its end
    const out = execFileSync("python", [path.join(import.meta.dirname, "precision.py"), rec, path.join(WORK, "ours.raw"), r.w, r.h, r.pts, ...(SPEC ? [SPEC.transfer, SPEC.white] : [])].map(String)).toString().trim();
    // an HDR display shows the shadows and saturated colors that Chrome's 8 bits lost, which an SDR output darkens and cuts
    if (SCREEN && hwLimit > 1.5) hwLimit = 6;
    rows.push({ case: label, t, path: p, ...(HDR ? { hdr: HDR } : {}), ...(DEBAND ? { deband: true } : {}), limit: p === "hardware" ? hwLimit : undefined, ...JSON.parse(out) });
    console.log(JSON.stringify(rows.at(-1)));
  } catch (e) { failed++; console.log(label, t, p, "FAILED", String(e.stderr ?? e.message).slice(-400)); }
}
fs.rmSync(WORK, { recursive: true, force: true });
// the preset switched while paused (hardware path, an HDR10 clip): the frame on screen is drawn again for it, and switching
// back gives the same picture as before
if (HDR && !SCREEN && (!filter || "hdr10 clip".includes(filter))) {
  await b.page.evaluate(() => { player.hdrOutput = "reference"; });
  await open(b.page, "hdr10_p3_1000.mkv", "hardware", 1);
  const look = () => b.page.evaluate(async () => { const s = await player.stats(); const c = await player.engine.capture(64, 36, true); return { outMax: s.render?.map?.outputMax ?? null, px: Array.from(new Float32Array(c.data), v => Math.round(v * 1e5)) }; });
  const before = await look();
  await setHdr(b.page, HDR); await sleep(500);
  const switched = await look();
  await b.page.evaluate(() => { player.hdrOutput = "reference"; }); await sleep(500);
  const back = await look();
  const same = back.px.length === before.px.length && back.px.every((v, i) => v === before.px[i]), moved = switched.px.some((v, i) => v !== before.px[i]);
  const ok = same && moved && (SPEC.white === 203 || switched.outMax !== before.outMax) && back.outMax === before.outMax; // the white sets the tone map
  rows.push({ case: "live switch", hdr: HDR, ok, outMax: [before.outMax, switched.outMax, back.outMax], same, moved });
  console.log(JSON.stringify(rows.at(-1)));
  if (!ok) failed++;
}
// debanding switched while paused (software path, the 8-bit banding clip): the frame on screen is drawn again with it, and
// switching it off gives the same picture as before
if (DEBAND && (!filter || "sdr deband clip, 8-bit".includes(filter))) {
  await b.page.evaluate(() => { globalThis.__lumenframeTest = { debandSeed: 1 }; player.deband = false; });
  await open(b.page, "deband8.mkv", "software", 1);
  const look = () => b.page.evaluate(async () => { const s = await player.stats(); const c = await player.engine.capture(0, 0, false); return { deband: s.render?.deband ?? null, px: Array.from(new Uint8Array(c.data)) }; });
  const before = await look();
  await b.page.evaluate(() => { player.deband = true; }); await sleep(800);
  const on = await look();
  await b.page.evaluate(() => { player.deband = false; }); await sleep(500);
  const back = await look();
  const same = back.px.length === before.px.length && back.px.every((v, i) => v === before.px[i]), moved = on.px.filter((v, i) => v !== before.px[i]).length / on.px.length;
  const ok = same && moved > 0.2 && on.deband && !before.deband && !back.deband;
  rows.push({ case: "live deband switch", ok, deband: [before.deband, on.deband, back.deband], same, moved: +moved.toFixed(3) });
  console.log(JSON.stringify(rows.at(-1)));
  if (!ok) failed++;
  await b.page.evaluate(() => { globalThis.__lumenframeTest = {}; });
}
// The no-YCgCo case only has to show the colors roughly: Chrome then clips a third of the pixels
// landed on the frame that covers the asked time: mpv is run at our frame's time, so a wrong landing alone would pass
const bad = rows.filter(r => !r.case.startsWith("live ") && (!r.same_frame || !(r.pts <= r.t + 1e-3 && r.t - r.pts < 0.0425) || (r.path === "software" ? r.mean > 0.5 || r.p99 > (DEBAND ? 2.5 : 1.1) : r.mean > (r.path.includes("no YCgCo") ? (SCREEN ? 15 : 12) : r.limit ?? 1.5) + (DEBAND ? 0.5 : 0))));
if (bad.length || failed || b.errors.length) process.exitCode = 1;
console.log("page errors:", b.errors, bad.length || failed || b.errors.length ? `FAILED ${bad.length + failed}` : `PASSED ${rows.length}`);
fs.mkdirSync(path.join(ROOT, "tests/results"), { recursive: true });
fs.writeFileSync(path.join(ROOT, `tests/results/precision${HDR ? "-" + HDR.replace(/[,:/]/g, "-") : ""}${DEBAND ? "-deband" : ""}.json`), JSON.stringify(rows, null, 1));
await b.close();
