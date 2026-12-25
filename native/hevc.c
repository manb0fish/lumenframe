// FFmpeg decoder for the software path: HEVC, or H.264 when built with -DCODEC=AV_CODEC_ID_H264 (build.sh makes a module of
// each; the names here stay hevc_ in both). Decoded frames stay in shared WASM memory;
// JavaScript only gets pointers (slot table) and per-frame metadata.
#include <libavcodec/avcodec.h>
#include <libavutil/dovi_meta.h>
#include <libavutil/frame.h>
#include <libavutil/hdr_dynamic_metadata.h>
#include <libavutil/mastering_display_metadata.h>
#include <libavutil/buffer.h>
#include <libavutil/common.h>
#include <libavutil/log.h>
#include <libavutil/pixdesc.h>
#include <emscripten.h>
#include <pthread.h>
#include <string.h>
#include <malloc.h>

#ifndef CODEC
#define CODEC AV_CODEC_ID_HEVC
#endif
#define SLOTS 32
static AVCodecContext *c;
static AVPacket *p;
static AVFrame *S[SLOTS];
static double info[96]; // scalar frame information, see hevc_info
static float dovi[544];  // Dolby Vision RPU, see hevc_dovi

// A frame's planes in one block, back to back, rows a multiple of 256 bytes: the render worker uploads the block in a few
// large writes (over 4 MiB each: Chrome's fast path, half the time of a write per plane) and copies it into the plane
// textures on the GPU (rows of a multiple of 256 bytes). get_buffer2 runs on the decoder's threads: the pool is swapped
// under a lock when the size changes (the old one is freed once its last frame is).
static AVBufferPool *pool;
static size_t pool_size;
static pthread_mutex_t pool_lock = PTHREAD_MUTEX_INITIALIZER;
static _Atomic int pool_buffers; // frame buffers the pools hold (in use or waiting), for diagnosis
static void pool_free(void *opaque, uint8_t *data) { pool_buffers--; av_free(data); }
static AVBufferRef *pool_alloc(size_t size) {
  uint8_t *d = av_malloc(size);
  AVBufferRef *b = d ? av_buffer_create(d, size, pool_free, NULL, 0) : NULL;
  if (b) pool_buffers++; else av_free(d);
  return b;
}
static int get_buffer(AVCodecContext *s, AVFrame *f, int flags) {
  const AVPixFmtDescriptor *d = av_pix_fmt_desc_get(f->format);
  if (!d || d->nb_components != 3 || !(d->flags & AV_PIX_FMT_FLAG_PLANAR) || (d->flags & AV_PIX_FMT_FLAG_RGB))
    return avcodec_default_get_buffer2(s, f, flags);
  int w = f->width, h = f->height, align[AV_NUM_DATA_POINTERS];
  avcodec_align_dimensions2(s, &w, &h, align);
  int bytes = d->comp[0].depth > 8 ? 2 : 1, cw = AV_CEIL_RSHIFT(w, d->log2_chroma_w), ch = AV_CEIL_RSHIFT(h, d->log2_chroma_h);
  int ls0 = FFALIGN(w * bytes, 256), ls1 = FFALIGN(cw * bytes, 256);
  size_t size = (size_t)ls0 * h + 2 * (size_t)ls1 * ch + 256; // 256: room for reads just past the end
  pthread_mutex_lock(&pool_lock);
  if (size != pool_size) { av_buffer_pool_uninit(&pool); pool = av_buffer_pool_init(size, pool_alloc); pool_size = pool ? size : 0; }
  f->buf[0] = pool ? av_buffer_pool_get(pool) : NULL;
  pthread_mutex_unlock(&pool_lock);
  if (!f->buf[0]) return AVERROR(ENOMEM);
  f->data[0] = f->buf[0]->data;
  f->data[1] = f->data[0] + (size_t)ls0 * h;
  f->data[2] = f->data[1] + (size_t)ls1 * ch;
  f->linesize[0] = ls0; f->linesize[1] = f->linesize[2] = ls1;
  f->extended_data = f->data;
  return 0;
}

