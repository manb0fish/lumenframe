// Frame timing for the canvas paths: which frame a vsync shows. Pure, so tests can run it at any refresh rate.

/**
 * Frame times put back on a steady grid. Containers round them (Matroska to 1 ms: a 23.976 fps film alternates 41 and 42 ms),
 * and half a millisecond of rounding decides at which refresh a frame changes when that falls near a refresh boundary: on a
 * 120 Hz screen bursts of 4 and 6 refreshes instead of 5, every 8 s or so. A straight line through the last frames' times (by
 * their place on the grid) removes the rounding; a time off the line by more than TOL (a cut, a seek, a variable frame rate)
 * starts the line again from that frame. The same fit takes display refreshes (requestAnimationFrame times) as input.
 */
export class FrameGrid {
  static readonly N = 48;
  /** tol: how far a time may be off the line, in the times' unit (frames: 2 ms; display refreshes, in ms: 1 ms). */
  constructor(private tol = 0.002) {}
  private k: number[] = [];
  private t: number[] = [];
  private last = NaN;
  private step = 0;
  private seen: number[] = []; // the last times, on the line or not
  reset() { this.k = []; this.t = []; this.last = NaN; this.step = 0; this.seen = []; }
  /** The average step of the last times, also without a line (uneven time stamps); 0 before there are 4. */
  get mean() { const s = this.seen; return s.length < 4 ? 0 : (s[s.length - 1] - s[0]) / (s.length - 1); }
  /**
   * For a grid of display refreshes: starts again when the measured refresh interval (a median of recent ones) is more
   * than 10% off the line's. A slower display keeps whole multiples of the old interval on the line: 120 to 60 Hz stayed
   * on 8.33 ms for good, and display sync with it (round 34).
   */
  follow(refresh: number) { if (this.interval && Math.abs(this.interval - refresh) > 0.1 * refresh) this.reset(); }
  /** The fitted interval once the line has held for a while (else 0); and for how many entries it has held. */
  get interval() { return this.k.length >= 16 ? this.step : 0; }
  /** A frame's length on the grid, from its own (rounded to 16 or 17 ms at 60 fps in Matroska); one that lasts longer or shorter keeps it. */
  length(dur: number) { const i = this.interval; return i && Math.abs(dur - i) < this.tol ? i : dur; }
  get held() { return this.k.length ? this.k[this.k.length - 1] : 0; } // grid places since the line last started
  /** The time to show a frame by (seconds), from its time stamp and nominal duration. */
  next(pts: number, dur: number): number {
    const n = this.k.length, prev = this.seen[this.seen.length - 1];
    if (!(pts > prev && pts < prev + 1000 * this.tol)) this.seen = []; // the first, a jump, or backwards
    if (this.seen.push(pts) > FrameGrid.N) this.seen.shift();
    if (n && !(this.step > 0) && pts > this.last) this.step = pts - this.last;
    if (n && this.step > 0) {
      const steps = Math.round((pts - this.last) / this.step);
      if (steps >= 1 && steps <= 8) {
        const k = this.k[n - 1] + steps;
        this.k.push(k); this.t.push(pts); this.last = pts;
        if (this.k.length > FrameGrid.N) { this.k.shift(); this.t.shift(); }
        if (steps > 1) this.coarser();
        const fit = this.fit(this.k[this.k.length - 1]);
        if (fit !== null && Math.abs(fit - pts) < this.tol) return fit;
        if (fit === null) return pts;
      }
    }
    this.k = [0]; this.t = [pts]; this.last = pts;
    if (dur > 0) this.step = dur;
    return pts;
  }
  /** Every step a multiple of the grid's (60 fps going on at 30, or durations of half a frame): the grid is the coarser one. */
  private coarser() {
    const n = this.k.length;
    if (n < 10) return;
    let g = 0;
    for (let i = n - 9; i < n; i++) { let a = this.k[i] - this.k[i - 1], b = g; while (a) [a, b] = [b % a, a]; g = b; }
    if (g < 2) return;
    const from = n - 10, k0 = this.k[from];
    this.k = this.k.slice(from).map(k => (k - k0) / g); this.t = this.t.slice(from); this.step *= g;
  }
  /** The line's time at grid place k, once there are enough frames (else null); the step follows the line's slope. */
  private fit(k: number): number | null {
    const n = this.k.length;
    if (n < 8) return null;
    let sk = 0, st = 0;
    for (let i = 0; i < n; i++) { sk += this.k[i]; st += this.t[i]; }
    const mk = sk / n, mt = st / n;
    let skk = 0, skt = 0;
    for (let i = 0; i < n; i++) { const d = this.k[i] - mk; skk += d * d; skt += d * (this.t[i] - mt); }
    const slope = skt / skk;
    if (!(slope > 0)) return null;
    this.step = slope;
    return mt + slope * (k - mk);
  }
}

