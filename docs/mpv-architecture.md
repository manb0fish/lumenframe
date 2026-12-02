# mpv: technical architecture

How mpv works internally, based on reading its source. HDR tone mapping has its own document: [mpv-hdr-tone-mapping.md](mpv-hdr-tone-mapping.md).

| | |
|---|---|
| mpv revision | `6a981983` (2026-11-29, `MPV_VERSION` 0.42.0, development tree) |
| libplacebo revision | `01097db3` (2026-11-29). mpv requires >= 7.387.0 |
| Method | Static reading of the source. mpv was not built or run. |
| Links | Every source link points at the exact revision above. |

mpv's own overview, [`DOCS/tech-overview.txt`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/DOCS/tech-overview.txt), describes the same structure but is partly older than the code.

## 1. The short version

mpv is a C program split into a **player core** that makes decisions and **subsystems** that do most of the work on their own threads.

- The core runs one loop on one thread. It polls the subsystems, moves frames from the decoder to the outputs, and decides when each video frame is shown.
- Demuxing, video output and (for most APIs) audio output run on separate threads. They signal the core through wakeup callbacks and otherwise rarely call into it.
- Audio is the master clock by default. Video timing is adjusted to match it.
- FFmpeg supplies most demuxing, decoding and filtering. libplacebo supplies the default GPU renderer. libass renders text subtitles.
- Keyboard, scripts, IPC and libmpv all drive the player through the same commands and properties.

```
 file / URL
    |
 [stream]  bytes
    |
 [demux thread]  packets -> per-stream queues (the cache)
    |                |                  |
 [video decoder]  [audio decoder]   subtitle packets
    |  mp_image      |  mp_aframe       |
 [filter graph, run on the core thread]  [dec_sub / sd_*]
    |                |                  |
 [core: A/V sync and frame scheduling]  |
    |                |                  |
 [vo thread] <-------|------ osd_render (subtitles + OSD bitmaps)
    |             [ao thread or audio API callback]
 display          speakers
```

## 2. Source tree

| Directory | Responsibility |
|---|---|
| `player/` | Core: startup, playlist, file loading, playloop, A/V sync, commands and properties, client API, scripting |
| `options/` | Option tables, parsing, thread-safe option access |
| `stream/` | Byte-level input: files, network, discs, archives |
| `demux/` | Container parsing, plus the packet cache in `demux.c` |
| `filters/` | Generic filter graph; decoder wrapper; output chain; format conversion |
| `video/` | Image type (`mp_image`), formats, colorimetry helpers, hwaccel helpers |
| `video/decode/` | `vd_lavc.c`, the only video decoder |
| `video/filter/` | Native video filters |
| `video/out/` | Video outputs (VOs), windowing, GPU backends |
| `video/out/gpu_next/` | Default renderer, built on libplacebo |
| `video/out/gpu/` | Older built-in renderer (`vo_gpu`) and the RA abstraction both renderers use |
| `audio/` | Formats, decoders, filters, audio outputs (AOs) |
| `sub/` | Subtitle decoding and OSD rendering |
| `input/` | Key bindings, command parsing, JSON IPC |
| `common/`, `misc/`, `osdep/`, `ta/` | Logging, utilities, OS wrappers, memory allocator |

The largest files are `player/command.c` (8755 lines), `video/out/wayland_common.c` (5155), `demux/demux.c` (5066) and `video/out/gpu/video.c` (4542).

## 3. Threads

| Thread | Where | Job |
|---|---|---|
| core | `player/` | Playloop, commands, filter graph. The main thread in the CLI player; a thread named `core` under libmpv |
| `demux` | `demux/demux.c` | Reads packets ahead into the cache |
| `opener` | `player/loadfile.c` | Opens a file without blocking the core; also used for playlist prefetch |
| decoder threads | `filters/f_decoder_wrapper.c` | Optional, enabled by `--vd-queue-enable` / `--ad-queue-enable`. Off by default, so decoding is driven from the core thread (FFmpeg still uses its own worker threads) |
| `vo` | `video/out/vo.c` | Draws and presents frames |
| `ao` | `audio/out/buffer.c` | Feeds push-style audio APIs. Pull-style APIs call back on their own threads |
| `input`, `ipc/*`, `terminal/input` | `input/`, `osdep/` | Input sources |
| one per script | `player/scripting.c` | Lua, JavaScript, C plugins |
| `window` | `video/out/w32_common.c` | Win32 message loop |
| `worker` | `misc/thread_pool.c` | Thread pool for coarse I/O |

