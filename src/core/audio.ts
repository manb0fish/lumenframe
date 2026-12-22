// Audio processing shared by all paths: channel mapping and time stretching.

const K = Math.SQRT1_2;
/**
 * Maps to the output channel count. Order is the WAVE order: L R C LFE, then surrounds (6: Ls Rs, 8: Lb Rb Ls Rs).
 * Stereo downmix uses the ITU-R BS.775 coefficients without normalization, like mpv's default.
 */
export function mapChannels(input: Float32Array[], out: number): Float32Array[] {
  const n = input.length;
  if (n === out) return input;
  const len = input[0].length;
  if (n === 1) return Array.from({ length: out }, (_, c) => c < 2 ? input[0] : new Float32Array(len));
  if (out === 1) {
    const s = mapChannels(input, 2), m = new Float32Array(len);
    for (let k = 0; k < len; k++) m[k] = 0.5 * (s[0][k] + s[1][k]);
    return [m];
  }
  if (out === 2) {
    const L = Float32Array.from(input[0]), R = Float32Array.from(input[1]);
    const add = (d: Float32Array, s: Float32Array | undefined, g: number) => { if (s) for (let k = 0; k < len; k++) d[k] += g * s[k]; };
    if (n === 3) { add(L, input[2], K); add(R, input[2], K); } // L R C
    else if (n === 4) { add(L, input[2], K); add(R, input[3], K); } // quad
    else if (n === 5) { add(L, input[2], K); add(R, input[2], K); add(L, input[3], K); add(R, input[4], K); }
    else if (n === 7) { add(L, input[2], K); add(R, input[2], K); add(L, input[4], 0.5); add(R, input[4], 0.5); add(L, input[5], K); add(R, input[6], K); } // 6.1: L R C LFE BC SL SR
    else { // 5.1 and 7.1: index 3 is LFE, dropped
      add(L, input[2], K); add(R, input[2], K);
      for (let c = 4; c < n; c += 2) { add(L, input[c], K); add(R, input[c + 1], K); }
    }
    return [L, R];
  }
  // Surround behind and beside (in: 6.1 L R C LFE BC SL SR, 7.1 L R C LFE BL BR SL SR), at libswresample's levels
  const y = Array.from({ length: out }, (_, c) => c < 4 || n < 7 ? input[c] ?? new Float32Array(len) : new Float32Array(len));
  const mix = (c: number, s: Float32Array, g: number) => { for (let k = 0; k < len; k++) y[c][k] += g * s[k]; };
  if (n === 7 && out >= 6) { mix(4, input[4], K); mix(5, input[4], K); mix(out - 2, input[5], 1); mix(out - 1, input[6], 1); }
  else if (n >= 8 && out === 6) { mix(4, input[4], 1); mix(5, input[5], 1); mix(4, input[6], K); mix(5, input[7], K); }
  else if (n >= 7) for (let c = 4; c < Math.min(n, out); c++) y[c] = input[c];
  return y;
}

/** Pitch-preserving speed change (WSOLA). */
export class TimeStretch {
  private buf: Float32Array[];
  private len = 0; // valid samples in buf
  private pos = 0; // nominal analysis position (fractional), relative to buf start
  private tail: Float32Array[]; // second half of the previous output window
  private prev = 0; // where the previous segment was taken from (negative once its start was dropped)
  private started = false;
  private readonly N: number; private readonly H: number; private readonly S: number;
  private readonly win: Float32Array;
  constructor(private channels: number, sampleRate: number, readonly rate: number) {
    this.H = Math.round(sampleRate * 0.02);
    this.N = 2 * this.H;
    this.S = Math.round(sampleRate * 0.01);
    this.win = Float32Array.from({ length: this.N }, (_, k) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (k + 0.5)) / this.N));
    this.buf = Array.from({ length: channels }, () => new Float32Array(this.N * 8));
    this.tail = Array.from({ length: channels }, () => new Float32Array(this.H));
  }
  private append(x: Float32Array[]) {
    const n = x[0].length;
    if (this.len + n > this.buf[0].length) this.buf = this.buf.map(b => { const c = new Float32Array(Math.max(b.length * 2, this.len + n)); c.set(b.subarray(0, this.len)); return c; });
    for (let c = 0; c < this.channels; c++) this.buf[c].set(x[c], this.len);
    this.len += n;
  }
  push(x: Float32Array[]): Float32Array[] {
    this.append(x);
    const out: Float32Array[][] = [];
    for (;;) {
      const base = Math.round(this.pos);
      if (base + this.S + this.N > this.len) break;
      let at = base;
      if (this.started) at = this.search(base, this.prev + this.H);
      const seg = Array.from({ length: this.channels }, (_, c) => {
        const o = new Float32Array(this.H), b = this.buf[c], t = this.tail[c];
        for (let k = 0; k < this.H; k++) o[k] = (this.started ? t[k] : b[at + k] * (1 - this.win[k])) + b[at + k] * this.win[k];
        for (let k = 0; k < this.H; k++) t[k] = b[at + this.H + k] * this.win[this.H + k];
        return o;
      });
      out.push(seg);
      this.prev = at;
      this.started = true;
      this.pos += this.H * this.rate;
      // drop what nothing needs any more
      const keep = Math.max(0, Math.min(this.prev + this.H, Math.round(this.pos) - this.S) - 1);
      if (keep > this.N * 2) {
        for (let c = 0; c < this.channels; c++) this.buf[c].copyWithin(0, keep, this.len);
        this.len -= keep; this.pos -= keep; this.prev -= keep;
      }
    }
    return Array.from({ length: this.channels }, (_, c) => {
      const r = new Float32Array(out.length * this.H);
      out.forEach((s, k) => r.set(s[c], k * this.H));
      return r;
    });
  }
  /** Finds the offset near base whose waveform continues the previous segment best. */
  private search(base: number, natural: number): number {
    const b = this.buf, lo = Math.max(0, base - this.S), hi = base + this.S, len = this.H, step = 4;
    if (natural + len > this.len) return base;
    const score = (p: number, st: number) => {
      let xy = 0, yy = 1e-9;
      for (let k = 0; k < len; k += st) {
        let x = 0, y = 0;
        for (let c = 0; c < Math.min(this.channels, 2); c++) { x += b[c][natural + k]; y += b[c][p + k]; }
        xy += x * y; yy += y * y;
      }
      return xy / Math.sqrt(yy);
    };
    let best = base, bs = -Infinity;
    for (let p = lo; p <= hi; p += step) { const s = score(p, step); if (s > bs) { bs = s; best = p; } }
    const c = best;
    bs = -Infinity;
    for (let p = Math.max(lo, c - step); p <= Math.min(hi, c + step); p++) { const s = score(p, 2); if (s > bs) { bs = s; best = p; } }
    return best;
  }
}
