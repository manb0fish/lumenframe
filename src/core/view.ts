// Zoom and pan: where the picture lies in the player. One set of rules for the page, the native path and both renderers.
export interface Rect { x: number; y: number; w: number; h: number }
/**
 * zoom: 1 is the whole picture as large as fits, up to ZOOM_MAX; "fill": as large as it takes to leave no bars, whatever the player's
 * shape. x, y: the point of the picture (0 to 1) in the middle of the player; held within the picture's edges where it is used.
 * bar: where the picture lies between its black bars, 0 (at the top, or the left) to 1; 0.5, the middle, if not given.
 */
export interface View { zoom: number | "fill"; x: number; y: number; bar?: number }
export const ZOOM_MAX = 8;
export const WHOLE: Readonly<View> = { zoom: 1, x: 0.5, y: 0.5 };
/** Of the picture as enlarged (its size w, h), placed at x, y (may start outside the canvas): the part in the canvas (crop), and its size without zoom, for what must not change with it. */
export interface Placed extends Rect { crop?: Rect; whole?: Rect }

/** Where in the canvas a texture w x h goes that holds the picture placed at r: all of it, or the part in the canvas. */
export const originOf = (r: Placed, w: number, h: number): [number, number] => r.crop && (w !== r.w || h !== r.h) ? [r.x + r.crop.x, r.y + r.crop.y] : [r.x, r.y];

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
/** Per axis, not rounded: how far the picture's middle is from the player's, and the free room beside it (none where it is larger). */
export function shift(v: View, W: number, H: number, sw: number, sh: number): { x: number; y: number; roomX: number; roomY: number } {
  const s = settle(v, W, H, sw, sh), k = Math.min(W / sw, H / sh) * zoomOf(s, W, H, sw, sh), b = (s.bar ?? 0.5) - 0.5, roomX = Math.max(0, W - sw * k), roomY = Math.max(0, H - sh * k);
  return { x: roomX ? roomX * b : (0.5 - s.x) * sw * k, y: roomY ? roomY * b : (0.5 - s.y) * sh * k, roomX, roomY };
}
/** The place of dialogue: a rectangle as large as the whole picture without zoom, which its size follows, and how far lines at its top and its bottom are moved from there. */
export interface TalkRect extends Rect { top: number; bottom: number }
/**
 * Where dialogue goes: to the edges of the picture as it is seen, in the size it has without zoom. Zoomed, the picture grows into its black
 * bars and lines go with its edge, but on an upright display no further than the square in the middle of the player: at the very bottom they
 * are far from what one looks at (rounds 75 and 76). Per axis, moved between its bars, the picture takes them along.
 */
export function talkRect(W: number, H: number, sw: number, sh: number, v: View): TalkRect {
  const r = fitRect(W, H, sw, sh), at = shift(v, W, H, sw, sh), t = talkShift(W, H, sw, sh, v);
  return { ...r, x: r.x + (at.roomX ? Math.round(at.x) : 0), y: r.y + (at.roomY ? Math.round(at.y) : 0), top: Math.round(t.top), bottom: Math.round(t.bottom) };
}
/** Not rounded, for the page: how far lines at the top and the bottom are moved by a zoom. Without one: not at all. */
export function talkShift(W: number, H: number, sw: number, sh: number, v: View): { top: number; bottom: number } {
  const z = zoomOf(v, W, H, sw, sh);
  if (z === 1) return { top: 0, bottom: 0 };
  const h = sh * Math.min(W / sw, H / sh), at = shift(v, W, H, sw, sh), mid = H / 2 + (at.roomY ? at.y : 0), from = Math.max(0, mid - h * z / 2), to = Math.min(H, mid + h * z / 2);
  const side = Math.max(W, h); // never less than the picture has without zoom
  return { top: Math.max(from, Math.min(to - h, (H - side) / 2)) - (mid - h / 2), bottom: Math.min(to, Math.max(from + h, (H + side) / 2)) - (mid + h / 2) };
}
/** The same view with its middle within what can be reached: later moves start from there. */
export function settle(v: View, W: number, H: number, sw: number, sh: number): View {
  const z = zoomOf(v, W, H, sw, sh), k = Math.min(W / sw, H / sh) * z, half = (room: number, size: number) => Math.min(0.5, room / size / 2), hx = half(W, sw * k), hy = half(H, sh * k);
  return { zoom: v.zoom === "fill" ? "fill" : z, x: clamp(v.x, hx, 1 - hx), y: clamp(v.y, hy, 1 - hy), ...(v.bar !== undefined && v.bar !== 0.5 ? { bar: clamp(v.bar, 0, 1) } : {}) };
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
export const isView = (v: any): v is View => !!v && (v.zoom === "fill" || v.zoom >= 1 && v.zoom <= ZOOM_MAX) && [v.x, v.y, v.bar ?? 0.5].every(k => k >= 0 && k <= 1);
