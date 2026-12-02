# Player testing

What is tested, how, what was found, and where the tests are weaker than they look. Design: [player architecture](player-architecture.md).

All numbers come from the final build (1 December 2026) unless a row says otherwise. Test machine: a Windows 11 virtual machine with a GPU, Chrome stable, a display that runs at about **41 Hz**, no speakers, no HDR screen. Read section 7 before trusting any number for other machines.

## 1. Summary

| Requirement | How it is checked | Result |
|---|---|---|
| Long playback stays smooth | Soak: 10 to 40 min of 4K film per run, every presented frame logged | Canvas paths: 0.034 % to 0.15 % of frames skipped, 0 frames backwards, 0 audio underruns, memory flat |
| Sound without stutter | Audio: the sound really played is recorded inside the page and compared sample by sample with FFmpeg's decode of the same file | 24 of 24 runs: 0 jumps, 0 damaged blocks, 0 holes, 0 underruns |
| A/V sync | A/V sync: the browser records its own tab, flash and beep are found in the recording | Every canvas-path median within ±45 ms (ITU-R BT.1359 detectability), 1080p and 4K, after seeks, pauses and speed changes |
| Scrubbing does not stall | Scrub: the real seek bar is dragged with the mouse, back and forth | 12 of 12 file/path combinations without problems; picture and sound resume after 0.23 to 1.8 s (median), at most 2.6 s |
| Normal and extended use holds up | Monkey: random use of the real interface for 30 to 70 min, checked after every action | 40 min, 1,019 actions: 0 problems, 0 page errors |
| Nothing leaks | Leaks: up to 600 file and path changes, also while loading and on bad networks | No worker, listener, DOM node or buffer left behind |
| Colors match mpv | Precision: final image against mpv's, per pixel | Software path: mean ΔE ITP 0.06 to 0.27, the same frame as mpv every time |

The release regression of v0.1 passed completely. The run before it found a software-path seek bug (section 5) and input from outside the test in the autoplay check (section 6).

## 2. Test material

- **Three films**: 4K series episodes in HDR10, Dolby Vision profile 5 and SDR 10-bit, all HEVC with E-AC-3 5.1. They are not part of the repository: name your own in `tests/local.json` (see [tests/local.example.json](../tests/local.example.json)); tests leave out films that are not set. They are read, never changed. Film frames compared with mpv are deleted after each test.
- **Generated clips** (`python tests/gen_media.py`, about 1.2 GB in `tests/media`, not part of the project): every frame carries a barcode with its own number, and the sound carries the same number as a code, so a test knows exactly which frame and which sample is playing. Variants: 1080p30 H.264 + AAC with flash and beep every second (`sync1080.mp4`), the same in 4K HEVC 10-bit + E-AC-3 (`sync4k.mkv`), 60 fps HEVC, AV1 and VP9 10-bit PQ, HLG, HDR10 with and without metadata, audio shorter than the video, a broken, a truncated and a damaged file.
- **Fault server**: the test server can cut connections, stall for seconds, throttle to 3 Mbit/s and answer 30 % of requests with errors.

## 3. The tests

All tests run the production build (`npm run build`) in installed Chrome with a throwaway profile (`%TEMP%\wp-test-*`, deleted afterwards).

