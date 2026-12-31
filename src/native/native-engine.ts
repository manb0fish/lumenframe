// Option D: the browser's own <video>. Files it cannot open (or whose audio it cannot decode) go through Media Source
// Extensions: video is only repackaged, unsupported audio becomes lossless FLAC. Sync and tone mapping are the browser's.
import { FORCE_AFTER_MS } from "../core/shutdown.ts";
import { PlaybackError, type Engine, type EngineEvent, type EngineOptions } from "../core/engine.ts";
import type { TrackInit, VideoTrackInit } from "../io/fmp4.ts";
import type { AudioInfo, MediaInfo } from "../io/probe.ts";
import { FrameTimes } from "../io/frame-times.ts";
import type { RemuxIn, RemuxOut, TrackKind } from "./remux.worker.ts";
import { FramePredictor, MIN, QUICK } from "./frame-predict.ts";
import { keepInPage } from "./in-page.ts";

/**
 * Subtitles follow the frame Chrome will show this many refreshes after the page's rendering frame starts (frame-predict.ts),
 * counted on the frame callbacks' clock (the predictor's shift taken off: Chrome's expected display times sit 0 or 1
 * refresh after the callback, by session). What the page draws in a rendering frame reaches the screen with the frame
 * reported in a later callback, and how much later differs with nothing a page can read telling which (screen captures on
 * Windows 11, every page clock the same to 0.03 ms). On a film at 23.976 fps (round 41, 120 Hz): 1, after a seek and 4
 * minutes into one that had only played since it opened (a lead of 1: 0.7% of frame changes split; 2: 43%, the subtitle a
 * refresh or two early; 0: 70%, late). On a made 24 fps clip: 2 while it had only played since it opened (44 of 44
 * captures, 60 and 120 Hz), after a pause or seek 1 or 2 by chance (1 in 11 of 21 at 120 Hz, 7 of 7 at 60 Hz). So 1: on the
 * frame or a refresh late, never early (round 41 tried 2 until the first pause or seek: a refresh early on most frame
 * changes of the film, far more visible than late). On the frame always: the hardware and software paths, which draw
 * subtitles into the picture. Test switch nativeLead: that lead throughout (-1: the frame last reported, as before round 38).
 */
const LEAD = 1;
const testLead = () => (globalThis as { __lumenframeTest?: { nativeLead?: number } }).__lumenframeTest?.nativeLead;
/** Test switch nativeQuick: the reports the predictor waits for after a seek on a steady display (false: MIN, as round 43). */
const testQuick = () => { const q = (globalThis as { __lumenframeTest?: { nativeQuick?: number | false } }).__lumenframeTest?.nativeQuick; return q === false ? MIN : q; };

const SHIFT = 10; // keep in sync with remux.worker.ts
const FORWARD: (EngineEvent & keyof HTMLMediaElementEventMap)[] = ["loadedmetadata", "loadeddata", "canplay", "canplaythrough", "durationchange", "play", "playing", "pause", "waiting", "seeking", "seeked", "ended", "timeupdate", "progress", "ratechange", "volumechange"];

export type NativePlan =
  | { kind: "direct"; reason: string }
  | { kind: "mse"; reason: string; video: TrackInit; videoMime: string; audio: TrackInit | null; audioMime: string; transcode: boolean }
  | { kind: "none"; reason: string };

const MSE_AUDIO: Record<string, string> = { aac: "mp4a.40.2", opus: "opus", flac: "flac" };
const CONTAINER_OK = /^(video|audio)\/(mp4|webm|quicktime|x-matroska|matroska)/;

function bytes(d: AllowSharedBufferSource | undefined): Uint8Array | undefined {
  if (!d) return undefined;
  return ArrayBuffer.isView(d) ? new Uint8Array(d.buffer as ArrayBuffer, d.byteOffset, d.byteLength) : new Uint8Array(d as ArrayBuffer);
}

