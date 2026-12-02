# Web player: technical approach

How to reach mpv-level precision and 4K performance in a browser. Based on prototypes and measurements, compared with [mpv-probe](../tools/mpv-probe/README.md) recordings. Background: [mpv architecture](mpv-architecture.md), [mpv HDR tone mapping](mpv-hdr-tone-mapping.md).

## 1. Conclusion

**It is feasible. Decode to exact 10-bit planes in shared memory, upload them as integer textures, and do all color work in WebGPU. Do not let the browser convert 10-bit frames.**

| Question | Answer | Evidence |
|---|---|---|
| Can WebGPU match mpv's color pipeline? | Yes | Final image mean ΔE ITP 0.007 to 0.013 from mpv, when imitating its 16-bit float truncation |
| Can Chrome give us exact 10-bit hardware frames? | **No** | Every path tested was 8-bit. Final image mean ΔE ITP 1.9, above 1 on 83% of pixels |
| Is exact software HEVC fast enough at 4K? | Yes on this machine | FFmpeg in WASM: 41 fps on the hardest HDR10 segment, bit-exact |
| Does the whole chain keep up? | Yes | 4K HDR10, 23.976 fps: 742 of 742 frames shown, 0 dropped |
| Does Dolby Vision profile 5 work? | Yes, only with exact planes | Metadata identical to mpv's. On the hardware path 16 to 38% of pixels have a channel stuck at 0 |

The main cost is CPU: software 4K HEVC uses most of a 6-thread machine, where hardware decoding would use almost none.

## 2. Test setup

- Chrome 158.0.8127.89, Edge 158.0.4370.45, Windows 11, RX 6600 XT, virtual machine with 6 threads of an i5-12500, 12 GB RAM, SDR display at about 40 Hz.
- Content: three 4K 23.976 fps 10-bit HEVC films (HDR10, Dolby Vision profile 5, SDR) at 11 to 19 Mbps on average, plus synthetic lossless clips. Frames of the films were deleted after testing.
- Reference: mpv-probe recordings. ΔE ITP of about 1 is the visibility threshold. The same mpv on D3D11 and Vulkan differs by up to 0.3 on single pixels.

## 3. Where frames lose precision

Test frame: a row with 570 distinct 10-bit codes. 570 means nothing is lost.

| Source | Access path | Levels left |
|---|---|---|
| Hardware HEVC, AV1, VP9 10-bit PQ | `importExternalTexture`, `copyExternalImageToTexture` (also into float textures), WebGL upload, 2D canvas (also float16), `createImageBitmap` | 231 |
| | `copyTo` RGBA | 161, clipped at white |
| | `copyTo` planes | refused (`format` is null) |
| Hardware HEVC 10-bit, HLG / SDR | `importExternalTexture` | 276 / 252 |
| **Software AV1, VP9 10-bit (WebCodecs)** | **`copyTo` planes** | **all; checked luma row identical to mpv's** |
| | `importExternalTexture` | 149, worse than hardware |
| Hardware H.264 8-bit | `copyTo` planes | identical on the checked rows |
| | WebGL / `importExternalTexture` | within 0.9 / 1.5 of 255 of my own conversion |
| Software HEVC in Chrome | | does not exist |
| **FFmpeg HEVC in WASM** | **pointer into shared memory** | **all; three planes of two 4K frames identical to mpv's** |

