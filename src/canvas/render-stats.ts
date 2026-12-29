// What the render worker counts and records while playing, for stats() (tests and diagnostics).
import { absNow } from "../core/shared.ts";

const LOG = 65536, SINCE = [5, 10, 20, 40];

export class RenderRecord {
  /** lateChanges: frame changes with a missed refresh right before or right after them. The presentation log cannot show
   * these: it holds the refresh a frame was submitted for. A stall in Chrome's GPU process right after the submit delays
   * the frame on screen, a stall right before it delays the submit.
   * missed: the file's frames that never were on screen while playing: those dropped here, and those the decoder left out when
   * late, which nothing counted (another's test: 4K at 4x on the software path, 44% of the frames missing, 16% "dropped"). */
  readonly counts = { shown: 0, missed: 0, dropped: 0, dropEarly: 0, repeated: 0, lateChanges: 0, blends: 0, outBlends: 0, coveredSkips: 0, blendSkips: 0, blendsAhead: 0, blendsLive: 0, ticks: 0, longTicks: 0, uploadMs: 0, peakMs: 0, errors: [] as string[], imported: 0, webglCopies: 0 };
  /** Where long ticks fall: refreshes since the last frame change (phase), their length in refreshes (len), and ms since the
   * last decoded frame arrived at the tick before each gap (sinceFrame; sinceFrameAll is the same for every tick, the
   * baseline a cause unrelated to frames would follow). copyPhase: refreshes since the last frame change at each copy; uploadPhase: the same at the start of each software upload. */
  readonly longDiag = { phase: new Array(9).fill(0), sinceFrame: new Array(5).fill(0), sinceFrameAll: new Array(5).fill(0), copyPhase: new Array(9).fill(0), uploadPhase: new Array(9).fill(0), len: new Array(9).fill(0) };
  private jitter: number[] = [];
  private work: number[] = [];
  /** Hardware copies while playing: [absolute ms at submit, ms until the GPU had done it]. A copy that waits for Chrome's GPU
   * process shows here as a long wait, without profiling. */
  private copyLat: number[] = [];
  /** Slow operations, for diagnosing stutter: [absolute ms, what, duration ms]. */
  private slowOps: [number, string, number][] = [];
  /** Shown frames: pts, expected presentation time (absolute ms), media clock at that time. */
  private log = new Float64Array(LOG * 3);
  private logN = 0;

  static sinceBin(ms: number) { const k = SINCE.findIndex(x => ms < x); return k < 0 ? SINCE.length : k; }

  /** A refresh's distance from the fitted refresh grid. */
  jitterAt(ms: number) { this.jitter.push(ms); if (this.jitter.length > 2048) this.jitter.shift(); }
  /** Time the frame-change tick spent presenting. */
  presentWork(ms: number) { this.work.push(ms); if (this.work.length > 4096) this.work.shift(); }
  copy(at: number, ms: number) { this.copyLat.push(at, ms); if (this.copyLat.length > 16384) this.copyLat.splice(0, 8192); } // trimmed in halves: a splice moves the rest
  shown(pts: number, at: number, clock: number, dur: number, epoch: number) {
    const k = (this.logN++ % LOG) * 3, p = this.prev, c = this.counts;
    this.log[k] = pts; this.log[k + 1] = at; this.log[k + 2] = clock;
    const d = Math.min(p.dur, dur); // a cluster's last frame may be given too long
    if (p.epoch === epoch && pts > p.pts && d > 0) c.missed += Math.max(0, Math.round((pts - p.pts) / d) - 1);
    else this.second = { at, left: c.missed - c.dropped, shown: c.shown, bad: 0 };
    this.prev = { pts, dur, epoch };
  }
  private prev = { pts: NaN, dur: 0, epoch: -1 };
  private second = { at: 0, left: 0, shown: 0, bad: 0 };
  /**
   * After each frame shown, once: the decoder has left out more than 5% of the frames in each of the last three seconds: it cannot keep up. Frames dropped
   * here do not count: a display slower than the video drops them with any decoder. A burst after a start is not it.
   */
  fallsBehind(): boolean {
    const s = this.second, c = this.counts, at = this.log[((this.logN - 1) % LOG) * 3 + 1];
    if (!(at - s.at >= 1000)) return false;
    const left = c.missed - c.dropped, out = left - s.left;
    this.second = { at, left, shown: c.shown, bad: out > 0.05 * (out + c.shown - s.shown) ? s.bad + 1 : 0 };
    return this.second.bad === 3;
  }
  slow(what: string, ms: number) { this.slowOps.push([Math.round(absNow()), what, Math.round(ms)]); if (this.slowOps.length > 400) this.slowOps.shift(); }
  timed<T>(what: string, f: () => T, limit = 12): T {
    const t = performance.now(), r = f(), d = performance.now() - t;
    if (d > limit) this.slow(what, d);
    return r;
  }

  snapshot(withLog: boolean) {
    const n = Math.min(this.logN, LOG);
    let log: Float64Array | null = null;
    if (withLog) {
      log = new Float64Array(n * 3);
      for (let k = 0; k < n; k++) { const i = ((this.logN - n + k) % LOG) * 3; log.set(this.log.subarray(i, i + 3), k * 3); }
    }
    const j = this.jitter, w = this.work;
    return {
      ...this.counts, longDiag: this.longDiag, copies: withLog ? this.copyLat.slice() : null, log, slow: withLog ? this.slowOps : [],
      tickJitter: j.length ? (() => { const a = j.map(Math.abs).sort((x, y) => x - y); return { p50: +a[a.length >> 1].toFixed(3), p99: +a[Math.floor(a.length * 0.99)].toFixed(3), onGrid: +(j.filter(v => v !== 0).length / j.length).toFixed(3) }; })() : null,
      tickWork: w.length ? (() => { const s = [...w].sort((a, b) => a - b); return { avg: +(s.reduce((x, v) => x + v, 0) / s.length).toFixed(2), p99: +s[Math.floor(s.length * 0.99)].toFixed(2), max: +s.at(-1)!.toFixed(2) }; })() : null,
    };
  }
}
