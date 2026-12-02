// Decoder worker: demux (mediabunny) + FFmpeg WASM. Frames stay in shared WASM memory; only pointers are posted.
import * as MB from "./node_modules/mediabunny/dist/bundles/mediabunny.mjs";
let M, free = [], wake; const SLOTS = 10;
onmessage = e => { if (e.data.release !== undefined) { M._d_unref(e.data.release); free.push(e.data.release); wake?.(); } else go(e.data).catch(x => postMessage({ err: String(x.stack ?? x) })); };
async function go({ f, start, dur, threads }) {
  const input = new MB.Input({ source: new MB.UrlSource(new URL(f, location).href), formats: MB.ALL_FORMATS });
  const tr = await input.getPrimaryVideoTrack(), cfg = await tr.getDecoderConfig(), sink = new MB.EncodedPacketSink(tr);
  M = await (await import("/wasm/ff-simd.mjs")).default(); for (let i = 0; i < SLOTS; i++) free.push(i);
  const put = b => { const q = M._malloc(b.length); M.HEAPU8.set(b, q); return q; }, ds = cfg.description, ex = ds ? new Uint8Array(ds.buffer ?? ds, ds.byteOffset ?? 0, ds.byteLength) : new Uint8Array(0);
  if (M._d_open(0, put(ex), ex.length, threads, 1) < 0) throw new Error("open");
  postMessage({ memory: M.HEAPU8.buffer, mb: M.HEAPU8.length / 1e6 });
  let busy = 0, n = 0; const t0 = performance.now();
  const drain = async () => { for (;;) { while (!free.length) { const t = performance.now(); await new Promise(r => wake = r); busy -= performance.now() - t; } const s = free.pop(), r = M._d_recv_slot(s); if (r < 0) { free.push(s); return r; } n++; postMessage({ slot: s, pts: M._d_spts(s) / 1e6, w: M._d_si(s, 0), h: M._d_si(s, 1), data: [10, 11, 12].map(k => M._d_si(s, k) >>> 0), stride: [13, 14, 15].map(k => M._d_si(s, k)) }); } };
  let p = await sink.getKeyPacket(start); const end = start + dur;
  while (p && p.timestamp < end) { const a = put(p.data); let r; while ((r = M._d_send(a, p.data.length, p.timestamp * 1e6)) === -6) await drain(); M._free(a); await drain(); await new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); }); p = await sink.getNextPacket(p); }
  M._d_send(0, 0, 0); await drain(); busy += performance.now() - t0; postMessage({ done: n, decodeBusyFps: +(n / busy * 1e3).toFixed(1) });
}