Rules the code follows:

- `MPContext` ([`player/core.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/core.h)) holds the core state and is not given to subsystems.
- Subsystems receive `mpv_global`, a small handle used for logging and options.
- Cross-thread calls use dispatch queues (`misc/dispatch.c`). The VO thread and the core each own one.
- Filter graphs are not thread-safe. Two graphs on two threads are joined by `f_async_queue`.

## 4. Startup and file lifecycle

1. [`mp_create`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/main.c#L260) allocates `MPContext`, logging, the option system (seeded with the built-in `etc/builtin.conf` profiles), input, clients and OSD.
2. [`mp_initialize`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/main.c#L343) parses config files and the command line, starts IPC, and loads scripts. Playback waits for scripts to finish loading.
3. [`mp_play_files`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/loadfile.c#L2288) walks the playlist, with an idle loop when there is nothing to play.
4. [`play_current_file`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/loadfile.c#L1819) handles one file:
   - fire hooks (`on_before_start_file`, `on_load`, `on_preloaded`, `on_loaded`, ...) so scripts can intervene, for example to rewrite a URL
   - open the demuxer asynchronously
   - if the result is a playlist, splice it into the playlist and stop
   - start the demux thread, register tracks, pick defaults
   - build the video chain, audio chain and subtitles
   - run [`run_playloop`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/playloop.c#L1328) until `stop_play` is set
   - tear everything down and emit `MPV_EVENT_END_FILE` with a reason

The VO is kept between files. The AO is kept when gapless audio is enabled.

## 5. The playloop

[`run_playloop`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/playloop.c#L1328) runs once per wakeup. In order, it:

1. updates demuxer properties and the Dolby Vision enhancement-layer pairing
2. handles VO events and pending command updates
3. tops up audio with [`fill_audio_out_buffers`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/audio.c#L904)
4. prepares and queues video with [`write_video`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/video.c#L1108)
5. handles restart, EOF, looping, keep-open, frame stepping and queued seeks
6. runs the filter graph (`mp_filter_graph_run`)
7. sleeps in `mp_wait_events` until a subsystem wakes it or a timeout expires
8. processes input and option changes

### Playback states

Audio and video each have their own status:

`SYNCING` (looking for the resume position) -> `READY` (buffers full) -> `PLAYING` -> `DRAINING` (decoding done, queue still playing) -> `EOF`

Playback starts only when both reach `READY` ([`handle_playback_restart`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/playloop.c#L1159)). Every seek sends both back to `SYNCING`, so starting a file and seeking share one code path.

### Seeking

[`mp_seek`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/playloop.c#L294) supports two kinds:

- **Keyframe seek:** jump to a keyframe and resume there.
- **Precise seek (hr-seek):** seek the demuxer to a keyframe before the target, decode forward, and discard frames earlier than the target. Decoders are told the start PTS so they can drop frames cheaply.

With the default `--hr-seek=default`, absolute seeks are precise, and so is any seek when there is no real video. Relative seeks are keyframe-based unless requested otherwise. Seek requests are queued and executed once per loop pass, so rapid input can be coalesced.

## 6. Input: streams and demuxing

**Streams** (`stream/`) are a byte interface chosen by URL prefix. Backends include file, libcurl, FFmpeg protocols, DVD, Blu-ray, CD, DVB, libarchive, memory and application callbacks.

**Demuxers** are listed in a fixed probing order: directory, disc, EDL, cue, raw, Matroska, libarchive, subrandr, libavformat, image sequences, playlist. Matroska has a native implementation; most other containers go through libavformat.

### The packet cache

`demux.c` is mostly the cache. It keeps two copies of the demuxer state, `d_thread` for the producer and `d_user` for the player, with one mutex protecting the queues.

- Each stream has a linked list of packets plus a keyframe index.
- Queues are grouped into **cached ranges**. A seek inside a cached range needs no I/O. Several ranges can be kept at once, sorted by least recent use.
- [`read_packet`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/demux/demux.c#L2323) decides whether to read more. It reads if a selected "eager" stream is empty, or if less than the readahead target is buffered, subject to byte limits and optional hysteresis.
- The lock is dropped during the actual read, so the player does not wait on it for disk or network.
- Subtitle streams are normally read lazily: an empty queue does not stall playback.

| Option | Default |
|---|---|
| `--demuxer-max-bytes` | 150 MiB forward |
| `--demuxer-max-back-bytes` | 50 MiB backward |
| `--demuxer-readahead-secs` | 1 s |
| `--cache` | auto |
| `--cache-secs` | 1000 hours, so the byte limits decide. Replaces the readahead target when the cache is active |

Backward playback is emulated here: the demuxer seeks back repeatedly, returns forward runs starting at keyframes, and the decoder wrapper reverses the decoded frames.

## 7. Decoding

[`mp_decoder_wrapper_create`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/filters/f_decoder_wrapper.c#L1376) wraps each decoder as a filter. It handles timestamps, frame dropping, reverse playback, segment boundaries (EDL, ordered chapters), and correction of stream parameters. [`fix_image_params`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/filters/f_decoder_wrapper.c#L625) merges container metadata into each frame's parameters and guesses whatever is still missing.

`vd_lavc.c` drives libavcodec. [`decode_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/decode/vd_lavc.c#L1282) receives a frame and converts it to an `mp_image` through [`mp_image_from_av_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/mp_image.c#L1102), which also pulls out HDR10, HDR10+, Dolby Vision, ICC and film grain side data.

### Hardware decoding

[`select_and_set_hwdec`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/decode/vd_lavc.c#L503) enumerates everything FFmpeg offers, sorts it by a preference table, and tries each entry.

- Order: `d3d11va`, `vulkan`, `dxva2`, `nvdec`, `vaapi`, `vdpau`, `drm`, `mediacodec`, `videotoolbox`, then the `-copy` variants.
- `auto` is the same as `auto-safe` and only uses whitelisted methods. `auto-unsafe` tries all of them.
- Native methods keep frames on the GPU. `-copy` methods download them to system memory.
- If hardware decoding fails at runtime, the packets already sent are re-queued and the next method is tried, ending with software unless that fallback is disabled.

Surfaces reach the renderer through **hwdec interop** drivers ([`video/out/gpu/hwdec.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/hwdec.h)), which map a decoder surface to GPU textures: D3D11VA, DXVA2, VAAPI, VideoToolbox, CUDA, VDPAU, DRM PRIME, Android ImageReader, Vulkan.

**Direct rendering** is the software counterpart. The VO can hand libavcodec mapped GPU memory through `get_image` so decoded planes need no extra copy.

### Dolby Vision enhancement layers

Profile 7 streams carry a second video layer. mpv handles it in three pieces:

- [`mp_dovi_split_create`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/demux/dovi_split.c#L51) splits interleaved layers into a virtual second stream with FFmpeg's `dovi_split` bitstream filter. Dual-track Matroska files are paired by the Matroska demuxer instead.
- [`pair_process`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/filters/f_enhancement_pair.c#L118) decodes the second layer and attaches each frame to the base frame with the matching PTS. It falls back to the base layer when no match arrives.
- The gpu-next renderer combines them (see the HDR document).

## 8. Filter graph

[`mp_filter`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/filters/filter.h#L308) is a pull-based graph:

- Filters expose **pins**. A pin holds at most one frame, so buffering stays minimal.
- A request for output travels upstream until some filter can supply data. Frames then flow back down.
- `MP_FRAME_EOF` is an in-band frame, so draining is part of normal data flow.
- Formats may change mid-stream. `f_autoconvert` inserts a converter when needed.

The **output chain** (`f_output_chain.c`) connects a decoder to an output. The video order is:

```
decoder -> userdeint -> [user --vf filters] -> autovflip -> autorotate
        -> convert (to formats the VO accepts) -> [enhancement-layer pairing] -> VO
```

For audio, `userspeed` handles playback speed changes, inserting `scaletempo2` when pitch correction is needed.

## 9. A/V sync and frame scheduling

### Audio sync (default)

The audio clock is:

```
playing_audio_pts = last written audio pts - audio_speed * ao_get_delay()
```

`ao_get_delay` covers the device buffer plus samples still queued inside mpv ([`ao_get_delay`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/audio/out/buffer.c#L295)).

For each frame, [`write_video`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/video.c#L1108):

1. Obtains the frame and normally at least one following frame, to know its duration. The VO can ask for up to 10.
2. Reconfigures the VO if static parameters changed. Dynamic HDR metadata changes do not force a reconfigure.
3. Computes when to show it. [`update_avsync_before_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/video.c#L648) derives the time from the buffered audio. [`adjust_sync`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/video.c#L382) corrects drift gradually: 10% of the error per frame, capped at 10% of the frame duration (40% when the error is 0.3 s or more).
4. Makes sure subtitles for that timestamp are available.
5. Queues a `vo_frame` with a target time.

Frame durations are "unrounded". Matroska timestamps are commonly rounded to milliseconds, so 24 fps arrives as 42, 42, 41 ms. mpv averages past frames, and uses the container rate when it agrees.

### Display sync

With `--video-sync=display-*`, frames are scheduled in whole vsyncs ([`handle_display_sync_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/video.c#L859)):

- A speed factor is chosen so a frame lasts an integer number of vsyncs, if the change stays within `--video-sync-max-video-change` (default 1%).
- The rounding error accumulates and decides when a frame gets one vsync more or less.
- In the modes that allow it, frames are dropped or repeated when A/V drift is at least 20 ms and at least one vsync.
- In `display-resample` and `display-tempo`, audio speed absorbs the remaining drift. A 1 s low-pass filter on the A/V difference keeps vsync jitter out of the pitch, and the target recovery time is 10 s ([`adjust_audio_drift_compensation`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/video.c#L806)).

### Frame dropping

- **VO drop** (`--framedrop=vo`, the default): the VO skips a frame whose display interval has passed.
- **Decoder drop** (`--framedrop=decoder`): libavcodec is told to skip frames when video falls behind audio.

## 10. Video output

### The VO thread

[`vo_thread`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/vo.c#L1468) loops over dispatch requests, window events and [`render_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/vo.c#L1155). `render_frame`:

1. takes the queued frame or repeats the current one
2. decides whether to drop it
3. calls `draw_frame`, waits for the target time, calls `flip_page`
4. reads presentation feedback with `get_vsync`

When feedback is available, the code keeps a vsync grid. A timed frame is normally presented half a vsync before the vsync it is due on, which stays clear of compositor timing on both sides. Frames near the middle of two vsyncs use hysteresis so jitter does not flip them back and forth. If the display follows presents (variable refresh), frames go out at their own timestamps.

### Choosing a VO

Drivers are tried in order, with **`gpu-next` first** and `gpu` second, followed by platform-specific and fallback outputs. Image, terminal and encoding outputs are listed as not for automatic selection.

### gpu-next (default)

[`draw_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/vo_gpu_next.c#L68) is thin. The renderer lives in [`video/out/gpu_next/video.c`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c), so libmpv can share it:

1. `mppl_video_begin_frame` pushes new images into a libplacebo `pl_queue`, which maps or uploads them on demand.
2. [`mppl_video_get_target_hint`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L1436) decides what color space to ask the swapchain for.
3. [`mppl_video_render_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L1577) builds the target description, updates overlays, selects the frame mix for this vsync and calls `pl_render_image_mix`.

[`update_render_options`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L2727) translates mpv options into libplacebo parameters. `--libplacebo-opts` is applied afterwards and can override them.

### gpu (older)

`vo_gpu` generates its own GLSL. [`pass_render_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/video.c#L3207) uploads the frame, reads and merges planes, converts YUV to RGB and scales. Color management, dithering and OSD follow. It has no Dolby Vision support and a simpler tone mapper.

### GPU abstraction

- **RA** ([`video/out/gpu/ra.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/ra.h)) is mpv's own rendering abstraction, with OpenGL, D3D11 and libplacebo backends (plus a small one for Wayland dmabuf).
- **`ra_ctx`** ([`video/out/gpu/context.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/context.h)) pairs an API with a window system: D3D11, Vulkan (Win32, Wayland, X11, macOS, Android, direct display) and OpenGL (ANGLE, WGL, EGL, GLX, DRM).
- gpu-next wraps the same contexts in a libplacebo `pl_gpu`. Hwdec interop still uses RA, and its textures are wrapped into `pl_tex`.

## 11. Audio output

Each AO implements one of two models ([`audio/out/internal.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/audio/out/internal.h)):

- **Push:** mpv's `ao` thread calls `write` whenever the device has space ([`ao_play_data`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/audio/out/buffer.c#L629)).
- **Pull:** the audio API calls back and mpv copies data out with `ao_read_data`.

Both read from an async queue filled by the core's filter graph. Unlike VOs, AOs cannot be reconfigured; a format change closes and reopens the device. `ad_spdif.c` provides compressed passthrough, with which resampling-based display sync is disabled.

## 12. Subtitles and OSD

- Subtitle packets go to `dec_sub.c`, then to a decoder: `sd_ass` (text, through libass), `sd_lavc` (bitmap) or `sd_sbr` (subrandr). Non-ASS text is converted to ASS by libavcodec first.
- The VO calls `osd_render` for a given size and timestamp and receives a list of bitmaps: A8 coverage with a color, or premultiplied BGRA ([`sub/osd.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/sub/osd.h)).
- BGRA bitmaps can carry primaries, transfer and peak luminance, so overlays are color managed, including in HDR.
- `--blend-subtitles` blends subtitles into the video before scaling or before output, so they pass through later video processing.

## 13. Control surface

**Options.** Tables bind names to struct fields. Any thread can hold an `m_config_cache` ([`m_config_cache`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/options/m_config_core.h#L34)): a private copy that updates on request, so reading options needs no locks.

**Commands and properties** (`player/command.c`) are the user-facing API. Commands act; properties are observable values.

**libmpv client API** (version 2.7). `mpv_create` -> set options -> `mpv_initialize` -> `mpv_command` / `mpv_observe_property` -> `mpv_wait_event`. Each client has its own event queue. Weak clients do not keep the core alive.

**Render API.** Lets a host draw video into its own surface ([`include/mpv/render.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/include/mpv/render.h)):

- Surfaces: OpenGL, D3D11 or software.
- `MPV_RENDER_PARAM_RENDERER` selects the gpu-next or gpu renderer.
- Rendering should happen on its own thread, which must not block on the core.

**Scripting.** Lua, JavaScript, C plugins and external processes. Each script is an ordinary client, normally on its own thread.

**IPC.** JSON over a Unix socket or Windows named pipe, carrying the same commands and properties.

## 14. Conventions worth knowing

- **talloc-style memory** (`ta/`). Allocations form a tree; freeing a parent frees its children. `MPV_LEAK_REPORT=1` prints leaks on exit.
- **Reference-counted frames.** `mp_image` is a light handle over shared data. Writing requires `mp_image_make_writeable`.
- **Allocation failure aborts**, by policy, except for some large buffers such as frames and packets.
- **No mutable global state**, by policy, because libmpv must be safe to embed.
- **Timestamps** are `double` seconds with `MP_NOPTS_VALUE`. Display timing uses `int64_t` nanoseconds.
- **Optional features degrade instead of failing.** Hwdec falls back to software, a missing enhancement layer falls back to the base layer, and unsupported peak detection falls back to metadata.

## 15. Where to start reading

| Goal | Start at |
|---|---|
| Follow one file from open to close | [`play_current_file`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/loadfile.c#L1819) |
| Understand frame timing | [`write_video`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/player/video.c#L1108), then [`render_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/vo.c#L1155) |
| Change caching or seeking | [`read_packet`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/demux/demux.c#L2323), [`demux_seek`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/demux/demux.c#L4075) |
| Write a filter | [`filters/filter.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/filters/filter.h) |
| Add a hwdec interop | [`video/out/gpu/hwdec.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/hwdec.h) |
| Change rendering | [`mppl_video_render_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L1577) |
| Change tone mapping | [mpv-hdr-tone-mapping.md](mpv-hdr-tone-mapping.md) |
| Embed mpv | [`include/mpv/client.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/include/mpv/client.h), [`include/mpv/render.h`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/include/mpv/render.h) |

## 16. Not covered

I did not study these in depth: individual AOs, platform windowing code, disc navigation, EDL and ordered chapters, encoding mode, the built-in scripts (OSC, stats, console), and most of `command.c`. Statements about them come from headers, option tables or mpv's own overview.
