// Which video frame Chrome's compositor will show when the page's next paint reaches the screen (native path).
//
// Chrome composites the video element apart from the page: its compositor picks each refresh's frame by the media clock on
// its own thread, and requestVideoFrameCallback reports a frame only once it has been handed over. A subtitle drawn for
// the frame last reported therefore changes after the video does, one refresh or more at each frame change (round 37 on
// real hardware: tracked signs drifted during pans; test VM screenshots: from 2 frames behind to 1 ahead). The reports
// carry each frame's expected display time, which on a steady clock fall on the refresh grid at a fixed offset from the
// frame's media time: from the recent ones this predicts the first refresh of each frame to come, and so the frame on
// screen at any refresh.

/**
 * At most this many frame changes are kept: about 1.3 s at 24 fps, short enough to follow clock drift. At least MIN
 * before a prediction: on the test VM's uneven display 8 to 13 frames after playing fitted one now and then by chance
 * (subtitles up to 2 frames early for half a second), 32 never did. Once KEEP reports have fitted as they are, none
 * left out (the VM's chance fits left some out), or MIN where the refreshes come regularly (never on the VM), the
 * display is steady: after a seek (or a pause, new rate, wait for data) QUICK are then enough (round 45: a hiccup 1 s
 * after playing started, before 32, left 1.2 s without predictions). 16 took 0.7 s, in which subtitles followed the
 * frame last reported, a refresh or two late at each frame change (round 43 by eye: a seek straight into a sign moving
 * with the picture jittered at first, one a few seconds before it did not). On a steady display up to SPIKE late
 * reports are left out (else one), and the reports on time may spread over a refresh by TOL ms or a tenth of a refresh
 * (see at()).
 */
const KEEP = 32, SPIKE = 3, TOL = 1, SKIP = 24;
export const MIN = 16, QUICK = 6;

