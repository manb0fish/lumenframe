// Zoom, pan and quarter turns: where the picture lies in the player. One set of rules for the page, the native path and both renderers.
// sw x sh here is always the picture's shape as it is seen, turned already (shapeOf).
export interface Rect { x: number; y: number; w: number; h: number }
/** Quarter turns, clockwise. */
export type Turn = 0 | 1 | 2 | 3;
export const turnOf = (n: number) => (n & 3) as Turn;
/** A shape w x h after the turns. */
export const shapeOf = (w: number, h: number, turn: number): [number, number] => turn & 1 ? [h, w] : [w, h];
/** Where a rectangle in a box w x h lies once the box is turned. */
export function turnRect(r: Rect, w: number, h: number, turn: Turn): Rect {
  return turn === 1 ? { x: h - r.y - r.h, y: r.x, w: r.h, h: r.w } : turn === 2 ? { x: w - r.x - r.w, y: h - r.y - r.h, w: r.w, h: r.h } : turn === 3 ? { x: r.y, y: w - r.x - r.w, w: r.h, h: r.w } : { x: r.x, y: r.y, w: r.w, h: r.h };
}
/**
 * zoom: 1 is the whole picture as large as fits, up to ZOOM_MAX; "fill": as large as it takes to leave no bars, whatever the player's
 * shape. x, y: the point of the picture (0 to 1) in the middle of the player; held within the picture's edges where it is used.
 * bar: where the picture lies between its black bars, 0 (at the top, or the left) to 1; 0.5, the middle, if not given. turn: turned by
 * the viewer, on top of what the file asks for; x, y and bar are of the picture as it is seen then. along: its subtitles turn with it.
 */
export interface View { zoom: number | "fill"; x: number; y: number; bar?: number; turn?: Turn; along?: boolean }
export const ZOOM_MAX = 8;
export const WHOLE: Readonly<View> = { zoom: 1, x: 0.5, y: 0.5 };
/**
 * Of the picture as enlarged (its size w, h), placed at x, y (may start outside the canvas): the part in the canvas (crop), and its size
 * without zoom, for what must not change with it. Turned, all of that is of the picture as it is stored, which the renderers work on up to
 * their last pass, and seen is where it then goes.
 */
export interface Placed extends Rect { crop?: Rect; whole?: Rect; turn?: Turn; seen?: Placed }

/** Where in the canvas a texture w x h goes that holds the picture placed at r: all of it, or the part in the canvas. */
export const originOf = (r: Placed, w: number, h: number): [number, number] => { const s = r.seen ?? r; return s.crop && (w !== r.w || h !== r.h) ? [s.x + s.crop.x, s.y + s.crop.y] : [s.x, s.y]; };

const clamp = (v: number, a: number, b: number) => Math.min(Math.max(v, a), b);
/** The whole picture (sw x sh in square pixels) as large as fits in W x H, in whole pixels. */
export function fitRect(W: number, H: number, sw: number, sh: number, bar = 0.5): Rect {
  const k = Math.min(W / sw, H / sh), w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
  return { x: Math.round((W - w) * bar), y: Math.round((H - h) * bar), w, h };
}
/** The zoom that leaves no bars. */
export const fillZoom = (W: number, H: number, sw: number, sh: number) => { const a = W / sw, b = H / sh; return Math.min(ZOOM_MAX, Math.max(a, b) / Math.min(a, b)); };
export const zoomOf = (v: View, W: number, H: number, sw: number, sh: number) => v.zoom === "fill" ? fillZoom(W, H, sw, sh) : clamp(v.zoom, 1, ZOOM_MAX);

