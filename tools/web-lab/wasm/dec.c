#include <libavcodec/avcodec.h>
#include <libavutil/frame.h>
#include <libavutil/dovi_meta.h>
#include <libavutil/hdr_dynamic_metadata.h>
#include <string.h>
#include <emscripten.h>
static AVCodecContext *c; static AVFrame *f; static AVPacket *p;
EMSCRIPTEN_KEEPALIVE int d_open(int codec, uint8_t *ex, int n, int threads, int type) {
  const AVCodec *k = avcodec_find_decoder(codec == 0 ? AV_CODEC_ID_HEVC : codec == 1 ? AV_CODEC_ID_AV1 : AV_CODEC_ID_VP9);
  if (!k) return -1000;
  c = avcodec_alloc_context3(k); f = av_frame_alloc(); p = av_packet_alloc();
  if (n) { c->extradata = av_mallocz(n + 64); memcpy(c->extradata, ex, n); c->extradata_size = n; }
  c->thread_count = threads; c->thread_type = type;
  return avcodec_open2(c, k, 0);
}
EMSCRIPTEN_KEEPALIVE int d_send(uint8_t *b, int n, double pts) {
  if (!n) return avcodec_send_packet(c, 0);
  int r = av_new_packet(p, n); if (r < 0) return r;
  memcpy(p->data, b, n); p->pts = (int64_t)pts; r = avcodec_send_packet(c, p); av_packet_unref(p); return r;
}
EMSCRIPTEN_KEEPALIVE int d_recv(void) { return avcodec_receive_frame(c, f); }
EMSCRIPTEN_KEEPALIVE int d_i(int k) {
  switch (k) { case 0: return f->width; case 1: return f->height; case 2: return f->format; case 3: return f->color_range; case 4: return f->color_primaries; case 5: return f->color_trc; case 6: return f->colorspace; case 7: return f->chroma_location; case 10: case 11: case 12: return (int)f->data[k - 10]; case 13: case 14: case 15: return f->linesize[k - 13]; }
  return -1; }
EMSCRIPTEN_KEEPALIVE double d_pts(void) { return f->pts; }
EMSCRIPTEN_KEEPALIVE uint8_t *d_side(int type, int *n) { AVFrameSideData *s = av_frame_get_side_data(f, type); if (!s) { *n = 0; return 0; } *n = s->size; return s->data; }
EMSCRIPTEN_KEEPALIVE void *d_dovi(int k) { AVFrameSideData *s = av_frame_get_side_data(f, AV_FRAME_DATA_DOVI_METADATA); if (!s) return 0; AVDOVIMetadata *m = (void *)s->data; return k == 0 ? (void *)av_dovi_get_mapping(m) : k == 1 ? (void *)av_dovi_get_color(m) : (void *)av_dovi_get_header(m); }
EMSCRIPTEN_KEEPALIVE int d_w2c(void) { return 0; }
int main(void) { return 0; }
static AVFrame *S[16];
EMSCRIPTEN_KEEPALIVE int d_recv_slot(int s) { if (!S[s]) S[s] = av_frame_alloc(); return avcodec_receive_frame(c, S[s]); }
EMSCRIPTEN_KEEPALIVE void d_unref(int s) { av_frame_unref(S[s]); }
EMSCRIPTEN_KEEPALIVE double d_spts(int s) { return S[s]->pts; }
EMSCRIPTEN_KEEPALIVE int d_si(int s, int k) { f = S[s]; return d_i(k); }
