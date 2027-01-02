// Pictures read back, turned by quarters: a saved frame and the one kept on screen while paths are exchanged.
import { shapeOf, type Turn } from "../core/view.ts";

/** w x h pixels of so many 32-bit words each, turned clockwise. */
export function turnPixels(data: ArrayBuffer, w: number, h: number, words: number, turn: Turn): ArrayBuffer {
  if (!turn) return data;
  const from = new Uint32Array(data), to = new Uint32Array(w * h * words), [tw] = shapeOf(w, h, turn);
  // where the first pixel goes, and how far apart two beside and two below each other then are
  const [at, right, down] = turn === 1 ? [h - 1, tw, -1] : turn === 2 ? [w * h - 1, -1, -w] : [(w - 1) * tw, -tw, 1];
  for (let y = 0, k = 0; y < h; y++) for (let x = 0, p = at + y * down; x < w; x++, p += right) for (let c = 0; c < words; c++) to[p * words + c] = from[k++];
  return to.buffer;
}
/** A capture as something to draw. */
export function picture(r: { width: number; height: number; data: ArrayBuffer }): OffscreenCanvas {
  const c = new OffscreenCanvas(r.width, r.height);
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(r.data), r.width, r.height), 0, 0);
  return c;
}
/** Draws src turned, into the w x h at x, y (its own size turned, if not given). */
export function paintTurned(g: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, src: HTMLVideoElement | OffscreenCanvas, x: number, y: number, turn: Turn, w = shapeOf(src.width, src.height, turn)[0], h = shapeOf(src.width, src.height, turn)[1]) {
  const [sw, sh] = shapeOf(w, h, turn), m = [[1, 0, 0, 1, x, y], [0, 1, -1, 0, x + w, y], [-1, 0, 0, -1, x + w, y + h], [0, -1, 1, 0, x, y + h]][turn] as [number, number, number, number, number, number];
  g.setTransform(...m);
  g.drawImage(src, 0, 0, sw, sh);
  g.resetTransform();
}
