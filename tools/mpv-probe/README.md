# mpv-probe

A patched mpv that records, for every frame, what the renderer knew, what it decided, and the pixels at each step. Use it as the reference when developing our own player.

| | |
|---|---|
| Based on | mpv `6a981983`, libplacebo `01097db3` (the revisions described in [docs](../../docs/mpv-hdr-tone-mapping.md)), FFmpeg 9.1 |
| Binary | `%USERPROFILE%\mpv-build\dist\mpv.com` (or `MPV_PROBE`) (standalone, about 185 MB, not in this repository) |
| Renderer | `--vo=gpu-next` only |
| Tested on | D3D11 and Vulkan, AMD RX 6600 XT, Windows 11 |

## Quick start

```powershell
python tools\mpv-probe\mpvprobe.py run rec\a video.mkv --frames 0,100-200:10
```

```powershell
python tools\mpv-probe\mpvprobe.py show rec\a
```

| Command | Purpose |
|---|---|
| `run OUT FILE [-- mpv options]` | Record. Options after `--` go to mpv, e.g. `-- --tone-mapping=bt.2390 --target-peak=600 --target-trc=pq` |
| `show DIR [--frame N]` | Per-frame summary, or one full record |
| `pixel DIR X Y --frame N` | Follow one pixel through every stage |
| `compare A B` | Match frames by PTS, report ΔE ITP per stage and differing parameters. Exit code 0 only if all are within `--tolerance` |
| `verify DIR` | Decode and color map the frame independently in Python, and check every step against the recording |
| `png DIR STAGE OUT.png` | Preview (linear stages clip at 203 cd/m²) |

Needs Python with numpy, plus Pillow for `png`.

A full recording of a 640x360 frame is about 33 MB, and about 1.2 GB for a 4K frame. Choose `--frames` and `--stages` accordingly.

## What is rendered

By default frames go to an **offscreen 32-bit float target**, so results do not depend on the display, window size or swapchain, and are not dithered.

- The target color space comes only from `--target-*` options. Unset, HDR becomes BT.709 / BT.1886 at 203 cd/m².
- `run` sets `--hdr-reference-white=203`, because mpv otherwise follows Windows' SDR brightness.
- `run` disables OSD, subtitles, frame dropping and user configuration.
- `--size WxH` scales (aspect preserved, centered). The default is the video's own size.

mpv options added by the patch:

| Option | Default | Meaning |
|---|---|---|
| `--probe-dir` | | Output directory; enables recording |
| `--probe-frames` | `all` | `5`, `10-20`, `10-20:2`, `100-`, comma separated |
| `--probe-stages` | `output` | Comma list of stages, `all` or `none` |
| `--probe-target` | `offscreen` | `swapchain` renders normally (the `output` stage is then unavailable) |
| `--probe-size` | `native` | `WxH` for the offscreen target |
| `--probe-shaders`, `--probe-luts` | `yes` | Save generated GLSL and LUTs |

Frames are numbered as rendered, starting at 0. After a seek, the numbering continues.

## Output format

```
run.json            versions, GPU API, display
frames.jsonl        one JSON object per recorded frame
f000123/*.npy       images of frame 123
luts/gamut_*.npy    gamut LUTs, indexed [hue][chroma][intensity]
shaders/*.glsl      every shader, named by the signature in "passes"
```

`.npy` is a short text header followed by raw little-endian data, so it is easy to read in JavaScript too. Stage images are `float32`, shape `(height, width, 4)`.

| Stage | Content |
|---|---|
| `planes` | Decoded planes as integers, before any processing (also the Dolby Vision enhancement layer) |
| `rgb` | Decoded to RGB, unscaled, source transfer |
| `scaled` | After the main scaler |
| `map-input` | Color map input. Differs from `scaled` only by mpv's 16-bit float rounding |
| `linear` | Linear light, source primaries |
| `tone-input` | After mastering space and mastering clip |
| `tone-mapped` | After tone curve, film response and exposure |
| `linear-out` | After gamut mapping, target primaries |
| `mapped` | Encoded for the target |
| `output` | Final image including overlays |

All linear stages use 1.0 = 203 cd/m². `map-input` and later have the scaled size, without borders. `output` has the full target size.

Main fields of a frame record:

| Field | Content |
|---|---|
| `source` | Format, crop, rotation, chroma location, color and HDR metadata, HDR10+ curve, parsed Dolby Vision RPU and its raw bytes, side data |
| `image` | What was given to the renderer, after mpv's adjustments |
| `target` | Size, rectangles, color space |
| `peak` | Raw and smoothed measurement, scene change state, histogram (percentile mode) |
| `color_map` | Resolved source and target, exposure, knee, mastering clip, matrices, tone curve with its 256-entry LUT, gamut parameters |
| `stages` | File, color space and primaries of each image |
| `passes` | GPU passes with shader and time |
| `schedule` | Frame timing given to the VO |
| `options` | All libplacebo options, when they changed |

## Comparing our own player