/** Decides how (and whether) this browser can play the file natively. */
export function planNative(info: MediaInfo, audioId: number, allowDirect = true): NativePlan {
  const v = info.video, a = info.audio.find(x => x.id === audioId) ?? null, probe = document.createElement("video");
  if (!v) return { kind: "none", reason: "there is no video track" };
  const first = info.audio[0]?.id === a?.id || !a;
  const mime = info.mime.replace("video/quicktime", "video/mp4");
  if (allowDirect && CONTAINER_OK.test(info.mime) && first && probe.canPlayType(mime) === "probably") return { kind: "direct", reason: "supported file format" };
  if (!("MediaSource" in globalThis)) return { kind: "none", reason: "Media Source Extensions are missing" };
  if (!["avc", "hevc", "vp9", "av1"].includes(v.codec)) return { kind: "none", reason: `video codec ${v.codec} cannot be repackaged` };
  const codec = v.codecString.replace(/^hev1/, "hvc1").replace(/^avc3/, "avc1"), videoMime = `video/mp4; codecs="${codec}"`;
  if (!MediaSource.isTypeSupported(videoMime)) return { kind: "none", reason: `this browser does not support ${codec}` };
  const video: VideoTrackInit = {
    kind: "video", codec: v.codec as VideoTrackInit["codec"], codecString: codec, width: v.width, height: v.height, displayWidth: v.displayWidth, displayHeight: v.displayHeight, rotation: v.rotation, description: bytes(v.config.description as any),
    colorSpace: v.colorSpace, mastering: v.side.mastering, cll: v.side.cll,
  };
  if ((v.codec === "hevc" || v.codec === "avc") && !video.description) return { kind: "none", reason: "the codec configuration is missing" };
  if (!a) return { kind: "mse", reason: info.audio.length ? "no playable audio track" : "no audio", video, videoMime, audio: null, audioMime: "", transcode: false };
  const direct = MSE_AUDIO[a.codec], amime = `audio/mp4; codecs="${a.codec === "aac" ? a.codecString || direct : direct}"`;
  if (direct && MediaSource.isTypeSupported(amime) && (a.codec !== "aac" || a.config?.description) && (a.codec !== "flac"))
    return { kind: "mse", reason: "repackaged", video, videoMime, audio: { kind: "audio", codec: a.codec as "aac" | "opus", channels: a.channels, sampleRate: a.sampleRate, description: bytes(a.config?.description as any) }, audioMime: amime, transcode: false };
  const flac = 'audio/mp4; codecs="flac"';
  if (!MediaSource.isTypeSupported(flac)) return { kind: "none", reason: `audio codec ${a.codec} cannot be carried` };
  return { kind: "mse", reason: `${a.codec} audio decoded to lossless FLAC`, video, videoMime, audio: { kind: "audio", codec: "flac", channels: outputChannels(a), sampleRate: a.sampleRate }, audioMime: flac, transcode: true };
}
let maxChannels = 0;
function outputChannels(a: AudioInfo | undefined) {
  if (!a) return 2;
  if (!maxChannels) { const c = new AudioContext(); maxChannels = Math.max(2, Math.min(8, c.destination.maxChannelCount)); void c.close(); }
  return a.channels > 2 && maxChannels >= 6 ? Math.min(a.channels, maxChannels) : 2;
}

export class NativeEngine implements Engine {
  readonly id = "native" as const;
  error: PlaybackError | null = null;
  private video: HTMLVideoElement;
  private abort = new AbortController();
  private feeder: MseFeeder | null = null;
  private url = "";
  private destroyed = false;
  private presented = 0;
  private shown = NaN; // media time of the frame last presented (requestVideoFrameCallback)
  private predict = new FramePredictor();
  private frameCallback = 0;
  private log: number[] = [];
  private unpin = () => {};

  constructor(private o: EngineOptions, readonly plan: NativePlan) { this.video = o.video; }

