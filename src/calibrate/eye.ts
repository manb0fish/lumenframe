// Finding the limit of what an eye can see, as an eye test does: a mark comes at one of four places, and the viewer says where. Someone who
// moves a slider until a mark is gone goes on seeing it where it was, or loses it too early, by which way they came (round 78: 600 cd/m2 for
// a display of 460, and another answer on the way back). Here nobody knows where to look, and a guess counts as one.

export type Answer = "right" | "wrong" | "none";
/** What people answer when they see the mark, and when they do not (some say so, some guess). */
const SEEN: Record<Answer, number> = { right: 0.96, wrong: 0.02, none: 0.02 }, UNSEEN: Record<Answer, number> = { right: 0.13, wrong: 0.35, none: 0.52 };
const N = 201, LEAST = 7, MOST = 16, UNSURE = 24;

/**
 * Looks for the place on a scale from 0 to 1 where a mark stops being seen (Watson and Pelli's QUEST: each answer makes some limits likelier,
 * and the next mark is put at the middle of what is left). below: it is seen under the limit, else over it.
 */
export class Search {
  private likely = new Float64Array(N).fill(1 / N);
  asked = 0;
  private below: boolean; private blur: number;
  /** blur: how far on the scale it takes from surely seen to surely not. */
  constructor(below: boolean, blur = 0.02) { this.below = below; this.blur = blur; }
  private seen(level: number, limit: number) { return 1 / (1 + Math.exp((this.below ? level - limit : limit - level) / this.blur)); }
  /** Where the next mark is to be. The first two are easy: they show what is asked. */
  get next(): number {
    if (this.asked < 2) return Math.abs((this.below ? 0 : 1) - (0.06 + 0.14 * this.asked));
    let sum = 0;
    for (let k = 0; k < N; k++) if ((sum += this.likely[k]) >= 0.5) return k / (N - 1);
    return 1;
  }
  answer(level: number, a: Answer) {
    let sum = 0;
    for (let k = 0; k < N; k++) { const p = this.seen(level, k / (N - 1)); sum += this.likely[k] *= p * SEEN[a] + (1 - p) * UNSEEN[a]; }
    for (let k = 0; k < N; k++) this.likely[k] /= sum;
    this.asked++;
  }
  /** The limit as far as known, and how far it may be off. */
  get found(): { at: number; off: number } {
    let at = 0, sq = 0;
    for (let k = 0; k < N; k++) at += this.likely[k] * k / (N - 1);
    for (let k = 0; k < N; k++) sq += this.likely[k] * (k / (N - 1) - at) ** 2;
    return { at, off: Math.sqrt(sq) };
  }
  get done() { const off = this.found.off; return this.asked >= UNSURE || this.asked >= MOST && off < 0.035 || this.asked >= LEAST && off < 0.02; }
  /** 0 to 1, for a bar: it does not go back. */
  get progress() { return this.done ? 1 : Math.min(0.95, this.asked / 16); }
}
