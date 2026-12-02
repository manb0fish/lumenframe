# Changelog

## Unreleased

- Time limit for the first picture on the hardware and software paths: a decoder that has had packets for 10 s without delivering a picture ends loading with an error that names it, and the player suggests the next path (hardware → software, software → native). A slow network does not count. Workers that are not ready after 20 s fail the same way (was 45 s).
- New test `first-picture`.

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
