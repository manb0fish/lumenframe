# mpv: HDR tone mapping

How mpv turns an HDR signal into what the display shows, from decoder metadata to final pixels. General architecture is in [mpv-architecture.md](mpv-architecture.md).

| | |
|---|---|
| mpv revision | `6a981983` (2026-11-29, 0.42.0 development tree) |
| libplacebo revision | `01097db3` (2026-11-29) |
| Method | Reading the source, then checking it against a custom build of these revisions ([mpv-probe](../tools/mpv-probe/README.md)). Section 19 lists what was checked. |
| Stability | This code is changing quickly. Older write-ups of mpv's tone mapping, including parts of its own manual, do not match this revision. |

## 1. Summary

- **mpv has two tone mappers.** The default VO, `gpu-next`, uses libplacebo. The older `gpu` VO has its own simpler GLSL. Sections 3 to 13 describe gpu-next; section 14 describes `gpu`.
- **The curve works on absolute light.** The source range and the target range are both expressed in PQ, and a 256-entry PQ to PQ curve maps one to the other. The default curve is `spline`.
- **Adaptation is per scene.** A compute shader measures each frame's peak and average. Authored dynamic metadata takes priority, and the measurement fills in what is missing.
- **Bright scenes also get an exposure change.** The curve maps into a virtual target above the display peak, and a linear factor brings the result back down.
- **The curve is applied twice and blended.** One result preserves chromaticity; the other works per cone (LMS) channel and whitens compressed highlights. `--hdr-film-strength` (default 0.3) sets the mix.
- **Gamut mapping is a separate step**, a precomputed 3D LUT in a hue-linear space (IPTPQc4).

## 2. Units and constants

| Name | Value | Meaning |
|---|---|---|
| `PL_COLOR_SDR_WHITE`, `MP_REF_WHITE` | 203 cd/m² | Reference white (BT.2408). Linear value 1.0 in shaders |
| `PL_COLOR_SDR_CONTRAST` | 1000:1 | Assumed contrast of an SDR display with unknown black |
| `PL_COLOR_HDR_BLACK` | 1e-6 cd/m² | Stand-in for "zero black", because 0 means "unknown" |
| `PL_COLOR_HLG_PEAK` | 1000 cd/m² | Assumed HLG display peak |
| `PL_COLOR_SCRGB_WHITE` | 80 cd/m² | scRGB value 1.0 |

`pl_hdr_rescale` converts between four scalings: `NORM` (1.0 = 203 cd/m²), `SQRT`, `NITS` and `PQ`.

**Zero means unknown** throughout the metadata structures. Forgetting this is the easiest way to misread the code.

## 3. Pipeline overview

```
 decoder side data / container
      |
 (4) pl_color_space + pl_hdr_metadata on each mp_image
      |
 (5) target selection: display query + --target-* options + swapchain hint
      |
      v              pl_render_image_mix
 +-------------------------------------------------------------+
 | read planes -> [DV reshape -> DV enhancement layer] -> RGB  |
 | main scaling                                                |
 | (6) peak detection (compute), before or after scaling       |
 | [contrast recovery: low-pass intensity map]                 |
 | (8) color map:                                              |
 |     linearize                                               |
 |     -> mastering space -> mastering-peak soft clip          |
 |     -> tone curve + exposure                                |
 |     -> gamut 3D LUT                                         |
 |     -> delinearize to the target                            |
 | overlays, dithering                                         |
 +-------------------------------------------------------------+
      |
 swapchain (with HDR metadata attached)
```

