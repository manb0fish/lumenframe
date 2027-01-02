// The WebGPU paths: hardware decode (C) and software decode (A for HEVC and 10-bit H.264, B for AV1, VP9 and 8-bit H.264).
// This class runs on the main thread and only coordinates; decoding, audio and rendering live in workers.
import { FORCE_AFTER_MS } from "../core/shutdown.ts";
import { PlaybackError, type Engine, type EngineOptions, type SeekMode, type SubtitleSink } from "../core/engine.ts";
import { absNow, ClockView, createRing, F, I, MedianFilter, type RingBuffers } from "../core/shared.ts";
import type { Backend, DecodeInit, DecodeStats } from "./decode.worker.ts";
import type { IoIn, IoOut } from "./io.worker.ts";
import { shapeOf, turnOf, type View } from "../core/view.ts";
import type { RenderIn, RenderOut, RenderStats, SubsMsg } from "./render-protocol.ts";
import { type HdrOut, isScreen } from "../color/params.ts";
import workletUrl from "./audio.worklet.ts?worker&url";

/**
 * FFmpeg in WebAssembly has to decode its way from the key frame to a seek's target, up to 10 s of 4K video. seekMode "fast": where that is
 * more than so many seconds, a seek lands on the nearest key frame instead (io.worker.ts). It is over after 0.1 s in place of 0.4 to
 * 0.5 on an i5-12500, and 2 s off on average with key frames 10 s apart (tests/e2e/seekplans.mjs). "exact": always the target itself.
 */
const FAST_EXACT_S = 3;
/** A step back asks for the frame this long before the one on screen: more than Matroska's rounding of times (1 ms), less than any frame. */
const STEP_BACK_S = 0.002;
/** Loading fails when the decoder holds packets and has delivered no picture for this long, or the workers are not ready after COMPONENTS_S. */
const FIRST_PICTURE_S = 10, COMPONENTS_S = 20;
/** Packets a working decoder may take before its first picture (frame reordering, FFmpeg's frame threads), with a wide margin. */
const DECODER_DELAY_PACKETS = 32;
/** Test switch outScale: the canvas is drawn at this share of its device pixels and stretched by the page (render cost apart from page size). */
const outScale = () => (globalThis as { __lumenframeTest?: { outScale?: number } }).__lumenframeTest?.outScale ?? 1;

export class CanvasEngine implements Engine {
  readonly id: "hardware" | "software";
  error: PlaybackError | null = null;
  videoWidth = 0;
  videoHeight = 0;
  readyState = 0;
  private ring!: RingBuffers;
  private clock!: ClockView;
  private ctx!: AudioContext;
  private gain!: GainNode;
  private node!: AudioWorkletNode;
  private io!: Worker; private dec!: Worker; private ren!: Worker;
  private canvas: HTMLCanvasElement;
  private observer: ResizeObserver;
  private timers: ReturnType<typeof setInterval>[] = [];
  private zero = new MedianFilter();
  private epoch = 0; // last epoch handed out
  private vEpoch = 0; // epoch the render worker is on
  private seekState: { epoch: number; time: number; video: boolean; audio: boolean; started: boolean; shown: boolean; at: number; first: boolean } | null = null;
  private queuedSeek: number | null = null;
  private wantPlay = false;
  private buffering = false;
  private starvedVideo = false;
  private primed = false; // the render worker has enough frames to start smoothly
  private endedFlag = false;
  private destroyed = false;
  private bufferedEnd = 0;
  private bufferedStart = 0;
  private hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  private suspended = false; // video stopped while the tab is hidden
  private loaded = Promise.withResolvers<void>();
  private readyOnce = false;
  private playWaiters: { resolve(): void; reject(e: unknown): void }[] = [];
  private replies = new Map<number, (v: any) => void>();
  private decoderWaits: ((s: DecodeStats) => void)[] = [];
  private replyId = 0;
  private lateNotices = 0;
  private lastUnderruns = 0;
  private abort = new AbortController();
  private _volume: number; private _muted: boolean; private _rate: number;
  loop: boolean;

  /** lean: render-lean.worker.ts (the other AI's renderer, round 25: far less GPU memory, some more GPU time) instead of render.worker.ts. */
  readonly lean: boolean;
  /** Drawing for an HDR display (params.ts HdrScreen), with the standard renderer only. Settled here: a canvas keeps its kind of context. */
  readonly screen: boolean;
  constructor(private o: EngineOptions, private backend: Backend, lean = false) {
    this.screen = isScreen(o.hdrOutput);
    this.lean = lean && !this.screen;
    this.id = backend === "hardware" ? "hardware" : "software";
    this._volume = o.volume; this._muted = o.muted; this._rate = o.rate; this.loop = o.loop;
    this.canvas = document.createElement("canvas");
    this.canvas.part.add("canvas");
    this.canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block;visibility:hidden";
    this.observer = new ResizeObserver(e => this.resize(e[0]));
    const self = this;
    this.subtitleSink = {
      post(m, t = []) { if (self.destroyed) return; if (self.ren) self.ren.postMessage(m, t); else self.subsWaiting.push([m, t]); },
      get picSize() { const f = self.clock?.f; return f && f[F.PicW] > 0 ? [f[F.PicW], f[F.PicH]] as [number, number] : null; },
      get shownAt() { return self.clock ? self.clock.f[F.SubShown] : NaN; },
      get drawn() { return !!self.clock && Atomics.load(self.clock.i, I.SubDrawn) === 1; },
      get late() { return self.clock ? Atomics.load(self.clock.i, I.SubLate) : 0; },
    };
  }
  /** ASS pictures go to the render worker, drawn there with their frames (sub-overlay.ts); kept until it exists. */
  readonly subtitleSink: SubtitleSink;
  private subsWaiting: [SubsMsg, Transferable[]][] = [];