  get paused() { return this.video.paused; }
  get ended() { return this.video.ended; }
  get seeking() { return this.video.seeking; }
  get duration() { return Number.isFinite(this.video.duration) ? this.video.duration : this.o.info.duration; }
  get readyState() { return this.video.readyState; }
  get videoWidth() { return this.video.videoWidth; }
  get videoHeight() { return this.video.videoHeight; }
  get buffered() { const b = this.video.buffered; return Array.from({ length: b.length }, (_, k) => [b.start(k), b.end(k)] as [number, number]); }
  get currentTime() { return this.video.readyState ? this.video.currentTime : this.o.startTime; }
  set currentTime(t: number) {
    this.seeks++;
    this.sought();
    this.o.startTime = t; // also once there is metadata: load()'s own listener comes after the page's and seeks there
    if (this.video.readyState) this.video.currentTime = this.reachable(t);
  }
  /** Chrome completes a seek to the very end of Media Source data without a new picture, playing or not: the last millisecond has one. */
  private reachable(t: number) { return this.feeder ? Math.max(0, Math.min(t, this.duration - 0.001, this.feeder.lastPicture)) : t; }
  /** While playing, the frame on screen when the page's paint in this rendering frame shows (frame-predict.ts). */
  get frameTime() {
    const t = document.timeline.currentTime, lead = testLead() ?? LEAD;
    if (typeof t !== "number") return this.shown;
    this.predict.tick(t);
    this.predict.quick = testQuick() ?? QUICK;
    if (lead < 0 || this.video.paused || this.video.seeking) return this.shown;
    const d = t + (lead + this.predict.shift) * this.predict.vs;
    let p = this.predict.at(d, this.video.playbackRate);
    (globalThis as { __lumenframeTest?: { predictLog?: number[][] } }).__lumenframeTest?.predictLog?.push([t, d, p, this.shown, this.predict.vs, this.predict.shift, lead, this.predict.left, this.predict.fit, this.predict.needs, this.predict.moved, +this.predict.even]); // tests
    if (Number.isNaN(p)) p = this.shown;
    // never back while playing on (a subtitle that went back a frame would flicker); a seek, pause or new rate starts anew
    if (p < this.ahead && p > this.ahead - 1) p = this.ahead;
    this.ahead = p;
    return p;
  }
  private ahead = -Infinity;
  readonly subtitleSink = null; // the page draws subtitles over the video element
  get volume() { return this.video.volume; }
  set volume(v: number) { this.video.volume = v; }
  get muted() { return this.video.muted; }
  set muted(m: boolean) { this.video.muted = m; }
  get playbackRate() { return this.video.playbackRate; }
  set playbackRate(r: number) { this.o.rate = r; this.video.playbackRate = r; } // o.rate: loading sets it once the metadata is there
  get loop() { return this.video.loop; }
  set loop(l: boolean) { this.video.loop = l; }

