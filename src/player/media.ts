// <precision-video>: a media element for Video.js v10 with three interchangeable playback paths.
//   native    the browser's <video> (default)
//   hardware  WebCodecs hardware decoding, mpv's color pipeline in WebGPU
//   software  exact planes (FFmpeg in WebAssembly or WebCodecs software), mpv's color pipeline in WebGPU
// It exposes the HTMLMediaElement members the player's features look for. Paths can be switched while playing.
import { MediaAttachMixin } from "@videojs/html";
import { CanvasEngine } from "../canvas/canvas-engine.ts";
import { SNAP_WHITE } from "../canvas/render-protocol.ts";
import { HDR_OUTPUTS, type HdrOut, type HdrOutput, type HdrScreen, type HdrSpec, isHdrOutput, isHdrScreen, isHdrSpec, isScreen } from "../color/params.ts";
import { PlaybackError, type Engine, type EngineEvent, type Notice, type PathId, type SeekMode } from "../core/engine.ts";
import { fillZoom, isView, panBy, settle, shapeOf, shift, type Turn, turnOf, turnTo, type View, WHOLE, zoomOf, zoomTo } from "../core/view.ts";
import { paintTurned, picture, turnPixels } from "./turned.ts";
import { probe, type MediaInfo, type MediaSrc } from "../io/probe.ts";
import { NativeEngine, planNative, type NativePlan } from "../native/native-engine.ts";
import { Subtitles, type SubtitleTrack } from "../subs/controller.ts";
import type { Chapter } from "../subs/containers.ts";

const HDR_OUTPUT_KEY = "lumenframe.hdrOutput", HDR_CUSTOM_KEY = "lumenframe.hdrCustom", HDR_SCREEN_KEY = "lumenframe.hdrScreen", DEBAND_KEY = "lumenframe.deband", SEEK_KEY = "lumenframe.seekMode", ALONG_KEY = "lumenframe.subtitlesTurn";
/** The browser has canvases in linear light (an HDR display's, render.worker.ts): older ones do not know the color space. */
const linearCanvas = (() => { try { return !!new ImageData(1, 1, { colorSpace: "display-p3-linear" as PredefinedColorSpace }); } catch { return false; } })();
const screenOf = (v: HdrScreen): HdrScreen => ({ white: v.white, peak: v.peak, black: v.black ?? 0, gamut: v.gamut ?? "p3" });
export type PathSupport = Record<PathId, { ok: boolean; reason: string }>;

/** A recoverable engine failure (a GPU process restart) is rebuilt at most once in this many ms; a second one shows the error. */
const RECOVER_GAP_MS = 60_000;
/** The sound can be moved by so many seconds, either way. */
export const AUDIO_DELAY_MAX = 5;
/** The shortest part that can be repeated, in seconds. */
export const LOOP_MIN = 0.2;
/** A frame step on the native path longer than this is explained, once a file. */
const SLOW_STEP_MS = 300;
const ranges = (r: [number, number][]): TimeRanges => ({ length: r.length, start: (k: number) => r[k][0], end: (k: number) => r[k][1] });
const STYLE = `:host{display:block;position:relative;width:100%;height:100%;background:#000;overflow:hidden}
video{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:var(--media-object-fit,contain);visibility:hidden}
.stage{position:absolute;inset:0}`;

/**
 * Which kinds of the browser's decoders say no to the file: 10-bit H.264 has none in hardware, and the hardware path failed on it
 * only once it had started. Asked as decode.worker.ts configures them, about 1 ms; the answer fitted what then played for
 * all 42 test files. The software path decodes HEVC and 10-bit H.264 itself.
 */
async function missingDecoders(info: MediaInfo) {
  const v = info.video, no = async (hardwareAcceleration: HardwareAcceleration) =>
    !!v && "VideoDecoder" in globalThis && (await VideoDecoder.isConfigSupported({ ...v.config, hardwareAcceleration, optimizeForLatency: false }).catch(() => null))?.supported === false;
  const [hardware, software] = await Promise.all([no("prefer-hardware"), v?.wasm ? false : no("prefer-software")]);
  return { hardware, software };
}

const isSeekMode = (v: unknown): v is SeekMode => v === "fast" || v === "exact";
function savedSeekMode(): SeekMode { try { return localStorage.getItem(SEEK_KEY) === "exact" ? "exact" : "fast"; } catch { return "fast"; } }

