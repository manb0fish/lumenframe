# Player architecture

How the player in this repository is built, and why. Background: [technical approach](web-player-technical-approach.md), [mpv HDR tone mapping](mpv-hdr-tone-mapping.md). Test results: [player testing](player-testing.md).

## 1. Decisions

| Decision | Reason |
|---|---|
| **Native `<video>` is the default path (D)** | Lowest power, hardware decoding, the browser's own A/V sync |
| **The user switches paths, the player only suggests** | Colors "looking off" is a judgment. After a failure the suggestion is hardware (C), from there software (A+B) |
| **Hardware pictures go to a WebGPU canvas, software ones as bitmaps** | A bitmap needs no GPU work at the refresh that shows it, so nothing another program does delays it. But beside the hardware decoder, handing over bitmaps while the view moved held Chrome up by 100 to 210 ms now and then (4K at 120 Hz); textures copied into a WebGPU canvas did not in any run. Software showed none either way and keeps bitmaps |
| **HDR output has a canvas of its own** | For HDR video on an HDR display, switched on by the user. A worker's `bitmaprenderer` canvas, which software SDR output uses, is cut at the page's white on screen, although its bitmaps hold more light (Chrome 159). So there the canvas is WebGPU's, in linear Display P3 with `toneMapping: extended` (`canvas/texture-queue.ts`), and the color map is mpv's as everywhere, ending at the display's peak and within its colors. The page cannot read that peak, the display's colors, its black or how bright its own white is, so the user sets them; with the black set, shadows are lifted to it, as mpv does with the value Windows gives. The colors are presets between sRGB and Display P3 (by the share of P3 a data sheet names) or the display's own primaries, which Windows' `dxdiag` prints and a field in the menu takes (`hdrScreen.gamut`; needed for exactly mpv's colors, as panels are seldom on the line between the two); the canvas stays in Display P3. ASS and text subtitles are sRGB, which every preset holds; PGS colors of HDR video are the display's own, as in mpv (`color/overlay.ts`). |
| **The hardware path recovers the decoded planes from Chrome's RGB** | Chrome hands over 8-bit RGB, never the planes. Undoing its conversion with constants measured on calibration clips, then running the software path's chain (mpv's chroma filter, matrix), halves the difference to mpv: 1.87 to 0.90 on 26 frames of HDR10, SDR and clips |
| **Dolby Vision profile 5 on the hardware path: the stream is declared YCgCo** | Chrome turns hardware frames into 8-bit RGB with the matrix the stream names, and clips. The planes of profile 5 are IPT; a YCbCr matrix clips 14 to 38% of the pixels, YCgCo 0.4 to 8% in most scenes. Where black is coded far from neutral chroma, YCgCo clips too, and the shader recovers those pixels |
| **Frame steps move the clock's hold value, not the player** | While paused, the renderer shows the frame that covers that value. Forward, the next frame is decoded already (2 ms). Back, video alone is read again from the key frame, and slots keep the frames before it for the next steps: 3 on hardware, in slots that are free while paused, 7 on software, which decodes slower (4K film on an i5-12500: 0.6 and 0.75 s, then 1 to 3 ms). The sound is refilled when playing goes on. The `<video>` element is sent to the middle of the frame wanted, by the times in the file |
| **A quarter turn is a change of coordinates in the last pass** | Everything up to the color map works on the picture as it is stored; the map's pass then reads it turned (`placeStored` in `core/view.ts`). No pass, no texture and no pixel more, and the turn a file asks for (phone recordings) is the same one. Subtitles are laid out as without the turn: dialogue upright, signs turned with the picture, or in a player turned back with all of it (`subsView`) |
| **Zoomed, only the visible part is scaled** | The scaler's weights are made for the rows and columns in the canvas, so the pixels are those of the whole picture at that size (`core/view.ts`), and no texture is larger than the canvas. HDR peaks are measured from the whole picture at its size without zoom, or the brightness would change with the part looked at. That is a second scaling pass per HDR frame (4K on the test VM: 4.2 to 7.5 ms of GPU time). While the view moves, no frames are drawn ahead: they would be thrown away at the next refresh. |
| **A new canvas size waits for the refresh** | A WebGPU canvas resized while it holds a drawn frame that is not yet on its way to the screen loses its texture before the commands that name it arrive, and Chrome ends the page's WebGPU, the second time for good. So a size is taken at the start of a refresh, once nothing was drawn in between and the GPU has done the last drawing (`render.worker.ts`, `takeView`) |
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
| `src/subs` | Subtitles: reading tracks and files, text cues, ASS through libass, PGS |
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

Every seek has an epoch; data of older epochs is discarded everywhere. While decoding towards the target, the key frame and then about four pictures per second are shown. A running seek is replaced only after it has shown something, or after 600 ms, so the picture follows the pointer while scrubbing. The software path skips frames nothing refers to, and in HEVC also those only skipped frames refer to: [hevc-plan.ts](../src/io/hevc-plan.ts) reads the reference lists in the slice headers and holds a B-frame back until the pictures after it show whether the target needs it. The 4K films measured need 25 to 50% of the pictures on the way. If a target is more than 3 s behind its key frame and FFmpeg decodes the video (HEVC, 10-bit H.264), it lands on the nearest key frame in the direction of travel instead (a target within a second of the current position has no direction: then the nearest key frame wins). With `seekMode = "exact"` it always goes to the target: 0.4 to 0.5 s in place of 0.1 s on an i5-12500 with key frames 10 s apart, where the fast seek is 2 s off on average. Each seek gets a new decoder; keeping the hardware decoder (flush, or reset and configure) was measured and gave no reliable gain.

### Decoders

| Content | Hardware path | Software path |
|---|---|---|
| HEVC | WebCodecs | FFmpeg WASM, frame threads, pointers into shared memory |
| H.264, 10 bits (4:2:0) | none: no hardware decodes it | FFmpeg WASM, a module of its own |
| AV1, VP9, H.264 with 8 bits | WebCodecs | WebCodecs software, `copyTo` into shared memory |

The two FFmpeg modules, `hevc.wasm` and `h264.wasm`, are built by [native/build.sh](../native/build.sh) from FFmpeg n9.1 and the patches beside it; only the one a file needs is loaded. Their pixel functions are WebAssembly SIMD; in the 10-bit H.264 decoder: motion compensation, weighted prediction, inverse transforms, deblocking and its boundary strengths. What is left is mostly parsing (half of the time and more). On the test machine, with 6 threads, it decodes 1080p at 290 to 410 frames a second and 4K at 110 (plain C: 170 to 230 and 61; Chrome's own software decoder with the copy into shared memory: 140 to 190 and 50), and seeks to the exact target took 20 to 40 % less time than with Chrome's.

Hardware frames go through WebGL without color conversion to 8-bit RGB. The shader turns that RGB back into planes, then they take the software path's passes (mpv's chroma filter at the stream's chroma position, the matrix, the color pipeline):

- Chrome converts with the matrix and range the stream names, but with scales and offsets of its own: they depend on the bit depth and, at 10 bits, on the matrix (BT.709 and BT.601 have chroma at code 514, BT.2020 at 512.5), not on the codec. They were measured on calibration clips of random codes, every fit within 8-bit rounding ([calclips.sh](../tools/web-lab/calclips.sh), [hwfit.py](../tools/web-lab/hwfit.py)); `chromeScale` in the renderer holds them.
- Luma is undone per pixel, chroma per 2x2 block and then one step back from Chrome's bilinear filter, as for Dolby Vision below.
- With limited range, Chrome clips codes below black and above white. Pixels with a clipped channel get the bounded pull toward gray (chroma code 512), which matters in dark scenes: on the SDR film it takes the mean from 0.92 to 0.64.
- HLG in HEVC: the SPS is rewritten to full range first (same matrix, BT.709 transfer for Chrome; the frames keep the stream's real colors, read from the SPS it replaces). HLG uses codes above white, which limited range would clip, and its rendering depends on the peak: on the HLG clip 2.48 against 1.03. Other formats keep limited range, which gives Chrome's 8 bits 14% more steps.

**Dolby Vision profile 5 on the hardware path.** Chrome hands over RGB, never the planes, so the planes are recovered:

1. [hevc-sps.ts](../src/io/hevc-sps.ts) rewrites the color description of every sequence parameter set, in the decoder configuration and in the packets, to YCgCo, full range. The result is byte for byte what FFmpeg's `hevc_metadata` filter writes. Chrome honors it (WebCodecs has no name for YCgCo; `matrix` reads `null`), and almost nothing leaves the RGB range.
2. [dovi-rpu.ts](../src/io/dovi-rpu.ts), a port of FFmpeg's RPU parser, reads each packet's metadata into the layout the software path gets from FFmpeg. Frames are matched to it by timestamp; a frame without one keeps the previous one, as in FFmpeg.
3. On the GPU, one pass undoes YCgCo with constants measured against FFmpeg's planes ([dvhw](../tools/web-lab/dvhw.mjs)): luma per pixel, chroma averaged over each 2x2 block. Chrome upsamples chroma bilinearly as if it were centered; the block average is that filter, [1/8 3/4 1/8] both ways, and one step back from it recovers the chroma plane (more steps amplify the 8-bit noise). From there the planes take the software path's passes: mpv's chroma filter at the stream's chroma position, then the reshaping.
4. Pixels with a clipped channel are recovered in the same pass, before chroma is averaged. Dolby Vision does not code gray at the middle of the chroma range: the RPU's chroma reshaping decides where it is, and it moves from scene to scene (in one streaming intro, black is coded at chroma 372 and 425 instead of 512, and YCgCo then puts green below 0 on every pixel of the background). From each RPU, `doviNeutral` solves for the chroma codes that reshape to gray. Of the codes that give the clipped RGB, the shader takes the one nearest to that gray, while each clipped channel stays on its side of the limit (a channel read as 0 was 0 or below). Two limits keep that pull off colors that are not gray (dark reds with green clipped were crushed toward black): luma may not go below the first luma pivot, the lowest code reshaping knows, and the move fades with the chroma distance it could not remove (exp(−q/2·32²), q in squared chroma codes). Then two passes refine the chroma samples near clipped pixels together: every pixel is luma plus a bilinear mix of four samples, so a sample is seen by 16 pixels, and least squares over the channels that were not clipped corrects what the per-pixel guess got wrong. Samples with no clipped pixel nearby keep the single step back from Chrome's filter.

Against mpv this gives a mean ΔE ITP of 0.6 to 0.85 on the test frames (2.2 on the most clipped frame found, saturated light in a streaming intro), against 1.95 for HDR10 on the same path. What is left is 8-bit noise (about 0.7 of a 10-bit code) and saturated pixels where a channel was clipped far beyond its limit (the bright cores of colored lights): nothing in the frame says how far. If a browser ignored the YCgCo description, the frames carry the matrix it used instead, and that one is undone (much more is clipped: ΔE 5 to 6 after recovery). MP4 sample entries `dvh1` and `dvhe` open as HEVC (mediabunny is patched at build time, see `vite.config.ts`).

**Time limits while loading.** A decoder that never delivers a picture would leave the player loading for ever. The decode worker reports how long it has had packets without delivering a frame. Loading fails with "The hardware decoder delivered no picture within 10 s" when that lasts 10 s and either more packets are waiting for the decoder or it took more than 32 (far more than reordering or FFmpeg's frame threads need). A slow network leaves the decoder without waiting packets, so it only delays. Workers that are not ready after 20 s fail too. The error then suggests the next path as any failure does: hardware to software, software to native.

### Color

A port of libplacebo's color map at mpv's defaults: chroma Lanczos, matrix or Dolby Vision reshaping, peak detection, smoothing with scene changes, tone curve with exposure and film response, gamut LUT, BT.1886 output, blue noise dither. Tone and gamut LUTs come from libplacebo's own C code in WASM. Scaling follows mpv: Hermite in linear light down, Lanczos up (with sigmoid for SDR).

Everything that changes per frame is in buffers, so no shader is compiled during playback. Drivers finish compiling at first use, so a warm-up draw runs before playback is declared ready.

## 5. Switching paths

The last picture stays on screen, the old engine is destroyed (a failed switch does not come back by itself: the error offers another path), the new one loads at the same position and continues in the same state. Two 4K decoders never run at once. Switching takes about 0.4 s to native and 1.2 to 2.4 s to the canvas paths.

An engine must leave nothing behind, because a long evening means many files and switches. Three rules, each found by a leak test:

- **FFmpeg's thread workers are ended one by one.** Emscripten does not export a way to end them, and Chrome keeps unfinished ones, with their memory, after their owner has closed. `decode.worker` records every thread worker it starts and terminates it.
- **A worker closes itself only when idle** ([shutdown.ts](../src/core/shutdown.ts)): nothing that may still start a child worker (an audio decoder, FFmpeg) may be under way. The main thread terminates a worker by force only after 9 s.
- **The audio context closes after the worklet has answered "stopped".** Otherwise Chrome keeps the node, and through it the whole engine. For the same reason a pending `requestVideoFrameCallback` is canceled and the MediaSource URL revoked.

## 6. Hidden tabs

Sound continues. Drawing stops at once, decoding after 20 s. On return the video restarts at the clock, 1.1 to 1.4 s after long absences, within 0.4 s after short ones. A file opened in a background tab plays at once on the canvas paths; on the native path Chrome postpones loading until the tab is shown.

## 7. Limits

- **HDR screens:** the canvas paths output SDR unless HDR output is switched on. The hardware path's pictures have 8 bits, which HDR shows more of than SDR does; the software path has 10. HDR output uses the standard renderer, not the lean one. Colors past Display P3 are mapped into it.
- **Subtitles:** embedded tracks are read from the file's index ([containers.ts](../src/subs/containers.ts); mediabunny does not expose them). A Matroska track without entries in the index is listed as not supported, and so are formats other than SRT, WebVTT, ASS/SSA, MP4 text and PGS.
- **Picture-in-picture:** native path only, without a turn by hand.
- **Video formats:** 4:2:0 on the software path. Dolby Vision enhancement layers and film grain synthesis are not supported.
- **Dolby Vision profiles 7 and 8:** the software path applies the RPU, as mpv does; the hardware path takes its brightness data for profile 8 with an HDR10 base, and applies it where it reshapes.
- **Requirements of the canvas paths:** WebGPU, WebCodecs, cross-origin isolation.
- **Licenses:** FFmpeg and libplacebo LGPL 2.1+, mediabunny MPL 2.0, Video.js Apache 2.0. Shipping HEVC and H.264 decoders may need patent advice.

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
