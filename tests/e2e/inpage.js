// Runs in the page under test. Reads what is really shown and records what is really played.
globalThis.T = {
  /** Frame number in the barcode of the picture on screen, or null. */
  async frame() {
    const W = 480, H = 270;
    let d, w = W;
    if (player.path === "native") {
      const c = T.c2d ??= Object.assign(document.createElement("canvas"), { width: W, height: H }).getContext("2d", { willReadFrequently: true });
      c.drawImage(player.nativeVideo, 0, 0, W, H);
      d = c.getImageData(0, 0, W, H).data;
    } else {
      const r = await player.engine.capture(W, H);
      if (!r?.width) return null;
      d = new Uint8Array(r.data);
    }
    const row = Math.floor(H * 0.05), bits = [];
    for (let k = 0; k < 48; k++) { const p = 4 * (row * w + Math.floor((k + 0.5) * W / 48)); bits.push(d[p] + d[p + 1] + d[p + 2]); }
    const lo = Math.min(...bits), hi = Math.max(...bits);
    if (hi - lo < 150) return null;
    const on = bits.map(b => b > (lo + hi) / 2);
    let v = 0;
    for (let k = 0; k < 24; k++) { if (on[k] === on[k + 24]) return null; if (on[k]) v += 2 ** k; }
    return v;
  },
  event: (type, ms = 15000) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("timeout waiting for " + type + " at " + player.currentTime)), ms);
    const err = () => { clearTimeout(t); rej(new Error("error event: " + player.error?.message)); };
    player.addEventListener(type, () => { clearTimeout(t); player.removeEventListener("error", err); res(performance.now()); }, { once: true });
    player.addEventListener("error", err, { once: true });
  }),
  /** Seeks and reports how long it took and what is on screen. */
  async seek(t, ms = 20000) {
    const t0 = performance.now(), p = T.event("seeked", ms);
    player.currentTime = t;
    const t1 = await p;
    return { ms: t1 - t0, at: player.currentTime };
  },
  sleep: ms => new Promise(r => setTimeout(r, ms)),

  // --- recording the output ---
  async tap() {
    T.untap?.();
    let ctx, node;
    if (player.path === "native") {
      // createMediaElementSource works once per element; keep it
      T.nctx ??= new AudioContext({ sampleRate: 48000, latencyHint: "balanced" });
      if (!T.nsrc) { T.nsrc = T.nctx.createMediaElementSource(player.nativeVideo); T.nsrc.connect(T.nctx.destination); }
      ctx = T.nctx; node = T.nsrc;
      await ctx.resume();
    } else { ctx = player.engine.audioNodes.context; node = player.engine.audioNodes.output; }
    const code = `registerProcessor("tap", class extends AudioWorkletProcessor {
      constructor() { super(); this.b = []; this.n = 0; this.on = true; this.port.onmessage = () => { this.on = false; }; }
      process(i) { const x = i[0]; if (x.length) { this.b.push([currentFrame, x[0].slice(), (x[1] ?? x[0]).slice()]); } else this.b.push([currentFrame, new Float32Array(128), new Float32Array(128)]);
        if (this.b.length >= 64) { this.port.postMessage(this.b); this.b = []; } return this.on; } });`;
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url).catch(() => {});
    const tap = new AudioWorkletNode(ctx, "tap", { numberOfOutputs: 0 });
    T.rec = { chunks: [], rate: ctx.sampleRate, ctx };
    tap.port.onmessage = e => T.rec.chunks.push(...e.data);
    node.connect(tap);
    T.untap = () => { tap.port.postMessage(0); try { node.disconnect(tap); } catch { /* gone */ } T.untap = null; };
  },
  /** Recording as raw float32, left channel then right; also start frame. */
  async recorded() {
    const c = T.rec.chunks, n = c.length * 128, L = new Float32Array(n), R = new Float32Array(n);
    c.forEach(([, l, r], k) => { L.set(l, k * 128); R.set(r, k * 128); });
    let holes = 0;
    for (let k = 1; k < c.length; k++) if (c[k][0] !== c[k - 1][0] + 128) holes++;
    const blob = new Uint8Array(8 * n);
    blob.set(new Uint8Array(L.buffer), 0); blob.set(new Uint8Array(R.buffer), 4 * n);
    for (let k = 0, i = 0; k < blob.length || k === 0; k += 4e6, i++) await fetch("/post/audio/" + i, { method: "POST", body: blob.subarray(k, k + 4e6) });
    return { frames: n, rate: T.rec.rate, holes, first: c[0]?.[0] };
  },
};
0;
