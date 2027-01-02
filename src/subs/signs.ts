// Zoomed, dialogue stays where it can be read, and signs go with the thing in the picture they stand for (round 74).

/**
 * Of a part of a subtitle picture, whether it is a sign. x, y, w, h: 0 to 1 of the whole picture. PGS does not say: dialogue is what lies in
 * the lowest quarter or so, or at the top in the middle; everything else has been put somewhere for a reason.
 */
export function isSign(x: number, y: number, w: number, h: number): boolean {
  const cx = x + w / 2, cy = y + h / 2;
  return cy < 0.72 && !(cy < 0.25 && Math.abs(cx - 0.5) < 0.06);
}

/** Whether a part of the dialogue is a line at the top. y, h: 0 to 1 of the whole picture. */
export const atTop = (y: number, h: number) => y + h / 2 < 0.4;
/**
 * How far a part of the dialogue is moved (view.ts TalkRect): a line at the top with the upper edge, any other with the lower one. over: how far a PGS composition reaches past the picture, above and below: its lines may lie in the black bar already.
 */
export function talkMove(y: number, h: number, by: { top: number; bottom: number }, over = 0): number {
  return atTop(y, h) ? (by.top < 0 ? Math.min(0, by.top + over) : by.top) : by.bottom > 0 ? Math.max(0, by.bottom - over) : by.bottom;
}

/**
 * An ASS script: the times (s, sorted) where any line starts or ends, and what is on screen from each until the next: 1 lines that libass
 * places (dialogue), 2 lines with a place of their own (\pos, \move, or a drawing), 3 both.
 */
export function assLines(script: string): { at: number[]; kind: Uint8Array } {
  const re = /^Dialogue:\s*[^,]*,\s*(\d+):(\d\d):(\d\d)[.:](\d\d),\s*(\d+):(\d\d):(\d\d)[.:](\d\d),(.*)$/gm, by = new Map<number, [number, number]>();
  const add = (h: string, m: string, s: string, c: string, placed: boolean, n: number) => { const t = Math.round((+h * 3600 + +m * 60 + +s + +c / 100) * 1000); let e = by.get(t); if (!e) by.set(t, e = [0, 0]); e[placed ? 1 : 0] += n; };
  for (const m of script.matchAll(re)) {
    const placed = /\\(pos|move)\s*\(|\\p[1-9]/.test(m[9]);
    add(m[1], m[2], m[3], m[4], placed, 1); add(m[5], m[6], m[7], m[8], placed, -1);
  }
  const ms = [...by.keys()].sort((a, b) => a - b), kind = new Uint8Array(ms.length);
  let plain = 0, placed = 0;
  ms.forEach((t, k) => { const e = by.get(t)!; plain += e[0]; placed += e[1]; kind[k] = (plain > 0 ? 1 : 0) | (placed > 0 ? 2 : 0); });
  return { at: ms.map(x => x / 1000), kind };
}

/** Whether a script was made for a picture wider than high: most are, also without a size (libass takes 384 x 288). */
export function isWide(script: string): boolean {
  const n = (k: string) => Number(new RegExp(`^PlayRes${k}:\\s*(\\d+)`, "mi").exec(script.slice(0, 1 << 16))?.[1]), x = n("X"), y = n("Y");
  return !(x > 0 && y > 0) || x >= y;
}

/** Where the picture is as zoomed and turned (quarters, clockwise), for the signs. */
export interface Seen { to: Rect; turn: number }
export const sameSeen = (a: Seen | null, b: Seen | null) => a === b || !!a && !!b && a.turn === b.turn && (["x", "y", "w", "h"] as const).every(k => a.to[k] === b.to[k]);
/** For the page's canvas over the picture: where its signs go. from: the picture without zoom, to: as zoomed and turned; x, y: the canvas's corner. */
export function signTransform(from: Rect, { to, turn }: Seen, x: number, y: number): string {
  const k = (turn & 1 ? to.h : to.w) / from.w, px = (v: number) => `${v.toFixed(2)}px`;
  if (turn) return `translate(${px(to.x + to.w / 2 - x)}, ${px(to.y + to.h / 2 - y)}) rotate(${turn * 90}deg) scale(${k}) translate(${px(x - from.x - from.w / 2)}, ${px(y - from.y - from.h / 2)})`;
  return `translate(${(to.x - x - (from.x - x) * k).toFixed(2)}px, ${(to.y - y - (from.y - y) * k).toFixed(2)}px) scale(${k})`;
}
interface Rect { x: number; y: number; w: number; h: number }

/** The page's second canvas, for the signs while zoomed: as large as the first and laid over it, but moved with the picture. */
export class SignCanvas {
  private el: HTMLCanvasElement | null = null;
  private base: () => HTMLCanvasElement | null;
  constructor(base: () => HTMLCanvasElement | null) { this.base = base; }
  /** To draw into, cleared; null: not zoomed, the signs belong with the rest. */
  take(transform: string): CanvasRenderingContext2D | null {
    const b = this.base();
    if (!b || !transform) { this.remove(); return null; }
    if (!this.el) { this.el = document.createElement("canvas"); this.el.className = b.className; b.after(this.el); }
    const c = this.el;
    c.style.cssText = b.style.cssText + ";transform-origin:0 0;transform:" + transform;
    if (c.width !== b.width || c.height !== b.height) { c.width = b.width; c.height = b.height; } else c.getContext("2d")!.clearRect(0, 0, c.width, c.height);
    return c.getContext("2d")!;
  }
  remove() { this.el?.remove(); this.el = null; }
}