/**
 * Cadence lock: frames are chosen by a clock that advances exactly with real time and snaps to the audio clock only when
 * the two differ by more than half a refresh plus a margin, like Chrome's own video renderer. Without it the audio clock's
 * noise (0.15 to 0.23 ms) moves frame changes by a refresh whenever they fall near a refresh boundary.
 */
export class CadenceLock {
  on = false; snaps = 0;
  private epoch = -1; private base = 0; private rate = 1;
  /** The media time to choose frames by at absolute time at (ms), given the audio clock's m there (seconds). */
  at(at: number, m: number, rate: number, epoch: number, vsync: number, hyst = 0.25): number {
    const wanted = (at - this.base) * rate / 1000;
    if (!this.on || this.epoch !== epoch || this.rate !== rate || Math.abs(wanted - m) * 1000 > vsync * (0.5 + hyst)) {
      if (this.on && this.epoch === epoch && this.rate === rate) this.snaps++;
      this.on = true; this.epoch = epoch; this.rate = rate; this.base = at - m * 1000 / rate;
      return m;
    }
    return wanted;
  }
}

/**
 * Whether frames of uneven length (a phone's or screen recording's time stamps, no grid) are best shown whole: on average
 * they last a whole number of refreshes (step: media time of one). Blended at every change instead, 60 fps with 3 ms of
 * jitter was a mix of two frames nearly all the time at 60 Hz.
 */
export function showWhole(mean: number, step: number): boolean {
  const r = mean / step, n = Math.round(r);
  return mean > 0 && n >= 1 && Math.abs(r - n) < 0.04 * n && Math.abs(r - n) < 0.1;
}

/** Whether a frame scheduled at time t (seconds) is due at media time m: a running clock shows it up to half a refresh early. */
export function isDue(t: number, duration: number, m: number, vsync: number, running: boolean) {
  return t <= m + Math.min(running ? vsync / 2000 : 1e-4, duration * 0.45);
}

/**
 * mpv's calc_best_speed: the speed (within maxChange of 1) at which a frame lasts a whole number of refreshes, or a whole
 * number of refreshes per factor frames (24 fps at 60 Hz: 5 refreshes per 2 frames). 0 if there is none.
 */
export function bestSpeed(frame: number, vsync: number, maxChange = 0.01, maxFactor = 5): number {
  return cadence(frame, vsync, maxChange, maxFactor).speed;
}
/**
 * bestSpeed, and q: frames per repeat of the pattern (24 fps at 60 Hz, 3:2: q = 2; 25 fps at 120 Hz, 5:5:5:5:4: q = 5).
 * As mpv, a whole number of refreshes per frame wins whenever it is within maxChange; unlike mpv, which then takes the
 * first pattern within maxChange, the smallest speed change wins among patterns: 25 fps at 119.88 Hz is 0.1 % slower in a
 * 5-frame pattern, not 0.95 % faster in a 4-frame one.
 */
export function cadence(frame: number, vsync: number, maxChange = 0.01, maxFactor = 5): { speed: number; q: number } {
  const ratio = frame / vsync, gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
  let best = { speed: 0, q: 1 }, change = Infinity;
  for (let factor = 1; factor <= maxFactor; factor++) {
    const n = Math.round(ratio * factor), scale = ratio * factor / n, d = Math.abs(scale - 1);
    if (d <= maxChange && d < change - 0.0005) { best = { speed: scale, q: factor / gcd(n, factor) }; change = d; if (best.q === 1) break; }
  }
  return best;
}

/**
 * Blending "auto" at one refresh (step: its media time): only where no whole cadence exists. Display sync knows once it runs; it
 * starts about a second after play, and until then this is the choice it will make. Blending meanwhile, whatever the
 * cadence, was a mix of two frames at every change, and with frames about as long as a refresh it dropped some (FrameGrid.length).
 */
export function autoBlend(grid: Pick<FrameGrid, "interval" | "mean">, step: number, sync: Pick<DisplaySync, "on" | "pattern">): boolean {
  if (sync.on) return sync.pattern > 1;
  if (!grid.interval) return !showWhole(grid.mean, step);
  const c = cadence(grid.interval, step);
  return !c.speed || c.q > 1;
}