  // --- state ---
  get paused() { return !this.wantPlay; }
  get ended() { return this.endedFlag || (this.readyOnce && !this.seekState && this.queuedSeek === null && !this.loop && this.clock.now() >= this.duration - 1e-3); }
  get seeking() { return !!this.seekState && !this.seekState.first || this.queuedSeek !== null; }
  get duration() { return this.o.info.duration; }
  get buffered(): [number, number][] {
    const end = Math.max(this.bufferedEnd, this.currentTime);
    return this.readyState ? [[Math.min(this.bufferedStart, this.currentTime), Math.min(end, this.duration)]] : [];
  }
  get currentTime(): number {
    if (this.queuedSeek !== null) return this.queuedSeek;
    if (!this.ring) return this.o.startTime;
    return Math.min(Math.max(this.clock.now(), 0), this.duration);
  }
  set currentTime(t: number) { this.seek(t); }
  seekExact(t: number) { this.seek(t, true); }
  get frameTime() { return this.clock ? this.clock.f[F.Shown] : NaN; }
  get volume() { return this._volume; }
  set volume(v: number) { this._volume = v; this.applyGain(); this.o.emit("volumechange"); }
  get muted() { return this._muted; }
  set muted(m: boolean) { this._muted = m; this.applyGain(); this.o.emit("volumechange"); }
  get playbackRate() { return this._rate; }
  set playbackRate(r: number) {
    if (r === this._rate) return;
    this._rate = r;
    this.o.emit("ratechange");
    if (this.readyState) this.startSeek(this.currentTime, !this.seeking, true); // the stretched audio has to be made anew; a seek under way is still announced as done
  }
  private applyGain() { this.gain?.gain.setTargetAtTime(this._muted ? 0 : this._volume, this.ctx.currentTime, 0.01); }