Why: in Chromium 158 only NV12 is imported without copying. Everything else is drawn into an 8-bit texture first. The source says so: "High bit depth formats should also use F16, but do not yet." ([code](https://chromium.googlesource.com/chromium/src/+/refs/tags/158.0.8127.89/third_party/blink/renderer/modules/webgpu/external_texture_helper.cc)). The comment was still in `main` on 2026-11-30. Asking for float textures or wide color spaces afterwards cannot restore the lost bits.

Edge gave the same results. Overriding `colorSpace` in the decoder configuration had no effect when the stream carries its own color description.

### What 8-bit costs on real content

HDR10 frame, hardware-decoded, read with the least lossy path (unconverted PQ through WebGL), then mapped with the same shaders:

| | Mean ΔE ITP | p99 | Max | Pixels above 1 |
|---|---|---|---|---|
| Exact planes, default precision | 0.28 | 1.02 | 1.46 | 1.3% |
| Hardware path | **1.93** | 5.13 | 23.5 | **83%** |

That frame uses 400 luma codes, which become 118. The large maximum is probably from the browser's simpler chroma upsampling and clipping at 0 and 1; I did not separate the causes.

For Dolby Vision profile 5 the hardware path is unusable. Planes are IPT, full range. Chrome treats them as BT.709 YCbCr and clips: 38% of pixels have a channel at 0 by default, 16% with a full-range override.

## 4. Options

| # | Approach | Precision | 4K HEVC speed here | Verdict |
|---|---|---|---|---|
| A | WASM software decode + WebGPU | Exact | 41 to 53 fps | **Primary for 10-bit HEVC** |
| B | WebCodecs software decode (AV1, VP9) + `copyTo` + WebGPU | Exact | Not measured at 4K | Primary for 10-bit AV1 and VP9 |
| C | WebCodecs hardware decode + WebGPU | 8-bit, ΔE 1.9 | 200 fps | Fallback for weak machines, and the normal path for 8-bit SDR |
| D | `<video>` / MSE, browser tone maps | Not under our control | Hardware | Fallback for battery and HDR passthrough |
| E | Local helper (native decode) streaming planes over localhost | Exact | Transport alone 42 to 55 fps | Optional, for CPUs too slow for A |
| F | Fix Chromium (float16 import for 10-bit) | About 11 bits near white | Hardware | Worth proposing upstream; would replace A over time |
| G | Own shell (Electron or patched Chromium) | Depends on F | Hardware | Only if leaving the plain web is acceptable |
| H | Recover low bits from several hardware decodes | Inexact | Multiplies decode work | Rejected, not tested |
| I | HEVC reconstruction in WebGPU, entropy decoding in WASM | Exact | Unknown | Research project, not a first version |

Plain `importExternalTexture`, a common suggestion for HDR video in WebGPU, is option C.

## 5. Recommended architecture

```
main thread     UI, input, MediaSession
decode worker   demux (mediabunny) -> decoder backend -> planes in SharedArrayBuffer
                  FFmpeg WASM + pthreads | WebCodecs software | WebCodecs hardware
audio worklet   master clock
render worker   OffscreenCanvas + WebGPU
                  planes (r16uint) -> chroma Lanczos -> matrix / DV reshape
                  -> peak detection -> color map -> scaler, dither -> canvas
LUT module      libplacebo tone_mapping.c + gamut_mapping.c as WASM (46 KB)
```

Choices that follow from the measurements:

1. **One frame interface, several backends:** `{planes, strides, bit depth, color metadata, side data, release()}`. The renderer never sees a `VideoFrame`, except for a separate 8-bit import path.
2. **Zero copies on the CPU.** Post pointers, hold decoder references until `writeTexture` returns, then release.
3. **Integer textures (`r16uint`, core WebGPU)** read with `textureLoad`. No optional feature is needed for input.
4. **Float32 where it costs little:** chroma in `rg32float`, gamut LUT in `rgba32float` (needs `float32-filterable`, or interpolate by hand, which gave the same error against mpv: mean 0.126 either way). `rgba16float` is fine for targets, but do not convert the image to 16f in the middle without a reason.
5. **Reuse libplacebo's C code for LUTs** instead of rewriting it. It reproduced mpv's tone LUT to 5e-10 and gamut LUT to 5e-7. The gamut LUT takes 150 ms single-threaded, so compute it off the render thread and only when the target or source gamut changes.
6. **Measure peaks on the same frame.** Upload and measure when a frame enters the queue. The result arrives long before presentation, so mpv's delayed mode is unnecessary.
7. **Pick the backend at startup** with a short decode benchmark, and switch down if the queue runs dry.

Requirements: HTTPS, and `Cross-Origin-Opener-Policy: same-origin` with `Cross-Origin-Embedder-Policy: require-corp` (threads need `SharedArrayBuffer`). Cross-origin media must then be served with CORS or CORP headers.

## 6. Precision of the WebGPU prototype

[`mpvgpu.mjs`](../tools/web-lab/proto/mpvgpu.mjs) takes planes and the parameters that mpv recorded. "Imitated" truncates to 16-bit float where mpv does on this GPU. "Precise" keeps float32.

| Final image vs mpv | Mean ΔE ITP | p99.9 | Max |
|---|---|---|---|
| Synthetic HDR10, imitated | 0.007 | 0.08 | 0.84 |
| HDR10 film, imitated | 0.013 | 0.22 | 1.46 (0.003% of pixels above 1) |
| Dolby Vision film, imitated | 0.013 | 0.24 | 0.73 |
| Synthetic HDR10, precise | 0.13 | 0.74 | 1.05 |
| HDR10 film, precise | 0.28 | 1.16 | 1.46 |
| Dolby Vision film, precise | 0.23 | 0.55 | 0.89 |

Use *imitated* to validate the port and *precise* in the product. The gap between them is mpv's truncation, so the precise mode should be the more accurate one. That is reasoning, not a measurement against an external reference. Edge gave the same synthetic result.

Peak detection, WGSL against mpv's measured values:

| | Worst difference in any of four values (PQ) |
|---|---|
| Synthetic | 7e-5 |
| HDR10 film | 2e-4 |
| Dolby Vision film | 1.2e-4 |

Workgroup counts match exactly; active workgroups differ by 13 of 32400 on the HDR10 film.

Not yet connected: the per-frame chain peak -> smoothing -> knee, exposure and tone LUT. Each end was verified separately, the middle uses recorded parameters. The CPU steps are documented in [HDR tone mapping](mpv-hdr-tone-mapping.md).

## 7. Performance at 4K

**WASM decode** (FFmpeg 9.1 HEVC, `-O3 -msimd128 -mrelaxed-simd -pthread`, frame threads, 1.16 MB):

| Content | Threads | fps |
|---|---|---|
| HDR10 film, 1800 s | 1 / 2 / 4 / 6 / 8 | 11.6 / 19.8 / 27.3 / 31.2 / 38.1 |
| HDR10 film, highest-bitrate segment (27 Mbps) | 6 / 8 | 34.3 / 41.1 |
| Dolby Vision film, highest-bitrate segment | 8 | 44.9 |
| SDR film, highest-bitrate segment | 8 | 53.1 |

For comparison, native FFmpeg from 1800 s, HDR10: 21 fps with 1 thread and 66 with 6 with assembly, 10 and 29 without. So WASM runs at about half the native assembly speed, and there is room to improve: FFmpeg has WASM SIMD only for the inverse transform and SAO. Slice threading is useless here (12 fps).

Earlier native measurements (36 and 7.6 fps) included seek overhead.

**GPU** (timestamp queries):

| Step | ms per frame |
|---|---|
| Plane upload, CPU side | 4.3 median during playback. 7.6 from shared memory, 16.5 from a normal buffer in an isolated test under load |
| Chroma, merge, color map: separate passes, 32f | 2.4 |
| Same, fused into two passes | 1.4 |
| To a 4K canvas | 3.8 |
| Peak detection | 0.7 (readback 3 ms after submission in isolation, 9.5 median during playback) |

**End to end** (decode, shared memory, upload, peak reduction, color map, 4K canvas):

| Content | Threads | Shown | Dropped | Decode stalls | Startup |
|---|---|---|---|---|---|
| HDR10, highest-bitrate segment, 30 s | 8 | 742 | 0 | 0 | 1.0 s |
| Same, 20 s | 5 | 501 | 0 | 0 | 0.9 s |
| Dolby Vision, highest-bitrate segment, 20 s | 8 | 482 | 0 | 0 | 0.9 s |
| HDR10 in Edge, 15 s | 8 | 382 | 0 | 0 | 1.0 s |

The test used fixed color parameters, no audio, no scaler, dither or subtitles. Presentation lateness of up to 29 ms matches the display's 25 ms refresh.

At 4K60 this decoder would be too slow on this machine. Use option C or E there.

Pitfalls met: mapped staging buffers were far slower than `writeTexture` (148 ms wall against 8), and `wasm-opt` hangs on this machine unless `BINARYEN_CORES=1`. The prototype reserves 1.6 GB of WASM memory, which is more than it should need and must be tuned.

## 8. By content type

| Content | Decode | Notes |
|---|---|---|
| HEVC 10-bit HDR10, SDR | A | Hardware C loses precision on SDR 10-bit too |
| Dolby Vision profile 5 | A | `dvh1` is refused by WebCodecs and MSE in both browsers. FFmpeg WASM returns the RPU, byte-identical to mpv's, plus parsed metadata. Reshaping in WGSL verified |
| Dolby Vision profile 8 | A | Expected to work, base layer and the same reshaping. Not tested |
| Dolby Vision profile 7 | A, base layer only | Enhancement layer not tested |
| HDR10+ | A | FFmpeg exposes it as side data. Not tested in the browser |
| HLG | A | Decode is the same. The HLG OOTF is not in the prototype |
| AV1, VP9 10-bit | B | Exact planes, but confirm 4K speed |
| H.264, 8-bit | C | Use `copyTo` planes for exactness, or NV12 import |

Pivot comparisons in Dolby Vision must use the exact 32-bit float bits; the prototype emits them as bit patterns.

## 9. Output

- **SDR:** render to a `bgra8unorm` or `rgba16float` canvas and dither to 8 bits ourselves. The browser treats the canvas as sRGB or Display P3, while mpv's SDR output follows BT.1886, so the final encoding and the black level need a deliberate choice. Do not copy mpv's BT.1886 values into an sRGB canvas unchecked.
- **HDR:** the available route is an `rgba16float` canvas with `toneMapping: {mode: "extended"}` in `display-p3` or `srgb-linear`, both accepted here. `rec2100-pq` and `rec2020` canvases and `rgb10a2unorm` were rejected. The display's real headroom is not exposed by stable APIs, so use a user setting first. The ColorWeb group has [proposals](https://github.com/w3c/ColorWeb-CG) for headroom on WebGPU import, canvas and video.
- **Consequence:** mpv's "target peak" control can be reproduced on HDR screens only as well as the browser reports and respects headroom.

## 10. Risks

| Risk | Handling |
|---|---|
| CPU load, heat and battery with A | Startup benchmark, C or D as a user-visible "efficient" mode |
| Safari and Firefox not tested | Feature-detect WebGPU, `float32-filterable` and shared memory. Relaxed SIMD may need a second build. Their own hardware paths have reported 10-bit and metadata bugs |
| Chrome fixes or changes import behavior | Run [`paths.mjs`](../tools/web-lab/paths.mjs) on each release; it detects the change |
| HEVC patents for a shipped software decoder | Get legal advice; this does not arise when the browser decodes |
| Licenses | FFmpeg and libplacebo are LGPL 2.1 or later, mediabunny MPL 2.0. Keep modules replaceable |
| WASM memory and mobile limits | Cap frame threads and queue depth, offer 1080p |
| Same-origin isolation breaks third-party embeds | Plan hosting for it early |

## 11. Roadmap

1. **Reference renderer.** Turn the prototype into a library. Connect peak, smoothing, curve and exposure. Regression-test against mpv-probe recordings with `compare`, at first `rgb`, then each later stage.
2. **Decode core.** FFmpeg WASM worker with seek, flush and memory tuning. Then hand-written SIMD for interpolation, the largest remaining gap.
3. **Player.** Audio clock, queue, pacing, subtitles, scaler and dither.
4. **Backends and selection:** AV1/VP9 software, 8-bit hardware path, then the fallback modes.
5. **HDR output** on a real HDR display, then Safari and Firefox.
6. **Propose the float16 import fix** to Chromium. If it lands, hardware decoding becomes close to exact and A a fallback for the rest.

## 12. Not verified

- Any HDR display or wide-gamut output, and Safari, Firefox, mobile and other GPUs.
- Film frames beyond one HDR10 and one Dolby Vision frame in the prototype. The mpv-probe data behind it covered more.
- Plane exactness for AV1 and VP9 beyond one luma row, and their 4K software speed.
- The helper in option E beyond raw transport speed. Options F, G, H and I beyond reading code.
- Power use, long sessions, seeking, 4K60, network streaming, and lower-end CPUs.
- HLG, HDR10+, Dolby Vision profiles 7 and 8 in the browser.

## 13. Reproduce

Code is in [`tools/web-lab`](../tools/web-lab/README.md). It contains no film frames.

## Sources

- Chromium: [external_texture_helper.cc at 158.0.8127.89](https://chromium.googlesource.com/chromium/src/+/refs/tags/158.0.8127.89/third_party/blink/renderer/modules/webgpu/external_texture_helper.cc), [WebGPU HDR intent](https://groups.google.com/a/chromium.org/g/blink-dev/c/rBQIRHUEAe8), [HDR explainer](https://github.com/ccameron-chromium/webgpu-hdr/blob/main/EXPLAINER.md), [WebGPU in Chrome 121](https://developer.chrome.com/blog/new-in-webgpu-121), [129](https://developer.chrome.com/blog/new-in-webgpu-129), [131](https://developer.chrome.com/blog/new-in-webgpu-131)
- Specifications: [WebGPU](https://www.w3.org/TR/webgpu/), [WebCodecs](https://www.w3.org/TR/webcodecs/), [ColorWeb-CG](https://github.com/w3c/ColorWeb-CG)
- [WebCodecs browser bugs collected by Mediabunny](https://www.remotion.dev/docs/mediabunny/webcodecs-bugs), [WebCodecs performance talk](https://w3c.github.io/media-production-workshop/talks/slides/paul-adenot-webcodecs-performance/) (copy costs of 4K P010)
- Projects: [mediabunny](https://github.com/Vanilagy/mediabunny), [libmedia](https://github.com/zhaohappy/libmedia), [FFmpeg](https://ffmpeg.org/), [libplacebo](https://code.videolan.org/videolan/libplacebo)
