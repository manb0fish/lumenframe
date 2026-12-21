// Gamut tables (color/renderer.ts gamutTable) for a render worker, made here so that a change of the output for HDR video
// never holds the frames: round 52 (i5-12500), 150-167 ms on the render worker a switch, 2-3 frames dropped.
import type { ColorMap } from "../color/params.ts";
import { gamutTable, type LutModule, wrapLut } from "../color/renderer.ts";

let lut: Promise<LutModule> | null = null;
onmessage = async ({ data: m }: MessageEvent<{ id: number; g: ColorMap["gamut"] }>) => {
  try {
    lut ??= import(/* @vite-ignore */ new URL("/wasm/lut.mjs", self.location.origin).href).then(x => x.default()).then(wrapLut); // as the render worker loads it
    const table = gamutTable(await lut, m.g);
    postMessage({ id: m.id, table }, { transfer: [table.buffer] });
  } catch (e) { postMessage({ id: m.id, table: null, error: String(e) }); }
};
