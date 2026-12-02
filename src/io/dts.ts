/**
 * Derives decode timestamps from presentation timestamps in decode order. The n-th decode timestamp is the n-th
 * smallest presentation timestamp, which needs a lookahead of the reorder depth (at most 16 for HEVC and H.264).
 */
export class DtsGenerator<T> {
  #sorted: number[] = [];
  #queue: { pts: number; item: T }[] = [];
  constructor(private lookahead = 17) {}
  push(pts: number, item: T): { dts: number; pts: number; item: T }[] {
    const h = this.#sorted;
    let k = h.length;
    while (k > 0 && h[k - 1] > pts) k--;
    h.splice(k, 0, pts);
    this.#queue.push({ pts, item });
    return this.#queue.length > this.lookahead ? [this.#take()] : [];
  }
  flush() {
    const out = [];
    while (this.#queue.length) out.push(this.#take());
    return out;
  }
  #take() {
    const q = this.#queue.shift()!;
    return { dts: this.#sorted.shift()!, pts: q.pts, item: q.item };
  }
}
