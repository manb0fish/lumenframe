// Bit reading and writing for H.265 syntax (RBSP, after emulation prevention bytes are removed).

export class BitReader {
  pos = 0;
  readonly d: Uint8Array;
  readonly end: number;
  constructor(d: Uint8Array, end = d.length * 8) { this.d = d; this.end = end; }
  get left() { return this.end - this.pos; }
  bit(): number {
    if (this.pos >= this.end) throw new RangeError("read past the end");
    const b = (this.d[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return b;
  }
  /** Up to 32 bits, unsigned. */
  bits(n: number): number {
    let v = 0;
    for (let k = 0; k < n; k++) v = v * 2 + this.bit();
    return v;
  }
  /** Signed, two's complement. */
  sbits(n: number): number { const v = this.bits(n); return v >= 2 ** (n - 1) ? v - 2 ** n : v; }
  ue(): number {
    let z = 0;
    while (!this.bit()) if (++z > 32) throw new RangeError("invalid exp-Golomb code");
    return 2 ** z - 1 + this.bits(z);
  }
  se(): number { const k = this.ue(); return k & 1 ? (k + 1) / 2 : -k / 2; }
  align() { this.pos = (this.pos + 7) & ~7; }
}

export class BitWriter {
  private out: number[] = [];
  private cur = 0;
  private n = 0;
  bit(b: number) {
    this.cur = (this.cur << 1) | (b & 1);
    if (++this.n === 8) { this.out.push(this.cur); this.cur = 0; this.n = 0; }
  }
  bits(v: number, n: number) { for (let k = n - 1; k >= 0; k--) this.bit(Math.floor(v / 2 ** k) & 1); }
  /** Copies bits [from, to) of a reader's data. */
  copy(r: BitReader, from: number, to: number) { for (let p = from; p < to; p++) this.bit((r.d[p >> 3] >> (7 - (p & 7))) & 1); }
  /** Zeros to the next byte. */
  align() { while (this.n) this.bit(0); }
  /** rbsp_trailing_bits: a one, then zeros to the next byte. */
  trailing() { this.bit(1); while (this.n) this.bit(0); }
  bytes() { return Uint8Array.from(this.out); }
}

/** Removes emulation prevention bytes (00 00 03 -> 00 00). */
export function unescapeRbsp(d: Uint8Array): Uint8Array {
  const out = new Uint8Array(d.length);
  let n = 0, zeros = 0;
  for (const b of d) {
    if (zeros >= 2 && b === 3) { zeros = 0; continue; }
    zeros = b === 0 ? zeros + 1 : 0;
    out[n++] = b;
  }
  return out.subarray(0, n);
}
/** Inserts emulation prevention bytes. */
export function escapeRbsp(d: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (const b of d) {
    if (zeros >= 2 && b <= 3) { out.push(3); zeros = 0; }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(out);
}