| Test | What it does | Pass rule |
|---|---|---|
| Unit (`npm test`) | Color parameters, HDR metadata, clock and channel mapping. With the film fixtures, every color parameter matches mpv's frame by frame | All pass |
| `smoke` | Every path opens every film, shows a picture, plays, seeks | All play |
| `identity` | Every generated clip on every path: the frame on screen after loading, random seeks, play and pause | The right frame, every time |
| `native-seeks` | Bursts of seeks (to 0, the end, close together) with random pauses, on every clip that needs Media Source Extensions | Every burst ends playing the right picture |
| `precision` | Final image of the canvas paths against mpv (mpv-probe) at the same frame | Software: mean ≤ 0.5, 99th percentile ≤ 1.1, same frame. Hardware: mean ≤ 2.5 |
| `audio` | Records the sound in the page and aligns it with FFmpeg's decode; counts jumps, damage, holes, underruns, start error | No jump or damaged block, sound complete, start within 60 ms (holes and underruns reported; all were 0) |
| `avsync` | Records the tab and measures flash against beep, at 1x, after seeks, after pauses, at 1.5x, back at 1x. The browser's own `<video>` with the same clip is the reference for the capture's own offset | Canvas paths: median within ±45 ms |
| `scrub` | Drags the seek bar with the mouse like a person looking for a scene, 8 rounds per file and path | Picture follows while dragging, page answers within 1 s, playback resumes at the dropped position, no underruns |
| `seekcost` | Seek latency on the films | Reported, no rule |
| `hidden` | Really hidden tabs (another tab in front, minimized window) for 1.5, 8 and 25 s, also a file opened in the background | Sound goes on, clock speed 1.000 ± 0.02, picture back within 1.5 s (2.5 s on the software path and after decoding was suspended) |
| `edge` | 71 checks: end, replay, loop, speed, switching, broken files, server outages, network faults, window sizes, device loss, autoplay rules | Each check its own rule |
| `first-picture` | A decoder that takes one packet and then nothing more (a test switch in the decode worker), on both canvas paths with H.264 and HEVC; and the same file at 400 kB/s | Error after 10 to 16 s that names the decoder, the next path is offered and plays after one click at the same position; on the slow network it loads without error after more than 12 s |
| `switch-offer` | Native playback fails: the offer to switch appears, can be clicked, and the new path plays | Plays after the click |
| `leaks` | Up to 600 file and path changes with random network faults, many while the previous file is still loading; checks after every 5 to 20 changes | No worker left after 10 s, listeners, nodes and buffers back to the start |
| `soak` | Plays a film for a long time, logs every frame, sync, sound, memory every minute | Canvas paths < 0.5 % skipped frames; no stop, underrun, error or frame backwards |
| `monkey` | Random use through the interface: keyboard, mouse, seek bar, speed, volume, path switches, files, hidden tab, resizing. After every action the player must be in the asked state and really play | No lasting problem, no page error |
| `dev-check` | Every path plays on the development server | All play |
| `shots` | Screenshots of the interface | Looked at by eye |
| `release-check` | Plays a clip on every path from an already running server, such as an unpacked release zip | All play |

## 4. Results

### 4.1 Final regression

`tests/e2e/all.sh` on the v0.1 build, about 75 minutes: every test exited with 0. The soak and monkey rows are from the build before the last two fixes (removal of an unused parameter, the seek fix of section 5, and neutral source paths inside the WebAssembly modules).

| Test | Result |
|---|---|
| Unit | 42 of 42 |
| Identity | 24 of 24 (8 clips × 3 paths) |
| Native seeks | Passed, every clip that needs Media Source Extensions × 25 rounds, slowest resume 2.08 s (4K) |
| Precision | Passed (table 4.5) |
| Audio | 24 of 24 |
| A/V sync | 26 of 26 (table 4.4) |
| Hidden | 24 of 24 |
| Edge | 71 of 71 |
| Switch offer | Passed |
| Leaks | 240 mixed changes (70 % while loading, network faults) and 300 software changes (95 % while loading): passed |
| Scrub | 12 of 12 |
| Precision | 14 of 14 |
| Soak HDR10 film, software, 10 min | 14,631 frames, 22 skipped (0.15 %), 0 underruns, A/V within 5.1 ms, memory −8 MB |
| Soak HDR10 film, hardware, 10 min | 14,546 frames, 22 skipped (0.15 %), 0 underruns, A/V within 1.5 ms, memory +20 MB |
| Monkey, 40 min, seed 51 | 1,019 actions, 0 problems, 0 page errors |

### 4.2 Long runs

| Run | Result |
|---|---|
| Soak HDR10, software, 40 min (before the last fixes) | 58,815 frames, 14 skipped |
| Soak HDR10, software, 20 min | 29,210 frames, 11 skipped (0.038 %), longest gap 205 ms, 0 underruns |
| Soak Dolby Vision, software, 20 min | 29,199 frames, 10 skipped (0.034 %) |
| Soak HDR10, hardware, 25 min | 36,457 frames, 57 skipped (0.16 %) |
| Soak SDR film, native, 15 min | 23.7 % skipped; Chrome's plain `<video>` skips the same on this machine (section 7) |
| Monkey, 70 min | 1,677 actions, 0 problems |
| Monkey, 3 × 30 min, seed 31 | One short lag each, see 4.3 |
| Leaks, 600 software changes | 0 workers left, memory flat (146 to 181 MB) |

