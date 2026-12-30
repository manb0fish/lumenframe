// Zoom and pan: where the picture lies in the player. One set of rules for the page, the native path and both renderers.
export interface Rect { x: number; y: number; w: number; h: number }
/**
 * zoom: 1 is the whole picture as large as fits, up to ZOOM_MAX; "fill": as large as it takes to leave no bars, whatever the player's
 * shape. x, y: the point of the picture (0 to 1) in the middle of the player; held within the picture's edges where it is used.
 */
export interface View { zoom: number | "fill"; x: number; y: number }
export const ZOOM_MAX = 8;
export const WHOLE: Readonly<View> = { zoom: 1, x: 0.5, y: 0.5 };
/** Of the picture as enlarged (its size w, h), placed at x, y (may start outside the canvas): the part in the canvas (crop), and its size without zoom, for what must not change with it. */
export interface Placed extends Rect { crop?: Rect; whole?: Rect }

/** Where in the canvas a texture w x h goes that holds the picture placed at r: all of it, or the part in the canvas. */
export const originOf = (r: Placed, w: number, h: number): [number, number] => r.crop && (w !== r.w || h !== r.h) ? [r.x + r.crop.x, r.y + r.crop.y] : [r.x, r.y];

const clamp = (v: number, a: number, b: number) => Math.min(Math.max(v, a), b);
/** The whole picture (sw x sh in square pixels) as large as fits in W x H, in whole pixels. */
export function fitRect(W: number, H: number, sw: number, sh: number): Rect {
  const k = Math.min(W / sw, H / sh), w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
  return { x: Math.round((W - w) / 2), y: Math.round((H - h) / 2), w, h };
}
/** The zoom that leaves no bars. */
export const fillZoom = (W: number, H: number, sw: number, sh: number) => { const a = W / sw, b = H / sh; return Math.min(ZOOM_MAX, Math.max(a, b) / Math.min(a, b)); };
export const zoomOf = (v: View, W: number, H: number, sw: number, sh: number) => v.zoom === "fill" ? fillZoom(W, H, sw, sh) : clamp(v.zoom, 1, ZOOM_MAX);

const along = (size: number, room: number, at: number) => size <= room ? Math.round((room - size) / 2) : clamp(Math.round(room / 2 - at * size), room - size, 0);
export function place(W: number, H: number, sw: number, sh: number, v: View): Placed {
  const whole = fitRect(W, H, sw, sh), z = zoomOf(v, W, H, sw, sh);
  if (z === 1) return whole;
  const k = Math.min(W / sw, H / sh) * z, full = v.zoom === "fill" && z < ZOOM_MAX; // rounding must not leave a line at the edge
  const w = Math.max(full ? W : 1, Math.round(sw * k)), h = Math.max(full ? H : 1, Math.round(sh * k)), x = along(w, W, v.x), y = along(h, H, v.y);
  const cx = Math.max(0, -x), cy = Math.max(0, -y);
  return { x, y, w, h, crop: { x: cx, y: cy, w: Math.min(w, W - Math.max(0, x)), h: Math.min(h, H - Math.max(0, y)) }, whole };
}
/** The same view with its middle within what can be reached: later moves start from there. */
export function settle(v: View, W: number, H: number, sw: number, sh: number): View {
  const z = zoomOf(v, W, H, sw, sh), k = Math.min(W / sw, H / sh) * z, half = (room: number, size: number) => Math.min(0.5, room / size / 2), hx = half(W, sw * k), hy = half(H, sh * k);
  return { zoom: v.zoom === "fill" ? "fill" : z, x: clamp(v.x, hx, 1 - hx), y: clamp(v.y, hy, 1 - hy) };
}
/** Zoomed to z with the picture's point under px, py (in the player) staying there, as far as the edges allow. */
export function zoomTo(v: View, z: number, px: number, py: number, W: number, H: number, sw: number, sh: number): View {
  const from = settle(v, W, H, sw, sh), k = Math.min(W / sw, H / sh), a = k * zoomOf(from, W, H, sw, sh), b = k * clamp(z, 1, ZOOM_MAX), dx = px - W / 2, dy = py - H / 2;
  return settle({ zoom: clamp(z, 1, ZOOM_MAX), x: from.x + dx / (sw * a) - dx / (sw * b), y: from.y + dy / (sh * a) - dy / (sh * b) }, W, H, sw, sh);
}
/** Moved by dx, dy (in the player), as if dragged. */
export function panBy(v: View, dx: number, dy: number, W: number, H: number, sw: number, sh: number): View {
  const from = settle(v, W, H, sw, sh), k = Math.min(W / sw, H / sh) * zoomOf(from, W, H, sw, sh);
  return settle({ ...from, x: from.x - dx / (sw * k), y: from.y - dy / (sh * k) }, W, H, sw, sh);
}
export const isView = (v: any): v is View => !!v && (v.zoom === "fill" || v.zoom >= 1 && v.zoom <= ZOOM_MAX) && [v.x, v.y].every(k => k >= 0 && k <= 1);
