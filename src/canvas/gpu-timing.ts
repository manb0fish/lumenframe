// GPU timing of the render worker's work (diagnostics, test switch testProfile).

export const SPAN = { present: 0, copy: 1, measure: 2 } as const;

/**
 * With profiling: empty timestamped passes before and after each present, frame copy and measurement.
 * GPU and CPU clocks are matched by the smallest submit-to-start gap within 3 s (the queue was idle then); a window, not
 * one minimum over the session, because the two clocks drift apart. Reset with each seek or new file.
 */
export class GpuTiming {
  private marks: { qs: GPUQuerySet; resolve: GPUBuffer; free: GPUBuffer[] } | null = null;
  private spans: [number, number, number, number][] = []; // [kind, cpu submit ms, gpu start ms, gpu end ms]
  private gaps: [number, number][] = []; // long ticks: [previous tick, late tick] (worker ms)
  private gen = 0;

  constructor(private device: GPUDevice, profile: boolean) {
    if (profile && device.features.has("timestamp-query"))
      this.marks = { qs: device.createQuerySet({ type: "timestamp", count: 4 }), resolve: device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }), free: [] };
  }

  /** A seek or new file: what was measured before no longer counts (timings still in flight are dropped too). */
  reset() { this.spans = []; this.gaps.length = 0; this.gen++; }

  gap(previous: number, late: number) { this.gaps.push([previous, late]); if (this.gaps.length > 2048) this.gaps.shift(); }

  /** Runs f between two timestamp marks when profiling. */
  span<T>(kind: number, f: () => T): T {
    if (!this.marks) return f();
    const d = this.device, m = this.marks, t0 = performance.now(), gen = this.gen;
    let e = d.createCommandEncoder(); this.mark(e, 0); d.queue.submit([e.finish()]);
    const r = f();
    const rb = m.free.pop() ?? d.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    e = d.createCommandEncoder(); this.mark(e, 2); e.resolveQuerySet(m.qs, 0, 4, m.resolve, 0); e.copyBufferToBuffer(m.resolve, 0, rb, 0, 32); d.queue.submit([e.finish()]);
    rb.mapAsync(GPUMapMode.READ).then(() => {
      const t = new BigInt64Array(rb.getMappedRange());
      if (gen === this.gen) { this.spans.push([kind, t0, Number(t[0]) / 1e6, Number(t[3]) / 1e6]); if (this.spans.length > 8192) this.spans.shift(); }
      rb.unmap(); m.free.push(rb);
    }, () => {});
    return r;
  }

  private mark(e: GPUCommandEncoder, at: number) { e.beginComputePass({ timestampWrites: { querySet: this.marks!.qs, beginningOfPassWriteIndex: at, endOfPassWriteIndex: at + 1 } }).end(); }

  presentTiming(vsync: number) {
    const spans = this.spans, pres = spans.filter(x => x[0] === SPAN.present);
    if (pres.length < 10) return null;
    const wait: number[] = [], done: number[] = [], late = { copy: 0, measure: 0, other: 0 };
    let lo = 0;
    for (const [, c, g0, g1] of pres) {
      while (spans[lo][1] < c - 3000) lo++;
      let off = Infinity;
      for (let k = lo; k < spans.length && spans[k][1] < c + 3000; k++) off = Math.min(off, spans[k][2] - spans[k][1]);
      wait.push(g0 - c - off); done.push(g1 - c - off);
      if (g1 - c - off > 8.3) { // what was on the GPU between this present's submit and its start
        const by = spans.find(x => x[0] !== SPAN.present && x[3] > c + off && x[2] < g0);
        late[by ? (by[0] === SPAN.copy ? "copy" : "measure") : "other"]++;
      }
    }
    wait.sort((a, b) => a - b); done.sort((a, b) => a - b);
    const q = (a: number[], f: number) => +a[Math.floor(a.length * f)].toFixed(2), span = (k: number) => { const a = spans.filter(x => x[0] === k).map(x => x[3] - x[2]).sort((a, b) => a - b); return a.length ? { n: a.length, p50: q(a, 0.5), p90: q(a, 0.9), p99: q(a, 0.99) } : null; };
    // long ticks: was our copy or measurement on the GPU while refreshes were missed (from a vsync after the last tick on)?
    const longBehind = { copy: 0, measure: 0, none: 0 };
    for (const [a, b] of this.gaps) {
      let off = Infinity;
      for (const x of spans) if (Math.abs(x[1] - b) < 3000) off = Math.min(off, x[2] - x[1]);
      if (!Number.isFinite(off)) continue;
      const by = spans.find(x => x[0] !== SPAN.present && x[3] - off > a + vsync && x[2] - off < b);
      longBehind[by ? (by[0] === SPAN.copy ? "copy" : "measure") : "none"]++;
    }
    return { longBehind, n: done.length, waitP50: q(wait, 0.5), waitP99: q(wait, 0.99), doneP50: q(done, 0.5), doneP90: q(done, 0.9), doneP99: q(done, 0.99), over6: +(done.filter(v => v > 6).length / done.length).toFixed(3), over8: +(done.filter(v => v > 8.3).length / done.length).toFixed(3), lateBehind: late, copyGpu: span(SPAN.copy), measureGpu: span(SPAN.measure) };
  }
}