### 4.3 Open observations

- **Autoplay check, hardware path, once.** In an earlier full regression the check "without a click, play() is refused cleanly, then works after one" failed once on the hardware path: 7 s after opening, `play()` had neither started nor been refused, and a click 1.5 s later did not start playback either. It passed 9 times afterwards (alone and right after the device-loss check) and 30 more times in a row on the hardware path alone, so it could not be reproduced. The cause is unknown. `play()` waits until the first picture is shown, and v0.1 had no time limit for that first picture, so a decoder that never delivers one would leave the player loading without an error or a suggestion to switch. The check now records the engine's state when it fails, and after v0.1 a decoder that delivers nothing ends loading with an error and a suggestion (`first-picture`).
- **Short picture lag after fast seeking at 2x on 4K, hardware path.** In one monkey history (seed 31, action 581) the picture was 0.5 to 1.0 s (media time) behind the sound for under a second after a drag at 2x, then caught up. Right after fast seeking, the GPU and the decoder in this VM are busy (100 to 400 ms gaps). Keeping the hardware decoder across seeks was tried (flush, and reset with configure) without a reliable gain and was reverted. Not seen at 1x. The monkey test lists such a lag as TRANSIENT, a lasting one as a problem.
- **FFmpeg decoder does not start in an embedded Chromium 156.** In a desktop app's built-in browser (Chromium 156), the software path's WebAssembly decoder never reported ready, and the player showed "The player components did not load in time" after 45 s. The same build worked in installed Chrome 158. In that browser the hardware path and WebCodecs software decoding worked, and everything the decoder needs passed on its own: compiling the module, shared memory, 12 workers started from a worker. The cause is unknown.
- **One earlier monkey run:** the 60 fps clip on the hardware path showed the picture 0.45 s ahead once. Not seen again in more than 3,000 actions.

### 4.4 A/V sync

