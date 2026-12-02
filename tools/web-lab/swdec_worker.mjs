import * as MB from "./node_modules/mediabunny/dist/bundles/mediabunny.mjs";
onmessage = async e => { try { postMessage(await go(e.data)); } catch (x) { postMessage({ err: String(x), stack: x?.stack }); } };
async function go({ f, build = "simd", start = 0, n = 100, threads = 6, type = 1, frame = "", copy = 0, pts = 0 }) {
  const input = new MB.Input({ source: new MB.UrlSource(new URL(f, location).href), formats: MB.ALL_FORMATS });
  const tr = await input.getPrimaryVideoTrack(); const cfg = await tr.getDecoderConfig(); const sink = new MB.EncodedPacketSink(tr);
  const pk = []; let p = await sink.getKeyPacket(+start); while (p && pk.length < +n) { pk.push(p); p = await sink.getNextPacket(p); }
  const M = await (await import(`/wasm/ff-${build}.mjs`)).default();
  const put = b => { const q = M._malloc(b.length); M.HEAPU8.set(b, q); return q; };
  const ex = cfg.description ? new Uint8Array(cfg.description.buffer ?? cfg.description, cfg.description.byteOffset ?? 0, cfg.description.byteLength) : new Uint8Array(0);
  const op = M._d_open(0, put(ex), ex.length, +threads, +type); if (op < 0) return { err: "open " + op };
  let frames = 0, dump = null, tcopy = 0, last = 0, gaps = []; const t0 = performance.now(); let first = 0;
  const big = new Uint8Array(3840 * 2160 * 3 + 1e6);
  const drain = async () => { for (;;) { const r = M._d_recv(); if (r < 0) return r; frames++; const now = performance.now(); if (!first) first = now - t0; else gaps.push(now - last); last = now;
    if (+copy) { const t = performance.now(); let o = 0; for (let k = 0; k < 3; k++) { const ls = M._d_i(13 + k) >>> 0, a = M._d_i(10 + k) >>> 0, h = k ? (M._d_i(1) + 1) >> 1 : M._d_i(1); big.set(M.HEAPU8.subarray(a, a + ls * h), o); o += ls * h; } tcopy += performance.now() - t; }
    if ((frame !== "" && frames - 1 === +frame) || (pts && Math.abs(M._d_pts() - pts * 1e6) < 5000)) { const W = M._d_i(0), H = M._d_i(1), P = []; for (let k = 0; k < 3; k++) { const ls = M._d_i(13 + k) >>> 0, a = M._d_i(10 + k) >>> 0, w = k ? (W + 1) >> 1 : W, h = k ? (H + 1) >> 1 : H; const o = new Uint8Array(w * h * 2); for (let y = 0; y < h; y++) o.set(M.HEAPU8.subarray(a + y * ls, a + y * ls + w * 2), y * w * 2); P.push(o); }
      dump = { W, H, fmt: M._d_i(2), pts: M._d_pts(), P }; { const np = M._malloc(4); for (let ty = 0; ty < 45; ty++) { const a = M._d_side(ty, np) >>> 0, n = M.HEAP32[np >> 2]; if (a) { (dump.side ??= []).push([ty, n]); if (n > 60 && n < 3000) await fetch(`/post/side${ty}`, { method: "POST", body: M.HEAPU8.slice(a, a + n) }); } } } } } };
  for (const x of pk) { const a = put(x.data); let r = M._d_send(a, x.data.length, x.timestamp * 1e6); while (r === -6) { await drain(); r = M._d_send(a, x.data.length, x.timestamp * 1e6); } M._free(a); await drain(); }
  M._d_send(0, 0, 0); await drain(); const ms = performance.now() - t0; gaps.sort((a, b) => a - b);
  if (dump) for (let k = 0; k < 3; k++) await fetch(`/post/plane${k}`, { method: "POST", body: dump.P[k] });
  return { build, threads: +threads, packets: pk.length, MB: +(pk.reduce((s, x) => s + x.data.length, 0) / 1e6).toFixed(1), frames, fps: +(frames / ms * 1e3).toFixed(2), first: +first.toFixed(0), gap99: gaps[Math.floor(gaps.length * .99)], copyMsPerFrame: +copy ? +(tcopy / frames).toFixed(2) : undefined, dump: dump && { W: dump.W, H: dump.H, fmt: dump.fmt, pts: dump.pts, side: dump.side } };
}
