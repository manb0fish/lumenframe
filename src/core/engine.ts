// What every playback path implements. The media element (src/player/media.ts) talks only to this.
import type { MediaInfo, MediaSrc } from "../io/probe.ts";
import type { SubsMsg } from "../canvas/render-protocol.ts";
import type { View } from "./view.ts";
import type { HdrOut } from "../color/params.ts";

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

/** Where a seek lands on the software path when the target is far behind its key frame (with the FFmpeg decoders; the browser's are left to run): at the key frame nearest it, or at the target. */
export type SeekMode = "fast" | "exact";

export interface EngineOptions {
  info: MediaInfo;
  src: MediaSrc;
  audioId: number;
  startTime: number;
  audioDelay: number; // seconds the sound comes later than the file has it (negative: earlier)
  volume: number; muted: boolean; rate: number; loop: boolean;
  video: HTMLVideoElement;
  host: HTMLElement; // where the canvas goes
  hdrOutput: HdrOut; // the canvas paths' output for HDR video
  deband: boolean; // debanding on the canvas paths (color/deband.ts)
  seekMode: SeekMode;
  view: View; // zoom and pan
  emit(type: EngineEvent, detail?: Notice): void;
}

/** Where ASS pictures go to be drawn with the video frames they were rendered for (the canvas paths' render worker). */
export interface SubtitleSink {
  post(m: SubsMsg, transfer?: Transferable[]): void;
  /** The picture's size in the canvas (device pixels) for the frame on screen; null before the first. */
  readonly picSize: [number, number] | null;
  /** For the frame on screen: the subtitle time its picture was rendered for (NaN: none), whether it has anything; and frames
   * presented while playing without their own picture (tests). */
  readonly shownAt: number; readonly drawn: boolean; readonly late: number;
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
  /** Media time of the video frame on screen (subtitles are drawn for it); NaN before the first. */
  readonly frameTime: number;
  /** The canvas paths draw ASS pictures with the frames; null: the page draws them over the video. */
  readonly subtitleSink: SubtitleSink | null;
  volume: number;
  muted: boolean;
  playbackRate: number;
  loop: boolean;
  /** Resolves when the first frame at the start time is visible. */
  load(): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  /** Pauses, then shows the next frame (1) or the one before (-1), exactly, whatever the seek mode. Resolves when it is on screen, or
   * when there is none (the first or last frame stays). One at a time. */
  step(dir: 1 | -1): Promise<void>;
  destroy(): void;
  /** Detailed counters for the statistics overlay and the tests. */
  stats(log?: boolean): Promise<Record<string, unknown>>;
  /** The output for HDR video from now on, the frame on screen drawn again (the canvas paths; the browser maps it on the native path). */
  setHdrOutput?(v: HdrOut): void;
  /** Goes to t itself, whatever the seek mode (the canvas paths; the browser's seeks always do). */
  seekExact?(t: number): void;
  /** The sound so many seconds later from now on (the canvas paths; the native path is loaded anew). */
  setAudioDelay?(s: number): void;
  /** For the next seek on (the canvas paths only). */
  setSeekMode?(v: SeekMode): void;
  /** Zoom and pan from now on, the frame on screen drawn again (the canvas paths; on the native path the player moves the element). */
  setView?(v: View): void;
  /** Debanding on or off, the frame on screen drawn again (the canvas paths only). */
  setDeband?(v: boolean): void;
}