const along = (size: number, room: number, at: number, bar = 0.5) => size <= room ? Math.round((room - size) * bar) : clamp(Math.round(room / 2 - at * size), room - size, 0);
export function place(W: number, H: number, sw: number, sh: number, v: View): Placed {
  const whole = fitRect(W, H, sw, sh, v.bar), z = zoomOf(v, W, H, sw, sh);
  if (z === 1) return whole;
  const k = Math.min(W / sw, H / sh) * z, full = v.zoom === "fill" && z < ZOOM_MAX; // rounding must not leave a line at the edge
  const w = Math.max(full ? W : 1, Math.round(sw * k)), h = Math.max(full ? H : 1, Math.round(sh * k)), x = along(w, W, v.x, v.bar), y = along(h, H, v.y, v.bar);
  const cx = Math.max(0, -x), cy = Math.max(0, -y);
  return { x, y, w, h, crop: { x: cx, y: cy, w: Math.min(w, W - Math.max(0, x)), h: Math.min(h, H - Math.max(0, y)) }, whole };
}
/** place() for the renderers: of a picture stored as sw x sh and shown turned (the file's turn and the viewer's). */
export function placeStored(W: number, H: number, sw: number, sh: number, v: View, turn: Turn): Placed {
  const seen = place(W, H, ...shapeOf(sw, sh, turn), v);
  if (!turn) return seen;
  const back = (r: Rect, of: Rect) => turnRect(r, of.w, of.h, turnOf(4 - turn)), [w, h] = shapeOf(seen.w, seen.h, turn);
  return { x: seen.x, y: seen.y, w, h, ...(seen.crop ? { crop: back(seen.crop, seen) } : {}), ...(seen.whole ? { whole: back(seen.whole, seen.whole) } : {}), turn, seen };
}
/** Turned to turn by the viewer, looking at the same point as before. */
export function turnTo(v: View, turn: Turn): View {
  const by = turnOf(turn - (v.turn ?? 0)), at = turnRect({ x: v.x, y: v.y, w: 0, h: 0 }, 1, 1, by);
  return { zoom: v.zoom, x: at.x, y: at.y, ...(v.bar !== undefined && !(by & 1) ? { bar: v.bar } : {}) /* on the other sides now: in the middle */, ...extra({ ...v, turn }) };
}
const extra = (v: View) => ({ ...(v.turn ? { turn: v.turn } : {}), ...(v.along ? { along: true } : {}) });
/** Per axis, not rounded: how far the picture's middle is from the player's, and the free room beside it (none where it is larger). */
export function shift(v: View, W: number, H: number, sw: number, sh: number): { x: number; y: number; roomX: number; roomY: number } {
  const s = settle(v, W, H, sw, sh), k = Math.min(W / sw, H / sh) * zoomOf(s, W, H, sw, sh), b = (s.bar ?? 0.5) - 0.5, roomX = Math.max(0, W - sw * k), roomY = Math.max(0, H - sh * k);
  return { x: roomX ? roomX * b : (0.5 - s.x) * sw * k, y: roomY ? roomY * b : (0.5 - s.y) * sh * k, roomX, roomY };
}
/** The place of dialogue: a rectangle as large as the whole picture without zoom, which its size follows, and how far lines at its top and its bottom are moved from there. */
export interface TalkRect extends Rect { top: number; bottom: number }
/**
 * How subtitles lie on a picture the viewer has turned. Dialogue stays upright, laid out as without the turn, which leaves its lines as
 * they were written and as large, over the black bars if need be; signs (subs/signs.ts) turn with the thing in the picture they stand for.
 * A script whose shape (wide: wider than high) is not the file's but the turned picture's was written for that: a recording on its side,
 * turned upright; all of it is laid out on the picture as seen. along: the viewer is turned too (lying down, or the display is), and so is
 * everything: laid out in a player turned back, W x H, and turned with it (all).
 */
export interface SubsView { W: number; H: number; lay: [number, number]; seen: [number, number]; v: View; sign: Turn; all: Turn }
export function subsView(W: number, H: number, sw: number, sh: number, v: View, wide: boolean): SubsView {
  const t = v.turn ?? 0, file: [number, number] = [sw, sh], seen = shapeOf(sw, sh, t);
  if (t && v.along) {
    const { roomX } = shift(v, W, H, ...seen), other = t === 2 || (roomX > 0) === (t === 1), flat = turnTo(v, 0), [w, h] = shapeOf(W, H, t);
    return { W: w, H: h, lay: file, seen: file, v: { zoom: v.zoom, x: flat.x, y: flat.y, ...(v.bar === undefined ? {} : { bar: other ? 1 - v.bar : v.bar }) }, sign: 0, all: t };
  }
  const fits = !!(t & 1) && (sw >= sh) !== wide;
  return { W, H, lay: fits ? seen : file, seen, v, sign: fits ? 0 : t, all: 0 };
}
/**
 * Where dialogue goes: to the edges of the picture as it is seen, in the size it has without zoom. Zoomed, the picture grows into its black
 * bars and lines go with its edge, but on an upright display no further than the square in the middle of the player: at the very bottom they
 * are far from what one looks at (rounds 75 and 76). Per axis, moved between its bars, the picture takes them along, as far as the player goes.
 */
