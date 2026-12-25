# Third-party notices

Lumenframe is licensed under the [GNU Lesser General Public License 2.1 or later](LICENSE). It contains or is derived from the following components.

| Component | Where | License | Source |
|---|---|---|---|
| FFmpeg n9.1 (HEVC and H.264 decoders only) | `public/wasm/hevc.wasm` and `public/wasm/h264.wasm`; `src/io/dovi-rpu.ts` is a port of its Dolby Vision RPU parser (`libavcodec/dovi_rpudec.c`) | LGPL 2.1 or later | https://ffmpeg.org, tag `n9.1`, changed by `native/ffmpeg-wasm-simd.patch`, `native/ffmpeg-wasm-mem.patch` and `native/ffmpeg-wasm-h264.patch` |
| libplacebo 01097db3 | `public/wasm/lut.wasm` (tone and gamut mapping, color space code); `src/color` is a port of its CPU logic and shaders | LGPL 2.1 or later | https://code.videolan.org/videolan/libplacebo, commit `01097db3b288b49405903a0ab7d1e56d349d10ea` |
| mediabunny and its AC-3, DTS and TrueHD decoder packages | bundled into the built player | MPL 2.0; the decoder packages contain FFmpeg decoders in WebAssembly under LGPL 2.1 or later | https://github.com/Vanilagy/mediabunny |
| Video.js 10 (`@videojs/html`) | bundled into the built player | Apache 2.0 | https://github.com/videojs/video.js |
| `@lit/context` (used by Video.js) | bundled into the built player | BSD 3-Clause, Copyright Google LLC | https://github.com/lit/lit |
| Jellyfin's libass-wasm 4.2.4 (`@jellyfin/libass-wasm`, a fork of JavascriptSubtitlesOctopus): libass, FreeType, HarfBuzz, FriBidi, Fontconfig, Expat and Brotli in WebAssembly, and the Liberation Sans font | `dist/libass` (copied from the package by `vite.config.ts`), loaded only for ASS/SSA subtitles | LGPL 2.1 or later; libass ISC; FreeType FTL (or GPL 2.0 or later); HarfBuzz MIT; FriBidi LGPL 2.1 or later; Fontconfig and Expat MIT; Brotli MIT: their notices are in `dist/libass/COPYRIGHT`. The default font `default.woff2` is Liberation Sans, Copyright (c) 2010 Google Corporation, Copyright (c) 2012 Red Hat, Inc., SIL Open Font License 1.1 (https://openfontlicense.org) | https://github.com/jellyfin/JavascriptSubtitlesOctopus |
| mpv | `tools/mpv-probe/patches/mpv.patch` changes mpv for testing; not part of the player | GPL 2.0 or later | https://github.com/mpv-player/mpv |
| libplacebo | `tools/mpv-probe/patches/libplacebo.patch`; not part of the player | LGPL 2.1 or later | as above |

## Rebuilding the WebAssembly modules

The modules in `public/wasm` are built from [native/hevc.c](native/hevc.c), [native/lut.c](native/lut.c) and the upstream sources above by [native/build.sh](native/build.sh) (Emscripten, with the FFmpeg configuration in that script). Running the script with the versions above reproduces the files in this repository byte for byte; this was checked for the v0.1 release. Source file paths inside the binaries (from assertions) are mapped to `/toolchain` and `/lumenframe`, so they do not depend on where the toolchain is.

## Notices

The full license texts of the bundled packages are in `licenses.txt` of the built player (`dist`), written by `vite.config.ts` from the packages themselves, and in the source links above.

Video.js: Copyright 2025-present Video.js contributors. Licensed under the Apache License, Version 2.0.