  async load() {
    const { video, o } = this, signal = this.abort.signal;
    if (this.plan.kind === "none") throw new PlaybackError(4, `Native playback is not possible: ${this.plan.reason}.`);
    for (const t of FORWARD) video.addEventListener(t, () => o.emit(t), { signal });
    video.addEventListener("resize", () => o.emit("resize"), { signal });
    for (const t of ["seeking", "ratechange", "pause", "waiting"]) video.addEventListener(t, () => { this.predict.reset(); this.ahead = -Infinity; }, { signal });
    video.style.visibility = "visible";
    if (o.info.video && o.info.video.hdr !== "sdr") this.unpin = keepInPage(o.host); // HDR stays in the page (in-page.ts)
    video.volume = o.volume; video.muted = o.muted; video.loop = o.loop;
    video.preservesPitch = true;
    const ready = new Promise<void>((resolve, reject) => {
      video.addEventListener("error", () => {
        this.error = new PlaybackError(video.error?.code ?? 4, video.error?.message || "Native playback failed.");
        reject(this.error);
        o.emit("error");
      }, { signal });
      // Metadata alone is not enough: wait for a frame at the start position
      const done = () => { if (video.readyState >= 2 && !video.seeking) resolve(); };
      video.addEventListener("loadeddata", done, { signal });
      video.addEventListener("seeked", done, { signal });
      video.addEventListener("canplay", done, { signal });
      signal.addEventListener("abort", () => reject(new DOMException("The source changed.", "AbortError")));
    });
    ready.catch(() => {});
    video.addEventListener("loadedmetadata", () => {
      video.playbackRate = o.rate;
      const t = this.reachable(o.startTime);
      if (t > 0 && Math.abs(video.currentTime - t) > 1e-6) { this.sought(); video.currentTime = t; }
    }, { signal, once: true });
    if (this.plan.kind === "direct") {
      this.url = "file" in o.src ? URL.createObjectURL(o.src.file) : "";
      video.src = this.url || (o.src as { url: string }).url;
    } else {
      this.feeder = new MseFeeder(video, this.plan, o, e => { if (this.error || this.destroyed) return; this.error = e; o.emit("error"); });
      video.src = this.feeder.url;
      this.feeder.failed.catch(() => {});
    }
    video.load();
    this.watchFrames();
    await (this.feeder ? Promise.race([ready, this.feeder.failed]) : ready);
    // Chrome opens some files and then shows no picture or plays no sound
    if (this.o.info.video && video.videoWidth === 0) { this.error = new PlaybackError(4, "The browser opened the file but cannot decode its video."); throw this.error; }
  }
  private watchFrames() {
    const cb = (now: number, m: VideoFrameCallbackMetadata) => {
      if (this.destroyed) return;
      this.presented = m.presentedFrames;
      this.shown = m.mediaTime;
      if (m.presentationTime >= this.soughtAt) this.still = m.mediaTime;
      // a frame shown while paused (after a seek) is off the playing clock: kept, it held predictions off for 1.3 s after
      // each resume (round 39)
      if (!this.video.paused) this.predict.presented(m.mediaTime, m.expectedDisplayTime, now);
      (globalThis as { __lumenframeTest?: { frameLog?: number[][] } }).__lumenframeTest?.frameLog?.push([m.mediaTime, m.expectedDisplayTime, now, m.presentationTime, m.presentedFrames]); // tests
      this.log.push(m.mediaTime, m.expectedDisplayTime, this.video.currentTime);
      if (this.log.length > 196608) this.log.splice(0, 98304);
      this.frameCallback = this.video.requestVideoFrameCallback(cb);
    };
    this.frameCallback = this.video.requestVideoFrameCallback?.(cb) ?? 0;
  }
  play() {
    if (this.video.paused && this.video.currentTime >= this.reachable(Infinity) - 1e-4) this.video.currentTime = 0; // at the end, which reachable() keeps from being "ended": again from the start, as the element does
    return this.video.play();
  }
  pause() { this.video.pause(); }
  private times: FrameTimes | null = null;
  private still = NaN; private soughtAt = 0; // as shown, but none from a seek until its picture is there (one from before may still be reported)
  private sought() { this.still = NaN; this.soughtAt = performance.now(); }
  private seeks = 0; // the page's
  /** To the middle of the frame wanted, by the file's own times: the element rounds, and the very start of a frame may show the one before. */
  async step(dir: 1 | -1) {
    const { video } = this, signal = this.abort.signal, once = (t: string) => new Promise<void>(r => { video.addEventListener(t, () => r(), { once: true, signal }); signal.addEventListener("abort", () => r()); });
    video.pause();
    const seeks = this.seeks;
    if (video.seeking) await once("seeked");
    // the picture is reported a little after "seeked"
    const picture = async (ok: () => boolean) => { for (let k = 0; k < 20 && !this.destroyed && !ok(); k++) await new Promise(r => setTimeout(r, 10)); };
    await picture(() => Number.isFinite(this.still));
    if (this.destroyed || this.error || video.readyState < 2) return;
    this.times ??= new FrameTimes(this.o.src);
    const at = Number.isFinite(this.still) ? this.still : await this.times.at(video.currentTime);
    const to = await this.times.next(at, dir), after = to === null ? null : dir < 0 ? at : await this.times.next(to, 1);
    if (to === null || this.destroyed || !video.paused || seeks !== this.seeks) return; // played or sought meanwhile
    const done = once("seeked");
    this.sought();
    video.currentTime = this.reachable(to + Math.min(0.01, ((after ?? to + 0.02) - to) / 2));
    await done;
    await picture(() => Math.abs(this.still - to) < 0.002);
    if (seeks === this.seeks && video.paused) this.still = to; // also where the report is late
  }
  async stats(log = false) {
    const q = this.video.getVideoPlaybackQuality(), v = this.video as any;
    return {
      path: "native", plan: this.plan.kind, reason: this.plan.reason, clock: this.video.currentTime, running: !this.video.paused && this.video.readyState >= 3,
      render: { shown: q.totalVideoFrames - q.droppedVideoFrames, total: q.totalVideoFrames, dropped: q.droppedVideoFrames, corrupted: q.corruptedVideoFrames, presented: this.presented, log: log ? Float64Array.from(this.log) : null },
      audio: { decodedBytes: v.webkitAudioDecodedByteCount ?? null }, feeder: this.feeder?.stats() ?? null,
    };
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abort.abort();
    this.feeder?.destroy();
    this.times?.close();
    this.video.cancelVideoFrameCallback?.(this.frameCallback); // it would hold this engine until the next native frame
    const v = this.video;
    v.pause();
    v.removeAttribute("src");
    v.load();
    v.style.visibility = "hidden";
    this.unpin();
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

// --- Media Source feeding ---
type Op = { data: ArrayBuffer; start: number; end: number; keys: number[] } | { remove: [number, number] } | { init: ArrayBuffer; mime: string }; // init: the track goes on as another type, after what is queued before it
interface Feed { track: TrackKind; sb: SourceBuffer | null; init: ArrayBuffer | null; gen: number; next: number; queue: Op[]; keys: Set<number>; runStart: number; runKeys: number[]; pulling: boolean; ended: boolean; appending: Op | null; quotaHits: number; appendedBytes: number }
// Seconds kept ahead of and behind the playback position. Chrome keeps at most 12 MiB of audio: stereo FLAC at 48 kHz
// (stored as it is, 2.3 Mbps) fills it in about 43 s, 5.1 in 14 and 7.1 in 11, less than is wanted: see pump. Audio was kept 30 s ahead and so only 10 to 13 s behind, against
// the video's 15 to 20, and seeking back 12 to 14 s restarted both feeds and read from the network (4K HDR10 film: 2
// restarts, 4-5 requests, 51-70 ms). 24 s ahead keeps 17-18 s of audio behind: the same seeks take 13-16 ms, no requests;
// no waiting at 3x over a slow link (80 ms per request, 12 MB/s) either way.
// Video and audio the same: they come from the same stretch of the file, which the remux worker's cache then holds once.
// Up to 1.5x only 16 s ahead (other AI, round 25): 11-26 MB less at 4K, the same seeks back, and at 1.5x with the server
// stalling 3 or 5 s every 10 s no waiting either way (test VM).
const AHEAD = { video: 24, audio: 24 }, AHEAD_1X = 16, BEHIND = 15;
const aheadOf = (k: TrackKind, rate: number) => rate <= 1.5 ? AHEAD_1X : AHEAD[k];

class MseFeeder {
  readonly url: string;
  private ms = new MediaSource();
  private worker: Worker;
  private feeds: Feed[] = [];
  private timer: ReturnType<typeof setInterval>;
  private abort = new AbortController();
  private fail!: (e: PlaybackError) => void;
  readonly failed: Promise<never>;
  private restarts = 0; private evictions = 0; private nudges = 0; private stuckSince = 0; private stuckAt = -1;

  constructor(private video: HTMLVideoElement, private plan: Extract<NativePlan, { kind: "mse" }>, private o: EngineOptions, onError: (e: PlaybackError) => void) {
    this.failed = new Promise((_, rej) => { this.fail = e => { rej(e); onError(e); }; });
    this.url = URL.createObjectURL(this.ms);
    this.worker = new Worker(new URL("./remux.worker.ts", import.meta.url), { type: "module" });
    this.worker.onerror = e => this.fail(new PlaybackError(2, "remux worker: " + e.message));
    this.worker.onmessage = ({ data }: MessageEvent<RemuxOut>) => this.onMessage(data);
    const { signal } = this.abort;
    this.ms.addEventListener("sourceopen", () => this.opened(), { signal, once: true });
    video.addEventListener("seeking", () => this.tick(true), { signal });
    this.timer = setInterval(() => this.tick(false), 200);
    // a hidden page's timers run once a minute when it is silent (muted picture-in-picture): the video's own events keep it fed
    for (const t of ["timeupdate", "waiting"]) video.addEventListener(t, () => { if (document.hidden) this.tick(false); }, { signal });
  }
  /** Segments come SHIFT late (remux.worker.ts). Sound that is to come later goes on later, but not past the end: the file would get longer. */
  private place(track: TrackKind, sb: SourceBuffer) {
    const d = track === "audio" ? this.o.audioDelay : 0;
    sb.timestampOffset = d - SHIFT;
    if (d > 0) sb.appendWindowEnd = this.o.info.duration; // abort() undoes it
  }
  private trace: string[] = []; // recent operations, for diagnosis
  private note(f: Feed, what: string) { this.trace.push(`${Math.round(performance.now())} ${f.track[0]}${f.gen} t${this.video.currentTime.toFixed(2)} ${what}`); if (this.trace.length > 80) this.trace.shift(); }
  private post(m: RemuxIn) { this.worker.postMessage(m); }
  private opened() {
    URL.revokeObjectURL(this.url);
    try {
      this.ms.duration = this.o.info.duration;
      const add = (track: TrackKind, mime: string) => {
        const sb = this.ms.addSourceBuffer(mime);
        this.place(track, sb);
        const f: Feed = { track, sb, init: null, gen: 0, next: -1, queue: [], keys: new Set(), runStart: 0, runKeys: [], pulling: false, ended: false, appending: null, quotaHits: 0, appendedBytes: 0 };
        sb.addEventListener("updateend", () => { f.appending = null; this.pump(f); this.request(f); this.maybeEnd(); }, { signal: this.abort.signal });
        sb.addEventListener("error", () => this.fail(new PlaybackError(3, `The browser rejected ${track} data.`)), { signal: this.abort.signal });
        this.feeds.push(f);
      };
      add("video", this.plan.videoMime);
      if (this.plan.audio) add("audio", this.plan.audioMime);
    } catch (e) { return this.fail(new PlaybackError(4, String((e as Error).message))); }
    this.post({ type: "open", src: this.o.src, duration: this.o.info.duration, video: this.plan.video, audio: this.plan.audio, audioId: this.o.audioId, transcode: this.plan.transcode, flacChannels: this.plan.transcode ? 0 : outputChannels(this.o.info.audio.find(a => a.id === this.o.audioId)) });
    for (const f of this.feeds) this.restart(f, this.o.startTime);
  }
  private onMessage(m: RemuxOut) {
    if (m.type === "error") return this.fail(new PlaybackError(2, m.message));
    const f = this.feeds.find(x => x.track === m.track);
    if (!f) return;
    if (m.type === "init") { if (m.mime) f.queue.push({ init: m.data, mime: m.mime }); else f.init = m.data; this.pump(f); return; }
    if (m.gen !== f.gen) return;
    f.pulling = false;
    const by = f.track === "audio" ? this.o.audioDelay : 0;
    if (m.type === "segment") { f.queue.push({ data: m.data, start: m.start + by, end: m.end + by, keys: m.keys }); f.next = m.end + by; this.pump(f); this.request(f); }
    else { f.ended = true; if (f.track === "video") this.videoEnd = f.next; this.maybeEnd(); }
  }
  private restart(f: Feed, time: number) {
    f.gen++;
    f.queue = f.queue.filter(q => !("data" in q)); // a change of type outlives a restart
    // Never append over part of a group of pictures: Chrome then drops the frames that depended on the overwritten ones,
    // but keeps reporting them as buffered, and the picture freezes while the sound goes on. Two rules prevent it:
    // an abandoned run is cut back to its last key frame, and nothing is kept ahead of a new run.
    if (f.track === "video") {
      if (f.runKeys.length && !f.ended && f.next < time) this.queueRemove(f, f.runKeys[f.runKeys.length - 1], f.next + 0.2);
      this.queueRemove(f, time, Infinity);
    }
    f.runKeys = [];
    this.note(f, `start ${time.toFixed(2)}`);
    f.next = time; f.runStart = time; f.pulling = false; f.ended = false;
    this.restarts++;
    // A half-parsed segment must not be continued with data from elsewhere
    if (f.sb && !f.sb.updating && this.ms.readyState === "open") try { f.sb.abort(); this.place(f.track, f.sb); } catch { /* closed */ }
    this.post({ type: "start", track: f.track, gen: f.gen, time: f.track === "audio" ? time - this.o.audioDelay : time });
    this.request(f);
  }
  private queueRemove(f: Feed, from: number, to: number) {
    if (!this.ranges(f.sb!).some(([, b]) => b > from) && !f.appending) return;
    f.queue.push({ remove: [Math.max(0, from - 0.001), to] });
    for (const k of f.keys) if (k >= from - 0.001 && k < to) f.keys.delete(k);
  }
  private ranges(sb: SourceBuffer) { try { const b = sb.buffered; return Array.from({ length: b.length }, (_, k) => [b.start(k), b.end(k)]); } catch { return []; } }
  /** End of the buffered range around t, or null. */
  private endAt(f: Feed, t: number) { 
    // Tracks may start a few frames after 0; anywhere else a position just before a range is not in it
    const r = this.ranges(f.sb!).find(([a, b]) => t >= a - (a < 0.6 ? 0.6 : 0.002) && t < b);
    return r ? r[1] : null;
  }
  /** Where playback is, or will start. Zero is a position like any other. */
  private position() { return this.video.readyState === 0 ? this.o.startTime : this.video.currentTime; }
  private request(f: Feed) {
    if (f.pulling || f.ended || f.queue.length > 2) return;
    const t = this.position(), end = this.endAt(f, t), ahead = (end ?? t) - t;
    if (ahead > aheadOf(f.track, this.video.playbackRate || 1)) return;
    f.pulling = true;
    // Short pieces first, so a seek shows something quickly
    this.post({ type: "pull", track: f.track, gen: f.gen, seconds: ahead < 0.5 ? 0.35 : ahead < 4 ? 1 : 2 });
  }
  private pump(f: Feed) {
    const sb = f.sb;
    if (!sb || sb.updating || this.ms.readyState === "closed") return;
    try {
      if (f.init) { const d = f.init; f.init = null; sb.appendBuffer(d); return; }
      const s = f.queue[0];
      if (!s) { this.evict(f, false); return; }
      if ("init" in s) { sb.changeType(s.mime); sb.appendBuffer(s.init); f.queue.shift(); return; }
      if ("remove" in s) { f.queue.shift(); this.note(f, `cut ${s.remove.map(x => x.toFixed(2))}`); sb.remove(s.remove[0], s.remove[1]); return; }
      f.appending = s;
      sb.appendBuffer(s.data);
      f.queue.shift();
      this.note(f, `append ${s.start.toFixed(2)}-${s.end.toFixed(2)} k${s.keys.map(k => k.toFixed(2))}`);
      for (const k of s.keys) { f.keys.add(k); f.runKeys.push(k); }
      f.quotaHits = 0;
      f.appendedBytes += s.data.byteLength;
    } catch (e) {
      f.appending = null;
      const err = e as DOMException;
      if (err.name === "QuotaExceededError") {
        // Full: the next tick tries again. That is a normal state, paused above all, where nothing makes room (5.1 sound was
        // an error after 40 s). It is an error only if playback lacks this very data and nothing can go for it.
        const t = this.position(), end = this.endAt(f, t);
        f.quotaHits = end !== null && end - t > 1 ? 0 : f.quotaHits + 1;
        if (!this.evict(f, true) && f.quotaHits > 200) this.fail(new PlaybackError(3, "The browser's media buffer is full."));
      } else if (this.video.error) return;
      else this.fail(new PlaybackError(3, err.message));
    }
  }
  /** Removes data far from the playback position. force: also what lies far ahead. */
  private evict(f: Feed, force: boolean): boolean {
    const sb = f.sb!, t = this.video.currentTime, behind = force ? 4 : BEHIND, ahead = force ? 12 : aheadOf(f.track, this.video.playbackRate || 1) + 20;
    // remove() also takes everything up to the next key frame. Cutting inside the group of pictures around t would leave
    // nothing to decode there and freeze the picture until the next key frame, so cut only at a key frame before t.
    const keep = f.track === "video" ? Math.max(0, ...[...f.keys].filter(k => k <= t - behind + 0.01)) : t - behind;
    for (const [a, b] of this.ranges(sb)) {
      const contains = a - 0.5 <= t && t <= b;
      let to = contains ? Math.min(b, keep) : b <= t ? b : 0;
      // The end of a track that is shorter than the file must stay, or seeks beyond it never complete
      if (f.ended && b <= t && f.next - b < 0.5) to = Math.min(to, f.track === "video" ? Math.max(0, ...f.keys) : b - 1);
      if (a < t - behind - 5 && to > a + 0.5) return this.remove(f, a, to);
      if (b > t + ahead + 10) {
        const from = f.track === "video" ? Math.min(...[...f.keys].filter(k => k >= Math.max(a, t + ahead))) : Math.max(a, t + ahead);
        if (from < b) return this.remove(f, from, b);
      }
    }
    return false;
  }
  private remove(f: Feed, a: number, b: number) {
    this.note(f, `evict ${a.toFixed(2)}-${b.toFixed(2)}`);
    f.sb!.remove(a, b);
    for (const k of f.keys) if (k >= a && k < b) f.keys.delete(k);
    this.evictions++;
    return true;
  }
  /**
   * The last position with a picture, once known. The video is drawn out to the length the file gives (remux.worker.ts), but
   * decoded sound may end some ms later still. More than half a second (video of over an hour less than sound): no limit.
   */
  get lastPicture() { const end = this.videoEnd - 0.001; return this.ms.duration - end < 0.5 ? end : Infinity; }
  private videoEnd = NaN; // once the video has been read to its end
  private maybeEnd() {
    if (this.ms.readyState !== "open" || this.feeds.some(f => !f.ended || f.queue.length || f.sb!.updating || f.init)) return;
    // Only when the current position is inside the last range, not somewhere the feeder was before a seek
    const t = this.video.currentTime;
    if (!this.feeds.every(f => { const r = this.ranges(f.sb!).at(-1); return !r || t >= r[0] - 0.25; })) return;
    try { this.ms.endOfStream(); this.trace.push("end of stream"); } catch { return; /* busy */ }
    if (this.video.seeking && t > this.lastPicture) this.video.currentTime = Math.max(0, this.lastPicture); // it would end without a picture
  }
  private tick(seeking: boolean) {
    if (!this.feeds.length || this.video.error) return;
    const t = this.position(), dur = Math.max(this.o.info.duration, this.ms.duration || 0); // appending may have made it longer than the file says
    for (const f of this.feeds) {
      const end = this.endAt(f, t), lastStart = Math.max(t, 0);
      if (end === null) {
        // Nothing here. Is the feeder already on its way to this position?
        // A track that ended before this point has nothing to offer here (sound shorter than picture)
        const nothing = f.ended && f.runStart <= t + 0.25 && f.next <= t + 0.25;
        const heading = nothing || !f.ended && f.next >= lastStart - 30 && f.next <= lastStart + 0.5 && !(seeking && f.next < lastStart - 2);
        if (!heading && !(t >= dur - 0.05)) this.restart(f, lastStart);
      } else if (!f.ended && Math.abs(f.next - end) > 1.5 && !f.queue.length && !f.appending && end < dur - 0.1) this.restart(f, end + 0.02); // past the rounding, so that the next key frame is found
      else if (f.ended && end < dur - 1 && f.next - end > 1.5) this.restart(f, end + 0.02);
      this.pump(f);
      this.request(f);
    }
    // Starts of tracks can differ by a few frames: step over a small hole instead of waiting at it forever
    if (!this.video.paused && this.video.readyState < 3 && !this.video.ended) {
      if (this.stuckAt !== t) { this.stuckAt = t; this.stuckSince = performance.now(); }
      else if (performance.now() - this.stuckSince > 700) {
        const b = this.video.buffered;
        for (let k = 0; k < b.length; k++) if (b.start(k) > t && b.start(k) - t < 0.6) { this.nudges++; this.video.currentTime = b.start(k) + 0.01; break; }
        this.stuckSince = performance.now();
      }
    } else this.stuckAt = -1;
  }
  stats() { return { restarts: this.restarts, evictions: this.evictions, nudges: this.nudges, readyState: this.ms.readyState, trace: this.trace, feeds: this.feeds.map(f => ({ track: f.track, ranges: this.ranges(f.sb!), next: f.next, ended: f.ended, pulling: f.pulling, gen: f.gen, updating: f.sb!.updating, queue: f.queue.length, mb: Math.round(f.appendedBytes / 1048576) })) }; }
  destroy() {
    this.abort.abort();
    clearInterval(this.timer);
    URL.revokeObjectURL(this.url);
    this.post({ type: "close" });
    setTimeout(() => this.worker.terminate(), FORCE_AFTER_MS);
    try { if (this.ms.readyState === "open") this.ms.endOfStream(); } catch { /* updating */ }
  }
}
