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