  // --- setup ---
  async load() {
    const { info } = this.o;
    if (!crossOriginIsolated) throw new PlaybackError(4, "This path needs cross-origin isolation (COOP and COEP headers).");
    if (!info.video) throw new PlaybackError(4, "There is no video track.");
    const track = info.audio.find(a => a.id === this.o.audioId) ?? null, sampleRate = track ? Math.min(Math.max(track.sampleRate, 8000), 96000) : 48000;
    // The workers first: they load (and the renderer asks for its GPU adapter, 0.25 s or more) while audio is set up.
    this.io = new Worker(new URL("./io.worker.ts", import.meta.url), { type: "module" });
    this.dec = new Worker(new URL("./decode.worker.ts", import.meta.url), { type: "module" });
    this.ren = this.lean ? new Worker(new URL("./render-lean.worker.ts", import.meta.url), { type: "module" }) : new Worker(new URL("./render.worker.ts", import.meta.url), { type: "module" });
    for (const [m, t] of this.subsWaiting.splice(0)) this.ren.postMessage(m, t);
    for (const [name, w] of [["reader", this.io], ["decoder", this.dec], ["renderer", this.ren]] as const) w.onerror = e => this.fatal(3, `${name} worker: ${e.message}`);
    this.ctx = new AudioContext({ sampleRate, latencyHint: "balanced" });
    const max = this.ctx.destination.maxChannelCount, channels = track && track.channels > 2 && max >= 6 ? Math.min(track.channels, max) : 2;
    if (channels > 2) this.ctx.destination.channelCount = channels;
    this.ring = createRing(channels, Math.round(sampleRate * 2));
    this.clock = new ClockView(this.ring.ctrl);
    this.clock.f[F.Shown] = NaN;
    this.clock.f[F.SubShown] = NaN;
    this.clock.f[F.CtxZero] = absNow() - this.ctx.currentTime * 1000;
    this.parkClock(this.o.startTime);
    this.clock.f[F.Rate] = this._rate;
    Atomics.store(this.clock.i, I.Epoch, 0);
    Atomics.store(this.clock.i, I.Ack, -1);
    const failed = new Promise<never>((_, rej) => this.failLoad = rej); // from here on: a worker's script may fail to load at any time
    failed.catch(() => {});
    if (this.error) throw this.error;
    await Promise.race([this.ctx.audioWorklet.addModule(workletUrl).catch(e => { throw new PlaybackError(2, `The audio worklet did not load: ${(e as Error).message}`); }), failed]);
    if (this.destroyed) return;
    this.node = new AudioWorkletNode(this.ctx, "ring-player", { numberOfInputs: 0, outputChannelCount: [channels], processorOptions: this.ring });
    this.gain = new GainNode(this.ctx, { gain: this._muted ? 0 : this._volume });
    this.node.connect(this.gain).connect(this.ctx.destination);
    this.ctx.onstatechange = () => this.contextChanged();
    this.timers.push(setInterval(() => this.syncClock(), 100));
    void this.ctx.resume();

    this.o.host.append(this.canvas);
    const rect = this.canvas.getBoundingClientRect(), dpr = devicePixelRatio * outScale();
    const size = { width: Math.max(1, Math.round(rect.width * dpr)), height: Math.max(1, Math.round(rect.height * dpr)) };
    const packets = new MessageChannel(), frames = new MessageChannel();
    const ioReady = Promise.withResolvers<void>(), decReady = Promise.withResolvers<void>(), renReady = Promise.withResolvers<void>();
    this.io.onmessage = ({ data }: MessageEvent<IoOut>) => data.type === "opened" ? ioReady.resolve() : this.onIo(data);
    this.dec.onmessage = ({ data }) => data.type === "ready" ? decReady.resolve() : this.onDecoder(data);
    this.ren.onmessage = ({ data }: MessageEvent<RenderOut>) => data.type === "ready" ? renReady.resolve() : this.onRender(data);
    const test = (globalThis as { __lumenframeTest?: { stallDecoder?: boolean; noYcgco?: boolean; recovery?: number; hwPlanes?: 0 | 1 | 2; dv8?: number; audioAtKey?: boolean; profile?: boolean; threads?: number; slots?: number; lowThreads?: number; pqWebgl?: boolean; compact?: boolean; directExt?: boolean; debandSeed?: number; emulate?: boolean; pacing?: NonNullable<Extract<RenderIn, { type: "init" }>["testPacing"]> } }).__lumenframeTest; // tests only
    const off = this.canvas.transferControlToOffscreen(), turn = turnOf(Math.round(info.video.rotation / 90)), turned = shapeOf(info.video.displayWidth, info.video.displayHeight, turn);
    this.ren.postMessage({ type: "init", output: this.backend === "hardware" ? "texture" : "bitmap", canvas: off, ctrl: this.ring.ctrl, frames: frames.port2, pixelAspect: turned[0] / turned[1] / (info.video.width / info.video.height), turn, ...size, testProfile: !!test?.profile, testPacing: test?.pacing, testCompact: test?.compact, testDirectExt: test?.directExt, testDebandSeed: test?.debandSeed, emulate: test?.emulate, hint: { hdr: info.video.hdr, primaries: info.video.colorSpace.primaries, transfer: info.video.colorSpace.transfer, mastering: info.video.side.mastering?.prim }, hdrOutput: this.o.hdrOutput, deband: this.o.deband, view: this.o.view } satisfies RenderIn, [off, frames.port2]);
    // FFmpeg frame threads. 12 on a 12-thread i5-12500 against 8, at the decode limit (round 20): 4K 50 fps at 2x 100 fps
    // with 1-3 drops instead of 200, 4K DV5 and HDR10 at 3x 13-17% more frames; about 110-220 MB more memory at 4K
    const threads = test?.threads ?? Math.min(12, Math.max(2, navigator.hardwareConcurrency + 2));
    this.dec.postMessage({ type: "init", backend: this.backend, info: info.video, threads, ctrl: this.ring.ctrl, packets: packets.port2, frames: frames.port1, testStall: !!test?.stallDecoder, testNoYcgco: !!test?.noYcgco, testRecovery: test?.recovery, testHwPlanes: test?.hwPlanes, testDv8: test?.dv8, testHold: test?.pacing?.holdMax, testSlots: test?.slots, testLowThreads: test?.lowThreads, testPqWebgl: test?.pqWebgl } satisfies DecodeInit, [packets.port2, frames.port1]);
    this.ioPost({ type: "open", src: this.o.src, audioId: this.o.audioId, ring: this.ring, sampleRate, duration: info.duration, delay: this.o.audioDelay, port: packets.port1, testAudioAtKey: test?.audioAtKey }, [packets.port1]);
    try { this.observer.observe(this.canvas, { box: "device-pixel-content-box" }); } catch { this.observer.observe(this.canvas); }
    document.addEventListener("visibilitychange", () => this.visibility(), { signal: this.abort.signal });
    const slow = setTimeout(() => this.fatal(3, `The ${this.id} path did not start within ${COMPONENTS_S} s.`), COMPONENTS_S * 1000);
    try { await Promise.race([Promise.all([ioReady.promise, decReady.promise, renReady.promise]), failed]); } finally { clearTimeout(slow); }
    if (this.destroyed) return;
    this.videoWidth = info.video.displayWidth;
    this.videoHeight = info.video.displayHeight;
    await Promise.all([this.alignClock(this.ren), this.alignClock(this.dec)]);
    if (this.destroyed) return;
    this.readyState = 1;
    for (const e of ["durationchange", "loadedmetadata", "resize"] as const) { this.o.emit(e); if (this.destroyed) return; }
    if (!this.seekState) this.startSeek(this.o.startTime, true); // else the page sought in one of these events: that is the start
    this.timers.push(setInterval(() => this.housekeeping(), 250));
    this.watchFirstPicture();
    await Promise.race([this.loaded.promise, failed]);
  }
  private failLoad: (e: unknown) => void = () => {};
  /** What the clock reads until the first seek has started. It read 0 then: a second switch of path in that tenth of a second went on from 0. */
  private parkClock(t: number) { for (const k of [F.Hold, F.Start, F.AnchorMedia, F.RunStart]) this.clock.f[k] = t; }
  /**
   * A decoder that never delivers a picture would leave the player loading for ever. It is stuck when it has had packets
   * without a picture for FIRST_PICTURE_S and either more packets are waiting for it or it took far more than any decoder needs.
   * A slow network leaves the decoder without waiting packets, so it only delays.
   */
  private watchFirstPicture() {
    let silentSince = performance.now();
    const t = setInterval(async () => {
      if (this.destroyed || this.error || this.readyOnce) return clearInterval(t);
      const d = await Promise.race([this.decoderStats(), new Promise<"none">(r => setTimeout(() => r("none"), 900))]);
      if (this.destroyed || this.error || this.readyOnce) return clearInterval(t);
      const stuck = d === "none" ? performance.now() - silentSince > FIRST_PICTURE_S * 1000 : !!d && d.waitingMs > FIRST_PICTURE_S * 1000 && (d.input > 0 || d.fed >= DECODER_DELAY_PACKETS);
      if (d !== "none") silentSince = performance.now();
      if (!stuck) return;
      clearInterval(t);
      this.fatal(3, d === "none" ? `The ${this.id} decoder stopped answering before the first picture.` : `The ${this.id} decoder delivered no picture within ${FIRST_PICTURE_S} s.`);
    }, 1000);
    this.timers.push(t);
  }
  private ioPost(m: IoIn, t: Transferable[] = []) { this.io.postMessage(m, t); }