Peak detection runs before scaling when upscaling (fewer pixels) and after it otherwise ([`hdr_update_peak`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/renderer.c#L1255)).

## 4. Source metadata

[`mp_image_from_av_frame`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/mp_image.c#L1102) fills `mp_image_params.color.hdr`:

| Source | Fields set | Notes |
|---|---|---|
| HDR10 mastering display | `min_luma`, `max_luma`, `prim` | Discarded if the peak is below 5 cd/m² or the range is inverted |
| HDR10 content light level | `max_cll`, `max_fall` | `max_cll` is used only when `max_luma` is missing |
| HDR10+ (application version < 2) | `scene_max[3]`, `scene_avg`, `ootf` | Some version 1 streams also give a 99.99th percentile luminance, stored in `max_pq_y` / `avg_pq_y` |
| Dolby Vision RPU | `repr.dovi`, `min_luma`, `max_luma` | Sets BT.2020 + PQ and the color system to `DOLBYVISION` |
| Dolby Vision level 1 | `max_pq_y`, `avg_pq_y` | Per-scene peak and average |
| Matroska container tags | HDR10 fields | Merged in only where the decoded frame has nothing ([`fix_image_params`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/filters/f_decoder_wrapper.c#L625)) |

In Matroska, HDR10+ also arrives as ITU-T T.35 block additions, converted to packet side data in `demux/packet.c`.

Then [`mp_image_params_guess_csp`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/mp_image.c#L989):

- fills in missing matrix, range, primaries and transfer
- infers a peak from the transfer function if none is tagged
- **erases HDR metadata from SDR content**, since leftover tags after conversion would break tone mapping

Changes to `color.hdr` or the Dolby Vision pointer are *dynamic* and do not reconfigure the VO. Any other parameter change is *static* and does.

`--vf=format` can override or strip metadata: `max-luma`, `min-luma`, `dolbyvision=no`, `hdr10plus=no`, `enhancement-layer=no` ([`vf_format_process`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/filter/vf_format.c#L135)).

## 5. Choosing the target

### What the display reports

[`get_target_csp`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L1405) starts from the backend's `target_csp`:

| Backend | Source |
|---|---|
| D3D11 and Vulkan on Windows | DXGI output description: color space, peak, black, primaries ([`mp_dxgi_desc_to_color_space`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/d3d11_helpers.c#L1102)) |
| Wayland (Vulkan, EGL) | Compositor's preferred color description |
| DRM (EGL) | Display's advertised HDR metadata and chromaticity. sRGB if it advertises no HDR10 or HLG |
| Others | Unknown. Assumed HDR10 (PQ) unless `--target-trc` is set |

The display's MaxFALL is dropped, because there it means "full frame luminance", a different quantity.

### The swapchain hint

[`mppl_video_get_target_hint`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L1436) decides what to request from the swapchain. `--target-colorspace-hint=auto` enables this only when the display's parameters are known.

| `--target-colorspace-hint-mode` | Behavior |
|---|---|
| `target` (default) | Use the display's parameters. mpv tone maps, and the display should need no further mapping |
| `source` | Send the source's metadata. The display or compositor does the mapping ("passthrough") |
| `source-dynamic` | As `source`, with the peak taken from dynamic metadata, sent as per-scene HDR10. Experimental |

Adjustments then follow in order: infer missing values, apply the inverse tone mapping target, apply `--target-prim`, `--target-gamut`, `--target-trc` and `--target-peak`, replace the peak with reference white for SDR targets, then fix up MaxCLL and MaxFALL. An ICC profile overrides everything.

### Final target

[`apply_target_options`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L1178) fills the render target.

- With `--target-colorspace-hint-strict=yes` (default) and hinting active, values the swapchain actually returned win over user options. The options still shaped the request, since the hint includes them.
- `--target-contrast` sets the black level. `auto` uses the reported black, and `inf` uses about zero.
- The target's HDR primaries are clipped so they fit inside its container, except for scRGB.

### SDR reference white

[`get_ref_luma`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L876) returns `--hdr-reference-white` if set, otherwise the system's SDR white level (Windows only). It becomes the peak of SDR video, SDR targets, and subtitles, so SDR content in an HDR desktop matches other windows.

## 6. Peak detection

### When it runs

[`hdr_update_peak`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/renderer.c#L1255) runs it only if all of these hold:

- it is enabled (`--hdr-compute-peak` is not `no`) and the source is HDR
- the GPU supports SSBOs and, where FBOs exist, a storable format
- the source format's *nominal* peak exceeds the target peak. PQ counts as 10000 cd/m², so it runs for essentially all PQ content on a real display
- authored metadata does not already provide **both** HDR10+ style and CIE Y style values
- the HDR10+ OOTF is not in use with `st2094-40`
- no conversion LUT replaces tone mapping

Dolby Vision level 1 alone supplies only the CIE Y pair, so detection still runs and adds the rest.

### The shader

[`pl_shader_detect_peak`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L1404), with 16x16 workgroups:

1. Linearize the pixel. If the mastering primaries are usable, convert to that space.
2. Compute luminance as PQ (14-bit) and max(R, G, B) as linear light (16-bit, 1.0 = 10000 cd/m²).
3. Suppress near-black luminance with a smoothstep from 0 to 1% PQ, so letterbox bars and noise do not count.
4. Optionally add max(R, G, B) to a 64-bin histogram covering the upper half of PQ. Everything from about 90 cd/m² down falls into the first bin.
5. Reduce within the workgroup using shared memory (and subgroup operations if available). One invocation then updates the buffer, which is split into 12 slices to reduce contention on global atomics.

### On the CPU

[`update_peak_buf`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L1291) reads the buffer and derives five values:

| Value | Meaning |
|---|---|
| `avg_pq` | Mean PQ luminance over non-black workgroups |
| `max_y_pq` | Maximum luminance |
| `max_pq` | Maximum of max(R, G, B), or its percentile if `--hdr-peak-percentile` is between 0 and 100 |
| `scene_avg_pq` | Mean linear max(R, G, B), stored as PQ |
| `scene_max_pq` | Equal to `max_pq` for the frame |

Smoothing:

```
coeff = 1 - exp(-1 / smoothing_period)        // period 20 frames -> about 0.0488
state += coeff * (measured - state)

// scene change: bypass the filter when the average jumps
delta  = (active workgroups / all workgroups) * |avg_measured - avg_state|
k      = smoothstep(0.01, 0.03, delta)        // --hdr-scene-threshold-low/high, in % PQ
state  = mix(state, measured, k)
```

Changes smaller than one 14-bit PQ step are ignored. The result is exported as `max_pq_y = min(max_y_pq, max_pq)`, `avg_pq_y`, `scene_avg` and `scene_max`. mpv copies these into `vo->params`, which makes them visible as properties.

With `--allow-delayed-peak-detect=no` (default), the renderer inserts an intermediate texture so the measurement belongs to the same frame. With `yes`, it may lag by a frame.

## 7. Source and target ranges

[`pl_color_space_nominal_luma_ex`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/colorspace.c#L867) turns metadata into a min, max and average.

1. Start with HDR10 `min_luma` / `max_luma`, or `max_cll` if the peak is missing.
2. If HDR10+ values exist, they replace max and average, converted from max(R, G, B) to luminance.
3. If CIE Y values exist (Dolby Vision L1 or the measurement), they replace max and average again. **The last one wins.**
4. Anything still unknown is inferred: nominal peak of the transfer (PQ 10000, HLG 1000, SDR 203), black 1e-6 for HDR or peak/1000 for SDR.

The source uses all metadata types. The target uses static values only.

[`pl_color_space_infer_map`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/colorspace.c#L1023) then reconciles the two. Cases that matter:

- SDR to SDR: luminance is matched, so nothing is tone mapped.
- HLG to HDR: the HLG peak is set to the *target* peak, so the HLG system gamma adapts to the display.
- HDR to unknown SDR: the target becomes BT.1886.

## 8. The color map, step by step

All of this is [`pl_shader_color_map_ex`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L1949).

### 8.1 Merge and range setup

Detected values fill only fields the source left at zero. Then, when inverse tone mapping is off:

```
input_max = max(input_max, output_max)      // never expand
input_max = max(input_max, PQ(max(scene_max)))
```

The second line matters for saturated content. A pure blue highlight has a channel value far above its luminance, and the curve must cover it.

### 8.2 Dynamic target (exposure)

Used only if a scene average is known, inverse mapping is off, and the source exceeds the display. Let P = display peak, S = source peak, F = scene average, all in PQ:

```
u = P
v = F - 0.09
T = clamp(0.5*(u + v) + hypot(0.5*(u - v), 0.04), P, S)     // smooth max(u, v)

if (P < T < S):
    exposure   = nits(P) / nits(T)
    output_max = T                              // curve maps into [.., T]
    output_min = PQ(display_black / exposure)   // lands on the real black afterwards
```

Compressing 10000 cd/m² straight into 203 costs a lot of highlight contrast. Giving the curve a higher virtual ceiling and then dimming linearly keeps more. The offset of 0.09 PQ limits how far a bright scene may drift from its original brightness.

Because the maximum is soft, the exposure is slightly below 1 even for dark scenes: about 0.96 for a 203 cd/m² display with a 5 cd/m² scene average (section 16).

### 8.3 Skip conditions

If neither tone mapping nor gamut mapping is needed, the shader is just a 3x3 matrix. Without a state object (used for most overlays), advanced methods are replaced by `linear` tone mapping and `saturation` gamut mapping, which need no LUTs.

### 8.4 Mastering color space

If the mastering primaries are valid, differ from the container and lie within it ([`use_mastering_space`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L1078)), pixels are converted to that space first. BT.2020 content mastered on a P3 display is therefore tone mapped in P3, and the same primaries define the source gamut.

### 8.5 Mastering-peak soft clip

Channel values above the mastering display's peak are folded back, since the mastering display could not have shown them:

```
x = color / master_peak
t = max(x - 0.95, 0) / 0.05
x = min(x, 0.95) + 0.05 * t / (1 + t)
color = mix(color, x * master_peak, strength)
```

`strength` is `--hdr-mastering-clip` (default 1), faded to zero as measured luminance goes from 1.1x to 1.4x the mastering peak, which would mean the metadata is wrong. It needs a running measurement and a mastering peak below 9999 cd/m².

### 8.6 Into IPT

```
lms   = M_rgb2lms * rgb            // HPE matrix with 4% crosstalk, adapted to D65
lmspq = PQ_OETF(lms * 203/10000)
ipt   = M_lms2ipt * lmspq          // I = intensity; P, T = color
```

### 8.7 The curve

The selected function fills a 256-entry 1D LUT, PQ in and PQ out ([`pl_tone_map_generate`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/tone_mapping.c#L148)). The curve may internally work in PQ, nits or normalized light; conversion is automatic. The LUT is regenerated when parameters change. `clip` and `linear` have direct GLSL versions.

### 8.8 Applying the curve

`tm()` is the curve, `E()` the PQ EOTF, and `flare` the curve's output black. Linear values here use 1.0 = 10000 cd/m²; the result is rescaled to 1.0 = 203. `knee_in` is the scene average (clamped as in section 9), and `knee_gain` is the curve's gain at that point.

```
// A. chromaticity-preserving: one gain for the whole pixel
x    = max(R, G, B)  (clamped to 0..1)
gain = max(E(tm(PQ(x))) - flare, 0) / x

// B. per-cone ("film response")
o    = E(tm(lmspq))                        // each of L, M, S separately

// blend weight per cone
u    = x > knee_in ? clamp(1 - gain / knee_gain, 0, 1)^2 : 0
w    = film_strength * mix(lms / max(lms), 1, u)

rgb  = exposure * M_lms2rgb * (flare + mix(lms * gain, o - flare, w))
```

- **A** keeps hue and saturation exactly, and bounds every channel by the curve. Compressed highlights can look flat and over-saturated.
- **B** compresses each cone separately, so very bright colors drift toward white, as film does.
- The weight grows with how strongly the pixel is compressed relative to the knee (`u`), and with each cone's share of the pixel.
- Where the curve is linear, A and B agree, so `film_strength` changes only compressed content.
- `film_strength` ranges from 0 to 2. Above 1 it extrapolates.

### 8.9 Contrast recovery

Enabled by `--hdr-contrast-recovery` (default 0, or 0.3 in `--profile=high-quality`). [`get_feature_map`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/renderer.c#L2305) extracts intensity and downsamples it by `--hdr-contrast-smoothness` (3.5). The shader then tone maps the *low-frequency* level and adds the detail back:

```
d  = I - I_lowpass
lo = clamp(lmspq - d, 0, 1)
o  = mix(tm(lmspq), tm(lo) + (lmspq - lo), recovery)
```

This changes only branch **B** of 8.8, so its visible strength scales with the film-response weight. With `--hdr-film-strength=0` it has no effect at all. (Tested: output with recovery 0 and 1 was bit-identical.)

### 8.10 Gamut mapping and output

The result is converted to IPT again and looked up in the gamut LUT (section 10). It then goes to linear RGB in the target primaries and through the target transfer function ([`pl_shader_linearize`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L748) and its inverse). BT.1886 is modeled with the real black point.

## 9. Tone curves

| `--tone-mapping` | Works in | Inverse | Idea |
|---|---|---|---|
| `auto` | | | `spline` in gpu-next, `bt.2390` in gpu |
| `spline` | PQ | yes | Hyperbolic toe, linear middle, hyperbolic shoulder around an adaptive knee |
| `bt.2390` | PQ | no | Linear, then Hermite roll-off. Knee offset 1.0, where the specification uses 0.5 |
| `bt.2446a` | nits | yes | ITU-R BT.2446 method A |
| `st2094-40` | nits | no | HDR10+ Bezier OOTF, or a generated one without metadata |
| `st2094-10` | nits | no | Rational curve through three points |
| `reinhard`, `mobius`, `hable`, `gamma` | linear | no | Classic operators |
| `linear` | PQ | yes | Linear stretch in PQ |
| `clip` | linear | identity | No mapping |

### The adaptive knee

Used by `spline`, `st2094-10`, and `st2094-40` without metadata ([`st2094_pick_knee`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/tone_mapping.c#L229)). All values are in PQ:

```
src_knee = scene average, or 40% of the source range if unknown
           clamped to [10%, 80%] of the source range
adapted  = the same relative position in the target range
a        = mix(1, 0.3, smoothstep(dst_min, 10% of target range, src_knee))
dst_knee = mix(min(src_knee, 80% of target range), adapted, a)
           at least 10% of the target range
```

So the knee sits at the scene's average brightness and is mapped mostly (70%) to the **same absolute** brightness, with 30% relative adaptation. Where the knee is too dark for the display to reproduce, it fades to fully relative.

### Spline

[`spline`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/tone_mapping.c#L556), with constants `spline_contrast` 0.5, `slope_tuning` 1.5, `slope_offset` 0.2, `spline_shoulder` 0.15:

```
slope = (dst_knee - out_min) / (src_knee - in_min)
r     = clamp(1.5 * (in_max/out_max - 1), 0.2, 1.2)       // PQ values
slope = slope ^ ((1 - 0.5) * r)

// coordinates relative to the knee
xu, yu = end of the linear part: 0.9 * 0.15 of the output range above the knee,
         or 0 if the range above the knee is not compressed

x <= 0       y = slope*x / (1 + Pk*x)                     // toe, hits (in_min, out_min)
0 < x <= xu  y = slope*x
x > xu       y = yu + slope*(x-xu) / (1 + Qk*(x-xu))      // shoulder, hits (in_max, out_max)
```

`Pk` and `Qk` are solved so the curve and its slope are continuous and the end points are exact. mpv's manual still calls this a polynomial.

### BT.2390

[`bt2390`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/tone_mapping.c#L466), on values normalized to the source range:

```
ks = (1 + offset) * maxLum - offset          // offset = 1.0
x < ks:  unchanged
x >= ks: Hermite spline from (ks, ks) to (1, maxLum)
then black point: x += minLum * (1 - x)^b, b = min(1/minLum, 4), with gain correction
```

### ST 2094-40

[`st2094_40`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/tone_mapping.c#L303) uses the authored Bezier curve, defined for a target luminance T. If the display is darker than T, it scales the knee down and bends the curve toward clipping. If brighter, it blends toward linear.

### Constants

`--tone-mapping-knee-*`, `--tone-mapping-slope-*`, `--tone-mapping-spline-contrast`, `--tone-mapping-reinhard-contrast`, `--tone-mapping-linear-knee` and `--tone-mapping-exposure` set these. `spline_shoulder` has no mpv option; use `--libplacebo-opts=spline_shoulder=<value>`.

## 10. Gamut mapping

[`pl_gamut_map_generate`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/gamut_mapping.c#L412) builds a 48 x 32 x 256 table indexed by intensity, chroma and hue (IPTPQc4), filled on up to 32 threads. It is stored as 16-bit UNORM, cached on disk, and sampled linearly. The intensity range is the target's static range, so it does not change with scene metadata.

It is skipped if the target gamut contains the source with the same white point and, for bidirectional functions, the gamuts are equal. By default the mapping never expands: the target gamut is clipped to the source gamut first.

| `--gamut-mapping-mode` | Behavior |
|---|---|
| `auto`, `perceptual` | Default, see below |
| `relative` | Colorimetric. Moves out-of-gamut colors toward the hue's cusp along a power curve (gamma 1.8) |
| `absolute` | As `relative`, without white point adaptation |
| `saturation` | Maps primaries to primaries |
| `desaturate` | Reduces chroma at constant intensity |
| `darken` | Scales brightness so primaries fit, then clips |
| `linear` | Scales all chroma by one factor |
| `clip` | No mapping |
| `warn` | Marks out-of-gamut pixels |

`perceptual` ([`perceptual`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/gamut_mapping.c#L711)) in detail:

1. Compute a full saturation mapping (source primaries to target primaries).
2. Blend toward it with weight `0.8 * smoothstep(0.3, 1, C / Cmax)`, so low-chroma colors are untouched.
3. In target RGB, fold over-range channels back with a Möbius soft clip (knee 0.7), weighted by the pixel's saturation.
4. Clamp to the target range.

## 11. Format specifics

### HLG

Linearization applies the inverse OETF and the OOTF ([`pl_shader_linearize`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L748)):

```
gamma = 1.2 * 1.111 ^ log2(peak / 1000)      // BT.2100-3 extended formula, at every peak
E     = inverse_OETF((1 - b) * signal + b) / 12      // b = black lift
out   = peak * E * Y(E) ^ (gamma - 1)
```

With HDR output the peak is the display's. With SDR output it is the tagged peak, or 1000, followed by normal tone mapping.

### Dolby Vision

Handled during decoding to RGB ([`pl_shader_decode_color_ex`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L422)), before tone mapping:

1. **Reshape** each component with piecewise polynomials or MMR (multivariate regression), with up to 8 segments ([`pl_shader_dovi_reshape`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L242)).
2. **Compose the enhancement layer** if it carries a residual ([`sh_dovi_compose_nlq`](https://code.videolan.org/videolan/libplacebo/-/blob/01097db3b288b49405903a0ab7d1e56d349d10ea/src/shaders/colorspace.c#L193)): `sign(r) * ((|r| - 0.5) * slope + threshold)`, clamped and added.
3. Apply the RPU's matrices, going through LMS to BT.2020 PQ.

After that it is ordinary PQ with RPU-supplied luminance. Level 1 steers tone mapping. A search of both trees found no code using the creative trim levels (such as L2 and L8).

### HDR10+

Scene maximum and average feed the ranges for every curve. The Bezier OOTF is used only with `--tone-mapping=st2094-40`.

If only HDR10+ is present, peak detection usually still runs. Its CIE Y result then overrides HDR10+ for range and average (section 7, step 3), while the authored `scene_max` and `scene_avg` still set the widened input range and the exposure.

## 12. Inverse tone mapping

`--inverse-tone-mapping` (default off) lets the curve expand. It expands with `spline`, `bt.2446a` and `linear`. `clip` accepts it but leaves values unchanged. For other curves the output peak is limited to the source peak. The dynamic target is disabled. For HDR displays, the hint takes transfer and luminance from the display.

## 13. Subtitles and OSD

[`bgra_overlay_color`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c#L407) and its libass counterpart assign each overlay a color space:

- Text: sRGB at reference white, or at `--sub-hdr-peak` over HDR video.
- Image subtitles in the video's color space: treated as HDR with peak `--image-subs-hdr-peak` (1000 by default), or the video's own metadata.
- Explicitly tagged bitmaps: as tagged.

libplacebo maps overlays with `linear` and `saturation`, unless the overlay's color space equals that of the video it is drawn with. In that case it uses the video's full tone mapping.

## 14. The older `gpu` VO

[`pass_colormanage`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/video.c#L2775) and [`pass_color_map`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/video_shaders.c#L845):

| | gpu-next | gpu |
|---|---|---|
| Dynamic metadata | HDR10+, Dolby Vision L1 | None; static peak plus measurement |
| Dolby Vision | Reshaping and enhancement layer | Mapping undone, base layer only |
| Curves | All | clip, mobius, reinhard, hable, gamma, linear, bt.2390 |
| Default curve | spline | bt.2390 |
| Curve evaluation | 1D LUT | Inline GLSL |
| Black point | Adapted | Ignored |
| Gamut | 3D LUT, 10 modes | Matrix, then desaturating clip (also clip, warn) |
| Scene average | Places the knee and the exposure | Scales exposure only |
| Inverse mapping | Yes | No |
| Display query | Yes | No; target from options and FBO |

[`pass_tone_map`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/video_shaders.c#L687) in outline:

```
sig_max = max(R, G, B)
slope   = min(max_boost, 0.25 / sig_avg)           // sig_avg measured, else 0.25
sig     = curve(min(rgb, peak) * slope)            // per channel
color  *= sig[max channel] / original[max channel] // chromaticity-preserving
coeff   = 0.9 * (max(sig_max_out - 0.18, 1e-6) / max(sig_max_out, 1)) ^ 0.2
color   = mix(color, sig, coeff)                   // toward per-channel for brighter pixels
```

(Shown with the target-peak scaling factors left out.) Primaries are converted after tone mapping.

Its peak detector uses 8x8 workgroups, max(R, G, B), a **geometric** mean, and a scene threshold in **decibels**. The same option values therefore mean different things in the two VOs.

## 15. Options

Defaults are from the option tables in [`gl_video_conf`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu/video.c#L440) and [`video/out/gpu_next/video.c`](https://github.com/mpv-player/mpv/blob/6a981983120a7008d206bfd754837749ab8ea128/video/out/gpu_next/video.c).

| Option | Default | VO | Effect |
|---|---|---|---|
| `--tone-mapping` | auto | both | Curve |
| `--tone-mapping-param` | default | gpu | Curve parameter |
| `--tone-mapping-max-boost` | 1.0 | gpu | Limit on exposure gain |
| `--tone-mapping-*` constants | section 9 | gpu-next | Curve constants |
| `--inverse-tone-mapping` | no | gpu-next | Allow expansion |
| `--gamut-mapping-mode` | auto | both | Gamut method |
| `--hdr-compute-peak` | auto | both | Peak detection |
| `--hdr-peak-percentile` | 0 (off; same as 100) | gpu-next | Histogram percentile |
| `--hdr-peak-decay-rate` | 20 | both | Smoothing period in frames |
| `--hdr-scene-threshold-low` / `-high` | 1 / 3 | both | % PQ in gpu-next, dB in gpu |
| `--allow-delayed-peak-detect` | no | gpu-next | Allow one frame of lag |
| `--hdr-contrast-recovery` | 0 | gpu-next | Detail recovery |
| `--hdr-contrast-smoothness` | 3.5 | gpu-next | Its low-pass size |
| `--hdr-mastering-clip` | 1.0 | gpu-next | Soft clip at the mastering peak |
| `--hdr-film-strength` | 0.3 | gpu-next | Per-cone blend |
| `--hdr-reference-white` | auto | gpu-next | SDR white in HDR |
| `--target-peak`, `--target-trc`, `--target-prim` | auto | both | Target overrides |
| `--target-contrast`, `--target-gamut` | auto / unset | gpu-next | Target black and gamut |
| `--target-colorspace-hint` | auto | gpu-next | Set swapchain color space |
| `--target-colorspace-hint-mode` | target | gpu-next | Whose metadata to send |
| `--target-colorspace-hint-strict` | yes | gpu-next | Prefer returned values |
| `--sub-hdr-peak` / `--image-subs-hdr-peak` | auto / 1000 | gpu-next | Overlay brightness |
| `--tone-mapping-visualize` | no | gpu-next | Draw the LUTs on screen |

Profiles: `fast` turns peak detection off. `high-quality` sets percentile 99.995 and contrast recovery 0.30.

### Inspecting a running player

- Properties: `video-params`, `video-out-params`, `video-target-params`, with `max-luma`, `max-cll`, `scene-avg`, `max-pq-y`, `avg-pq-y` and others as sub-properties.
- `--tone-mapping-visualize` draws the curve and the gamut LUT.
- The renderer names its pass after the mapping, for example `spline tone map (1000 -> 203)`. That name shows in the per-pass timing data.
- libplacebo logs `Dynamic tone map target` at debug level.

## 16. Reference values

Computed with a Python transcription of the formulas, which agrees with libplacebo's own tables (section 19). Useful as a first check for a reimplementation.

**PQ signal for common luminances**

| cd/m² | 1 | 10 | 100 | 203 | 400 | 600 | 1000 | 4000 |
|---|---|---|---|---|---|---|---|---|
| PQ | 0.1499 | 0.2997 | 0.5081 | 0.5807 | 0.6526 | 0.6963 | 0.7518 | 0.9026 |

**Dynamic target, 203 cd/m² display** (source peak 1000 or 4000 gives the same result)

| Scene average (cd/m²) | 5 | 20 | 50 | 100 | 200 | 400 |
|---|---|---|---|---|---|---|
| Virtual target (cd/m²) | 210.4 | 213.0 | 216.5 | 221.9 | 234.2 | 275.0 |
| Exposure | 0.965 | 0.953 | 0.938 | 0.915 | 0.867 | 0.738 |

**Curves alone** (before the dynamic target), output in cd/m². SDR target: 203 peak, 0.203 black.

| Input | spline 1000 -> 203 | bt.2390 1000 -> 203 | spline 4000 -> 203 | spline 4000 -> 600, average 50, zero black |
|---|---|---|---|---|
| 0 | 0.203 | 0.203 | 0.203 | 0 |
| 1 | 1.58 | 1.87 | 1.63 | 0.73 |
| 10 | 9.33 | 11.5 | 8.43 | 7.18 |
| 50 | 37.8 | 50.5 | 33.5 | 36.2 |
| 100 | 61.3 | 87.6 | 53.5 | 72.1 |
| 203 | 94.1 | 134.7 | 78.2 | 129.6 |
| 400 | 134.5 | 177.0 | 104.7 | 205.4 |
| 1000 | 203 | 203 | 143.4 | 339.4 |
| 4000 | | | 203 | 600 |

The first three curves assume an unknown scene average.

## 17. Notes for a reimplementation

What each piece contributes, for deciding what to keep in a smaller renderer:

1. **Essential:** correct PQ/HLG linearization, a curve in PQ space, black point handling, and a max(R, G, B) gain (branch A). This alone gives a stable, hue-preserving result.
2. **Large benefit:** scene average and peak driving the knee, with smoothing and scene-change bypass. Without compute shaders, a downsampled readback can approximate the measurement.
3. **Moderate benefit:** gamut mapping instead of clipping, and the per-cone blend (branch B).
4. **Refinements:** dynamic target, mastering space, mastering clip, contrast recovery.

Do these in linear light with float precision. The gamut LUT can be replaced by a matrix plus a soft clip at a visible cost in saturated colors.

These are my judgments from reading the code, not measured results.

## 18. Easy to get wrong

- Zero means unknown, not black or absent light.
- Metadata precedence for ranges is last-wins (CIE Y over HDR10+ over HDR10), but for *filling fields* authored beats measured.
- Peak detection is gated on the transfer's nominal peak, not the tagged peak.
- The mastering clip and the dynamic target depend on measured or dynamic data. Turning peak detection off changes the look of plain HDR10 content beyond the curve itself.
- `--tone-mapping-param` and `--tone-mapping-max-boost` do nothing in gpu-next. (Tested.)
- In `source` hint mode the display does the tone mapping, so mpv's curve options may have no effect.
- **Peak detection depends on the workgroup size.** It is merged into whatever compute shader comes before it, such as a chroma scaler, and inherits that shader's workgroups. Averages are taken per workgroup, so results shift slightly. In one upscaling test, 240 instead of 920 workgroups moved the final image by a mean ΔE ITP of 0.27 on the brightest frame.
- **Intermediate textures are 16-bit float, and the tested GPU truncates.** In PQ this shows in the numbers: 1494 cd/m² became 1491 in one test pixel. Truncation instead of rounding biases upscaled chroma downward by up to half a 10-bit code (mean error 0.44 codes on an SDR film if not modeled, 0.0005 if modeled). It was the same with D3D11 and Vulkan. Fragment and compute shaders do not convert identically.
- **Chroma is normalized before that truncation.** Limited range keeps the raw code (scaled by a power of two), while full range is first divided by 1023. The tested Dolby Vision profile 5 file is full range.
- **Dolby Vision curves are not continuous.** In the tested film, neighboring segments differ by up to one 10-bit code where they meet, so a luma code exactly on a pivot must pick the upper segment. Compare in 32-bit float.
- **Level 1 averages can be far from the image.** At one point of the tested film the metadata said 10.1 cd/m² on average, and the measurement 0.4. mpv uses the metadata for the knee. The same 10.1 appeared at two unrelated points, which suggests a floor in the authoring tool.

## 19. What was checked

Measured with mpv-probe on 4K Dolby Vision profile 5, HDR10 and SDR films, and on synthetic HDR10, HDR10+, HLG and SDR clips (D3D11 and Vulkan, AMD RX 6600 XT):

| Statement | Result |
|---|---|
| Spline and BT.2390 formulas (section 9) | Match libplacebo's LUTs within 1.4e-7 PQ, in 6 configurations |
| Dynamic target formula (8.2) | Matches within 1e-4 in exposure, SDR and 600 cd/m² targets |
| Dolby Vision polynomial reshaping, matrices and LMS conversion (11) | Independent decoder matches, mean error 0.0024 of a 10-bit code or less at 6 points of a profile 5 film |
| Dolby Vision level 1 steers tone mapping, and detection still runs (6, 11) | Confirmed |
| Curve application, film response, exposure (8.8) | Recomputed images match, ΔE ITP at most 0.08 |
| Mastering space and soft clip (8.4, 8.5) | Match, ΔE ITP below 0.01 |
| Gamut LUT lookup (8.10, 10) | Matches, ΔE ITP at most 0.1 |
| HDR10+ with CIE Y values replaces peak detection (6) | Confirmed |
| Without peak detection and dynamic metadata, exposure and mastering clip are off (18) | Confirmed |
| Contrast recovery has no effect at film strength 0 (8.9) | Confirmed |

Not checked: Dolby Vision profiles 7 and 8, enhancement layers and MMR reshaping, the `gpu` VO (section 14), swapchain hinting (5), subtitles (13), and everything in section 17.
