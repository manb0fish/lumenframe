// Resampling for display sync (audio played a hair faster or slower to follow the video): used by the audio worklet.

/**
 * Display sync resampling (speed within 5 % of 1): a fractional delay by windowed sinc, 32 taps (Kaiser, beta 8), 256
 * phases blended linearly; flat to 20 kHz at 48 kHz (-0.13 dB at 21 kHz). Taps run from 15 frames before to 16 after.
 */
export const TAPS = 32, PHASES = 256, SINC = (() => {
  const i0 = (x: number) => { let s = 1, t = 1; for (let k = 1; k < 40; k++) { t *= (x / (2 * k)) ** 2; s += t; } return s; }, beta = 8;
  const t = new Float32Array((PHASES + 1) * TAPS);
  for (let p = 0; p <= PHASES; p++) {
    let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const x = k - (TAPS / 2 - 1) - p / PHASES, r = x / (TAPS / 2);
      const w = Math.abs(r) <= 1 ? i0(beta * Math.sqrt(1 - r * r)) / i0(beta) : 0, v = (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * w;
      t[p * TAPS + k] = v; sum += v;
    }
    for (let k = 0; k < TAPS; k++) t[p * TAPS + k] /= sum;
  }
  return t;
})();

/** One output sample at ring position r + frac (0 <= frac < 1) of channel base; ring positions before 0 read position 0. */
export function sincAt(data: Float32Array, base: number, capacity: number, r: number, frac: number): number {
  const x = frac * PHASES, ph = Math.floor(x), b = x - ph, a = ph * TAPS, r0 = r - (TAPS / 2 - 1);
  let acc = 0;
  const s = r0 % capacity;
  if (r0 >= 0 && s + TAPS <= capacity) { // all taps without wrapping around the ring (nearly always): the same sum, read straight
    for (let j = 0, o = base + s; j < TAPS; j++) acc += data[o + j] * (SINC[a + j] + b * (SINC[a + TAPS + j] - SINC[a + j]));
    return acc;
  }
  for (let j = 0; j < TAPS; j++) {
    const q = r0 + j, y = data[base + ((q < 0 ? 0 : q) % capacity)];
    acc += y * (SINC[a + j] + b * (SINC[a + TAPS + j] - SINC[a + j]));
  }
  return acc;
}

/**
 * Between fixed rates, for a run of audio given in blocks: windowed sinc (Kaiser, beta 8), 32 taps at the lower of the two
 * rates, cut at 0.92 of its half. One filter for each phase of the rates' ratio (192 to 96 kHz: 1, 176.4 to 96: 80), at
 * most 512: an odd ratio takes the nearest.
 */
export class Resampler {
  private hist: Float32Array[];
  private base = 0; // input frame hist starts at, counted from the run's first
  private have = 0; // input frames so far
  private out = 0; // output frames so far
  private half: number; private taps: number; private phases: number; private table: Float32Array;
  constructor(private time: number, private from: number, private to: number, channels: number) {
    const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a, cut = Math.min(1, to / from) * 0.92;
    this.half = Math.ceil(16 / Math.min(1, to / from)); this.taps = 2 * this.half;
    this.phases = Math.min(512, Math.round(to) / gcd(Math.round(from), Math.round(to)));
    const i0 = (x: number) => { let s = 1, t = 1; for (let k = 1; k < 40; k++) { t *= (x / (2 * k)) ** 2; s += t; } return s; };
    this.table = new Float32Array(this.phases * this.taps);
    for (let p = 0; p < this.phases; p++) {
      let sum = 0;
      for (let k = 0; k < this.taps; k++) {
        const x = k - (this.half - 1) - p / this.phases, r = x / this.half, w = Math.abs(r) < 1 ? i0(8 * Math.sqrt(1 - r * r)) : 0;
        sum += this.table[p * this.taps + k] = (x === 0 ? cut : Math.sin(Math.PI * cut * x) / (Math.PI * x)) * w;
      }
      for (let k = 0; k < this.taps; k++) this.table[p * this.taps + k] /= sum;
    }
    this.hist = Array.from({ length: channels }, () => new Float32Array(0));
  }
  /** Whether a block at this time carries the run on. */
  takes(time: number, from: number, channels: number) { return from === this.from && channels === this.hist.length && Math.abs(time - (this.time + this.have / from)) < 0.003; }
  push(x: Float32Array[]) { this.have += x[0].length; return this.run(x, this.have - this.half - 1); } // 1: the nearest phase may be the next frame's
  /** The frames still waiting for input that does not come. */
  flush() { return this.run(this.hist.map(() => new Float32Array(this.half + 1)), this.have); }
  private run(x: Float32Array[], before: number): { time: number; pcm: Float32Array[] } | null {
    this.hist = this.hist.map((h, c) => { const y = new Float32Array(h.length + x[c].length); y.set(h); y.set(x[c], h.length); return y; });
    const step = this.from / this.to, first = this.out, n = Math.max(0, Math.ceil(before / step) - first);
    const pcm = this.hist.map(() => new Float32Array(n)), { taps, phases, table, half } = this;
    for (let k = 0; k < n; k++) {
      const pos = (first + k) * step;
      let i = Math.floor(pos), p = Math.round((pos - i) * phases);
      if (p === phases) { p = 0; i++; }
      const r0 = i - (half - 1) - this.base, a = p * taps;
      for (let c = 0; c < pcm.length; c++) {
        const h = this.hist[c];
        let acc = 0;
        for (let j = r0 < 0 ? -r0 : 0; j < taps; j++) acc += h[r0 + j] * table[a + j]; // before the run: silence
        pcm[c][k] = acc;
      }
    }
    this.out += n;
    const drop = Math.max(0, Math.floor(this.out * step) - half - this.base);
    this.hist = this.hist.map(h => h.slice(drop));
    this.base += drop;
    return n ? { time: this.time + first / this.to, pcm } : null;
  }
}