  private fatal(code: number, message: string, recoverable = false) {
    if (this.destroyed || this.error) return;
    this.error = new PlaybackError(code, message, recoverable);
    this.wantPlay = false;
    if (this.ring) Atomics.store(this.clock.i, I.State, 0);
    this.failLoad(this.error);
    this.dropStep();
    for (const r of this.idleWaiters.splice(0)) r();
    for (const w of this.playWaiters.splice(0)) w.reject(this.error);
    this.o.emit("error");
  }

  // --- clock ---
  /** Tells a worker how its performance.now() relates to ours: the sample with the shortest round trip of several. */
  private async alignClock(w: Worker) {
    let best = Infinity, ms = 0;
    for (let k = 0; k < 8 && !this.destroyed; k++) {
      const a = new Promise<{ sent: number; worker: number }>(r => this.clockReplies.set(w, r));
      w.postMessage({ type: "clock", sent: performance.now() });
      const m = await Promise.race([a, new Promise<null>(r => setTimeout(() => r(null), 1000))]);
      if (!m) continue;
      const now = performance.now();
      if (now - m.sent < best) { best = now - m.sent; ms = (m.sent + now) / 2 - m.worker; }
    }
    this.clockSkew = Math.max(this.clockSkew, best === Infinity ? Infinity : best / 2);
    if (best < Infinity) w.postMessage({ type: "clock-offset", ms });
  }
  private clockReplies = new Map<Worker, (m: { sent: number; worker: number }) => void>();
  private clockSkew = 0; // how far the threads may disagree at most, ms
  private syncClock() {
    const t = this.ctx.getOutputTimestamp();
    if (this.ctx.state !== "running" || !t.contextTime || !t.performanceTime) return;
    this.clock.f[F.CtxZero] = this.zero.push(t.performanceTime - t.contextTime * 1000);
  }
  private contextChanged() {
    if (this.destroyed) return;
    // The system took the audio device away (another app, a call): pause instead of running without sound.
    if (this.ctx.state !== "running" && this.ctx.state !== "closed" && this.wantPlay && this.readyOnce) { this.zero.reset(); this.pause(); }
    if (this.ctx.state === "running") {
      this.zero.reset();
      this.clock.f[F.CtxZero] = absNow() - (this.ctx.currentTime - (this.ctx.outputLatency || 0)) * 1000; // context time stood still meanwhile: until the next syncClock the clock ran ahead
      this.updateRunning();
    }
  }
  /** Runs the clock exactly when everything needed is there. */
  private updateRunning() {
    if (!this.ring) return;
    const run = this.wantPlay && !this.seekState && this.primed && !this.buffering && !this.endedFlag && this.ctx.state === "running";
    Atomics.store(this.clock.i, I.State, run ? 1 : 0);
    if (run) {
      for (const w of this.playWaiters.splice(0)) w.resolve();
    }
  }

