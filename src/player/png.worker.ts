// A 4K frame takes the better part of a second to pack: not on the page's thread, nor on the one that draws the video.
import { hdrPng } from "./hdr-png.ts";
onmessage = async ({ data: m }: MessageEvent<{ data: ArrayBuffer; w: number; h: number; white: number }>) => {
  try { postMessage({ png: await hdrPng(new Uint16Array(m.data), m.w, m.h, m.white) }); } catch (e) { postMessage({ error: String((e as Error)?.message ?? e) }); }
};