Write a directory in the same format and run `compare`. The minimum is a `frames.jsonl` with, per frame:

```json
{"index": 24, "pts": 1.0, "stages": {"output": {"file": "f24/output.npy", "color": {"primaries": "bt.709", "transfer": "bt.1886", "min_luma": 0.203, "max_luma": 203}}}}
```

`color.transfer` may be `linear`, `pq`, `bt.1886`, `srgb` or `gamma2.2`. `color.primaries` may be `bt.709`, `bt.2020` or `display-p3`, or give exact chromaticities in a `primaries` object as the recordings do. Any extra stage or metadata with matching names is compared too.

Working order: match `rgb` first, then `linear`, then `tone-mapped`, then `output`. The first stage that differs is where the bug is. A ΔE ITP of about 1 is the threshold of visibility. For context, the same mpv on D3D11 and Vulkan differs by up to 0.3 on single pixels.

## How recording works

Each frame is rendered once, completely untouched. That gives the `output` stage, the parameters and the pass list. The other stages come from **replays**: the same frame rendered again into a scratch texture, with the peak detection state frozen. Stages that need a shader to be split get a replay of their own.

This matters. An earlier version dumped stages during the real pass, which changed how the GPU compiler rounds. mpv truncates to 16-bit float in places, so this moved a few pixels visibly.

## Trust

Tested on three 4K films (Dolby Vision profile 5, HDR10, SDR; six points each) and on synthetic HDR10, HDR10+, HLG and SDR clips.

- **Recording does not change the result.** Output with all stages recorded was bit-identical to output alone in 229 of 229 frames, over 38 combinations of content and settings (scaling, profiles, curves, PQ targets, inverse mapping, hardware decoding, Vulkan).
- **The build matches unmodified mpv.** 16-bit screenshots after identical playback were bit-identical to an unpatched build, on all three films, with default and `high-quality` settings.
- **Replays match the real pass.** `mapped` and `output` agree on at least 99.8% of pixels in every case, and exactly in 46 of 56 runs. Remaining differences are single steps of 16-bit float rounding, ΔE ITP at most 0.47.
- **The recorded values explain the pixels.** `verify` recomputes every step independently. It fails, as it should, if a recorded parameter is altered: film strength, exposure or knee gain by 5%, a Dolby Vision curve slope by 2%.

What `verify` checks, and the worst result seen:

| Step | Worst |
|---|---|
| `rgb` from `planes`: chroma upscaling, matrix, Dolby Vision reshaping | Mean error 0.0024 of a 10-bit code |
| `linear` from `map-input` (PQ sources) | ΔE ITP 0.004 |
| `tone-input`: mastering space and clip | ΔE ITP below 0.001 |
| `tone-mapped`: curve, film response, exposure | ΔE ITP 0.07 |
| `linear-out`: gamut LUT | ΔE ITP 0.06 |
| `mapped`: target encoding | ΔE ITP 0.10 |

It skips the decode step with non-default chroma scalers, debanding, film grain, cropping or formats other than 8 to 16-bit 4:2:0, and the tone step when contrast recovery is active. If nothing can be checked it says so and returns 2.

## Limits

- **Dolby Vision:** only profile 5 without an enhancement layer was tested. Profiles 7 and 8, and MMR reshaping, were not.
- Real HDR10+ streams were not tested, only hand-made metadata.
- One GPU. Other GPUs may round when writing 16-bit float textures, where this one truncates; use `verify --round-half` there.
- With interpolation, a record describes the last frame that was color mapped, not the blend.
- Recording blocks rendering, so GPU pass times are only indicative and playback is not real time.
- `--probe-target=swapchain` skips the `output` stage, because swapchains cannot be read back.
- Recordings contain frames of the source. Do not commit recordings of films; use generated or openly licensed clips for test fixtures.

## Rebuilding

Everything lives in one toolchain folder (portable MSYS2, sources, build), `%USERPROFILE%\mpv-build` by default; the test scripts take another folder from `WP_TOOLCHAIN`. Deleting that folder removes it all. The scripts in [build](build) are copies of the ones kept in the toolchain folder; `ms.sh` runs a command in that folder's MSYS2.

```powershell
& "C:\Program Files\Git\bin\bash.exe" "$env:USERPROFILE/mpv-build/ms.sh" 'cd "$(dirname "$(cygpath -m /)")" && bash build.sh probe'
```

Then copy `obj\probe\mpv\mpv.exe`, `mpv.com` and `libmpv-2.dll` to `dist`.

`patches/` applies to the revisions above. `build/` holds copies of the build scripts and the test clip generators (`mkdeband.py`: the banding clips the precision test's `--deband` cases use). The scripts contain absolute paths. `build.sh baseline` builds the unmodified version from `base\`.

`--version` shows `-dirty` because of line-ending conversion in the checkout. The unpatched build shows it too.

The patched sources keep their licenses: LGPL 2.1+ for libplacebo. This mpv build is GPL, because it was configured with mpv's GPL parts. This matters only if binaries are distributed.