export class FramePredictor {
  private f: { e: number; m: number }[] = []; // frame changes: expected display time (ms), media time (s)
  private t = NaN;
  private gaps: number[] = [];
  private after: number[] = []; // expected display time minus the callback's rendering frame time (ms), the last ones
  private s = NaN; // the shift, once known
  private skip = SKIP; // callbacks still to pass by before the shift learns from them
  private steady = false; // KEEP reports (MIN on regular refreshes) have fitted as they are, none left out
  private regular = false; // nine in ten of the last 60 refreshes within 15% of the interval
  /** Reports needed after a seek once the display is steady (test switch: MIN, as before round 44). */
  quick = QUICK;
  /** Reports needed now before a prediction, and whether the refreshes come regularly (tests). */
  get needs() { return this.steady ? this.quick : MIN; }
  get even() { return this.regular; }
  /** The refresh interval (ms), from the rendering frames' times; 0 until known. */
  vs = 0;
  /** Late reports left out in the last prediction, and how its reports fitted: 1 as they are, 2 within TOL, 3 a change
   *  aligned, 4 only those since a stop; 0: no prediction (tests). */
  left = 0;
  fit = 0;
  /** Changes of level moved back in the last prediction (fit 3; tests). */
  moved = 0;
  /** A frame callback in the rendering frame at time now: the frame at media time m, expected on screen at e (performance.now() ms). */
  presented(m: number, e: number, now = NaN) {
    if (Number.isFinite(now)) {
      if (this.skip > 0) this.skip--;
      else { this.after.push(e - now); if (this.after.length > 24) this.after.shift(); this.settle(); }
    }
    const last = this.f.at(-1);
    if (last && m === last.m) return;
    if (last && (m < last.m || m - last.m > 1 || e <= last.e)) this.f = []; // a seek, or the clock jumped
    this.f.push({ e, m });
    if (this.f.length > KEEP) this.f.shift();
  }
  /** A seek, pause, new rate or wait for data: the frames' times are learnt anew; the shift (until the callbacks after it
   *  tell otherwise), the refresh interval and that the display is steady stay. */
  reset() { this.f = []; this.after = []; this.skip = SKIP; }
  /**
   * How many refreshes after its callback's rendering frame Chrome expects a frame on screen, in whole refreshes (0 until
   * known). On real hardware (round 38, Windows 11, 120 and 60 Hz) this is 0 in some Chrome sessions and 1 in
   * others, while the frame reaches the screen at the same place relative to its callback in both: predictions count from
   * the callback's time by taking this off.
   */
  get shift() { return Number.isNaN(this.s) ? 0 : this.s; }
  // The first SKIP callbacks after playing starts (also after a seek, pause, new rate or wait) come a refresh earlier for a
  // second or so, and are passed by: followed, they put subtitles a refresh early (round 45 on a film at 120 Hz: a shift
  // of 1 for up to 2 s after a seek, 12 frame changes early in a pan). Then the median of 16, and from there it moves only
  // when three in four of the last 24 (16 at least) agree on another value: single callbacks differ by a refresh in either
  // kind of session, and where those were near half, the median went back and forth (round 41: a shift of 1 for 0.2 to
  // 0.8 s at a time in sessions of 0), while a session that went over (round 39) still is followed. Until known, 0.
  private settle() {
    const n = this.after.length, vs = this.vs;
    if (n < 16 || !vs) return;
    const a = [...this.after].sort((x, y) => x - y), at = (k: number) => Math.round(a[k] / vs);
    if (Number.isNaN(this.s)) this.s = at(n >> 1);
    else if (at(n >> 2) > this.s) this.s = at(n >> 2);
    else if (at(n - 1 - (n >> 2)) < this.s) this.s = at(n - 1 - (n >> 2));
  }
  /** A rendering frame's time (document.timeline): the refresh interval is their median step. */
  tick(t: number) {
    if (t === this.t) return;
    const d = t - this.t;
    this.t = t;
    if (!(d > 2 && d < 60)) return;
    this.gaps.push(d);
    if (this.gaps.length > 61) this.gaps.shift();
    if (this.gaps.length >= 10) this.vs = [...this.gaps].sort((a, b) => a - b)[this.gaps.length >> 1];
    // the test VM's uneven display: at most 72% of any 60 within 15% of the interval
    if (this.gaps.length >= 60) this.regular = this.gaps.filter(g => Math.abs(g - this.vs) <= 0.15 * this.vs).length >= 0.9 * this.gaps.length;
  }
  /** The media time of the frame on screen at display time d (ms) while playing at rate; NaN until enough is known. */
  at(d: number, rate: number): number {
    const vs = this.vs, B = 1000 / rate, min = this.steady ? this.quick : MIN;
    this.left = 0; this.fit = 0; this.moved = 0;
    if (this.f.length < min || !vs || !(rate > 0)) return NaN;
    // The first frame after a seek while playing shows before the clock runs on: its report sits far below the ones after
    // it (test VM: 56 to 93 ms), and is left out (after a hold, the report before it is one refresh or more below: one
    // report less there).
    let F = this.f, r0 = F.map(x => x.e - B * x.m);
    if (r0.length > min && r0[0] < Math.min(...r0.slice(1, 4)) - 0.75 * vs) { F = F.slice(1); r0 = r0.slice(1); }
    const n = F.length;
    // Each frame first shows at the first refresh at or after c + its media time (ms), for one offset c: each report puts c
    // in the refresh before its display time, and together they narrow it down (where the frames' place in the refresh
    // drifts, as at 25 fps on 120 Hz, a frame now and then shows a refresh more or less: the window that saw the last one
    // knows when the next comes). On a cadence (below) c drifts slowly with the frames, and the window follows it.
    const low = (a: number[]) => Math.min(...a);
    // Chrome renders on a cadence (5 refreshes a frame at 120 Hz, 3 and 2 at 60) until the frames drift too far from the
    // media clock, then shows one a cadence longer (60 Hz: a refresh longer; or, behind the clock, drops one): all reports
    // from there on sit whole refreshes higher (lower), and no offset fits them and the ones before until those are
    // dropped (round 42, a film at 23.976 fps: 0.75 s without predictions after each frame held 10 refreshes, every 34 s
    // at 120 Hz; 1 s after each refresh more, every 18 s at 60 Hz). Such a change, held by the 3 reports or more since it
    // (the lowest of up to 4 against the lowest of up to 4 before: late reports only sit higher; the first of the 3
    // already at the new level, not before it), moves the reports before it by its whole refreshes, as if the clock had
    // always run so, where the reports as they are disagree and there are at most 3 (two frames held close together, or
    // one held and the next ones caught up by dropping: round 44, 0.86 and 1.4 s without predictions with one only), on a
    // steady display (on the test VM's uneven one such a move fitted now and then by chance after seeks). Else, where the
    // newest change is a rise of 2.5 refreshes or more, only the reports since it count (a clock that stopped for a part
    // of a refresh: a wait for data, a frame shown while paused; smaller changes on the test VM's uneven display left
    // short runs that fitted by chance). Until 3 reports hold it, a rise of 2.5 refreshes or more in the newest predicts
    // nothing (a frame held, or the clock stopped: the cadence before it would put the next frames early). The frame
    // before a change shows a cadence longer than predicted all the same: nothing in the reports tells when Chrome will
    // hold one.
    const J = r0.map(() => 0), changes: number[] = [];
    let whole = true, rise = 0;
    for (let k = 2, from = 0; k + 3 <= n; k++) {
      if (k - from < 2) continue;
      const after = low(r0.slice(k, k + 4)), jump = (after - low(r0.slice(Math.max(from, k - 4), k))) / vs;
      if (Math.abs(jump) >= 0.75 && r0[k] - after < 0.75 * vs) { J[k] = Math.round(jump); whole &&= Math.abs(jump - J[k]) < 0.25; changes.push(k); from = k; rise = jump; }
    }
    const aligned = r0.slice();
    for (let k = n - 2, sum = 0; k >= 0; k--) { sum += J[k + 1]; aligned[k] = r0[k] + sum * vs; }
    if (low(aligned.slice(n - 1)) >= low(aligned.slice(Math.max(0, n - 5), n - 1)) + 2.5 * vs) return NaN;
    // A report can only be late: a callback a refresh late (the spec allows it) reports a time a refresh later than the
    // frames around it, and a hiccup on the display shows a frame late, the ones after on time again. Such a report sits a
    // refresh or more above c, above every report on time, so up to SPIKE of the highest are left out where the rest then
    // fit, but not the newest two together (that may be a change starting). Kept, one stopped the predictions until it was
    // dropped, 32 frames later (round 41: after a 50 ms hiccup 1.2 s without predictions, subtitles a refresh or two late
    // throughout). Failing that, on a steady display, the reports may spread over a refresh by TOL: Chrome's clocks are
    // steady to a fraction of a ms only (round 43 at 60 Hz). Where they still disagree (frames shown at uneven times, as on
    // the test VM, where every report is a refresh after its callback and frames come 16 to 77 ms apart), nothing is
    // predicted: the mean of such reports put subtitles two frames early when playback started there, then back.
    const tol = Math.max(TOL, vs / 10), run = rise >= 2.5 ? changes.at(-1)! : 0;
    const tries = [{ from: 0, r: r0, how: 1 }, ...(changes.length && changes.length <= 3 && whole && this.steady ? [{ from: 0, r: aligned, how: 3 }] : []), ...(run ? [{ from: run, r: r0.slice(run), how: 4 }] : [])];
    let s = -1, c = NaN, fit = 0;
    const spike = this.steady ? SPIKE : 1; // more than one left out: the test VM's chance fits after seeks did that
    for (const { from, r, how } of tries) {
      if (r.length < min) continue;
      const high = r.map((_, k) => k).sort((a, b) => r[b] - r[a]), hi = r[high[high.length - 1]];
      let j = 0;
      while (j <= spike && !(r[high[j]] - vs < hi)) j++;
      if (j <= spike && r.length - j >= min && !(high.slice(0, j).includes(r.length - 1) && high.slice(0, j).includes(r.length - 2))) {
        this.left = j;
        s = from; c = (r[high[j]] - vs + hi) / 2; fit = how;
        break;
      }
      // all within a refresh and TOL: c just under the highest's refresh (one of the lowest a little off then shows a
      // refresh late at worst, not one of the highest early)
      if (this.steady && r[high[0]] - vs < hi + tol) { s = from; c = r[high[0]] - vs; fit = how === 1 ? 2 : how; break; }
    }
    if (s < 0) return NaN;
    const f = F.slice(s);
    const steps = f.slice(1).map((x, k) => x.m - f[k].m).sort((a, b) => a - b), fd = steps[steps.length >> 1];
    if (!(fd > 0)) return NaN;
    const last = f[f.length - 1], first = (m: number) => last.e + vs * Math.ceil((c + B * m - last.e) / vs - 1e-6), slack = vs / 4;
    // reported frames first (the last one may not be on screen yet), then the ones to come
    let m = NaN;
    for (let k = f.length - 1; k >= 0; k--) if (f[k].e <= d + slack) { m = f[k].m; break; }
    if (Number.isNaN(m)) return NaN;
    this.fit = fit;
    if (fit === 3) this.moved = changes.length;
    if (fit === 1 && !this.left && (f.length >= KEEP || (this.regular && f.length >= MIN))) this.steady = true;
    if (m === last.m) for (let k = 1; k <= 8 && first(last.m + k * fd) <= d + slack; k++) m = last.m + k * fd;
    return m;
  }
}
