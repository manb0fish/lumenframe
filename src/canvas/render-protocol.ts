// Messages between the canvas engine and the render worker, and the render worker's stats.
import type { GpuTiming } from "./gpu-timing.ts";

/** Test switches for pacing (tests only; see PACING in render.worker.ts for the defaults). */
export interface Pacing { lock?: boolean; hyst?: number; dsync?: boolean; queue?: number; blend?: boolean | "auto"; maxChange?: number; noCopy?: boolean; copyAt?: number; copyShort?: number; copyMin?: number; holdMax?: number; upload?: number }
export interface RenderInit { type: "init"; canvas: OffscreenCanvas; ctrl: SharedArrayBuffer; frames: MessagePort; width: number; height: number; pixelAspect: number; emulate?: boolean; testProfile?: boolean; testPacing?: Pacing }
export type RenderIn = RenderInit | { type: "resize"; width: number; height: number } | { type: "visible"; value: boolean } | { type: "stats"; id: number; log: boolean } | { type: "capture"; id: number; width: number; height: number; float: boolean } | { type: "clock"; sent: number } | { type: "clock-offset"; ms: number } | { type: "close" };
export interface RenderStats {
  shown: number; dropped: number; repeated: number; lateChanges: number; copies: number[] | null; lockSnaps: number; pacing: Pacing; longDiag: { phase: number[]; sinceFrame: number[]; sinceFrameAll: number[]; copyPhase: number[]; len: number[] }; adapter: { vendor: string; architecture: string; description: string; powerPreference: string | null } | null; frameQueue: { hits: number; misses: number; notDone: number; marginP1: number | null } | null; dsync: { on: boolean; speed: number; audio: number; avdMs: number; resyncs: number; starts: number; drops: number }; blends: number; presentGpu: ReturnType<GpuTiming["presentTiming"]>; vsyncMs: number; tickJitter: { p50: number; p99: number; onGrid: number } | null; queue: number; ticks: number; longTicks: number; uploadMs: number; peakMs: number;
  lastPts: number; clock: number /* media clock, and time, at the moment of these numbers */; at: number; map: { exposure: number; inputMax: number; outputMax: number; kneeIn: number; peak: unknown } | null; errors: string[];
  gpu: Record<string, { n: number; avg: number; max: number }> | null; tickWork: { avg: number; p99: number; max: number } | null;
  slow: [number, string, number][]; log: Float64Array | null; // triples: pts, expected presentation time (absolute ms), media clock at that time
}
export type RenderOut =
  | { type: "ready"; adapter: string }
  | { type: "clock"; sent: number; worker: number }
  | { type: "video-ready"; epoch: number; pts: number }
  | { type: "preview"; epoch: number; pts: number }
  | { type: "first"; epoch: number; pts: number } // the frame at the seek target is on screen
  | { type: "size"; width: number; height: number }
  | { type: "ended"; epoch: number }
  | { type: "starving"; epoch: number; value: boolean }
  | { type: "stats"; id: number; stats: RenderStats }
  | { type: "capture"; id: number; width: number; height: number; pts: number; data: ArrayBuffer }
  | { type: "error"; message: string } | { type: "lost"; message: string };
