// libplacebo's own tone and gamut LUT generators (LGPL 2.1+), so the curves are mpv's and not a rewrite.
#include <libplacebo/tone_mapping.h>
#include <libplacebo/gamut_mapping.h>
#include <emscripten.h>

static struct pl_raw_primaries prim(const float *p) {
  return (struct pl_raw_primaries) { .red = {p[0], p[1]}, .green = {p[2], p[3]}, .blue = {p[4], p[5]}, .white = {p[6], p[7]} };
}
static struct pl_tone_map_params tp(int n, float imin, float imax, float iavg, float omin, float omax) {
  struct pl_tone_map_params p = {
    .function = &pl_tone_map_spline, .constants = { PL_TONE_MAP_CONSTANTS },
    .input_scaling = PL_HDR_PQ, .output_scaling = PL_HDR_PQ, .lut_size = n,
    .input_min = imin, .input_max = imax, .input_avg = iavg, .output_min = omin, .output_max = omax,
  };
  pl_tone_map_params_infer(&p);
  return p;
}
EMSCRIPTEN_KEEPALIVE void lp_tone(float *out, int n, float imin, float imax, float iavg, float omin, float omax) {
  struct pl_tone_map_params p = tp(n, imin, imax, iavg, omin, omax);
  pl_tone_map_generate(out, &p);
}
EMSCRIPTEN_KEEPALIVE float lp_tone_at(float x, float imin, float imax, float iavg, float omin, float omax) {
  struct pl_tone_map_params p = tp(256, imin, imax, iavg, omin, omax);
  return pl_tone_map_sample(x, &p);
}
EMSCRIPTEN_KEEPALIVE void lp_gamut(float *out, const float *in, const float *o, float lo, float hi, int I, int C, int h, int stride) {
  struct pl_gamut_map_params p = {
    .function = &pl_gamut_map_perceptual, .constants = { PL_GAMUT_MAP_CONSTANTS },
    .input_gamut = prim(in), .output_gamut = prim(o), .min_luma = lo, .max_luma = hi,
    .lut_size_I = I, .lut_size_C = C, .lut_size_h = h, .lut_stride = stride,
  };
  pl_gamut_map_generate(out, &p);
}
// Clips the target gamut to the source gamut, as mpv does unless gamut expansion is on.
EMSCRIPTEN_KEEPALIVE void lp_clip_gamut(float *out, const float *target, const float *source) {
  struct pl_raw_primaries t = prim(target), s = prim(source);
  if (pl_primaries_compatible(&s, &t)) t = pl_primaries_clip(&t, &s);
  const float o[8] = { t.red.x, t.red.y, t.green.x, t.green.y, t.blue.x, t.blue.y, t.white.x, t.white.y };
  for (int i = 0; i < 8; i++) out[i] = o[i];
}
