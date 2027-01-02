# Lumenframe

A web video player with three interchangeable playback paths and mpv's HDR tone mapping, running entirely in the browser.

| Path | Decoding | Colors | Use |
|---|---|---|---|
| Native (default) | Browser | Browser | Everyday playback, lowest power |
| Hardware | WebCodecs | mpv's pipeline, planes recovered from the browser's 8-bit RGB | When native fails or its colors look off, Dolby Vision profile 5 |
| Software | FFmpeg in WebAssembly, or WebCodecs software | mpv's pipeline, exact 10 bits | Reference quality |

The player never switches paths on its own. When native playback fails it suggests the hardware path, and when that fails it suggests the software path. The software path matches mpv's output to within a mean color difference of 0.06 to 0.27 ΔE ITP (1 is the threshold of visibility), the hardware path to within 0.39 to 1.34 on the test frames.

- Video.js v10 interface: controls, keyboard, accessibility, fullscreen
- Containers and audio through [mediabunny](https://mediabunny.dev), including E-AC-3, DTS and TrueHD
- Audio-clocked playback on the canvas paths, A/V offset within ±45 ms end to end, sample-exact sound
- Port of libplacebo's color mapping at mpv's defaults: peak detection, tone and gamut mapping, Dolby Vision profile 5 reshaping, dithering
- Debanding on the hardware and software paths, a port of mpv's (libplacebo's) at its default strength: off by default, as in mpv, and toggled with b or from the Renderer menu
- Fast or exact seeks on the software path: by default a seek in HEVC or 10-bit H.264 may land on a key frame a few seconds beside the target; exact ones are a switch in the Renderer menu, `?seek=exact`, or `seek-mode="exact"` on the player element (saved with `player.seekMode = "exact"`)
- Zoom to 800% and pan (Ctrl + wheel, pinch, drag, + and -, Shift + arrows, Backspace for the whole picture), and w to fill the player without black bars. The canvas paths draw the visible part with mpv's scaler, and HDR brightness does not change with it. Signs (ASS with a position, PGS away from where dialogue goes) move with the picture; dialogue keeps its size and stays at the edge of the part you see, on an upright screen no further down than is easy to read
- r turns the picture by 90° to the right, Shift + r to the left (View menu), on every path; kept for that file, as its place is. Dialogue stays upright and readable, signs turn with the picture; or all subtitles turn with it, for watching lying down or on a turned display
- Not zoomed, the picture can be dragged between its black bars, for a wide film on an upright screen. Reset view (or Backspace) puts everything back
- Frame by frame with . and , on every path, always to the exact frame, whatever the seek mode
- Chapters of Matroska and MP4 files: a menu, marks and names on the seek bar, Page Up and Page Down
- a repeats a part: pressed once at its start, once at its end and once more to stop; exact on every path
- The sound can be moved up to 5 s earlier or later, on every path (Audio menu, Shift + z and Shift + x)
- ? shows all keys
- s saves the frame on screen as a PNG in the video's own size, without subtitles. HDR video on an HDR display (hardware and software paths) is saved in HDR as mastered (16 bits, PQ, Display P3); Shift + s saves SDR
- Goes on where a video was left (over 5 minutes long). Kept in the browser's local storage only, without the file's name
- HDR brightness for the hardware and software paths: reference (white at 203 cd/m², BT.1886, the default), brighter (100 cd/m², gamma 2.2), as stock mpv on Windows with HDR off (80 cd/m², gamma 2.2), or a custom white level (40 to 400 cd/m²) and output gamma (1.8 to 2.6 or BT.1886)
- HDR output on HDR displays for the hardware and software paths: mpv's tone and gamut mapping to the display's own peak and colors, subtitles included. A guide (Renderer menu, Calibrate this display, or `?calibrate`) reads the display's values from the report of Windows' dxdiag, or finds them by eye as an eye test does, and compares them with the old ones on the film
- Subtitles on every path: SRT, WebVTT and MP4 text as HTML in the system's fonts, ASS/SSA through libass ([Jellyfin's libass-wasm](https://github.com/jellyfin/JavascriptSubtitlesOctopus)), rendered ahead for each video frame and shown with it, and PGS (Blu-ray picture subtitles) through the player's own decoder, with an option to show only the lines marked forced, and on HDR video mapped as mpv maps them, with an option for brighter ones (mpv's image-subs-hdr-peak=sdr); embedded in Matroska and MP4, from subtitle files beside the video (.sup for PGS), or dropped on the player

## Requirements

- **Native path:** any current browser.
- **Hardware and software paths:** WebGPU, WebCodecs and cross-origin isolation, so the page must be served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Tested in Chrome on Windows.
- **Building:** Node.js 22.12 or later.

## Start

```powershell
npm ci
```

```powershell
npm run dev
```

Then open http://localhost:5173. Files in `Downloads\media` are listed (set `MEDIA_DIRS` for other folders, separated by `;`); any other file can be dropped on the page. `?src=/media/name.mkv&path=software` opens a file directly, `&t=90` at a time in seconds.

To build and serve the production version on http://localhost:8080:

```powershell
npm run build
```

```powershell
npm run serve
```

Each release also has the built player as a zip file: unpack it and run `node server/serve.mjs` (Node.js only, no installation), or serve its `dist` folder with the two headers above. Changes per version: [CHANGELOG.md](CHANGELOG.md).

## Documentation

- [Player architecture](docs/player-architecture.md): how it is built and why
- [Player testing](docs/player-testing.md): what is tested, how, the results and the limits of the testing
- [Technical approach](docs/web-player-technical-approach.md): the measurements behind the design
- [mpv architecture](docs/mpv-architecture.md), [mpv HDR tone mapping](docs/mpv-hdr-tone-mapping.md): studies of mpv's source
- [mpv-probe](tools/mpv-probe/README.md): an mpv build that records every stage of its video pipeline, used as the reference in tests
- [web-lab](tools/web-lab/README.md): the experiments behind the design

## Limits

- On an HDR screen the hardware and software paths output SDR until HDR output is switched on in the Renderer menu; the display's peak brightness and colors (and its black, for an LCD) have to be set there, as a page cannot read them.
- VobSub and DVB picture subtitles are not shown; neither are Matroska text or PGS subtitles without index entries (the Cues; mkvmerge and FFmpeg write them).
- ASS subtitles use the fonts attached to the file and libass's default font, not the system's.
- Picture-in-picture works on the native path only, and shows neither subtitles nor the picture turned by hand.
- Only Chrome on Windows has been tested. See [the testing limits](docs/player-testing.md#7-limits-of-this-testing).

## License

[LGPL 2.1 or later](LICENSE). The color code is a port of libplacebo, and the WebAssembly modules contain FFmpeg and libplacebo, all LGPL 2.1+. Third-party components and their licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The software path contains HEVC and H.264 decoders. Both formats are covered by patents in some countries; check what applies to you before you distribute or deploy the player.