export function talkRect(s: SubsView): TalkRect {
  const r = fitRect(s.W, s.H, ...s.lay), p = talkPlace(s), t = talkShift(s);
  return { ...r, x: r.x + Math.round(p.x - (s.W - p.w) / 2), y: r.y + Math.round(p.y - (s.H - p.h) / 2), top: Math.round(t.top), bottom: Math.round(t.bottom) };
}
/** Not rounded, for the page: that rectangle, */
export function talkPlace({ W, H, lay, seen, v }: SubsView): Rect {
  const k = Math.min(W / lay[0], H / lay[1]), w = lay[0] * k, h = lay[1] * k, at = shift(v, W, H, ...seen), to = (room: number, by: number) => clamp(room / 2 + by, 0, Math.max(0, room));
  return { x: to(W - w, at.roomX ? at.x : 0), y: to(H - h, at.roomY ? at.y : 0), w, h };
}
/** and how far lines at its top and its bottom are moved by a zoom or a turn. Without one: not at all. */
export function talkShift(s: SubsView): { top: number; bottom: number } {
  const { W, H, lay, seen, v } = s, z = zoomOf(v, W, H, ...seen);
  if (z === 1 && lay[0] === seen[0] && lay[1] === seen[1]) return { top: 0, bottom: 0 };
  const { y, h } = talkPlace(s), at = shift(v, W, H, ...seen), half = seen[1] * Math.min(W / seen[0], H / seen[1]) * z / 2, mid = H / 2 + (at.roomY ? at.y : 0), from = Math.max(0, mid - half), to = Math.min(H, mid + half);
  const side = Math.max(W, h); // never less than the picture has without zoom
  return { top: Math.max(from, Math.min(to - h, (H - side) / 2)) - y, bottom: Math.min(to, Math.max(from + h, (H + side) / 2)) - (y + h) };
}
/** The same view with its middle within what can be reached: later moves start from there. */
export function settle(v: View, W: number, H: number, sw: number, sh: number): View {
  const z = zoomOf(v, W, H, sw, sh), k = Math.min(W / sw, H / sh) * z, half = (room: number, size: number) => Math.min(0.5, room / size / 2), hx = half(W, sw * k), hy = half(H, sh * k);
  return { zoom: v.zoom === "fill" ? "fill" : z, x: clamp(v.x, hx, 1 - hx), y: clamp(v.y, hy, 1 - hy), ...(v.bar !== undefined && v.bar !== 0.5 ? { bar: clamp(v.bar, 0, 1) } : {}), ...extra(v) };
}
/** Zoomed to z with the picture's point under px, py (in the player) staying there, as far as the edges allow. */
export function zoomTo(v: View, z: number, px: number, py: number, W: number, H: number, sw: number, sh: number): View {
  const at = shift(v, W, H, sw, sh), k = Math.min(W / sw, H / sh), a = k * zoomOf(v, W, H, sw, sh), b = k * clamp(z, 1, ZOOM_MAX), dx = px - W / 2, dy = py - H / 2;
  return settle({ ...v, zoom: clamp(z, 1, ZOOM_MAX), x: 0.5 + (dx - at.x) / (sw * a) - dx / (sw * b), y: 0.5 + (dy - at.y) / (sh * a) - dy / (sh * b) }, W, H, sw, sh);
}
/** Moved by dx, dy (in the player), as if dragged: enlarged up to its edges, else between its black bars. */
export function panBy(v: View, dx: number, dy: number, W: number, H: number, sw: number, sh: number): View {
  const from = settle(v, W, H, sw, sh), k = Math.min(W / sw, H / sh) * zoomOf(from, W, H, sw, sh);
  const { roomX, roomY } = shift(from, W, H, sw, sh), by = roomX > 1 ? dx / roomX : roomY > 1 ? dy / roomY : 0; // the picture as fitted leaves room on one side pair only
  return settle({ ...from, x: from.x - dx / (sw * k), y: from.y - dy / (sh * k), ...(by ? { bar: clamp((from.bar ?? 0.5) + by, 0, 1) } : {}) }, W, H, sw, sh);
}
export const isView = (v: any): v is View => !!v && (v.zoom === "fill" || v.zoom >= 1 && v.zoom <= ZOOM_MAX) && [v.x, v.y, v.bar ?? 0.5].every(k => k >= 0 && k <= 1) && [undefined, 0, 1, 2, 3].includes(v.turn);