/**
 * Display sync (mpv's video-sync=display-resample): video runs on the display's clock, at a speed that gives every frame a
 * whole number of refreshes (23.976 fps at 120 Hz: 0.1 % fast, exactly 5 each), or a repeating pattern of them (3:2 at
 * 60 Hz). A phase loop keeps frame changes where they are furthest from a refresh decision: in the middle between two (whole
 * cadences), a quarter refresh either side (3:2), and so on; the fitted refresh and frame rates are never exact, and without
 * it the phase wanders to a decision and the pattern slips. Audio is resampled to follow (speed within maxAudio of the video's), so neither the audio clock's
 * noise nor drift between audio and display clocks ever moves a frame change. A difference beyond `resync` (a stall, a
 * device change) starts again from the audio clock.
 * mode "vdrop" is mpv's display-resample-vdrop: the same video timing, but audio is left alone, and once video and audio are
 * a refresh and 20 ms apart, refreshes are dropped or repeated (about once every 20 s for 23.976 fps at 120 Hz).
 * maxChange: how far video may be sped up or slowed down (mpv: 1 %; PAL speed-up is 4 %).
 * edge: with frame blending, frames start on refresh boundaries instead (blended only where a pattern must); "pattern":
 * only for patterns of more than one frame (auto: blending only where no whole cadence exists).
 */
export interface DisplaySyncOptions { edge: boolean | "pattern"; mode: "resample" | "vdrop"; maxChange: number; maxAudio: number; filter: number; recovery: number; resync: number }
export class DisplaySync {
  on = false; resyncs = 0; starts = 0; drops = 0; speed = 1; audio = 1; avd = 0;
  /** Frames per repeat of the cadence (1: a whole number of refreshes each). */
  get pattern() { return this.q; }
  private o: DisplaySyncOptions;
  private epoch = -1; private rate = 1; private baseAt = 0; private baseM = 0; private q = 1; private step = 0;
  /** The audio clock must be seen moving before starting (after play it stands still for the output latency). */
  private lastAt = NaN; private lastM = NaN; private moving = 0;
  constructor(o: Partial<DisplaySyncOptions> = {}) { this.o = { edge: false, mode: "resample", maxChange: 0.01, maxAudio: 0.00125, filter: 1, recovery: 10, resync: 0.1, ...o }; }
  /** The video's media time at absolute time at (ms). */
  video(at: number) { return this.baseM + (at - this.baseAt) * this.rate * this.speed / 1000; }
  /**
   * The media time to choose frames by at the vsync at (ms), given the audio clock m there, the playback rate, the fitted
   * refresh interval and frame duration (0 if unknown: off), and a frame's time on the frame grid (for the phase).
   * Sets this.audio: the speed the audio should play at, relative to the stream.
   */
  at(at: number, m: number, rate: number, epoch: number, vsync: number, frame: number, ref: number, dt: number): number {
    const c = frame > 0 && vsync > 0 ? cadence(frame / rate, vsync / 1000, this.o.maxChange) : { speed: 0, q: 1 }, s = c.speed;
    if (!s) { this.off(); return m; }
    this.step = vsync * rate * s / 1000;
    this.short = frame < 0.99 * vsync * rate / 1000;
    const adv = (m - this.lastM) / ((at - this.lastAt) * rate / 1000); // audio clock speed since the last vsync
    this.moving = adv > 0.5 && adv < 1.5 ? this.moving + 1 : 0;
    this.lastAt = at; this.lastM = m;
    if (!this.on || this.epoch !== epoch || this.rate !== rate || c.q !== this.q) {
      if (this.moving < 3) { this.on = false; this.audio = 1; return m; }
      this.q = c.q;
      this.start(at, m, rate, epoch, s, vsync, ref);
      return this.video(at);
    }
    if (Math.abs(s - this.speed) > 1e-6) { this.baseM = this.video(at); this.baseAt = at; this.speed = s; } // continuous
    const avd = this.video(at) - m;
    if (Math.abs(avd) > this.o.resync * rate) { this.resyncs++; this.start(at, m, rate, epoch, s, vsync, ref); return this.video(at); }
    if (this.o.mode === "vdrop") { // video keeps the display's timing; a whole refresh dropped or repeated now and then
      this.audio = 1;
      if (Math.abs(avd) >= Math.max(0.02 * rate, this.step)) { const k = Math.trunc(avd / this.step); this.baseM -= k * this.step; this.drops += Math.abs(k); }
      this.avd = this.video(at) - m;
      return this.video(at);
    }
    this.avd += (avd - this.avd) * Math.min(1, dt / (this.o.filter + dt));
    const comp = Math.max(-this.o.maxAudio, Math.min(this.o.maxAudio, this.avd / (this.o.recovery * rate)));
    this.audio = s * (1 + comp);
    return this.video(at);
  }
  off() { this.on = false; this.speed = 1; this.audio = 1; this.avd = 0; }
  /** Frames shorter than a refresh (60 fps at 2x on 60 Hz) are never blended, so an edge is no place for them: noise there showed 1, 2 or 3 of them a refresh. */
  private short = false;
  /**
   * The phase of a frame time within a refresh: 0 where a refresh decision falls (a frame starting there just makes the
   * vsync, or with blending covers it whole), up to 1. Targets: 1/(2q) + k/q, furthest from decisions; with edge: k/q.
   */
  private phaseError(t: number, v: number) {
    const x = (t - v) / this.step + 0.5, p = x - Math.floor(x), edge = !this.short && (this.o.edge === true || (this.o.edge === "pattern" && this.q > 1)), off = edge ? 0 : 1 / (2 * this.q);
    return p - (off + Math.round((p - off) * this.q) / this.q);
  }
  /** A frame (grid time t) was shown at a vsync of video time v: nudges the phase toward its target (late or not). */
  shown(t: number, v: number) {
    if (!this.on || !this.step) return;
    this.baseM += 0.05 * this.phaseError(t, v) * this.step;
  }
  private start(at: number, m: number, rate: number, epoch: number, s: number, vsync: number, ref: number) {
    const step = vsync * rate * s / 1000; // media time per refresh
    this.starts++;
    this.on = true; this.epoch = epoch; this.rate = rate; this.speed = s; this.baseAt = at; this.avd = 0; this.audio = this.o.mode === "vdrop" ? 1 : s;
    // nearest to the audio clock with the current frame on a target (see phaseError): the pattern's others fall on theirs
    this.baseM = m; this.step = step;
    if (Number.isFinite(ref)) this.baseM += this.phaseError(ref, this.video(at)) * step;
  }
}

