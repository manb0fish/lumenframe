// node dvhw.mjs FILE TIME OUT
// One key frame of FILE (in WP_FILM_DIR) through the hardware decoder, read back unconverted through WebGL (dvhw.html),
// with several color space overrides, plus FFmpeg's 10-bit planes of the same frame (OUT/ref.yuv). Compare with dvhw.py.
// To test a color description written into the stream itself, make the file with FFmpeg's hevc_metadata filter first, e.g.
//   ffmpeg -ss 600 -i FILM -t 6 -map 0:v:0 -c copy -tag:v hvc1 -bsf:v hevc_metadata=matrix_coefficients=8:video_full_range_flag=1 out.mp4
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { run, serve } from "./cdp.mjs";
import { FILMS_DIR, TC } from "./where.mjs";

const [film, t, out] = process.argv.slice(2), FF = `${TC}/msys64/ucrt64/bin/ffmpeg.exe`;
fs.mkdirSync(out, { recursive: true });
const { srv, port } = await serve(import.meta.dirname, { mounts: { "/media/": FILMS_DIR + "/", "/node_modules/": import.meta.dirname + "/../../node_modules/" /* the player's own mediabunny */ }, onPost: (p, b) => fs.writeFileSync(`${out}/${p.split("/").pop()}.raw`, b) });
let r;
try { r = await run(`http://localhost:${port}/dvhw.html?` + new URLSearchParams({ f: "/media/" + encodeURIComponent(film), t }), { browser: "chrome", headless: false, timeout: 120000, args: ["--disable-features=CalculateNativeWinOcclusion"] }); } catch (e) { r = { err: e.message }; }
srv.close();
fs.writeFileSync(`${out}/result.json`, JSON.stringify(r, null, 1));
// The same frame from FFmpeg. In a short MP4 cut (use TIME 0.5) the key frame lies before 0 by the edit list and FFmpeg would skip it: take the first frame, ignoring the edit list.
const mp4 = /\.(mp4|mov)$/i.test(film), at = mp4 ? ["-ignore_editlist", "1"] : ["-ss", String(r.variants?.none?.frameTs / 1e6)];
if (r.variants?.none) execFileSync(FF, ["-v", "error", "-y", ...at, "-i", `${FILMS_DIR}/${film}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "yuv420p10le", `${out}/ref.yuv`]);
console.log(JSON.stringify(r).slice(0, 3000));
process.exit(0);
