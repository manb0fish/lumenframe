// The hardware path's Dolby Vision parsing against FFmpeg (the decoder mpv uses), frame by frame:
//   RPU metadata: src/io/dovi-rpu.ts against ffprobe's dump of every field
//   color rewrite: src/io/hevc-sps.ts against FFmpeg's hevc_metadata filter, on the film's own parameter sets
// node tests/e2e/dovi-rpu.mjs [frames per position, default 48]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALL_FORMATS, EncodedPacketSink, FilePathSource, Input } from "mediabunny";
import { RpuParser, findRpu } from "../../src/io/dovi-rpu.ts";
import { rewriteHvcc, rewritePacket, YCGCO_FULL } from "../../src/io/hevc-sps.ts";
import { nalUnits } from "../../src/io/nal.ts";
import { FFMPEG, FILM_DIR, FILMS } from "./harness.mjs";

const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/, "ffprobe$1"), N = Number(process.argv[2] ?? 48);
if (!FILMS.dv) { console.log("no Dolby Vision film configured (tests/local.json)"); process.exit(0); }
const file = path.join(FILM_DIR, FILMS.dv);
const input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS });
const track = await input.getPrimaryVideoTrack(), config = await track.getDecoderConfig(), sink = new EncodedPacketSink(track);
const hvcc = new Uint8Array(config.description.buffer ?? config.description, config.description.byteOffset ?? 0, config.description.byteLength);
const lengthSize = (hvcc[21] & 3) + 1, duration = await input.computeDuration();
let bad = 0, frames = 0;
const fail = (...a) => { bad++; if (bad < 12) console.log("FAIL", ...a); };

// --- RPU: several positions, N frames each, parsed from the key frame on as a decoder would ---
const rat = s => { const [a, b] = s.split("/").map(Number); return a / b; };
for (const at of [0.02, 0.2, 0.4, 0.5, 0.65, 0.8, 0.97].map(f => f * duration)) {
  const parser = new RpuParser(), mine = new Map();
  let p = await sink.getKeyPacket(at), k = 0;
  const t0 = p.timestamp;
  for (; p && k < N + 8; p = await sink.getNextPacket(p), k++) {
    const nal = findRpu(p.data, lengthSize);
    if (nal && !parser.parse(nal)) fail("parse", p.timestamp);
    mine.set(Math.round(p.timestamp * 1000), { v: parser.values(), h: parser.header });
  }
  const json = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_frames", "-read_intervals", `${t0}%+#${N}`, "-of", "json", file], { maxBuffer: 1 << 28 }).toString());
  for (const f of json.frames) {
    const sd = f.side_data_list?.find(s => s.side_data_type === "Dolby Vision Metadata"), m = mine.get(Math.round(Number(f.pts_time) * 1000));
    if (!sd) continue;
    frames++;
    if (!m?.v) { fail("no values", f.pts_time); continue; }
    const v = m.v, cs = 2 ** -sd.coef_log2_denom, ps = 2 ** -sd.bl_bit_depth, near = (a, b, what) => { if (Math.fround(b) !== a) fail(what, f.pts_time, a, Math.fround(b)); };
    if (m.h.profile !== sd.vdr_rpu_profile || m.h.coefLog2Denom !== sd.coef_log2_denom) fail("header", f.pts_time);
    sd.ycc_to_rgb_matrix.split(" ").forEach((q, i) => near(v[3 + i], rat(q), "ycc"));
    sd.rgb_to_lms_matrix.split(" ").forEach((q, i) => near(v[12 + i], rat(q), "lms"));
    sd.ycc_to_rgb_offset.split(" ").forEach((q, i) => near(v[i], rat(q), "offset"));
    near(v[21], sd.source_min_pq / 4095, "min pq"); near(v[22], sd.source_max_pq / 4095, "max pq");
    sd.components.forEach((c, k) => {
      const o = 32 + 168 * k, piv = c.pivots.split(" ").map(Number);
      if (v[o] !== piv.length) fail("pivot count", f.pts_time);
      piv.forEach((x, i) => near(v[o + 1 + i], ps * x, "pivot"));
      c.pieces.forEach((pc, i) => {
        const g = o + 12 + 4 * i;
        if (pc.mapping_idc === 0) pc.poly_coef.split(" ").map(Number).forEach((x, j) => near(v[g + j], Math.fround(x) * cs, "poly"));
        else {
          near(v[g], Math.fround(pc.mmr_constant) * cs, "mmr constant");
          if (v[g + 3] !== pc.mmr_order) fail("mmr order", f.pts_time);
          (Array.isArray(pc.mmr_coef) ? pc.mmr_coef.flat() : String(pc.mmr_coef).split(" ").map(Number)).forEach((x, j) => near(v[o + 44 + 21 * i + j], Math.fround(x) * cs, "mmr"));
        }
      });
    });
  }
  console.log(`at ${at.toFixed(0)} s: ${json.frames.length} frames compared`);
}

// --- color rewrite: must give the same SPS as FFmpeg's hevc_metadata filter ---
// The film's first SPS: from the configuration record, else from the first key packet (streams with parameter sets in band)
const key = await sink.getKeyPacket(0);
const rewritten = new Uint8Array(rewriteHvcc(hvcc, YCGCO_FULL).length > 23 ? rewriteHvcc(hvcc, YCGCO_FULL) : rewritePacket(key.data, lengthSize, YCGCO_FULL));
const mySps = hvcc[22] ? (() => { let p = 23; for (let a = 0; a < rewritten[22]; a++) { const t = rewritten[p] & 63, n = (rewritten[p + 1] << 8) | rewritten[p + 2]; p += 3; for (let k = 0; k < n; k++) { const len = (rewritten[p] << 8) | rewritten[p + 1]; if (t === 33) return rewritten.subarray(p + 2, p + 2 + len); p += 2 + len; } } return null; })()
  : [...nalUnits(rewritten, lengthSize)].find(n => ((n[0] >> 1) & 63) === 33) ?? null;
const theirs = (() => {
  const tmp = path.join(os.tmpdir(), `wp-sps-${process.pid}.hevc`);
  execFileSync(FFMPEG, ["-v", "error", "-y", "-i", file, "-frames:v", "1", "-map", "0:v:0", "-c", "copy", "-bsf:v", "hevc_metadata=matrix_coefficients=8:colour_primaries=1:transfer_characteristics=1:video_full_range_flag=1", "-f", "hevc", tmp]);
  const b = fs.readFileSync(tmp);
  fs.rmSync(tmp);
  return b;
})();
// SPS of FFmpeg's Annex B output
const sps = (() => { const d = theirs; for (let i = 0; i + 4 < d.length; i++) if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1 && ((d[i + 3] >> 1) & 63) === 33) { let e = i + 3; while (e + 3 < d.length && !(d[e] === 0 && d[e + 1] === 0 && (d[e + 2] === 1 || (d[e + 2] === 0 && d[e + 3] === 1)))) e++; return d.subarray(i + 3, e); } return null; })();
const same = sps && mySps && sps.length === mySps.length && sps.every((b, i) => b === mySps[i]);
console.log("SPS rewrite:", same ? "identical to FFmpeg's hevc_metadata" : "DIFFERENT", sps?.length, mySps?.length);
if (!same) bad++;
input.dispose();
console.log(bad ? `FAILED ${bad} (${frames} frames)` : `PASSED: ${frames} frames, every value identical`);
process.exit(bad ? 1 : 0);
