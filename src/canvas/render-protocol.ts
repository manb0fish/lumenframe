// Messages between the canvas engine and the render worker, and the render worker's stats.
import type { HdrOut, Vec8 } from "../color/params.ts";
import type { Turn, View } from "../core/view.ts";
import type { GpuTiming } from "./gpu-timing.ts";

/** Test switches for pacing (tests only; see PACING in render.worker.ts for the defaults). */
export interface Pacing { lock?: boolean; hyst?: number; dsync?: boolean; queue?: number; blend?: boolean | "auto"; outBlend?: boolean; blendCheck?: boolean; maxChange?: number; noCopy?: boolean; copyAt?: number; copyShort?: number; copyMin?: number; holdMax?: number; upload?: number; uploadOneAbove?: number; importFrames?: boolean; directExt?: boolean; compact?: boolean; copyAbove?: number; swAt?: number; swMin?: number; swUntil?: number; output?: "bitmap" | "texture"; later?: boolean }
export interface RenderInit { type: "init"; output: "bitmap" | "texture" /* how pictures get to the screen in SDR: frame-queue.ts or texture-queue.ts */; canvas: OffscreenCanvas; ctrl: SharedArrayBuffer; frames: MessagePort; width: number; height: number; pixelAspect: number; emulate?: boolean; testProfile?: boolean; testPacing?: Pacing; testCompact?: boolean; testDirectExt?: boolean; testDebandSeed?: number; hint?: ColorHint; hdrOutput?: HdrOut; deband?: boolean; view?: View; turn?: Turn /* what the file asks for; pixelAspect is of the picture before it */ }
/** The light of 1 in a capture of HDR as mastered, cd/m2. */
export const SNAP_WHITE = 203;
/** What the container says about the colors, for work done before the first frame. */
export interface ColorHint { hdr: string; primaries?: string | null; transfer?: string | null; mastering?: number[] }
/** One rectangle of an ASS picture: RGBA, straight alpha (libass-wasm's blend), at x, y in a picture of the add's w x h. sign: it goes with the zoomed picture (subs/signs.ts). */
export interface SubPart { x: number; y: number; w: number; h: number; data: ArrayBuffer; sign?: boolean }
/**
 * ASS pictures, drawn by the render worker with the frames they were rendered for (sub-overlay.ts). add: a picture for the
 * subtitle times [t0, end); drop: pictures no longer needed; set: on or off (off drops all), the subtitle delay, a frame's
 * length (s), and whether they are made for a picture wider than high (view.ts subsView; yes if not said). over: signs.ts talkMove, in the units of w and h. On an HDR display: light, what a value of 255 shows as, cd/m2 (default the page's white); prim, the primaries its
 * colors are in (default sRGB's).
 */
export type SubsMsg = { type: "subs-add"; id: number; t0: number; end: number; w: number; h: number; parts: SubPart[]; over?: number; light?: number; prim?: Vec8 } | { type: "subs-drop"; ids: number[] } | { type: "subs-set"; on: boolean; offset: number; fd: number; wide?: boolean };
export type RenderIn = RenderInit | SubsMsg | { type: "resize"; width: number; height: number } | { type: "visible"; value: boolean } | { type: "step"; dir: 1 | -1 } /* paused: the next frame or the one before, answered by "stepped" */ | { type: "step-end" } /* before playing on */ | { type: "stats"; id: number; log: boolean } | { type: "capture"; id: number; width: number; height: number; float?: boolean; hdr?: boolean /* half floats, HDR as mastered: SNAP_WHITE */ } | { type: "clock"; sent: number } | { type: "clock-offset"; ms: number } | { type: "hdr-output"; value: HdrOut } | { type: "deband"; value: boolean } | { type: "view"; value: View } | { type: "close" };
export interface RenderStats {
  shown: number; missed: number; dropped: number; dropEarly: number; repeated: number; imported: number; webglCopies: number; lateChanges: number; copies: number[] | null; lockSnaps: number; pacing: Pacing; longDiag: { phase: number[]; sinceFrame: number[]; sinceFrameAll: number[]; copyPhase: number[]; uploadPhase: number[]; len: number[] }; adapter: { vendor: string; architecture: string; description: string; powerPreference: string | null } | null; frameQueue: { hits: number; misses: number; notDone: number; marginP1: number | null; } | null; dsync: { on: boolean; speed: number; audio: number; avdMs: number; resyncs: number; starts: number; drops: number }; blends: number; outBlends?: number; subs?: { n: number; bytes: number } | null; coveredSkips?: number; blendSkips?: number; outTex?: number; blendCheck?: { n: number; max: number; mean: number; over2: number; skipped: number } | null; presentGpu: ReturnType<GpuTiming["presentTiming"]>; vsyncMs: number; tickJitter: { p50: number; p99: number; onGrid: number } | null; queue: number; ticks: number; longTicks: number; uploadMs: number; peakMs: number;
  lastPts: number; clock: number /* media clock, and time, at the moment of these numbers */; at: number; size: [number, number] /* canvas drawn, device pixels */; map: { exposure: number; inputMax: number; outputMax: number; kneeIn: number; peak: unknown } | null; errors: string[];
  hdrOut: string; // the output HDR video is drawn for now, params.ts outName (a new one is taken once its gamut table is ready)
  deband: boolean; // drawn with debanding now (asked for, it comes once its pipelines are compiled)
  gpu: Record<string, { n: number; avg: number; max: number }> | null; tickWork: { avg: number; p99: number; max: number } | null;
  slow: [number, string, number][]; log: Float64Array | null; // triples: pts, expected presentation time (absolute ms), media clock at that time
}
export type RenderOut =
  | { type: "ready"; adapter: string }
  | { type: "clock"; sent: number; worker: number }
  | { type: "video-ready"; epoch: number; pts: number }
  | { type: "preview"; epoch: number; pts: number }
  | { type: "first"; epoch: number; pts: number } // the frame at the seek target is on screen
  | { type: "stepped"; epoch: number; pts: number } // that frame is on screen (at the end: the last one still); pts NaN: the one before is not held any more, it has to be decoded
  | { type: "need-native"; epoch: number; pts: number } // render-lean: the paused frame is wanted larger than it was staged, again from the decoder
  | { type: "size"; width: number; height: number }
  | { type: "ended"; epoch: number }
  | { type: "starving"; epoch: number; value: boolean }
  | { type: "behind" } // the decoder has been leaving out frames for seconds (render-stats.ts)
  | { type: "stats"; id: number; stats: RenderStats }
  | { type: "capture"; id: number; width: number; height: number; pts: number; data: ArrayBuffer }
  | { type: "error"; message: string } | { type: "lost"; message: string };
/**
 * How many bytes to write for a frame of size bytes (render worker, uploadPlanes). Chrome writes more than 4 MiB at once
 * on its fast path, about 3x faster per MB, so a frame from 1 MiB up is written with the bytes after it (the GPU copy leaves
 * them out). Upload CPU per frame on the test VM: 1080p 8-bit (3.3 MB) 2.5-2.9 -> 1.1-1.2 ms, 720p (1.5 MB) 1.6-1.7 ->
 * 1.0-1.2 ms; 480p (0.7 MB) a little slower padded (about 1 ms either way): not padded.
 */
export const writeSpan = (size: number) => size < 1 << 20 ? size : Math.max(size, (4 << 20) + (64 << 10));
