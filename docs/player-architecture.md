# Player architecture

How the player in this repository is built, and why. Background: [technical approach](web-player-technical-approach.md), [mpv HDR tone mapping](mpv-hdr-tone-mapping.md). Test results: [player testing](player-testing.md).

## 1. Decisions

| Decision | Reason |
|---|---|
| **Native `<video>` is the default path (D)** | Lowest power, hardware decoding, the browser's own A/V sync |
| **The user switches paths, the player only suggests** | Colors "looking off" is a judgment. After a failure the suggestion is hardware (C), from there software (A+B) |
| **Exception: Dolby Vision profile 5 suggests software directly** | Its hardware path cannot show correct colors at all |
| **Video.js v10 for the interface, own engine behind its media contract** | v10 separates UI, state and media cleanly: any element with the `HTMLMediaElement` members works. We get controls, keyboard, accessibility and fullscreen, and keep full control of playback |
| **mediabunny for files and WASM audio decoders** | Reads everything we need, E-AC-3, DTS and TrueHD decode in its workers |
| **Own fMP4 writer, own audio clock, own renderer** | These decide sync, seeking and precision, and needed control that libraries did not give |

## 2. Overview

```
<video-player> <video-skin>            Video.js v10: controls, keyboard, state
  <precision-video>                    src/player/media.ts    media contract, path switching
     |
     +- NativeEngine                   src/native/            path D
     |    direct:  <video src>
     |    MSE:     remux.worker -> fMP4 -> SourceBuffers      video repackaged, audio passed through or decoded to FLAC
     |
     +- CanvasEngine                   src/canvas/            paths C and A+B
          io.worker       reads the file, decodes audio into a shared ring
          audio.worklet   plays the ring, publishes the clock
          decode.worker   FFmpeg WASM | WebCodecs software | WebCodecs hardware
          render.worker   uploads, measures, color maps, presents (OffscreenCanvas + WebGPU)
```

The main thread only coordinates. A busy page cannot interrupt sound or picture on the canvas paths.

| Folder | Content |
|---|---|
| `src/core` | Engine interface, shared clock, channel mapping, time stretching |
| `src/io` | Probing, fMP4, FLAC, decode timestamps, HEVC and container HDR metadata |
| `src/color` | Port of libplacebo's CPU logic, WGSL, renderer |
| `src/native`, `src/canvas` | The two engines |
| `native` | C sources of the WASM modules, build script |
| `server` | Development and production server with byte ranges and simulated network faults |

## 3. Native path

Order of attempts: the file directly, if `canPlayType` says "probably" and the first audio track is wanted. Otherwise Media Source Extensions. If direct playback then fails, Media Source Extensions again.

- **Audio the browser cannot decode becomes FLAC** with verbatim subframes: lossless, sample exact, 68 lines of code. The media element does sync, volume and speed as usual. All three films need this (E-AC-3 5.1).
- **Buffer rule:** buffered video must always end at a key frame. Appending over half a group of pictures makes Chrome drop frames it still reports as buffered, and the picture freezes while the sound goes on. So runs never overlap, an abandoned run is cut back to its last key frame, nothing is kept ahead of a new run, and eviction cuts only at key frames. The scrub and seek tests found this.
- Decode timestamps are derived from presentation order with a lookahead of 17 frames.

## 4. Canvas paths

### Clock

Audio is the master. The worklet publishes (context time, media time) after every 128 samples through a sequence lock. The main thread publishes where context time 0 was *audible*, from `getOutputTimestamp()`, median filtered. The threads agree on an offset between their clocks with a handshake: `performance.timeOrigin` differs between threads after the system clock is corrected, which happened during testing (3.5 s). Any thread can then compute the media time heard at any moment, including the next display refresh. mediabunny's example player uses `currentTime`, which ignores the output latency (about 32 ms here).

- Nothing to play: the worklet stops the clock, so picture and sound stay together.
- No audio track, or one that ends early: silence keeps the clock running.
- Pause, resume and seek fade over 128 samples, so nothing clicks.
- Speed: WSOLA in the I/O worker, pitch is kept.

### Presentation

Each display refresh picks the frame for the time of the *next* refresh, up to half a refresh early. Frames that are too late are dropped before upload. Peak detection runs at upload time, so the result belongs to the same frame.

### Seeking

