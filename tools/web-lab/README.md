# web-lab

Experiments behind [the technical approach](../../docs/web-player-technical-approach.md). Research code: it reads the test toolchain folder (`WP_TOOLCHAIN`, default `%USERPROFILE%\mpv-build`) and your films (`WP_FILM_DIR`, default `Downloads\media`), and the pages are driven by throwaway Chrome profiles through `cdp.mjs`.

On the machine where the experiments ran, a working copy with the installed packages and built WASM is in `<toolchain>\web\lab`; run the scripts there. In a fresh copy, run `npm install` first and build `wasm/` with the portable MSYS2 (`build.sh` expects FFmpeg n9.1 in `web/ref/ffmpeg`).

| Script | What it measures |
|---|---|
| `caps.mjs` | WebGPU, codecs and canvas support |
| `paths.mjs`, `paths_report.py` | How many of 570 10-bit levels survive each way of reading a frame |
| `swdec.mjs` | FFmpeg HEVC in WASM: speed, threads, raw planes for comparison |
| `hwbench.mjs`, `hwrgb.mjs`, `hwcmp.py` | Hardware decode speed, and its error against mpv |
| `dvhw.mjs`, `dvhw.py` | A Dolby Vision 5 key frame through the hardware decoder, against FFmpeg's planes: clipping, Chrome's YCgCo constants, its chroma filter |
| `calclips.sh`, `hwfit.py` | Chrome's conversion of hardware frames, measured: calibration clips of random codes per codec, bit depth, matrix and range, captured with `dvhw.mjs`, fitted channel by channel |
| `dvrpu.mjs`, `dvclip.py` | Recovery of pixels Chrome clipped, offline: its conversion simulated on FFmpeg's planes (checked against a `dvhw` capture), methods scored against the true planes |
| `proto/mpvgpu.mjs` | The WebGPU color pipeline |
| `proto/run.mjs`, `proto/cmp.py` | Run it on an mpv-probe recording and report ΔE ITP per stage |
| `proto/peak.mjs`, `proto/perf.mjs` | Peak detection against mpv, GPU and upload times |
| `lp.mjs` | libplacebo's tone and gamut LUTs in WASM against mpv's |
| `e2e.mjs` | Decode to 4K canvas, paced, with dropped frame counts |
| `lo.mjs` | Localhost streaming speed |

Example, with a full mpv-probe recording in `REC` (stages `planes,rgb,tone-mapped,linear-out,mapped` at least):

```powershell
node proto/run.mjs REC 24 out/proto "emu=1"
```

```powershell
python proto/cmp.py REC 24 out/proto
```

In Git Bash, set `MSYS_NO_PATHCONV=1`, or arguments such as `/media/x.mkv` are rewritten. Recordings of films contain frames of them: delete them afterwards and do not commit them.

`mpvgpu.mjs` handles planar 4:2:0 only, uses recorded color parameters, and lacks HLG, scaling, dithering and the step from live peak measurements to curve parameters.
