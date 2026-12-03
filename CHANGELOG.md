# Changelog

## v0.2 (December 2026)

The hardware path now gets close to the software path's colors, Dolby Vision profile 5 included.

### Player

- **Hardware path: planes instead of Chrome's RGB.** Chrome hands hardware frames over as 8-bit RGB. The shader now undoes Chrome's conversion and runs the software path's chroma filter and matrix. Chrome's conversion was measured on calibration clips: it differs from the textbook by bit depth and, at 10 bits, by matrix. HLG in HEVC is rewritten to full range first, so codes above white survive. Against mpv on 26 frames of HDR10, SDR and clips: mean ΔE ITP 1.87 → 0.90 (HDR10 film 1.62 → 1.05, SDR film 2.00 → 0.64), better on every frame.
- **Dolby Vision profile 5 on the hardware path.** The stream's color description is rewritten to YCgCo, which Chrome's conversion almost never clips, and the planes are recovered from that RGB, chroma included, before the same reshaping as on the software path. The metadata comes from a port of FFmpeg's RPU parser. Against mpv: mean ΔE ITP 0.60 and 0.82 on the test frames.
- **Clipped pixels are recovered.** Where Chrome clipped a channel, the shader takes the codes nearest to gray that give the same RGB, each clipped channel on its side of the limit. For Dolby Vision, gray comes from each RPU's chroma reshaping, a luma floor and a fade keep the pull off colors that are not gray, and two joint steps refine the chroma samples. A streaming service's intro, whose black is coded far from neutral chroma, shows black instead of dark red (40.5 → 0.39); the saturated frame after it 8.2 → 2.2.
- Time limit for the first picture on the hardware and software paths: a decoder that has had packets for 10 s without delivering a picture ends loading with an error that names it, and the player suggests the next path (hardware → software, software → native). A slow network does not count. Workers that are not ready after 20 s fail the same way (was 45 s).
- MP4 files with Dolby Vision sample entries (`dvh1`, `dvhe`) open on every path.
- Dolby Vision profile 5 on the native path now suggests the hardware path; the canvas paths show no notice.

### Tests and tools

- New tests `first-picture` and `dovi-rpu`; unit tests for the SPS rewrite, the RPU parser, gray solving and Chrome's measured conversion (62 in all). `precision` covers both paths on every film and clip, the Dolby Vision intro, and a hardware limit of 1.5 (was 2.5).
- Test switches in `__lumenframeTest`: `hwPlanes` (0: Chrome's RGB as in v0.1), `recovery`, `noYcgco`.
- Lab tools: `calclips.sh` and `hwfit.py` measure Chrome's conversion; `dvrpu.mjs` and `dvclip.py` simulate it and score recovery methods offline. `dvhw.mjs` serves the player's own mediabunny and runs with window occlusion off.

### Known issues

- The hardware path's extra passes cost a little smoothness at 4K: 0.2 % to 0.5 % of frames skipped in 60 s runs (v0.1: 0.07 % to 0.14 %).
- Chrome's conversion was measured with one GPU and Chrome version (AMD RX 6600 XT, Chrome 158). Another one could differ slightly; `calclips.sh` and `hwfit.py` measure it again.
- On the hardware path, saturated Dolby Vision light clipped far above white keeps an error (2.2 on the most clipped frame found).
- Dolby Vision profiles 7 and 8: the hardware path shows the base layer without the RPU. No such file was tested.
- In one embedded Chromium 156 (a desktop app's built-in browser), the software path's FFmpeg decoder did not start. Chrome 158 is not affected.
- After fast seeking at 2x on 4K (hardware path), the picture can trail the sound for under a second.
- The canvas paths output SDR; use the native path on HDR screens.
- Embedded subtitles are not shown; picture-in-picture and rotated video work on the native path only.
- Only Chrome on Windows has been tested.

## v0.1 (December 2026)

First release.

### Player

- Three playback paths behind one Video.js v10 interface: **native** (the browser's `<video>`, default), **hardware** (WebCodecs hardware decoding) and **software** (FFmpeg HEVC in WebAssembly with threads, or WebCodecs software decoding for AV1, VP9 and H.264).
- The hardware and software paths color-map with a port of libplacebo at mpv's defaults: chroma upsampling, Dolby Vision profile 5 reshaping, HDR peak detection, tone and gamut mapping, BT.1886 output, blue-noise dithering. The software path matches mpv to a mean ΔE ITP of 0.06 to 0.27.
- The player suggests a path change and never switches by itself: native failure suggests hardware, hardware failure suggests software, Dolby Vision profile 5 suggests software at once.
- Native path: plays files directly or through Media Source Extensions; audio the browser cannot decode (E-AC-3, DTS, TrueHD) is decoded by mediabunny and passed on as lossless FLAC.
- Canvas paths: audio is the master clock (AudioWorklet with a shared ring buffer); speed changes keep the pitch (WSOLA); seeking shows pictures while you drag the seek bar.
- Hidden tabs: sound goes on, drawing stops at once, decoding after 20 s.

### Tested

Chrome on Windows, with three 4K films and generated clips. Summary (details in [docs/player-testing.md](docs/player-testing.md)):

- 10 to 40 minute playback runs: 0.03 % to 0.15 % of frames skipped on the canvas paths, no audio underruns, memory flat.
- Sound compared sample by sample with FFmpeg: no jumps, damage or gaps.
- A/V offset within ±45 ms on the canvas paths, also after seeks, pauses and speed changes.
- Seek-bar scrubbing with the mouse: playback resumes after 0.2 to 1.8 s (median).
- 40 minutes of random use through the interface without a problem; nothing left behind after hundreds of file and path changes.

### Known issues

- On the hardware and software paths there is no time limit for the first picture. If a decoder never delivers one, the player keeps loading without an error or a suggestion to switch. Seen once in about 100 hardware-path loads in testing, not reproduced. A time limit is planned for the next version.
- In one embedded Chromium 156 (a desktop app's built-in browser), the software path's FFmpeg decoder did not start, and the player reported an error after 45 s. Chrome 158 is not affected; the cause is unknown.
- After fast seeking at 2x on 4K (hardware path), the picture can trail the sound for under a second.
- The canvas paths output SDR; use the native path on HDR screens.
- Embedded subtitles are not shown; picture-in-picture and rotated video work on the native path only.
- Only Chrome on Windows has been tested.