Medians in ms, positive = sound late, as recorded. The recording has an offset of its own, which the native row (the browser's own `<video>`) shows. Release regression:

| Clip | Native (reference) | Hardware | Software |
|---|---|---|---|
| 1080p30 H.264 | +14.1 | +19.6 | +0.7 |
| after 5 seeks | | −1.3 | +11.7 |
| after 4 pauses | | +15.7 | +16.4 |
| at 1.5x | | +13.1 | +22.0 |
| back at 1x | | +11.4 | +11.2 |
| 4K HEVC 10-bit | −34.4 | −10.6 | −24.6 |
| after 5 seeks | −12.5 | −3.4 | −12.2 |
| after 4 pauses | −41.1 | −14.5 | −23.4 |
| at 1.5x | +12.9 | +0.3 | +9.1 |
| back at 1x | −26.6 | −17.0 | −12.9 |

Earlier runs gave the same picture (1080p +19.4 / +16.4 / +7.3, +17.8 / +2.0 / +23.9 and +19.8 / +19.0 / +24.3; 4K −35.2 / −16.9 / −21.5, −27.6 / −16.3 / −19.2 and −32 / −11.5 / −21). The canvas paths are as close as the browser's own player or closer. During soaks the clock-based offset stayed within 5 ms.

### 4.5 Precision against mpv

Mean ΔE ITP (1 = threshold of visibility) and 99th percentile, same frame as mpv every time.

| Content | Software | Hardware |
|---|---|---|
| HDR10 film, 30:00 | 0.272 / 1.01 | 1.95 |
| HDR10 film, 10:20 | 0.172 / 0.81 | |
| Dolby Vision profile 5 film | 0.225 / 0.45 and 0.141 / 0.35 | (suggests software) |
| SDR 10-bit film | 0.153 / 0.51 | 1.73 |
| HDR10 clip | 0.123 / 0.53 | 2.08 |
| HDR10 clip without metadata | 0.123 / 0.52 | |
| HLG clip | 0.075 / 0.47 | |
| SDR clip | 0.055 / 0.51 | |
| AV1 and VP9 10-bit PQ | 0.123 / 0.53 | |

The hardware path converts to 8-bit RGB before mapping (WebGL without color conversion), which explains its larger difference, mostly in banding of dark gradients.

### 4.6 Seeking and scrubbing

| | Native | Hardware | Software |
|---|---|---|---|
| Seek on the films, median | 0.2 to 0.4 s | 0.2 to 0.7 s | 0.7 to 1.4 s (at most 1.7) |
| Resume after scrubbing, median | 0.25 to 1.7 s | 0.23 to 1.7 s | 0.35 to 1.8 s |
| Resume after scrubbing, slowest | 2.3 s | 1.96 s | 2.6 s |
| Frames skipped after resuming | 10 to 54 (section 7) | 0 to 2 | 0 to 2 |
| Audio underruns | | 0 | 0 |

### 4.7 Hidden tabs

Clock speed 1.000 while hidden in every run. Picture back 0.03 to 0.4 s after short absences, 1.1 to 1.4 s after 25 s (decoding suspended), once 2.16 s. Once, after the time limit was added (it does not touch the native path), the first case of a fresh browser failed: native path, first file, 1.5 s in another tab, picture back only after 5 s and the clock behind by 0.4 s. Two reruns right after passed 24 of 24, the same case in 0.63 s; the cause is unknown. A file opened in a background tab: the native path waits for the tab to be shown (Chrome postpones `<video>` loading) and plays 0.3 s after; the canvas paths play at once.

## 5. Bugs the tests found

| Area | Bug | Fix |
|---|---|---|
| Software decoding | WebAssembly memory growth left stale views: wrong pixels after a while | Views are recreated after every call that can grow memory |
| Colors | HLG and files without metadata used wrong defaults; AV1/VP9 mastering metadata in the container was ignored | mpv's defaults; container metadata read |
| Audio | Time stretching read before the start of the buffer at speed changes | Bounds fixed |
| Seeking | A seek while paused could show a frame from before the target | Only the target frame is shown |
| Start | First frames stuttered while the GPU compiled shaders | Warm-up draws before ready |
| Rendering, media contract | A mapped GPU buffer was submitted; `ended` was reported wrongly | Fixed |
| Clock | `performance.timeOrigin` differs between threads after the system clock is corrected (3.5 s here) | Clock handshake between threads |
| Native path (found by scrub and native seeks) | A lost wake-up, position 0 treated as "unset", overlapping appends froze the picture, 0.25 s range tolerance, a restart loop past the end of short audio, eviction removed short audio | Buffer rule (architecture 3) and fixes |
| Server | The development server crashed when a request closed early | Fixed |
| Leaks (found by leaks) | Each file change kept the page's memory: audio context closed before the worklet ended, a pending `requestVideoFrameCallback` | Close order (architecture 5) |
| Leaks (found by leaks) | FFmpeg's thread workers were never ended; Chrome kept them with their memory: 7 workers and 1.4 GB after 300 software changes | Each thread worker is terminated; workers close only when idle. 0 after 900 changes |
| Rendering (found by monkey) | After many window sizes the scaler's weight cache freed a buffer already used in the same frame: one picture lost, "Buffer used in submit while destroyed" | Cache cleared before drawing; regression check added |
| Canvas engine | Two concurrent decoder status requests replaced each other, one never answered | List of waiting requests |
| Seeking, software path (found by edge in the release regression) | A seek far from a key frame lands on the nearest key frame, on the same side of the current position as the target. When a quick earlier seek had landed just past the new target (at 120.12 for 120), that rule threw out the key frame at the current position and jumped back 8 s | A target within a second of the current position keeps no direction; unit tests and the edge check "a seek just behind the current position stays near it" |

## 6. Faults in the tests themselves

Tests were wrong too. Each was found by looking at a failure in detail, and fixed:

- **Most tests always exited with code 0**, also on failure. All now exit with 1 on failure, and `all.sh` and `long.sh` record every exit code.
- **The autoplay check never tested refusal:** every Playwright `page.evaluate` counts as a user click. The check now runs the page's own attempt with nothing evaluated before, under `--autoplay-policy=document-user-activation-required`.
- **Input from outside the test reached the autoplay check:** in the release regression the check failed on the native and software paths with the page already activated (`navigator.userActivation.hasBeenActive`) before the test had clicked, so the browser rightly allowed playback. The test windows are visible, and a click or key press into one of them is enough. The check now notices a page activated too early and tries once more in a fresh browser.
- **Hidden test hung:** another window covered the browser, Windows reported it occluded, Chrome treated the tab as hidden and postponed loading. Now started with `--disable-features=CalculateNativeWinOcclusion` and a 60 s limit on every browser call.
- **Scrub expected the drop position** while the pointer still rested on the bar; playback goes on meanwhile. Now allows the time since the last move.
- **Monkey** compared the picture with the clock read at a different moment; it now uses the clock recorded with the frame shown.
- **One crash** ("Target crashed") came from a time limit killing the run, another from the development server stopping. Neither was the player.
- An earlier explanation that a WebAssembly hang was a test artifact was wrong: the workers really stayed behind (see section 5).

## 7. Limits of this testing

**Machine.**
- The display runs at about 41 Hz in the VM. 24 fps and 30 fps content cannot be paced evenly there; the smoothness numbers count only frames really skipped, not uneven pacing.
- The native path skips many frames of 4K film (23.7 %) and after scrubbing (10 to 54). Chrome's plain `<video>` with the same file does the same here, so it is the machine, but native smoothness is not really tested.
- No speakers: "stutter-free audio" means the samples reaching the audio output are complete and in order. Glitches after that (driver, device) are not covered, except the device underrun counter.
- No HDR screen: the HDR output of the native path was not seen.
- Chrome on Windows only. Edge was tried earlier. Safari, Firefox, macOS, Linux, Android, other GPUs: not tested.
- The software path uses about 1.4 GB during 4K playback.

**Loosened rules** (each because a stricter one failed on correct behavior or on the machine, never to hide a known bug):
- Hidden: picture back within 2.5 s instead of 1.5 s after decoding was suspended, and on the software path.
- Scrub: drop position tolerance 12 s on the software path (it lands on key frames when far from one), 4 s otherwise, plus the time the pointer rested.
- 30 fps on a 41 Hz display: frame gaps up to two refreshes count as smooth.
- Monkey: on 4K software at 2x, up to 1.5 s picture lag; a lag gone within 1 s is TRANSIENT, not a problem.
- A/V sync applies the ±45 ms rule to the canvas paths only; native is Chrome's own sync (4K native after pauses: −47.7 ms).

## 8. Run the tests

Needs Python with NumPy and FFmpeg, installed Chrome, and on Windows Git Bash for the scripts (`bash` from WSL does not work). Settings for your machine go in `tests/local.json` (see [tests/local.example.json](../tests/local.example.json)) or environment variables:

| Setting | Environment variable | Default |
|---|---|---|
| Your films (names of three 4K films; tests leave out the ones not set) | `films` in `tests/local.json` | none |
| Folder of the films | `WP_FILM_DIR` | `Downloads\media` in your user folder |
| Test toolchain (FFmpeg, mpv-probe, clips for `precision`) | `WP_TOOLCHAIN` | `mpv-build` in your user folder |
| FFmpeg | `WP_FFMPEG` | the toolchain's, else `ffmpeg` on the PATH |

Every push to GitHub type checks, runs the unit tests and builds the player on Linux (`.github/workflows/ci.yml`); the last step prints a fingerprint of the built player (`npm run dist-hash`), which matches a local build of the same commit.

```powershell
npm run media
```

```powershell
npm run build
```

```powershell
npm test
```

```powershell
npm run e2e
```

```powershell
npm run e2e:long
```

`npm run e2e` takes about 75 minutes; `tests/results/all-exit.txt` must contain only `exit 0` lines. `npm run e2e:long` takes about three hours (soaks and monkey runs; `long-exit.txt`). Each test can also run alone, for example:

```powershell
node tests/e2e/scrub.mjs hdr10 software 8
```

```powershell
node tests/e2e/monkey.mjs 30 51
```

```powershell
node tests/e2e/soak.mjs hdr10 hardware 20
```

`precision` needs mpv-probe ([tools/mpv-probe](../tools/mpv-probe/README.md)). Set `HEADED=1` to watch a Playwright test. Results and logs go to `tests/results`.