  // --- playback ---
  play(): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    if (this.ended) { this.endedFlag = false; this.startSeek(0, true); } else if (this.stepped) this.refillSound();
    const was = this.wantPlay;
    this.wantPlay = true;
    const p = new Promise<void>((resolve, reject) => this.playWaiters.push({ resolve, reject })); // before the event: a pause() in it must find it
    if (!was) this.o.emit("play");
    if (!this.wantPlay || this.destroyed) return p;
    void (async () => {
      if (this.ctx.state !== "running") {
        await Promise.race([this.ctx.resume(), new Promise(r => setTimeout(r, 400))]).catch(() => {});
        if ((this.ctx.state as string) !== "running" && !navigator.userActivation?.hasBeenActive) {
          this.wantPlay = false;
          for (const w of this.playWaiters.splice(0)) w.reject(new DOMException("Playback needs a user gesture first.", "NotAllowedError"));
          this.o.emit("pause");
          return;
        }
      }
      if (document.hidden) this.armHidden();
      if ((this.ctx.state as string) !== "running") setTimeout(() => { // the output is taken or broken: nothing would ever move, with the button showing pause
        if (this.destroyed || !this.wantPlay || this.ctx.state === "running") return;
        this.o.emit("notice", { level: "warning", message: "The sound output does not start, and the picture follows the sound. Check the audio device, then press play again." });
        this.pause();
      }, 4000);
      this.updateRunning();
      if (this.wantPlay && !this.primed && !this.seekState) this.o.emit("waiting"); // low GPU memory: the paused frame is being decoded again; "playing" follows with video-ready
      if (Atomics.load(this.clock.i, I.State) && !was) this.o.emit("playing");
    })();
    return p;
  }
  pause() {
    if (!this.wantPlay) return;
    this.wantPlay = false;
    this.updateRunning();
    for (const w of this.playWaiters.splice(0)) w.reject(new DOMException("Interrupted by pause().", "AbortError"));
    this.o.emit("timeupdate");
    this.o.emit("pause");
  }

  // --- frame by frame ---
  /** Frames were stepped: the picture is where the clock's hold value says, and the sound made for before is void until play() (refillSound). */
  private stepped = false;
  private stepWait: { epoch: number; by: string[]; done(pts: number): void } | null = null;
  private idleWaiters: (() => void)[] = [];
  /**
   * Forward, the next frame is decoded already or about to be. Back, the renderer has the last few; before those, video is read again
   * from the key frame, always to the exact frame, without pictures from the way there. The sound is left alone meanwhile.
   */
  async step(dir: 1 | -1) {
    this.pause();
    if (this.seekState) await new Promise<void>(r => this.idleWaiters.push(r));
    const f = this.clock?.f, shown = f?.[F.Shown];
    if (this.destroyed || this.error || !this.readyOnce || this.wantPlay || !Number.isFinite(shown) || dir > 0 && this.endedFlag) return;
    if (!this.stepped) {
      this.stepped = true;
      f[F.Hold] = shown;
      this.newSoundEpoch();
      this.ioPost({ type: "hold", epoch: this.epoch });
    }
    const next = (by: string[]) => new Promise<number>(done => this.stepWait = { epoch: this.vEpoch, by, done });
    if (dir < 0) this.endedFlag = false;
    const got = next(["stepped"]);
    this.ren.postMessage({ type: "step", dir } satisfies RenderIn);
    if (Number.isNaN(await got) && dir < 0 && this.stepped && !this.destroyed) {
      this.vEpoch = ++this.epoch;
      this.newReader();
      this.primed = false;
      f[F.Hold] = Math.max(0, shown - STEP_BACK_S); // covered by the frame before
      const there = next(["first", "video-ready" /* nothing to show there */]);
      this.ioPost({ type: "resync", vEpoch: this.vEpoch, time: f[F.Hold], lead: (this.id === "software" ? 7 : 3) / (this.o.info.video?.fps || 24) });
      await there;
    }
    if (!this.destroyed && this.stepped) this.o.emit("timeupdate");
  }
  private stepDone(by: string, epoch: number, pts: number) {
    const w = this.stepWait;
    if (!w || w.epoch !== epoch || !w.by.includes(by)) return;
    if (Number.isFinite(pts)) this.clock.f[F.Hold] = pts;
    this.stepWait = null;
    w.done(pts);
  }
  /** The sound later or earlier from here on: made anew from where the clock is, the video left as it is. While paused, once play() asks for it. */
  setAudioDelay(s: number) {
    if (s === this.o.audioDelay) return;
    this.o.audioDelay = s;
    if (!this.io || this.error) return;
    this.ioPost({ type: "delay", seconds: s });
    if (!this.o.info.audio.some(a => a.id === this.o.audioId)) return;
    const anew = () => {
      if (this.destroyed || this.error || this.stepped || this.endedFlag || this.o.audioDelay !== s) return;
      const t = this.clock.now();
      this.stepped = true;
      this.clock.f[F.Hold] = t;
      if (this.wantPlay) { this.refillSound(); return; }
      this.newSoundEpoch();
      this.ioPost({ type: "hold", epoch: this.epoch });
    };
    if (this.seekState) this.idleWaiters.push(anew); else if (this.readyOnce) anew(); // sound asked for before this has the old one
  }
  private dropStep() { this.stepped = false; const w = this.stepWait; this.stepWait = null; w?.done(NaN); }
  /** The ring and what it holds are void: the clock reads its hold value from here on. Returns the new epoch. */
  private newSoundEpoch() {
    const epoch = ++this.epoch;
    Atomics.store(this.clock.i, I.State, 0);
    Atomics.store(this.clock.i, I.Epoch, epoch);
    // A context that is not running (no user gesture yet) cannot answer the reader, which would wait 30 to 120 ms for it
    // before every start; it reads nothing either, so answer for it (it leaves the old epoch itself once it runs).
    if (this.ctx.state !== "running") { Atomics.store(this.clock.i, I.Read, 0); Atomics.store(this.clock.i, I.Ack, epoch); }
    return epoch;
  }
  /** play() after stepping: sound from the frame on screen on, the video as it is. */
  private refillSound() {
    const t = this.clock.f[F.Hold];
    this.dropStep();
    this.ren.postMessage({ type: "step-end" } satisfies RenderIn); // the frames kept give their place to those to come
    this.buffering = false;
    const epoch = this.newSoundEpoch();
    this.seekState = { epoch, time: t, video: true, audio: false, started: false, shown: true, at: performance.now(), first: true };
    this.readyState = Math.min(this.readyState, 1);
    this.ioPost({ type: "seek", epoch, time: t, rate: this._rate, from: t, maxExact: Infinity, soundOnly: true });
  }

  private queuedExact = false;
  private seek(t: number, exact = false) {
    if (!Number.isFinite(t)) return;
    t = Math.min(Math.max(t, 0), this.duration);
    if (!this.readyState) { this.o.startTime = t; if (this.ring) this.parkClock(t); return; }
    const s = this.seekState;
    const announced = this.seeking;
    // While scrubbing, let a running seek show something before replacing it: the picture keeps following the pointer.
    if (s && !s.shown && performance.now() - s.at < 600) { this.queuedSeek = t; this.queuedExact = exact; }
    else this.startSeek(t, false, exact || !s && !this.readyOnce); // the first one, in an event of the opening, is exact as any start
    this.endedFlag = false;
    if (!announced) this.o.emit("seeking");
  }
  private startSeek(t: number, internal: boolean, exact = internal) {
    const from = this.ring ? this.clock.now() : 0;
    this.queuedSeek = null;
    this.endedFlag = false;
    this.dropStep();
    this.clock.f[F.Hold] = t;
    const epoch = this.newSoundEpoch();
    this.vEpoch = epoch;
    this.seekState = { epoch, time: t, video: false, audio: false, started: false, shown: false, at: performance.now(), first: internal };
    this.buffering = false;
    this.newReader();
    this.suspended = false;
    this.primed = false;
    this.readyState = Math.min(this.readyState, 1);
    this.bufferedStart = t; this.bufferedEnd = t;
    this.ioPost({ type: "seek", epoch, time: t, rate: this._rate, from, maxExact: exact || this.backend !== "wasm" || this.o.seekMode === "exact" ? Infinity : FAST_EXACT_S });
    if (this.wantPlay && !internal) this.o.emit("waiting");
  }
  private seekProgress() {
    const s = this.seekState;
    if (!s) return;
    if (s.shown && this.queuedSeek !== null) { this.startSeek(this.queuedSeek, false, this.queuedExact); return; }
    if (!s.video || !s.audio) return;
    this.seekState = null;
    if (document.hidden) this.armHidden();
    this.readyOnce = true;
    this.readyState = 4;
    this.canvas.style.visibility = "visible";
    this.lastUnderruns = Atomics.load(this.clock.i, I.Underruns);
    if (!s.first) this.o.emit("seeked");
    this.o.emit("timeupdate");
    this.loaded.resolve();
    this.o.emit("loadeddata");
    this.o.emit("canplay");
    this.o.emit("canplaythrough");
    this.updateRunning();
    if (Atomics.load(this.clock.i, I.State)) this.o.emit("playing");
    for (const r of this.idleWaiters.splice(0)) r();
  }

  // --- worker messages ---
  private onIo(m: IoOut) {
    if (this.destroyed) return;
    if (m.type === "error") return this.fatal(2, "Reading failed: " + m.message);
    if (m.type === "opened") return;
    if (m.type === "buffered") {
      if (m.epoch === this.vEpoch) { this.readEnd = m.full ? Infinity : m.end; this.bufferedEnd = Math.max(this.bufferedEnd, m.end); this.o.emit("progress"); }
      return;
    }
    const s = this.seekState;
    if (!s || m.epoch !== s.epoch) return;
    if (m.type === "seek-start") { s.started = true; s.time = m.time; this.clock.f[F.Hold] = m.time; this.bufferedStart = m.time; }
    else if (m.type === "audio-ready") { s.audio = true; this.seekProgress(); }
  }
  private onDecoder(m: any) {
    if (m.type === "clock") this.clockReplies.get(this.dec)?.(m);
    else if (m.type === "error") this.fatal(3, "Decoding failed: " + m.message, this.backend !== "wasm"); // Chrome's decoders fail when its GPU process restarts
    else if (m.type === "stats") for (const r of this.decoderWaits.splice(0)) r(m);
  }
  private onRender(m: RenderOut) {
    if (this.destroyed) return;
    if (m.type === "clock") { this.clockReplies.get(this.ren)?.(m); return; }
    if (m.type === "error") return this.fatal(3, "Rendering failed: " + m.message, true);
    if (m.type === "lost") return this.fatal(3, "The graphics device was lost: " + m.message, true);
    if (m.type === "stats") { this.replies.get(m.id)?.(m.stats); this.replies.delete(m.id); return; }
    if (m.type === "capture") { this.replies.get(m.id)?.(m); this.replies.delete(m.id); return; }
    if (m.type === "need-native") { if (m.epoch === this.vEpoch) this.refetchNative(m.pts); return; }
    if (m.type === "stepped" || m.type === "first" || m.type === "video-ready") this.stepDone(m.type, m.epoch, m.pts);
    const s = this.seekState;
    if (m.type === "preview" && s && m.epoch === s.epoch) { s.shown = true; this.canvas.style.visibility = "visible"; this.seekProgress(); }
    else if (m.type === "first") {
      // While paused the picture is all that matters; the queue may fill up later
      if (s && m.epoch === s.epoch) { s.shown = true; if (!this.wantPlay && this.readyOnce) s.video = true; this.seekProgress(); }
    } else if (m.type === "video-ready") {
      if (m.epoch === this.vEpoch) this.primed = true;
      if (s && m.epoch === s.epoch) { s.shown = true; s.video = true; this.seekProgress(); }
      else if (m.epoch === this.vEpoch && !this.starvedVideo) { const was = Atomics.load(this.clock.i, I.State); this.updateRunning(); if (!was && Atomics.load(this.clock.i, I.State)) this.o.emit("playing"); }
      else if (m.epoch === this.vEpoch && this.starvedVideo) { this.starvedVideo = false; this.checkBuffering(); }
    } else if (m.type === "starving" && m.epoch === this.vEpoch) void this.onStarving(m.value);
    else if (m.type === "behind") { if (this.lateNotices < 3) { this.lateNotices = 3; this.tellLate(); } }
    else if (m.type === "ended" && m.epoch === this.vEpoch) this.finish();
  }
  private finish() {
    if (this.endedFlag || this.seekState) return;
    if (this.loop) { this.startSeek(0, true); return; }
    this.endedFlag = true;
    this.wantPlay = false;
    this.updateRunning();
    this.o.emit("timeupdate");
    this.o.emit("pause");
    this.o.emit("ended");
  }

  // --- buffering ---
  private starving = false;
  private async onStarving(value: boolean) {
    this.starving = value;
    if (!value) { if (this.starvedVideo) { this.starvedVideo = false; this.checkBuffering(); } return; }
    const ep = this.vEpoch, d = await this.decoderStats();
    if (this.destroyed || this.seekState || !this.starving || ep !== this.vEpoch) return; // over before the answer came: nothing would end the wait
    // No input: the source is slow, so wait for it. Input available: the decoder is too slow, so keep the sound and drop frames.
    if (d && d.input === 0) { this.starvedVideo = true; this.checkBuffering(); }
    else if (++this.lateNotices === 3) this.tellLate();
  }
  private tellLate() {
    this.o.emit("notice", { level: "warning", message: "Decoding cannot keep up on this device.", suggest: this.id === "software" ? "hardware" : "native" });
  }
  /**
   * The source is slower than the video: the clock has passed the last video read. Frames that trickle in late keep the
   * render worker from calling that starving, and without sound to run dry the clock went on, 4 s ahead of the picture.
   * Goes on with 0.8 s read. The reader reports 5 times a second. A slow decoder is none of this: reading
   * is ahead of it then, and says so where it stops for it.
   * Only once reading has been ahead since it last started: back from a hidden tab it catches up from a key frame, under
   * sound that goes on.
   */
  private slowSource = false;
  private readEnd = NaN; private readAhead = false;
  private checkSource() {
    const lead = (this.readEnd - this.clock.now()) / this._rate;
    if (lead > 0) this.readAhead = true;
    this.slowSource = this.readAhead && this.readEnd < this.duration - 0.05 && (this.slowSource ? lead < 0.8 : lead < -0.35);
  }
  /** Video is read anew, or not at all (hidden): what was known of the old reader and its frames is void. */
  private newReader() { this.slowSource = this.readAhead = this.starvedVideo = this.starving = false; this.readEnd = NaN; }
  private checkBuffering() {
    const i = this.clock.i, avail = Atomics.load(i, I.Write) - Atomics.load(i, I.Read), eos = Atomics.load(i, I.Eos) === 1;
    const lowAudio = !eos && avail < this.ctx.sampleRate * (this.buffering ? 0.4 : 0.003);
    const want = !document.hidden && (this.starvedVideo || this.slowSource) /* nobody sees it wait: the sound goes on */ || (lowAudio && !this.seekState);
    if (want === this.buffering) return;
    this.buffering = want;
    this.updateRunning();
    if (want) { this.readyState = 2; if (this.wantPlay) this.o.emit("waiting"); } else { this.readyState = 4; if (this.wantPlay) this.o.emit("playing"); this.o.emit("canplay"); }
  }
  private housekeeping() {
    if (this.destroyed || this.error) return;
    if (!this.seekState) {
      const u = Atomics.load(this.clock.i, I.Underruns);
      this.checkSource();
      if (u !== this.lastUnderruns || this.buffering || this.slowSource) { this.lastUnderruns = u; this.checkBuffering(); }
      if (this.wantPlay) this.o.emit("timeupdate");
      // Audio ended and the last video frame is out; also covers a hidden tab, where nothing is presented.
      if (this.wantPlay && Atomics.load(this.clock.i, I.Ended) === 1 && this.clock.now() >= this.duration - 0.05 && document.hidden) this.finish();
    } else if (performance.now() - this.seekState.at > 600) this.seekState.shown ||= this.queuedSeek !== null, this.seekProgress();
  }
  /** Playing video nobody sees wastes power. Kept going for a while, so a quick look elsewhere costs nothing on return; after a seek, a loop or play() in the hidden tab again. */
  private armHidden() {
    clearTimeout(this.hiddenTimer);
    this.hiddenTimer = setTimeout(() => {
      if (!document.hidden || this.suspended || this.seekState || !this.wantPlay || this.destroyed) return;
      this.suspended = true;
      this.newReader();
      this.checkBuffering();
      this.vEpoch = ++this.epoch;
      this.ioPost({ type: "resync", vEpoch: this.vEpoch, time: NaN });
    }, 20_000);
  }
  private visibility() {
    clearTimeout(this.hiddenTimer);
    this.ren.postMessage({ type: "visible", value: !document.hidden } satisfies RenderIn);
    if (document.hidden) this.armHidden();
    else if (this.readyState && !this.seekState) {
      if (this.suspended) this.resyncVideo();
      else void this.request<RenderStats>(id => ({ type: "stats", id, log: false })).then(r => {
        // Normally the picture kept up; if the browser stopped it, restart video at the clock. Sound plays on either way.
        if (r && !document.hidden && !this.seekState && this.wantPlay && Math.abs(this.clock.now() - r.lastPts) > 0.7) this.resyncVideo();
      });
    }
  }
  private resyncVideo() {
    this.suspended = false;
    this.newReader();
    this.vEpoch = ++this.epoch;
    this.ioPost({ type: "resync", vEpoch: this.vEpoch, time: this.clock.now() + 0.1 });
  }
  /** render-lean keeps a staged picture only at the size it is drawn: paused and made larger, the frame is decoded again from
   * the read cache (no seek events, the sound is not touched). */
  private refetchNative(pts: number) {
    if (this.destroyed || this.wantPlay || this.seekState || this.stepWait || !this.readyState || !Number.isFinite(pts)) return;
    this.vEpoch = ++this.epoch;
    this.newReader();
    this.primed = false; // the frames after it are read anew as well: play() waits for video-ready, or the sound ran on over a still
    this.ioPost({ type: "resync", vEpoch: this.vEpoch, time: pts, refetch: true });
  }

  // --- misc ---
  private resize(e: ResizeObserverEntry) {
    const b = e.devicePixelContentBoxSize?.[0] ?? { inlineSize: e.contentRect.width * devicePixelRatio, blockSize: e.contentRect.height * devicePixelRatio };
    if (b.inlineSize && b.blockSize) this.ren?.postMessage({ type: "resize", width: Math.round(b.inlineSize * outScale()), height: Math.round(b.blockSize * outScale()) } satisfies RenderIn);
  }
  private request<T>(m: (id: number) => RenderIn): Promise<T | null> {
    const id = ++this.replyId;
    return new Promise(r => {
      this.replies.set(id, r);
      this.ren.postMessage(m(id));
      setTimeout(() => { if (this.replies.delete(id)) r(null); }, 5000);
    });
  }
  private decoderStats(): Promise<DecodeStats | null> {
    return new Promise(r => {
      this.decoderWaits.push(r);
      this.dec.postMessage({ type: "stats" });
      setTimeout(() => r(null), 1500);
    });
  }
  /** Reads back the displayed frame (0 = native size). */
  setHdrOutput(v: HdrOut) { this.o.hdrOutput = v; this.ren?.postMessage({ type: "hdr-output", value: v } satisfies RenderIn); }
  setView(v: View) { this.o.view = v; this.ren?.postMessage({ type: "view", value: v } satisfies RenderIn); }
  setSeekMode(v: SeekMode) { this.o.seekMode = v; }
  setDeband(v: boolean) { this.o.deband = v; this.ren?.postMessage({ type: "deband", value: v } satisfies RenderIn); }
  capture(width = 0, height = 0, float = false, hdr = false) {
    return this.request<{ width: number; height: number; pts: number; data: ArrayBuffer }>(id => ({ type: "capture", id, width, height, float, hdr }));
  }
  async stats(log = false) {
    if (!this.readyState) return { path: this.id, backend: this.backend };
    const [render, decode] = await Promise.all([this.request<RenderStats>(id => ({ type: "stats", id, log })), this.decoderStats()]);
    const i = this.clock.i, ps = (this.ctx as any).playbackStats;
    return {
      path: this.id, backend: this.backend, render, decode,
      audio: {
        underruns: Atomics.load(i, I.Underruns), underrunFrames: Atomics.load(i, I.UnderrunFrames), quanta: Atomics.load(i, I.Quanta), queued: (Atomics.load(i, I.Write) - Atomics.load(i, I.Read)) / this.ctx.sampleRate,
        latency: this.ctx.outputLatency, base: this.ctx.baseLatency, sampleRate: this.ctx.sampleRate, channels: this.ring.channels, state: this.ctx.state,
        device: ps ? { underrunEvents: ps.underrunEvents, underrunDuration: ps.underrunDuration, totalDuration: ps.totalDuration } : null,
      },
      clockSkew: this.clockSkew, clock: this.clock.now(), running: Atomics.load(i, I.Running) === 1,
    };
  }
  /** Audio graph access for the tests (tapping what is really played). */
  get audioNodes() { return { context: this.ctx, output: this.gain, source: this.node }; }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.wantPlay = false;
    this.abort.abort();
    clearTimeout(this.hiddenTimer);
    this.observer.disconnect();
    for (const t of this.timers) clearInterval(t);
    for (const w of this.playWaiters.splice(0)) w.reject(new DOMException("The source changed.", "AbortError"));
    this.failLoad(new DOMException("The source changed.", "AbortError"));
    this.loaded.resolve();
    this.dropStep();
    for (const r of this.idleWaiters.splice(0)) r();
    if (this.ring) Atomics.store(this.clock.i, I.State, 0);
    const workers = [this.io, this.dec, this.ren];
    for (const w of workers) w?.postMessage({ type: "close" });
    setTimeout(() => { for (const w of workers) w?.terminate(); }, FORCE_AFTER_MS); // they close themselves, this covers one that hangs
    // Chrome keeps a worklet node (and all it refers to) forever if its context closes before the processor has ended.
    const { ctx, node } = this;
    if (ctx) {
      ctx.onstatechange = null;
      const closeContext = () => { clearTimeout(limit); node?.disconnect(); void ctx.close().catch(() => {}); };
      const limit = setTimeout(closeContext, 500); // a suspended context never answers
      if (node) { node.port.onmessage = closeContext; node.port.postMessage("stop"); } else closeContext();
    }
    this.canvas.remove();
  }
}