EMSCRIPTEN_KEEPALIVE int hevc_open(uint8_t *extradata, int n, int threads) {
  const AVCodec *k = avcodec_find_decoder(CODEC);
  av_log_set_level(AV_LOG_FATAL); // damaged input is normal after seeks, the console is not the place for it
  if (!k) return -1000;
  avcodec_free_context(&c);
  c = avcodec_alloc_context3(k);
  if (!p) p = av_packet_alloc();
  for (int i = 0; i < SLOTS; i++) if (!S[i]) S[i] = av_frame_alloc();
  if (n) { c->extradata = av_mallocz(n + AV_INPUT_BUFFER_PADDING_SIZE); memcpy(c->extradata, extradata, n); c->extradata_size = n; }
  c->thread_count = threads;
  c->thread_type = FF_THREAD_FRAME;
  c->pkt_timebase = (AVRational){ 1, 1000000 };
  c->get_buffer2 = get_buffer;
  return avcodec_open2(c, k, 0);
}
// skip: 1 drops frames nothing else refers to (used while decoding towards a seek target). 2 (HEVC): references of this
// picture that are missing were left out on purpose, and it only names them (hevc-plan.ts): FF_HEVC_FLAG2_REFS_LEFT_OUT
EMSCRIPTEN_KEEPALIVE int hevc_send(uint8_t *data, int n, double pts_us, int skip) {
  if (!n) return avcodec_send_packet(c, NULL);
  int r = av_new_packet(p, n);
  if (r < 0) return r;
  memcpy(p->data, data, n);
  p->pts = p->dts = (int64_t)pts_us;
  c->skip_frame = skip & 1 ? AVDISCARD_NONREF : AVDISCARD_DEFAULT;
  if (CODEC == AV_CODEC_ID_HEVC) c->flags2 = skip & 2 ? c->flags2 | 1 << 25 : c->flags2 & ~(1 << 25);
  r = avcodec_send_packet(c, p);
  av_packet_unref(p);
  return r;
}
EMSCRIPTEN_KEEPALIVE int hevc_recv(int s) { return avcodec_receive_frame(c, S[s]); }
EMSCRIPTEN_KEEPALIVE void hevc_release(int s) { av_frame_unref(S[s]); }
EMSCRIPTEN_KEEPALIVE void hevc_flush(void) { avcodec_flush_buffers(c); }
// Ends the decoder (its threads exit; the worker waits for them to go back to the pool before opening it again with another
// thread count, see hevc-post.js). Frames handed over keep their pictures. shrink: the picture pool is let go too (pictures
// still out are freed when they come back), for fewer threads: a pool keeps every picture it ever made.
EMSCRIPTEN_KEEPALIVE void hevc_close_codec(int shrink) {
  avcodec_free_context(&c);
  if (shrink) { pthread_mutex_lock(&pool_lock); av_buffer_pool_uninit(&pool); pool_size = 0; pthread_mutex_unlock(&pool_lock); }
}
EMSCRIPTEN_KEEPALIVE void hevc_close(void) {
  for (int i = 0; i < SLOTS; i++) if (S[i]) av_frame_unref(S[i]);
  avcodec_free_context(&c);
  pthread_mutex_lock(&pool_lock); av_buffer_pool_uninit(&pool); pool_size = 0; pthread_mutex_unlock(&pool_lock);
}
// Memory, for diagnosis: 0 bytes malloc has handed out, 1 bytes it holds from the heap, 2 frame buffers, 3 frame buffer size
EMSCRIPTEN_KEEPALIVE double *hevc_mem(void) {
  static double m[4];
  struct mallinfo i = mallinfo();
  m[0] = i.uordblks; m[1] = i.arena; m[2] = pool_buffers; m[3] = pool_size;
  return m;
}
EMSCRIPTEN_KEEPALIVE double hevc_pts(int s) { return (double)S[s]->pts; }

