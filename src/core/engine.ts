// What every playback path implements. The media element (src/player/media.ts) talks only to this.
import type { MediaInfo, MediaSrc } from "../io/probe.ts";

export type PathId = "native" | "hardware" | "software";
export type EngineEvent =
  | "loadedmetadata" | "loadeddata" | "canplay" | "canplaythrough" | "durationchange" | "play" | "playing" | "pause" | "waiting" | "seeking" | "seeked"
  | "ended" | "timeupdate" | "progress" | "ratechange" | "volumechange" | "resize" | "error" | "notice" | "enterpictureinpicture" | "leavepictureinpicture";

export class PlaybackError extends Error {
  /** code follows MediaError: 1 aborted 2 network 3 decode 4 not supported */
  /** recoverable: likely a GPU process restart (lost device, a failure of Chrome's own decoder or of rendering): the player rebuilds the engine once (round 34). */
  constructor(readonly code: number, message: string, readonly recoverable = false) { super(message); }
}
export interface Notice { level: "info" | "warning" | "error"; message: string; suggest?: PathId }

export interface EngineOptions {
  info: MediaInfo;
  src: MediaSrc;
  audioId: number;
  startTime: number;
  volume: number; muted: boolean; rate: number; loop: boolean;
  video: HTMLVideoElement;
  host: HTMLElement; // where the canvas goes
  emit(type: EngineEvent, detail?: Notice): void;
}

export interface Engine {
  readonly id: PathId;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly seeking: boolean;
  readonly duration: number;
  readonly readyState: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly buffered: [number, number][];
  readonly error: PlaybackError | null;
  currentTime: number;
  volume: number;
  muted: boolean;
  playbackRate: number;
  loop: boolean;
  /** Resolves when the first frame at the start time is visible. */
  load(): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  destroy(): void;
  /** Detailed counters for the statistics overlay and the tests. */
  stats(log?: boolean): Promise<Record<string, unknown>>;
}
