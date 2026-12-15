// Memory shared between the main thread, the I/O worker, the audio worklet and the render worker.
// Audio is the master clock: the worklet publishes what it played, everyone else reads the clock.

export const CTRL_BYTES = 256;
export const I = {
  State: 0, // 0 paused, 1 playing (written by the main thread)
  Epoch: 1, // seek generation (main thread)
  Write: 2, // frames written to the ring in this epoch (I/O worker)
  Read: 3, // frames consumed in this epoch (worklet)
  Ack: 4, // epoch the worklet has switched to
  Underruns: 5,
  UnderrunFrames: 6,
  Eos: 7, // the I/O worker wrote everything there is
  Seq: 8, // sequence lock for the published clock (odd while writing)
  Running: 9, // 1 while the clock advances
  Ended: 10, // ring drained after Eos
  Quanta: 11, // worklet heartbeat
  WriteEpoch: 12, // epoch that Write and Start belong to
  SubLate: 13, // frames presented while playing without the subtitle picture rendered for them (render worker; tests)
  SubDrawn: 14, // 1 if the ASS picture drawn with the frame on screen has anything in it (render worker; tests)
} as const;
const F_BASE = 128 / 8;
export const F = {
  Start: F_BASE, // media time of ring frame 0
  Rate: F_BASE + 1, // media seconds per context second
  AnchorCtx: F_BASE + 2, // context time (s) ...
  AnchorMedia: F_BASE + 3, // ... at which this media time plays
  RunStart: F_BASE + 4, // media time at which the clock last started
  CtxZero: F_BASE + 5, // absolute time (ms) at which context time 0 was audible
  Hold: F_BASE + 6, // clock value while a seek is in progress
  Speed: F_BASE + 7, // display sync: how fast the worklet plays the ring (resampling), 0 or 1 = as written (render worker)
  Shown: F_BASE + 8, // media time of the video frame last presented, NaN before the first (render worker): subtitles follow it
  // The picture's place in the canvas (device pixels) of the frame last presented: ASS is rendered at its size (render worker)
  PicW: F_BASE + 9,
  PicH: F_BASE + 10,
  SubShown: F_BASE + 11, // the subtitle time the ASS picture drawn with that frame was rendered for, NaN for none (render worker)
} as const;

export interface RingBuffers { ctrl: SharedArrayBuffer; data: SharedArrayBuffer; channels: number; capacity: number }

export function createRing(channels: number, capacity: number): RingBuffers {
  return { ctrl: new SharedArrayBuffer(CTRL_BYTES), data: new SharedArrayBuffer(channels * capacity * 4), channels, capacity };
}

/**
 * Absolute time is the main thread's performance.now(). Workers learn their offset by a handshake (CanvasEngine.alignClock).
 * performance.timeOrigin would not do: it is read from the system clock when a thread starts, so after the system clock is
 * adjusted (common in virtual machines) threads disagree by the adjustment, and picture and sound drift apart by it.
 */
let offset = 0;
export const setClockOffset = (ms: number) => { offset = ms; };
export const toAbs = (threadMs: number) => threadMs + offset;
export const absNow = () => performance.now() + offset;

/** Reads the shared media clock. */
export class ClockView {
  readonly i: Int32Array;
  readonly f: Float64Array;
  constructor(ctrl: SharedArrayBuffer) {
    this.i = new Int32Array(ctrl);
    this.f = new Float64Array(ctrl);
  }
  /** Media time that is (or will be) audible at an absolute time. */
  at(absMs: number): number {
    const { i, f } = this;
    for (let tries = 0; tries < 50; tries++) {
      const s = Atomics.load(i, I.Seq);
      if (s & 1) continue;
      const epoch = Atomics.load(i, I.Epoch), ack = Atomics.load(i, I.Ack), running = Atomics.load(i, I.Running);
      const ctx = f[F.AnchorCtx], media = f[F.AnchorMedia], run = f[F.RunStart], rate = f[F.Rate] * (f[F.Speed] || 1), zero = f[F.CtxZero], hold = f[F.Hold];
      const settled = ack === epoch && Atomics.load(i, I.WriteEpoch) === epoch;
      if (Atomics.load(i, I.Seq) !== s) continue;
      if (settled && !running && Atomics.load(i, I.Read) === 0) return f[F.Start];
      return settled ? mediaTimeAt(absMs, { ctx, media, run, rate, zero, running: running === 1 }) : hold;
    }
    return f[F.AnchorMedia];
  }
  now() { return this.at(absNow()); }
}

export interface ClockState { ctx: number; media: number; run: number; rate: number; zero: number; running: boolean }

/** Pure clock math, separate for testing. */
export function mediaTimeAt(absMs: number, c: ClockState): number {
  const audible = (absMs - c.zero) / 1000; // context time that is audible at absMs
  const t = c.media + (audible - c.ctx) * c.rate;
  // Before the first sample of a run is audible, the clock waits at the start of the run.
  // While paused, samples already handed to the device still play out, but never past the anchor.
  // A worklet that stops publishing must not let the clock run away.
  const limit = c.running ? c.media + 0.5 * c.rate : c.media;
  return Math.min(Math.max(t, Math.min(c.run, limit)), limit);
}

/** Median of recent samples; follows real jumps (device changes) after a few consistent samples. */
export class MedianFilter {
  #v: number[] = [];
  constructor(private size = 9, private jump = 20) {}
  push(x: number) {
    const m = this.value;
    if (m !== undefined && Math.abs(x - m) > this.jump && this.#v.length >= 3) {
      const tail = this.#v.slice(-2);
      if (tail.every(t => Math.abs(t - x) < this.jump)) this.#v = tail;
    }
    this.#v.push(x);
    if (this.#v.length > this.size) this.#v.shift();
    return this.value!;
  }
  get value(): number | undefined {
    if (!this.#v.length) return undefined;
    return [...this.#v].sort((a, b) => a - b)[this.#v.length >> 1];
  }
  reset() { this.#v = []; }
}