Every seek has an epoch; data of older epochs is discarded everywhere. While decoding towards the target, the key frame and then about four pictures per second are shown. A running seek is replaced only after it has shown something, or after 600 ms, so the picture follows the pointer while scrubbing. The software path skips frames nothing refers to. If the target is more than 3 s behind its key frame, it lands on the nearest key frame in the direction of travel instead (a target within a second of the current position has no direction: then the nearest key frame wins). Each seek gets a new decoder; keeping the hardware decoder (flush, or reset and configure) was measured and gave no reliable gain.

### Decoders

| Content | Hardware path | Software path |
|---|---|---|
| HEVC | WebCodecs | FFmpeg WASM, frame threads, pointers into shared memory |
| AV1, VP9, H.264 | WebCodecs | WebCodecs software, `copyTo` into shared memory |

Hardware frames go through WebGL without color conversion to 8-bit RGB, then through the same color pipeline.

**Time limits while loading.** A decoder that never delivers a picture would leave the player loading for ever. The decode worker reports how long it has had packets without delivering a frame. Loading fails with "The hardware decoder delivered no picture within 10 s" when that lasts 10 s and either more packets are waiting for the decoder or it took more than 32 (far more than reordering or FFmpeg's frame threads need). A slow network leaves the decoder without waiting packets, so it only delays. Workers that are not ready after 20 s fail too. The error then suggests the next path as any failure does: hardware to software, software to native.

### Color

A port of libplacebo's color map at mpv's defaults: chroma Lanczos, matrix or Dolby Vision reshaping, peak detection, smoothing with scene changes, tone curve with exposure and film response, gamut LUT, BT.1886 output, blue noise dither. Tone and gamut LUTs come from libplacebo's own C code in WASM. Scaling follows mpv: Hermite in linear light down, Lanczos up (with sigmoid for SDR).

Everything that changes per frame is in buffers, so no shader is compiled during playback. Drivers finish compiling at first use, so a warm-up draw runs before playback is declared ready.

## 5. Switching paths

The last picture stays on screen, the old engine is destroyed, the new one loads at the same position and continues in the same state. Two 4K decoders never run at once. Switching takes about 0.4 s to native and 1.2 to 2.4 s to the canvas paths.

An engine must leave nothing behind, because a long evening means many files and switches. Three rules, each found by a leak test:

- **FFmpeg's thread workers are ended one by one.** Emscripten does not export a way to end them, and Chrome keeps unfinished ones, with their memory, after their owner has closed. `decode.worker` records every thread worker it starts and terminates it.
- **A worker closes itself only when idle** ([shutdown.ts](../src/core/shutdown.ts)): nothing that may still start a child worker (an audio decoder, FFmpeg) may be under way. The main thread terminates a worker by force only after 9 s.
- **The audio context closes after the worklet has answered "stopped".** Otherwise Chrome keeps the node, and through it the whole engine. For the same reason a pending `requestVideoFrameCallback` is canceled and the MediaSource URL revoked.

## 6. Hidden tabs

Sound continues. Drawing stops at once, decoding after 20 s. On return the video restarts at the clock, 1.1 to 1.4 s after long absences, within 0.4 s after short ones. A file opened in a background tab plays at once on the canvas paths; on the native path Chrome postpones loading until the tab is shown.

## 7. Limits

- **HDR screens:** the canvas paths output SDR only. Use native there.
- **Subtitles:** embedded tracks are not read (mediabunny does not expose them).
- **Picture-in-picture:** native path only.
- **Rotated video** (phone recordings): native path only. Pixel aspect ratios work everywhere.
- **Video formats:** 4:2:0 on the software path. Dolby Vision enhancement layers and film grain synthesis are not supported.
- **Requirements of the canvas paths:** WebGPU, WebCodecs, cross-origin isolation.
- **Licenses:** FFmpeg and libplacebo LGPL 2.1+, mediabunny MPL 2.0, Video.js Apache 2.0. Shipping an HEVC decoder may need patent advice.

## 8. Run it

```powershell
npm run dev
```

```powershell
npm run build
```

```powershell
npm run serve
```

`npm run dev` serves on port 5173, `npm run serve` serves the build on port 8080. Both list the files in `Downloads\media`; set `MEDIA_DIRS` for other folders. Rebuilding the WASM modules: [native/build.sh](../native/build.sh).