class PrecisionVideoBase extends HTMLElement {
  static get observedAttributes() { return ["src", "autoplay", "muted", "loop", "path", "seek-mode"]; }
  #video: HTMLVideoElement;
  #stage: HTMLDivElement;
  #engine: Engine | null = null;
  #incoming: Engine | null = null; // being loaded by a path switch
  #info: MediaInfo | null = null;
  #lacks = { hardware: false, software: false }; // the browser has no such decoder for the file
  #src: MediaSrc | null = null;
  #currentSrc = "";
  #audioId = -1;
  #path: PathId = "native";
  #lean = false;
  #hdrOutput: HdrOutput = (() => { try { const v = localStorage.getItem(HDR_OUTPUT_KEY); return isHdrOutput(v) ? v : "reference"; } catch { return "reference"; } })();
  #hdrCustom: HdrSpec = (() => { try { const v = JSON.parse(localStorage.getItem(HDR_CUSTOM_KEY) ?? "null"); return isHdrSpec(v) ? { white: v.white, transfer: v.transfer } : { ...HDR_OUTPUTS.reference }; } catch { return { ...HDR_OUTPUTS.reference }; } })();
  #hdrScreen: { on: boolean; screen: HdrScreen } = (() => {
    const none = { on: false, screen: { white: 203, peak: 1000 } };
    try { const v = JSON.parse(localStorage.getItem(HDR_SCREEN_KEY) ?? "null"); return isHdrScreen(v?.screen) ? { on: !!v.on, screen: screenOf(v.screen) } : none; } catch { return none; }
  })();
  /** The display the page is on shows HDR now (Windows' HDR switched on or off, the window moved to another display). */
  #hdrDisplay = matchMedia("(dynamic-range: high)");
  #seekMode: SeekMode = savedSeekMode();
  #deband = (() => { try { return localStorage.getItem(DEBAND_KEY) === "1"; } catch { return false; } })();
  #gen = 0;
  #error: PlaybackError | null = null;
  #volume = 1;
  #muted = false;
  #rate = 1;
  #loop = false;
  #autoplay = false;
  #wantPlay = false;
  #resumeAt = 0;
  #recoveredAt = -Infinity;
  #recoveries = 0;
  #loading = false;
  #played: [number, number][] = [];
  #pending: { resolve(): void; reject(e: unknown): void }[] = [];
  #subs: Subtitles;
  preload = "auto";
  crossOrigin: string | null = null;
  defaultMuted = false;
  defaultPlaybackRate = 1;
  disablePictureInPicture = false;
  readonly networkState = 1;

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>${STYLE}</style><video part="video" playsinline preload="auto" crossorigin="anonymous"></video><div class="stage"></div><slot></slot>`;
    this.#video = root.querySelector("video")!;
    this.#stage = root.querySelector("div")!;
    const media = this;
    this.#subs = new Subtitles(root, {
      get currentTime() { return media.currentTime; }, get frameTime() { return media.#engine && !media.#error ? media.#engine.frameTime : NaN; }, get sink() { return media.#engine && !media.#error ? media.#engine.subtitleSink : null; }, get paused() { return media.paused; }, get playbackRate() { return media.playbackRate; }, get info() { return media.#info; }, get hdrOut() { return media.#hdrOut; }, get view() { return media.#view; },
      emit: t => this.#emit(t), notice: (level, message) => this.#notice({ level, message }),
    });
    this.#video.addEventListener("enterpictureinpicture", () => this.#emit("enterpictureinpicture"));
    this.#video.addEventListener("leavepictureinpicture", () => this.#emit("leavepictureinpicture"));
  }
  attributeChangedCallback(name: string, old: string | null, value: string | null) {
    if (name === "src") { if (value !== old) this.src = value ?? ""; }
    else if (name === "autoplay") this.#autoplay = value !== null;
    else if (name === "muted") this.muted = value !== null;
    else if (name === "loop") this.loop = value !== null;
    else if (name === "seek-mode") this.#setSeekMode(isSeekMode(value) ? value : savedSeekMode());
    else if (name === "path" && value && value !== this.#path) void this.setPath(value as PathId).catch(() => {}); // the error event says it, below too
  }
  connectedCallback() { this.#sizes.observe(this); this.#hdrDisplay.addEventListener("change", this.#displayChanged); this.#applyHdr(); }
  #displayChanged = () => { this.#applyHdr(); this.#emit("pathchange", this.#path); };
  disconnectedCallback() {
    this.#hdrDisplay.removeEventListener("change", this.#displayChanged);
    this.#sizes.disconnect();
    // A move within the document disconnects and reconnects in the same task
    queueMicrotask(() => { if (!this.isConnected) this.#unload(); });
  }
  #emit(type: EngineEvent | "loadstart" | "emptied" | "pathchange" | "infochange" | "viewchange" | "subtitletrackschange" | "subtitlechange" | "chapterschange" | "loopchange" | "audiodelaychange", detail?: unknown) {
    this.dispatchEvent(detail !== undefined ? new CustomEvent(type, { detail }) : new Event(type));
  }

  // --- source ---
  get src() { return this.#currentSrc; }
  set src(v: string) {
    if (!v) { this.#unload(); return; }
    void this.open({ url: new URL(v, document.baseURI).href }).catch(() => {});
  }
  get currentSrc() { return this.#currentSrc; }
  get srcObject(): File | null { return this.#src && "file" in this.#src ? this.#src.file : null; }
  set srcObject(f: File | null) { if (f) void this.open({ file: f }).catch(() => {}); else this.#unload(); }
  load() { if (this.#src) void this.open(this.#src).catch(() => {}); }
  canPlayType(type: string): CanPlayTypeResult { return this.#video.canPlayType(type) || (/^video\/(x-)?matroska/.test(type) ? "maybe" : ""); }

  #unload() {
    this.#gen++;
    this.#incoming?.destroy();
    this.#incoming = null;
    this.#engine?.destroy();
    const had = !!this.#engine || !!this.#src;
    this.#engine = null;
    this.#src = null;
    this.#info = null;
    this.#currentSrc = "";
    this.#error = null;
    this.#wantPlay = false;
    this.#loading = false;
    for (const p of this.#pending.splice(0)) p.reject(new DOMException("The source changed.", "AbortError"));
    this.#subs.reset(null);
    if (had) this.#emit("emptied");
  }
  /** Opens a URL or File. Resolves when the first frame is shown, rejects if this path cannot play it. */
  async open(src: MediaSrc, startTime = 0): Promise<void> {
    const gen = this.#gen + 1; // the one #unload() starts
    this.#unload();
    // The page may act in any event from here on, open another file above all: the later call wins, this one ends without a word
    if (gen !== this.#gen) return;
    this.#src = src;
    this.#currentSrc = "url" in src ? src.url : `file:${src.file.name}`;
    this.#played = [];
    this.#setView(this.#along ? { ...WHOLE, along: true } : WHOLE);
    this.setLoop(null);
    this.#resumeAt = startTime;
    this.#loading = true;
    this.#wantPlay = this.#autoplay;
    this.#emit("loadstart");
    if (gen !== this.#gen) return;
    this.#subs.reset(src); // subtitle files can be added from here on (sidecars)
    try {
      const info = await probe(src);
      if (gen !== this.#gen) return;
      const lacks = await missingDecoders(info);
      if (gen !== this.#gen) return;
      this.#info = info; this.#lacks = lacks;
      this.#audioId = info.defaultAudio;
      this.#emit("infochange", info);
      if (gen !== this.#gen) return;
      const v = info.video;
      // The browser shows the planes of profile 5 as if they were YCbCr; both canvas paths apply its metadata
      if (v?.hdr === "dolby-vision-5" && this.#path === "native") {
        const s = this.support, to: PathId = s.hardware.ok ? "hardware" : "software";
        this.#notice({ level: "warning", message: "Dolby Vision profile 5: the native path cannot show its colors.", suggest: s[to].ok ? to : undefined });
      }
    } catch (e) {
      if (gen !== this.#gen) return;
      this.#loading = false;
      return this.#fail(new PlaybackError(2, `The file could not be opened: ${(e as Error).message}`));
    }
    await this.#start(gen, this.#path, this.#resumeAt); // sought while the file was read
  }
  #fail(e: PlaybackError): never {
    this.#error = e;
    this.#wantPlay = false;
    this.#loading = false;
    for (const p of this.#pending.splice(0)) p.reject(e);
    this.#emit("error");
    throw e;
  }
  #notice(n: Notice) { this.#emit("notice", n); }
  get info() { return this.#info; }

  // --- paths ---
  get path() { return this.#path; }
  /** The lean renderer on the hardware and software paths (render-lean.worker.ts): far less GPU memory. */
  get lean() { return this.#lean; }
  /** Switches the renderer at the current position, as setPath does (only the hardware and software paths have one). */
  async setLean(v: boolean): Promise<void> {
    if (v === this.#lean) return;
    this.#lean = v;
    if (this.#path === "native") { this.#emit("pathchange", this.#path); return; }
    await this.#switch(this.#path);
  }
  set path(p: PathId) { void this.setPath(p).catch(() => {}); }
  /**
   * The hardware and software paths' output for HDR video (color/params.ts): a preset (reference, brighter, mpv) or custom,
   * saved for next time; the native path leaves HDR to the browser. SDR video is shown as it is with every one.
   */
  get hdrOutput(): HdrOutput { return this.#hdrOutput; }
  set hdrOutput(v: HdrOutput) {
    if (!isHdrOutput(v) || v === this.#hdrOutput) return;
    this.#hdrOutput = v;
    try { localStorage.setItem(HDR_OUTPUT_KEY, v); } catch { /* private mode */ }
    this.#applyHdr();
  }
  /** The custom output: a white level (cd/m2, within HDR_WHITES) and an output gamma (HDR_GAMMAS). Setting it chooses it. */
  get hdrCustom(): HdrSpec { return { ...this.#hdrCustom }; }
  set hdrCustom(v: HdrSpec) {
    if (!isHdrSpec(v)) return;
    this.#hdrCustom = { white: v.white, transfer: v.transfer };
    try { localStorage.setItem(HDR_CUSTOM_KEY, JSON.stringify(this.#hdrCustom)); } catch { /* private mode */ }
    if (this.#hdrOutput !== "custom") { this.#hdrOutput = "custom"; try { localStorage.setItem(HDR_OUTPUT_KEY, "custom"); } catch { /* private mode */ } }
    this.#applyHdr();
  }
  /** The output in use for HDR video: the preset's, or the custom one. */
  get hdrSpec(): HdrSpec { return this.#hdrOutput === "custom" ? { ...this.#hdrCustom } : { ...HDR_OUTPUTS[this.#hdrOutput] }; }
  /**
   * HDR video on an HDR display (the hardware and software paths): shown at its own light, up to the display's peak, instead
   * of mapped to the page's white. hdrScreen: the display (color/params.ts HdrScreen; cd/m2). Both saved for next time. Off, or
   * on a display that shows no HDR, or for SDR video: hdrOutput, as before.
   */
  get hdrDisplayOn(): boolean { return this.#hdrScreen.on; }
  set hdrDisplayOn(v: boolean) { if (v !== this.#hdrScreen.on) this.#setScreen({ ...this.#hdrScreen, on: v }); }
  get hdrScreen(): HdrScreen { return { ...this.#hdrScreen.screen }; }
  set hdrScreen(v: HdrScreen) { if (isHdrScreen(v)) this.#setScreen({ ...this.#hdrScreen, screen: screenOf(v) }); }
  #setScreen(v: { on: boolean; screen: HdrScreen }) {
    this.#hdrScreen = v;
    try { localStorage.setItem(HDR_SCREEN_KEY, JSON.stringify(v)); } catch { /* private mode */ }
    this.#applyHdr();
  }
  /** Whether the display shows HDR now, and the browser can draw for it. */
  get hdrDisplay(): boolean { return this.#hdrDisplay.matches && linearCanvas; }
  get #hdrOut(): HdrOut {
    const hdr = this.#info?.video?.hdr;
    return this.#hdrScreen.on && this.hdrDisplay && hdr && hdr !== "sdr" ? { ...this.#hdrScreen.screen } : this.hdrSpec;
  }
  #applyHdr() {
    const o = this.#hdrOut, e = this.#engine;
    if (e instanceof CanvasEngine && !this.#error && e.screen !== isScreen(o)) { void this.#switch(this.#path).catch(() => {}); return; } // another kind of canvas
    e?.setHdrOutput?.(o); this.#incoming?.setHdrOutput?.(o);
  }
  /** Seeks on the software path: "fast" (the default) lands on a key frame where the target is far behind it, "exact" always on the
   * target. The attribute seek-mode sets it for this element, this property (the menu's switch) saves it for next time too. */
  get seekMode(): SeekMode { return this.#seekMode; }
  set seekMode(v: SeekMode) {
    if (!isSeekMode(v)) return;
    this.#setSeekMode(v);
    try { localStorage.setItem(SEEK_KEY, v); } catch { /* private mode */ }
  }
  #setSeekMode(v: SeekMode) { this.#seekMode = v; this.#engine?.setSeekMode?.(v); this.#incoming?.setSeekMode?.(v); }
  /** mpv's debanding (--deband, its default strength; color/deband.ts) on the hardware and software paths, saved for next time. */
  get deband(): boolean { return this.#deband; }
  set deband(v: boolean) {
    if (v === this.#deband) return;
    this.#deband = v;
    try { localStorage.setItem(DEBAND_KEY, v ? "1" : "0"); } catch { /* private mode */ }
    this.#engine?.setDeband?.(v); this.#incoming?.setDeband?.(v);
  }
  get switching() { return !!this.#incoming; }
  /** Which paths can play the current file here, and why not. */
  get support(): PathSupport {
    const info = this.#info, gpu = "gpu" in navigator, iso = crossOriginIsolated, wc = "VideoDecoder" in globalThis;
    const base = !info?.video ? "there is no video track" : !gpu ? "WebGPU is missing" : !iso ? "the page is not cross-origin isolated" : !wc ? "WebCodecs is missing" : "";
    const n: NativePlan | null = info ? planNative(info, this.#audioId) : null;
    return {
      native: { ok: !!n && n.kind !== "none", reason: n?.reason ?? "" },
      hardware: { ok: !base && !this.#lacks.hardware, reason: base || (this.#lacks.hardware ? "there is no hardware decoder for this video" : "") },
      software: { ok: !base && !this.#lacks.software, reason: base || (this.#lacks.software ? "the browser has no software decoder for this video" : "") },
    };
  }
  #make(id: PathId, startTime: number, allowDirect = true): Engine {
    const info = this.#info!, options = {
      info, src: this.#src!, audioId: this.#audioId, startTime, audioDelay: this.#audioDelay, volume: this.#volume, muted: this.#muted, rate: this.#rate, loop: this.#loop, video: this.#video, host: this.#stage, hdrOutput: this.#hdrOut, deband: this.#deband, seekMode: this.#seekMode, view: this.#view,
      emit: (t: EngineEvent, detail?: Notice) => this.#onEngine(engine, t, detail),
    };
    // the browser's own reading of a file cannot move its sound: it is given the file in pieces then, where that is possible
    const plan = () => { const p = planNative(info, this.#audioId, allowDirect && !this.#audioDelay); return p.kind === "none" && allowDirect && this.#audioDelay ? planNative(info, this.#audioId) : p; };
    const engine: Engine = id === "native" ? new NativeEngine(options, plan())
      : new CanvasEngine(options, id === "hardware" ? "hardware" : info.video?.wasm && !(globalThis as any).__lumenframeTest?.webCodecs ? "wasm" : "software", this.#lean);
    return engine;
  }
  /** Loads the first engine for a new source. */
  async #start(gen: number, id: PathId, startTime: number) {
    if (gen !== this.#gen) return; // replaced in an event just before
    const can = this.support[id];
    if (id !== "native" && !can.ok) { // a path chosen for an earlier file
      const err = new PlaybackError(4, `The ${id} path cannot play this file: ${can.reason}.`);
      this.#suggestAfterFailure(id, err);
      if (gen !== this.#gen) return;
      this.#fail(err);
    }
    let engine = this.#make(id, startTime);
    this.#engine = engine;
    try {
      try { await engine.load(); } catch (e) {
        if (gen !== this.#gen) return;
        // The browser claimed to play the file directly but cannot: try again with repackaged data
        if (!(engine instanceof NativeEngine) || engine.plan.kind !== "direct") throw e;
        engine.destroy();
        engine = this.#make(id, startTime, false);
        this.#engine = engine;
        await engine.load();
      }
    } catch (e) {
      if (gen !== this.#gen) return;
      const err = e instanceof PlaybackError ? e : new PlaybackError(3, String((e as Error).message));
      this.#suggestAfterFailure(id, err);
      if (gen !== this.#gen) return;
      this.#fail(err);
    }
    if (gen !== this.#gen) return;
    this.#loading = false;
    this.#error = null;
    if (this.#wantPlay) this.#flushPlay(engine);
  }
  #flushPlay(engine: Engine) {
    const waiting = this.#pending.splice(0);
    engine.play().then(() => waiting.forEach(w => w.resolve()), e => { if ((e as Error).name === "NotAllowedError") this.#wantPlay = false; waiting.forEach(w => w.reject(e)); });
  }
  #suggestAfterFailure(id: PathId, e: PlaybackError) {
    // after a GPU failure both canvas paths need WebGPU, which Chrome refuses the page after two GPU process crashes in a row (until reload): native
    const s = this.support, order: PathId[] = id === "native" ? ["hardware", "software"] : id === "hardware" && !e.recoverable ? ["software", "native"] : ["native"];
    this.#notice({ level: "error", message: e.message, suggest: order.find(p => s[p].ok) });
  }
  /** Switches the path at the current position. The last picture stays until the new path shows a frame. */
  async setPath(id: PathId): Promise<void> {
    if (id === this.#path && !this.#error) return;
    await this.#switch(id);
  }
  /** resume: the play state after a recovery (rebuilt on the same path); a switch after a failure otherwise plays. */
  async #switch(id: PathId, resume?: boolean): Promise<void> {
    const previous = this.#path, old = this.#engine, broken = !!this.#error;
    this.#path = id;
    if (this.getAttribute("path") !== id) this.setAttribute("path", id);
    this.#incoming?.destroy();
    this.#incoming = null;
    this.#emit("pathchange", id);
    if (!this.#info || !this.#src || this.#path !== id) return;
    const gen = ++this.#gen;
    let t = broken ? this.#resumeAt : this.currentTime, play = broken ? resume ?? true : this.#wantPlay || (!!old && !old.paused);
    this.#error = null;
    // Native playback uses the one <video> element, and two heavy decoders at once would starve both
    // a failed engine gives no still: its capture would wait out the 5 s request timeout (GPU crash: switch 6.8 s, round 34)
    const freeze = old && !broken ? await this.#still(old) : null;
    if (gen !== this.#gen) { freeze?.remove(); return; }
    if (!broken) { t = this.currentTime; play = this.#wantPlay || (!!old && !old.paused); } // paused or sought meanwhile
    old?.destroy();
    this.#engine = null;
    this.#resumeAt = t;
    this.#wantPlay = play;
    this.#loading = true;
    this.#emit("waiting");
    try {
      await this.#start(gen, id, t);
    } finally {
      freeze?.remove();
      if (gen === this.#gen) this.#emit("infochange", this.#info);
    }
    void previous;
  }
  /** Keeps the last picture on screen while paths are exchanged. */
  async #still(e: Engine): Promise<HTMLElement | null> {
    try {
      const c = document.createElement("canvas"), w = Math.min(this.clientWidth * devicePixelRatio, 1920) | 0, h = Math.min(this.clientHeight * devicePixelRatio, 1080) | 0;
      if (!w || !h || !e.videoWidth) return null;
      const k = Math.min(w / e.videoWidth, h / e.videoHeight), vw = Math.round(e.videoWidth * k), vh = Math.round(e.videoHeight * k); // the viewer's turn and zoom by #transform
      c.width = w; c.height = h;
      const g = c.getContext("2d")!;
      if (e instanceof CanvasEngine) {
        const t = this.#fileTurn, r = await e.capture(...shapeOf(vw, vh, t));
        if (!r?.width) return null;
        paintTurned(g, picture(r), (w - vw) >> 1, (h - vh) >> 1, t);
      } else g.drawImage(this.#video, (w - vw) >> 1, (h - vh) >> 1, vw, vh);
      c.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
      c.style.transform = this.#transform();
      this.#stage.append(c);
      return c;
    } catch { return null; }
  }

  // --- events from engines ---
  #onEngine(engine: Engine, type: EngineEvent, detail?: Notice) {
    if (engine !== this.#engine) return;
    if (type === "notice") { this.#notice(detail!); return; }
    if (type === "error") {
      if (this.#loading) return; // load() rejects with the same error
      const play = this.#wantPlay;
      this.#resumeAt = engine.currentTime;
      this.#error = engine.error;
      this.#wantPlay = false;
      // A GPU process restart (Chrome's decoder and the WebGPU device go with it): rebuilt on the same path where it failed, once a minute at most
      if (engine.error?.recoverable && performance.now() - this.#recoveredAt > RECOVER_GAP_MS) {
        this.#recoveredAt = performance.now(); this.#recoveries++;
        void this.#switch(this.#path, play).catch(() => {});
        return;
      }
      this.#suggestAfterFailure(engine.id, engine.error ?? new PlaybackError(3, "Playback failed."));
      if (engine !== this.#engine) return;
    }
    if (type === "ended" || type === "pause") { if (type === "ended" || !engine.seeking) this.#wantPlay = type === "ended" ? false : !engine.paused; }
    if (type === "play") this.#wantPlay = true;
    if (type === "timeupdate") this.#track(engine.currentTime);
    if (type === "resize") this.#placeVideo(); // its shape is known
    if (type === "volumechange") { this.#volume = engine.volume; this.#muted = engine.muted; }
    this.#emit(type);
    if (type === "timeupdate" || type === "seeking" || type === "ended") this.#checkLoop(type);
  }
  #track(t: number) {
    const r = this.#played.at(-1);
    if (r && t >= r[1] && t - r[1] < 2) r[1] = t; else if (!r || t < r[0] || t > r[1]) this.#played.push([t, t]);
    if (this.#played.length > 500) this.#played.shift();
  }

  // --- zoom, pan and turns (core/view.ts) ---
  #along = (() => { try { return localStorage.getItem(ALONG_KEY) === "1"; } catch { return false; } })();
  #view: View = this.#along ? { ...WHOLE, along: true } : WHOLE;
  #sizes = new ResizeObserver(() => this.#placeVideo());
  /** The turn the file asks for (phones): videoWidth and videoHeight are those after it. */
  get #fileTurn(): Turn { return turnOf(Math.round((this.#info?.video?.rotation ?? 0) / 90)); }
  /** The player's size (CSS pixels) and the picture's shape as seen; null while it is not known. */
  #shape(turn = this.#view.turn ?? 0): [number, number, number, number] | null { const s: [number, number, number, number] = [this.clientWidth, this.clientHeight, ...shapeOf(this.videoWidth, this.videoHeight, turn)]; return s.every(v => v > 0) ? s : null; }
  /** What is shown: zoom 1 (all of it) to 8, or "fill" (no bars, whatever the player's shape); x, y: the picture's point in the middle, 0 to 1; bar: where it lies between its black bars, 0 to 1. For the file that is open. Its turn and along have properties of their own: left out here, they stay. */
  get view(): View { return { ...this.#view }; }
  set view(v: View) { if (isView(v)) this.#setView({ zoom: v.zoom, x: v.x, y: v.y, ...(v.bar === undefined ? {} : { bar: v.bar }), turn: v.turn ?? this.#view.turn, along: this.#view.along }); }
  /** Degrees the picture is turned by, clockwise, on top of what the file asks for: 0, 90, 180 or 270. For the file that is open. */
  get rotation(): number { return (this.#view.turn ?? 0) * 90; }
  set rotation(v: number) { if (Number.isFinite(v)) this.#setView(turnTo(this.#view, turnOf(Math.round(v / 90)))); }
  /** Subtitles turn with the picture, for someone lying down or a display that is turned, instead of staying upright. Saved for next time. */
  get subtitlesTurn(): boolean { return this.#along; }
  set subtitlesTurn(v: boolean) {
    if (v === this.#along) return;
    this.#along = v;
    try { localStorage.setItem(ALONG_KEY, v ? "1" : "0"); } catch { /* private mode */ }
    this.#setView({ ...this.#view, along: v });
  }
  /** How much larger than the whole picture it is now. */
  get zoom(): number { const s = this.#shape(); return s ? zoomOf(this.#view, ...s) : 1; }
  /** Zooms to so many times the whole picture; the point at x, y (CSS pixels in the player, its middle if not given) stays where it is. */
  zoomTo(z: number, x = this.clientWidth / 2, y = this.clientHeight / 2) { const s = this.#shape(); if (s && Number.isFinite(z)) this.#setView(zoomTo(this.#view, z, x, y, ...s)); }
  /** Moves the picture by so many CSS pixels: enlarged up to its edges, else between its black bars. Whether it moved. */
  panBy(dx: number, dy: number): boolean { const s = this.#shape(); return !!s && this.#setView(panBy(this.#view, dx, dy, ...s)); }
  /** CSS pixels of black bars, both together. */
  get barRoom(): number { const s = this.#shape(); if (!s) return 0; const { roomX, roomY } = shift(this.#view, ...s); return Math.max(roomX, roomY); }
  /** The zoom that leaves no bars; 1: there are none. */
  get fillZoom(): number { const s = this.#shape(); return s ? fillZoom(...s) : 1; }
  #setView(v: View): boolean {
    const s = this.#shape(v.turn ?? 0), o = this.#view;
    if (s) v = settle(v, ...s);
    if (v.zoom === o.zoom && v.x === o.x && v.y === o.y && (v.bar ?? 0.5) === (o.bar ?? 0.5) && (v.turn ?? 0) === (o.turn ?? 0) && !!v.along === !!o.along) return false;
    this.#view = v;
    this.#placeVideo();
    this.#engine?.setView?.(v);
    this.#subs.viewChanged();
    this.#emit("viewchange");
    return true;
  }
  #transform() {
    const s = this.#shape();
    if (!s) return "";
    const t = this.#view.turn ?? 0, [W, H, sw, sh] = s, at = shift(this.#view, ...s), z = zoomOf(this.#view, ...s) * (t & 1 ? Math.min(W / sw, H / sh) / Math.min(W / sh, H / sw) : 1); // the element fits the picture in as it is before the turn
    return z === 1 && !at.x && !at.y && !t ? "" : `translate(${at.x.toFixed(2)}px, ${at.y.toFixed(2)}px) ${t ? `rotate(${t * 90}deg) ` : ""}scale(${z})`;
  }
  /** The <video> element is moved and enlarged by the page (the canvas paths draw the part that shows). */
  #placeVideo() { const t = this.#transform(); if (this.#video.style.transform !== t) this.#video.style.transform = t; }

  // --- HTMLMediaElement members ---
  get paused() { return this.#engine && !this.#loading ? this.#engine.paused : !this.#wantPlay; }
  get ended() { return this.#engine?.ended ?? false; }
  get seeking() { return this.#engine?.seeking ?? false; }
  get duration() { return this.#info ? this.#engine?.duration || this.#info.duration : NaN; }
  get readyState() { return this.#engine ? (this.#loading ? Math.min(this.#engine.readyState, 1) : this.#engine.readyState) : 0; }
  get videoWidth() { return this.#engine?.videoWidth || this.#info?.video?.displayWidth || 0; }
  get videoHeight() { return this.#engine?.videoHeight || this.#info?.video?.displayHeight || 0; }
  get buffered() { return ranges(this.#engine?.buffered ?? []); }
  get seekable() { return ranges(this.#info ? [[0, this.duration]] : []); }
  get played() { return ranges(this.#played); }
  get error() { return this.#error; }
  get currentTime() { return this.#engine && !this.#error ? this.#engine.currentTime : this.#resumeAt; }
  set currentTime(t: number) {
    if (!Number.isFinite(t)) throw new TypeError("currentTime must be finite");
    this.#resumeAt = t;
    if (this.#engine && !this.#error) this.#engine.currentTime = t;
  }
  /** Goes to t itself, on software too, where seeks are quick rather than exact by default: for a place someone has named (a chapter, the start of a loop). */
  seekExact(t: number) {
    if (!Number.isFinite(t)) return;
    if (this.#engine?.seekExact && !this.#error) { this.#resumeAt = t; this.#engine.seekExact(t); } else this.currentTime = t;
  }
  /** The file's chapters, in order; read a moment after the file is opened (chapterschange). */
  get chapters(): Chapter[] { return this.#subs.chapters; }

  // --- a part again and again ---
  #part: { a: number; b: number | null } | null = null;
  #partAt = NaN; // where playing was when last looked at
  #partRaf = 0;
  /** The part being repeated, seconds; b null: only its start is set. */
  get loopPart(): { a: number; b: number | null } | null { return this.#part && { ...this.#part }; }
  /** Repeats from a to b (either order) until null is given or another file is opened; without b only marks a. False: too short a part. */
  setLoop(a: number | null, b: number | null = null): boolean {
    if (a !== null && !Number.isFinite(a) || b !== null && !Number.isFinite(b)) return false;
    let next: { a: number; b: number | null } | null = null;
    if (a !== null) {
      const end = Number.isFinite(this.duration) ? this.duration - 0.05 : Infinity; // the end itself would stop playing
      next = b === null ? { a: Math.max(0, a), b: null } : { a: Math.max(0, Math.min(a, b)), b: Math.min(end, Math.max(a, b)) };
      if (next.b !== null && next.b - next.a < LOOP_MIN) return false;
    }
    if (!next && !this.#part) return true;
    this.#part = next;
    this.#partAt = NaN;
    cancelAnimationFrame(this.#partRaf);
    if (next?.b != null) this.#watchLoop();
    this.#emit("loopchange");
    return true;
  }
  #watchLoop = () => { this.#partRaf = requestAnimationFrame(this.#watchLoop); if (!this.paused) this.#checkLoop("frame"); };
  /** Back to its start where playing reaches the end of the part. Someone who goes past it by hand is left there. */
  #checkLoop(why: "frame" | "timeupdate" /* a hidden page has no frames */ | "seeking" | "ended") {
    const p = this.#part;
    if (!p || p.b === null) return;
    if (why === "seeking" || this.paused && why !== "ended") { this.#partAt = NaN; return; } // stepped past its end, frame by frame: that is by hand too
    if (this.seeking || this.#loading) return;
    const t = this.currentTime, was = this.#partAt;
    this.#partAt = t;
    if (!(was < p.b && t >= p.b) && !(why === "ended" && p.b > this.duration - 1)) return;
    this.#partAt = NaN;
    this.seekExact(p.a);
    if (why === "ended") void this.play().catch(() => {});
  }
  get autoplay() { return this.#autoplay; }
  set autoplay(v: boolean) { this.#autoplay = v; this.toggleAttribute("autoplay", v); }
  get loop() { return this.#loop; }
  set loop(v: boolean) { this.#loop = v; if (this.#engine) this.#engine.loop = v; }
  get volume() { return this.#volume; }
  set volume(v: number) {
    if (!(v >= 0 && v <= 1)) throw new DOMException("The volume must be between 0 and 1.", "IndexSizeError");
    if (v === this.#volume) return;
    this.#volume = v;
    if (this.#engine) this.#engine.volume = v; else this.#emit("volumechange");
  }
  get muted() { return this.#muted; }
  set muted(m: boolean) {
    if (m === this.#muted) return;
    this.#muted = m;
    if (this.#engine) this.#engine.muted = m; else this.#emit("volumechange");
  }
  get playbackRate() { return this.#rate; }
  set playbackRate(r: number) {
    if (!(r >= 0.25 && r <= 4)) throw new DOMException("The rate is not supported.", "NotSupportedError");
    if (r === this.#rate) return;
    this.#rate = r;
    if (this.#engine) this.#engine.playbackRate = r; else this.#emit("ratechange");
  }
  get playbackRateRange() { return { min: 0.25, max: 4 }; }
  play(): Promise<void> {
    if (this.#error) return Promise.reject(this.#error);
    if (!this.#src) return Promise.reject(new DOMException("No source.", "NotSupportedError"));
    this.#wantPlay = true;
    if (this.#engine && !this.#loading) return this.#engine.play();
    const p = new Promise<void>((resolve, reject) => this.#pending.push({ resolve, reject })); // before the event: a pause() in it must find it
    this.#emit("play");
    return p;
  }
  pause() {
    this.#wantPlay = false;
    for (const p of this.#pending.splice(0)) p.reject(new DOMException("Interrupted by pause().", "AbortError"));
    if (this.#engine && !this.#loading) this.#engine.pause(); else if (this.#src) this.#emit("pause");
  }
  /** Pauses and shows the next frame (1) or the one before (-1): always that very frame, whatever the seek mode. Several calls go one after the other. */
  step(dir: 1 | -1): Promise<void> {
    if (!this.#engine || this.#loading || this.#error) return Promise.resolve();
    this.pause();
    const e = this.#engine;
    return this.#steps = this.#steps.then(async () => {
      if (e !== this.#engine || !e.paused) return;
      const t = performance.now();
      await e.step(dir);
      // the browser's own player can only seek, and decodes from the last key frame each time
      if (e.id === "native" && performance.now() - t > SLOW_STEP_MS && this.#toldSteps !== this.#src && this.support.hardware.ok) {
        this.#toldSteps = this.#src;
        this.#notice({ level: "info", message: "Every step on Native is a seek, slow in this file. Hardware shows most of them at once.", suggest: "hardware" });
      }
    }).catch(() => {});
  }
  /** The file in which slow steps have been explained. */
  #toldSteps: unknown = null;
  #steps: Promise<void> = Promise.resolve();
  /**
   * The frame on screen in the video's own size as a picture (PNG), turned as it is seen, without zoom and subtitles, and its time. HDR video shown in HDR on a
   * canvas path is saved in HDR, as mastered (not fitted to this display); otherwise, or with sdr, HDR is mapped to SDR as the path does it.
   */
  async snapshot({ sdr = false } = {}): Promise<{ png: Blob; time: number; hdr: boolean }> {
    const e = this.#engine, by = this.#view.turn ?? 0, [w, h] = shapeOf(this.videoWidth, this.videoHeight, by);
    if (!e || this.#loading || this.#error || !w || !h) throw new Error("There is no picture to save.");
    const c = new OffscreenCanvas(w, h), g = c.getContext("2d")!, all = turnOf(this.#fileTurn + by), stored = shapeOf(w, h, all); // the canvas paths have it as it is stored
    let time = e.frameTime;
    if (e instanceof CanvasEngine && e.screen && !sdr && this.#info?.video && this.#info.video.hdr !== "sdr") {
      const r = await e.capture(...stored, false, true);
      if (!r?.width) throw new Error("The picture could not be read back.");
      const data = turnPixels(r.data, r.width, r.height, 2, all), k = new Worker(new URL("./png.worker.ts", import.meta.url), { type: "module" });
      try {
        const png = await new Promise<Blob>((res, rej) => { k.onmessage = ({ data }) => data.png ? res(data.png) : rej(new Error(data.error)); k.onerror = () => rej(new Error("The picture could not be packed.")); k.postMessage({ data, w, h, white: SNAP_WHITE }, [data]); });
        return { png, time: r.pts, hdr: true };
      } finally { k.terminate(); }
    }
    if (e instanceof CanvasEngine) {
      const r = await e.capture(...stored);
      if (!r?.width) throw new Error("The picture could not be read back.");
      g.putImageData(new ImageData(new Uint8ClampedArray(turnPixels(r.data, r.width, r.height, 1, all)), w, h), 0, 0);
      time = r.pts;
    } else paintTurned(g, this.#video, 0, 0, by, w, h);
    return { png: await c.convertToBlob({ type: "image/png" }), time: Number.isFinite(time) ? time : this.currentTime, hdr: false };
  }
  get audioTrackId() { return this.#audioId; }
  /** Changes the audio track at the current position. */
  async setAudioTrack(id: number) {
    if (id === this.#audioId || !this.#info?.audio.some(a => a.id === id && a.canDecode)) return;
    this.#audioId = id;
    await this.#anew();
  }
  #audioDelay = 0;
  #delayTimer: ReturnType<typeof setTimeout> | undefined;
  /** Seconds the sound comes later than the file has it (negative: earlier), up to AUDIO_DELAY_MAX. For this page, whatever is opened: mostly it is the speakers or the display that are late. */
  get audioDelay() { return this.#audioDelay; }
  set audioDelay(v: number) {
    if (!Number.isFinite(v)) return;
    v = Math.round(Math.min(AUDIO_DELAY_MAX, Math.max(-AUDIO_DELAY_MAX, v)) * 1000) / 1000;
    if (v === this.#audioDelay) return;
    this.#audioDelay = v;
    this.#emit("audiodelaychange");
    const e = this.#engine;
    clearTimeout(this.#delayTimer);
    if (!e || !this.#info?.audio.length) return;
    if (e.setAudioDelay) { e.setAudioDelay(v); this.#incoming?.setAudioDelay?.(v); return; }
    // the native path loads the file anew: once a key pressed several times has come to rest
    this.#delayTimer = setTimeout(() => {
      if (this.#engine !== e || this.#error) return;
      void this.#anew().catch(() => {}).then(() => {
        const n = this.#engine;
        if (n instanceof NativeEngine && n.plan.kind === "direct" && this.#audioDelay) this.#notice({ level: "warning", message: "Native cannot move the sound of this file.", suggest: this.support.hardware.ok ? "hardware" : this.support.software.ok ? "software" : undefined });
      });
    }, 250);
  }
  /** The file loaded anew on the same path, where it was: another audio track, or its sound moved. */
  async #anew() {
    const p = this.#path, gen = ++this.#gen, old = this.#engine, freeze = old && !this.#error ? await this.#still(old) : null;
    if (gen !== this.#gen) { freeze?.remove(); return; }
    const t = this.currentTime, play = !this.paused; // now, not before the wait: paused or sought meanwhile
    this.#error = null;
    old?.destroy();
    this.#engine = null;
    this.#resumeAt = t; this.#wantPlay = play; this.#loading = true;
    try { await this.#start(gen, p, t); } finally { freeze?.remove(); }
  }
  getVideoPlaybackQuality() { return this.#video.getVideoPlaybackQuality(); }
  async requestPictureInPicture(): Promise<PictureInPictureWindow> {
    if (this.#path !== "native") this.#notice({ level: "info", message: "Picture-in-picture works with the native renderer only.", suggest: "native" });
    if (this.#path !== "native") throw new DOMException("Picture-in-picture works on the native path only.", "NotSupportedError");
    return this.#video.requestPictureInPicture();
  }
  /** Counters for the overlay and the tests. */
  async stats(log = false): Promise<Record<string, any>> { return (await this.#engine?.stats(log)) ?? {}; }
  // --- subtitles (src/subs) ---
  /** The file's subtitle tracks and those loaded from subtitle files. */
  get subtitleTracks(): SubtitleTrack[] { return this.#subs.tracks; }
  /** The track shown (null: none). */
  get subtitleTrack(): number | null { return this.#subs.current; }
  /** Shows a track (null: none); remembered as the language to show next time. */
  setSubtitleTrack(id: number | null) { return this.#subs.select(id); }
  /** Adds a subtitle file (SRT, WebVTT, ASS, SSA), shown at once unless select is false. Resolves to its track id. */
  addSubtitleFile(f: File | { url: string; name: string }, select = true) { return this.#subs.addFile(f, select); }
  /** Seconds the subtitles come later (negative: earlier). */
  get subtitleDelay() { return this.#subs.offset; }
  set subtitleDelay(s: number) { this.#subs.setOffset(s); this.#emit("subtitlechange"); }
  /** Text subtitle size, 1 the default (0.5 to 2). */
  get subtitleSize() { return this.#subs.size; }
  set subtitleSize(v: number) { this.#subs.size = v; this.#emit("subtitlechange"); }
  /** A dark box behind text subtitles instead of an outline. */
  get subtitleBackground() { return this.#subs.background; }
  set subtitleBackground(v: boolean) { this.#subs.background = v; this.#emit("subtitlechange"); }
  /** PGS: only the lines marked forced (foreign dialogue, signs). */
  get subtitleForcedOnly() { return this.#subs.forcedOnly; }
  set subtitleForcedOnly(v: boolean) { this.#subs.forcedOnly = v; this.#emit("subtitlechange"); }
  /** PGS of HDR video at SDR white (203 cd/m2) instead of a 1000 cd/m2 peak, as mpv's --image-subs-hdr-peak=sdr. */
  get subtitleHdrBright() { return this.#subs.hdrBright; }
  set subtitleHdrBright(v: boolean) { this.#subs.hdrBright = v; this.#emit("subtitlechange"); }
  /** How far the controls reach up into the player (CSS pixels): text subtitles stay above them. */
  set subtitleLift(px: number) { this.#subs.setLift(px); }
  /** Test access: what the subtitles show now. */
  subtitleState() { return this.#subs.state(); }
  /** Test access. */
  get engine() { return this.#engine; }
  /** Test access: engines rebuilt after a recoverable failure. */
  get recoveries() { return this.#recoveries; }
  get nativeVideo() { return this.#video; }
}

export class PrecisionVideo extends MediaAttachMixin(PrecisionVideoBase) {
  static readonly tagName = "precision-video";
}
customElements.define(PrecisionVideo.tagName, PrecisionVideo);
declare global { interface HTMLElementTagNameMap { "precision-video": PrecisionVideo } }