// 0 width 1 height 2 bit depth 3 chroma shift x 4 chroma shift y 5 range 6 primaries 7 transfer 8 matrix 9 chroma location
// 10-12 data pointers 13-15 strides 16 pts 17 has Dolby Vision 18 key frame
// 20 mastering primaries valid 21-28 r g b white xy 29 mastering luminance valid 30 min 31 max 32 MaxCLL 33 MaxFALL
// 40 HDR10+ valid 41-43 maxscl (nits) 44 average (nits) 45 application version 46 percentiles n, 47 + 2i percentage, 48 + 2i percentile
EMSCRIPTEN_KEEPALIVE double *hevc_info(int s) {
  AVFrame *f = S[s];
  const AVPixFmtDescriptor *d = av_pix_fmt_desc_get(f->format);
  memset(info, 0, sizeof info);
  info[0] = f->width; info[1] = f->height; info[2] = d ? d->comp[0].depth : 0;
  info[3] = d ? d->log2_chroma_w : 0; info[4] = d ? d->log2_chroma_h : 0;
  info[5] = f->color_range; info[6] = f->color_primaries; info[7] = f->color_trc; info[8] = f->colorspace; info[9] = f->chroma_location;
  for (int i = 0; i < 3; i++) { info[10 + i] = (double)(uintptr_t)f->data[i]; info[13 + i] = f->linesize[i]; }
  info[16] = (double)f->pts;
  info[17] = av_frame_get_side_data(f, AV_FRAME_DATA_DOVI_METADATA) != NULL;
  info[18] = !!(f->flags & AV_FRAME_FLAG_KEY);
  AVFrameSideData *sd = av_frame_get_side_data(f, AV_FRAME_DATA_MASTERING_DISPLAY_METADATA);
  if (sd) {
    AVMasteringDisplayMetadata *m = (void *)sd->data;
    if ((info[20] = m->has_primaries)) {
      for (int i = 0; i < 3; i++) for (int j = 0; j < 2; j++) info[21 + 2 * i + j] = av_q2d(m->display_primaries[i][j]);
      info[27] = av_q2d(m->white_point[0]); info[28] = av_q2d(m->white_point[1]);
    }
    if ((info[29] = m->has_luminance)) { info[30] = av_q2d(m->min_luminance); info[31] = av_q2d(m->max_luminance); }
  }
  sd = av_frame_get_side_data(f, AV_FRAME_DATA_CONTENT_LIGHT_LEVEL);
  if (sd) { AVContentLightMetadata *l = (void *)sd->data; info[32] = l->MaxCLL; info[33] = l->MaxFALL; }
  sd = av_frame_get_side_data(f, AV_FRAME_DATA_DYNAMIC_HDR_PLUS);
  if (sd) {
    AVDynamicHDRPlus *h = (void *)sd->data;
    if (h->application_version < 2 && h->num_windows) {
      info[40] = 1;
      for (int i = 0; i < 3; i++) info[41 + i] = 10000 * av_q2d(h->params[0].maxscl[i]);
      info[44] = 10000 * av_q2d(h->params[0].average_maxrgb);
      info[45] = h->application_version;
      int n = h->params[0].num_distribution_maxrgb_percentiles;
      info[46] = n;
      for (int i = 0; i < n && i < 15; i++) { info[47 + 2 * i] = h->params[0].distribution_maxrgb[i].percentage; info[48 + 2 * i] = av_q2d(h->params[0].distribution_maxrgb[i].percentile); }
    }
  }
  return info;
}

// 0-2 nonlinear offset, 3-11 nonlinear matrix (row major), 12-20 linear matrix, 21/22 source min/max PQ, 23 level 1 valid, 24 max, 25 average.
// Component k at o = 32 + 168*k: o[0] pivot count, o[1..9] pivots, o[12 + 4*seg] = { c0, c1, c2, mmr order (0 = polynomial) },
// MMR segments: { constant, seg, 0, order }, coefficients at o[44 + 21*seg + 7*order].
EMSCRIPTEN_KEEPALIVE float *hevc_dovi(int s) {
  AVFrameSideData *sd = av_frame_get_side_data(S[s], AV_FRAME_DATA_DOVI_METADATA);
  if (!sd) return 0;
  AVDOVIMetadata *m = (void *)sd->data;
  const AVDOVIRpuDataHeader *h = av_dovi_get_header(m);
  const AVDOVIDataMapping *map = av_dovi_get_mapping(m);
  const AVDOVIColorMetadata *col = av_dovi_get_color(m);
  memset(dovi, 0, sizeof dovi);
  for (int i = 0; i < 3; i++) dovi[i] = av_q2d(col->ycc_to_rgb_offset[i]);
  for (int i = 0; i < 9; i++) { dovi[3 + i] = av_q2d(col->ycc_to_rgb_matrix[i]); dovi[12 + i] = av_q2d(col->rgb_to_lms_matrix[i]); }
  dovi[21] = col->source_min_pq / 4095.0f; dovi[22] = col->source_max_pq / 4095.0f;
  AVDOVIDmData *l1 = av_dovi_find_level(m, 1);
  if (l1) { dovi[23] = 1; dovi[24] = l1->l1.max_pq / 4095.0f; dovi[25] = l1->l1.avg_pq / 4095.0f; }
  const float cs = 1.0f / (1 << h->coef_log2_denom), ps = 1.0f / (1 << h->bl_bit_depth);
  for (int k = 0; k < 3; k++) {
    const AVDOVIReshapingCurve *r = &map->curves[k];
    float *o = dovi + 32 + 168 * k;
    o[0] = r->num_pivots;
    for (int i = 0; i < r->num_pivots; i++) o[1 + i] = ps * r->pivots[i];
    for (int i = 0; i < r->num_pivots - 1; i++) {
      float *g = o + 12 + 4 * i;
      if (r->mapping_idc[i] == AV_DOVI_MAPPING_POLYNOMIAL) {
        for (int j = 0; j < 3; j++) g[j] = j <= r->poly_order[i] ? cs * r->poly_coef[i][j] : 0.0f;
      } else {
        if (i > 4) return 0; // room for five MMR segments; real streams use one
        g[0] = cs * r->mmr_constant[i]; g[1] = i; g[3] = r->mmr_order[i];
        for (int j = 0; j < r->mmr_order[i]; j++) for (int q = 0; q < 7; q++) o[44 + 21 * i + 7 * j + q] = cs * r->mmr_coef[i][j][q];
      }
    }
  }
  return dovi;
}
int main(void) { return 0; }