/**
 * Frame blending at one vsync (mpv's interpolation with tscale=oversample, madVR's smooth motion): the next frame's share of
 * the refresh that this vsync shows, the media time interval [m - step/2, m + step/2]. 1: it covers all of it (show it);
 * between 0 and 1: the refresh straddles a frame change (show both, mixed by share); 0: not yet. Shares within thr of 0 or
 * 1 count as none or all (mpv: tscale-param1), so frames that start on a refresh boundary are not blended by noise. Frames
 * shorter than a refresh are never blended.
 */
export function blendShare(next: number, nextDur: number, m: number, step: number, thr = 0.05): number {
  if (nextDur < step) return next <= m + step / 2 ? 1 : 0;
  const w = (m + step / 2 - next) / step;
  return w >= 1 - thr ? 1 : w <= thr ? 0 : w;
}

/**
 * The blend a vsync of media time m will show, to draw it ahead: a, the frame on screen by then, and b, the next, by b's share w; null
 * if it shows one frame. now: the frame on screen, next: those after it, in order, as far as they can be drawn (times on the grid).
 */
export function blendOf<T extends { t: number; dur: number }>(now: T | null, next: T[], m: number, step: number): { a: T; b: T; w: number } | null {
  let k = 0;
  while (k < next.length && blendShare(next[k].t, next[k].dur, m, step) === 1) now = next[k++];
  const b = next[k], w = now && b ? blendShare(b.t, b.dur, m, step) : 0;
  return w > 0 && w < 1 ? { a: now!, b, w } : null;
}

/**
 * ExoPlayer's vsync hysteresis (VideoFrameReleaseHelper): a frame change that falls within a quarter refresh of a refresh
 * decision goes the same way as the last one that did, until one falls clear of it. Frame changes drifting slowly across a
 * decision then cross once, instead of bouncing (6, 4, 6 refreshes) on the remaining noise.
 */
export class Hysteresis {
  side = 0; // -1: early, 1: late, 0: none
  /** Whether a frame at time t is due at the vsync of media time m (step: media time per refresh). */
  due(t: number, m: number, step: number): boolean {
    const e = (t - m) / step - 0.5; // refreshes past the decision: below 0 is due
    if (e > 0.5) return false; // decided at a later vsync
    if (e <= -0.5) return true; // its deciding vsync has passed (late, or after a missed vsync): the side stays
    if (Math.abs(e) < 0.25) { if (!this.side) this.side = e < 0 ? -1 : 1; return this.side < 0; }
    this.side = 0; return e < 0;
  }
}
