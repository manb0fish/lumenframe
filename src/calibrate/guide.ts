// The HDR calibration guide: what a display can show (params.ts HdrScreen), read from Windows' own report, which is exact, or found as an eye
// test does it (eye.ts). The player rests meanwhile. Loaded when it is opened.
import "./guide.css";
import { gamutSize, isHdrScreen, type HdrScreen, type ScreenGamut } from "../color/params.ts";
import { readDxdiag, thisDisplay, usable, type WindowsDisplay } from "./dxdiag.ts";
import { type Answer, Search } from "./eye.ts";
import { atBlack, atPeak, blackAt, type Found, type Look, type Patch, peakAt, type Place, placeAt, PLACES, presetAt, question, rows, sign, whiteOfWindows, windowsOfWhite } from "./patterns.ts";

export interface GuideHost {
  screen: HdrScreen;
  /** The display shows HDR now, and the browser can draw it. */
  hdr(): boolean;
  /** What can be chosen by hand, from few colors to many, the display's own among them if they are known. */
  gamuts: ScreenGamut[];
  gamutName(g: ScreenGamut): string;
  /** With these values saved, the film is shown with the old ones and them by turns. */
  compares(v: HdrScreen): boolean;
}

const WGSL = /* wgsl */ `
struct P { box: vec4f, color: vec3f, mark: f32 }
@group(0) @binding(0) var<uniform> size: vec4f;
@group(0) @binding(1) var<storage, read> patches: array<P>;
struct V { @builtin(position) p: vec4f, @location(0) at: vec2f, @location(1) @interpolate(flat) i: u32 }
@vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> V {
  let q = patches[i];
  let c = vec2f(f32(v & 1u), f32(v >> 1u));
  let p = q.box.xy + c * q.box.zw;
  var o: V;
  o.p = vec4f(p.x / size.x * 2 - 1, 1 - p.y / size.y * 2, 0, 1);
  o.at = (c - 0.5) * q.box.zw; o.i = i;
  return o;
}
fn round_box(p: vec2f, size: vec2f, r: f32) -> f32 { let q = abs(p) - size / 2 + r; return length(max(q, vec2f(0))) + min(max(q.x, q.y), 0) - r; }
@fragment fn fs(v: V) -> @location(0) vec4f {
  let q = patches[v.i];
  let h = q.box.w; // a frame, and the light in it
  let ring = abs(round_box(v.at, q.box.zw - 0.12 * h, 0.13 * h)) - 0.05 * h;
  let d = min(ring, length(v.at) - 0.2 * h);
  let a = select(1.0, clamp(0.5 - d, 0, 1), q.mark > 0);
  return vec4f(q.color * a, a);
}`;
class Stage {
  private d: GPUDevice | null = null;
  private x: GPUCanvasContext | null = null;
  private pipe!: GPURenderPipeline;
  constructor(private canvas: HTMLCanvasElement) {}
  async open() {
    const d = this.d = await (await navigator.gpu?.requestAdapter())?.requestDevice() ?? null;
    if (!d) return false;
    d.pushErrorScope("validation");
    const module = d.createShaderModule({ code: WGSL }), blend = { srcFactor: "one", dstFactor: "one-minus-src-alpha" } as const;
    this.x = this.canvas.getContext("webgpu")!;
    this.x.configure({ device: d, format: "rgba16float", colorSpace: "display-p3-linear" as PredefinedColorSpace, toneMapping: { mode: "extended" } });
    this.pipe = d.createRenderPipeline({ layout: "auto", vertex: { module }, fragment: { module, targets: [{ format: "rgba16float", blend: { color: blend, alpha: blend } }] }, primitive: { topology: "triangle-strip" } });
    const wrong = await d.popErrorScope(); // an empty screen would be taken for a mark that has disappeared
    if (wrong) throw new Error(wrong.message);
    return true;
  }
  draw(list: Patch[]) {
    const d = this.d, x = this.x;
    if (!d || !x) return;
    const buffer = (a: Float32Array<ArrayBuffer>, usage: number) => { const b = d.createBuffer({ size: a.byteLength, usage: usage | GPUBufferUsage.COPY_DST }); d.queue.writeBuffer(b, 0, a); return b; };
    const size = buffer(new Float32Array([this.canvas.width, this.canvas.height, 0, 0]), GPUBufferUsage.UNIFORM), data = buffer(new Float32Array(list.flatMap(p => [p.x, p.y, p.w, p.h, ...p.c, p.mark ? 1 : 0])), GPUBufferUsage.STORAGE);
    const e = d.createCommandEncoder(), pass = e.beginRenderPass({ colorAttachments: [{ view: x.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }] });
    pass.setPipeline(this.pipe);
    pass.setBindGroup(0, d.createBindGroup({ layout: this.pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: size } }, { binding: 1, resource: { buffer: data } }] }));
    pass.draw(4, list.length);
    pass.end();
    d.queue.submit([e.finish()]);
    size.destroy(); data.destroy();
  }
  close() { this.x?.unconfigure(); this.d?.destroy(); this.d = null; }
}

/** The screens of each way. */
type Screen = "start" | "file" | "white" | "peak" | "black" | "gamut" | "check";
const WAYS: Record<"file" | "eye", Screen[]> = { file: ["start", "file", "white", "check"], eye: ["start", "white", "peak", "black", "gamut", "check"] };
/** In Windows' Run box: about 20 s, then the report is there. */
const COMMAND = 'dxdiag /t "%USERPROFILE%\\Downloads\\display.txt"';
const ASK = "One side has a mark. Press the arrow key for its side, or click it.";
const BLANK_MS = 420;
const mine = () => [Math.round(screen.width * devicePixelRatio), Math.round(screen.height * devicePixelRatio)] as const;

/** Opens the guide over the page. Resolves when it is closed: with what was found, or null if it was left. */
export async function openGuide(host: GuideHost): Promise<HdrScreen | null> {
  const s = host.screen, f: Found = { white: s.white, peak: s.peak, black: s.black ?? 0, gamut: s.gamut ?? "p3" };
  const d = document.createElement("dialog");
  d.id = "guide";
  d.setAttribute("aria-labelledby", "guide-head");
  d.innerHTML = `<canvas aria-hidden="true"></canvas>
    <button type="button" id="guide-close">Leave</button>
    <form method="dialog"><p id="guide-at"></p><h2 id="guide-head"></h2><p id="guide-body"></p>
      <div id="guide-ways"><button type="button" data-way="file"><b>Read them from Windows</b><small>Exact, the numbers mpv uses too. About a minute: one command, one file.</small></button>
        <button type="button" data-way="eye"><b>Find them by eye</b><small>Like an eye test: say on which side a mark is. About three minutes, close but not exact.</small></button></div>
      <div id="guide-file"><ol><li>Press Windows + R, paste this line, press Enter.<span><code></code><button type="button" id="guide-copy">Copy</button></span></li><li>After about 20 seconds “display.txt” is in your Downloads folder. Drop it here, or <button type="button" id="guide-choose">choose it</button>.</li></ol><input type="file" accept=".txt,text/plain" hidden><div id="guide-displays" role="radiogroup" aria-label="Display"></div></div>
      <div id="guide-answer"><button type="button" data-place="left" aria-label="Left">←</button><button type="button" data-place="up" aria-label="Up">↑</button><button type="button" data-place="down" aria-label="Down">↓</button><button type="button" data-place="right" aria-label="Right">→</button><button type="button" id="guide-none">I can't see it</button><progress max="1" value="0" aria-label="Done so far"></progress></div>
      <div id="guide-slide"><button type="button" data-by="-1" aria-label="Lower">−</button><input type="range" aria-labelledby="guide-head"><button type="button" data-by="1" aria-label="Higher">+</button><output></output></div>
      <dl></dl><p id="guide-more"></p>
      <div id="guide-go"><button type="button" id="guide-back">Back</button><button type="button" id="guide-again">Test again</button><button type="button" id="guide-next">Next</button></div></form>`;
  const $ = <T extends HTMLElement>(q: string) => d.querySelector<T>(q)!;
  const canvas = $<HTMLCanvasElement>("canvas"), slide = $<HTMLInputElement>('input[type="range"]'), out = $("output"), next = $<HTMLButtonElement>("#guide-next"), back = $<HTMLButtonElement>("#guide-back"), again = $<HTMLButtonElement>("#guide-again"), list = $("dl"), none = $<HTMLButtonElement>("#guide-none"), fileBox = $<HTMLInputElement>('input[type="file"]');
  $("code").textContent = COMMAND;
  const stage = new Stage(canvas), entered = document.fullscreenElement;
  let way: "file" | "eye" = "eye", at = 0, result: HdrScreen | null = null, ready = false;
  const now = () => WAYS[way][at];

  // --- by eye: one question after the other ---
  let test: { search: Search; look: Look; level: number; place: Place | null; last: Place | null } | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  /** A screen whose limit has been found, or set by hand, shows that; the others ask. */
  const settled = new Set<Screen>(), never = new Set<Screen>(); // never: the mark was seen all the way
  if (typeof f.gamut !== "string") settled.add("gamut"); // its own colors are known: better than any test
  const isTest = (w: Screen): w is "peak" | "black" | "gamut" => w === "peak" || w === "black" || w === "gamut";
  function ask() {
    const w = now();
    if (!isTest(w)) return;
    test ??= { search: new Search(w !== "black"), look: w === "gamut" ? "red" : w, level: 0, place: null, last: null };
    const t = test;
    if (w === "gamut") t.look = t.search.asked % 2 ? "green" : "red";
    t.level = t.search.next; t.place = null;
    $<HTMLProgressElement>("progress").value = t.search.progress;
    paint();
    timer = setTimeout(() => { // the field alone for a moment: nothing to go on seeing
      const free = PLACES.filter(p => p !== t.last);
      t.place = t.last = free[Math.floor(Math.random() * free.length)];
      paint();
      (globalThis as { __lumenframeTest?: { guide?(q: object): void } }).__lumenframeTest?.guide?.({ look: t.look, level: t.level, place: t.place }); // tests
    }, BLANK_MS);
  }
  function reply(p: Place | null) {
    const t = test, w = now();
    if (!t?.place || !isTest(w)) return;
    const a: Answer = p === null ? "none" : p === t.place ? "right" : "wrong";
    t.search.answer(t.level, a);
    if (!t.search.done) { ask(); return; }
    const x = t.search.found.at;
    never.delete(w);
    if (w === "peak") f.peak = peakAt(x, f.white);
    else if (w === "black") f.black = blackAt(x);
    else { const g = presetAt(x); if (g) f.gamut = g; else { never.add(w); f.gamut = f.peak >= 550 ? "p3-90" : "p3-80"; } } // what displays of that brightness have at least
    settled.add(w);
    show();
  }

  // --- from Windows ---
  let displays: WindowsDisplay[] = [], chosen: WindowsDisplay | null = null, trouble = "";
  const take = (x: WindowsDisplay | null) => { chosen = x; };
  async function read(b: Blob | string) {
    const bytes = typeof b === "string" ? null : new Uint8Array(await b.slice(0, 16 << 20).arrayBuffer());
    const text = bytes ? new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8").decode(bytes) : b as string;
    const all = readDxdiag(text), can = all.filter(x => x.hdr && x.peak !== null);
    displays = can;
    trouble = can.length ? "" : all.length ? "No display in this report shows HDR. Turn on “Use HDR” in Windows' display settings, then make the report again." : "This is not the report that line makes. Is it “display.txt” from your Downloads folder?";
    take(thisDisplay(all, ...mine()) ?? null);
    show();
    if (chosen) next.focus();
  }

  const sliders: Partial<Record<Screen, { max: number; get(): number; set(v: number): void; text(): string }>> = {
    white: { max: 100, get: () => windowsOfWhite(f.white), set: v => { f.white = whiteOfWindows(v); f.peak = Math.max(f.peak, peakAt(0, f.white)); }, text: () => `${windowsOfWhite(f.white)} (${f.white} cd/m²)` },
    peak: { max: 400, get: () => Math.round(atPeak(f.peak) * 400), set: v => { f.peak = peakAt(v / 400, f.white); }, text: () => `${f.peak} cd/m²` },
    black: { max: 200, get: () => Math.round(atBlack(f.black) * 200), set: v => { f.black = blackAt(v / 200); }, text: () => f.black ? `${f.black} cd/m²` : "0 (black)" },
    gamut: { max: host.gamuts.length - 1, get: () => Math.max(0, host.gamuts.findIndex(g => String(g) === String(f.gamut))), set: v => { f.gamut = host.gamuts[v]; }, text: () => host.gamutName(f.gamut) },
  };
  const paint = () => {
    const k = devicePixelRatio, w = Math.max(1, Math.round(d.clientWidth * k)), h = Math.max(1, Math.round(d.clientHeight * k)), x = now();
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (!ready) return;
    if (x === "check") stage.draw(rows(f, w, h));
    else if (isTest(x) && test) stage.draw(question(test.look, test.level, test.place, f.white, w, h));
    else stage.draw(isTest(x) || x === "file" ? [] : sign(w, h));
  };
  const light = (v: number) => `${v} cd/m²`;
  function words(): { head: string; body: string; more?: string } {
    const w = now(), asked = !!test;
    if (w === "start") return !host.hdr() ? { head: "This display does not show HDR now", body: "In Windows, open Settings, System, Display and turn on “Use HDR”.", more: "This page goes on by itself once it is on. With several displays, move this window to the HDR one." }
      : !ready ? { head: "The test pictures cannot be drawn", body: "This browser gives the page no WebGPU, which HDR needs here.", more: "In Chrome or Edge, check that graphics acceleration is on in Settings, System." }
      : { head: "Set up your HDR display", body: "Films are fitted to the brightest light, the deepest black and the strongest colors it can show." };
    if (w === "file") return { head: "Read them from Windows", body: trouble || (displays.length > 1 && !chosen ? "Which display is this page on?" : chosen ? "Found:" : "Windows keeps what your display says of itself. A web page cannot ask for it, but you can hand it over."), more: chosen ? "" : "The file is read in this page and sent nowhere." };
    if (w === "white") return { head: "How bright is your desktop's white?", body: "In Windows, open Settings, System, Display, HDR. Set the slider here to the same number as “SDR content brightness” there.", more: "Light is drawn as so many times this white, and a web page cannot find out how bright it is." };
    if (w === "check") return { head: "Does this look right?", body: "In each row, every step should differ from the one beside it.",
      more: (way === "file" ? "These are your display's own numbers. If the darkest steps run together, it is most likely light in the room, not a wrong number." // round 79: exact values, and the text called them wrong
        : "Where bright or colored steps run together, the peak or the colors are set too high. Where dark ones do in a dark room too, black is set too low.") + (host.compares(f) ? " Next you see your film with the old values and with these, and choose." : "") };
    if (asked) return { head: w === "peak" ? "Brightest light" : w === "black" ? "Deepest black" : "Strongest colors", body: ASK, more: w === "black" ? "Dim the room as you do for a film, and give your eyes a moment. Do not guess: say so when you can't see it." : "It gets hard, that is how the limit is found. Do not guess: say so when you can't see it." };
    if (w === "peak") return { head: `Bright light can be told apart up to about ${light(f.peak)}`, body: "Brighter parts of a film are fitted into that.", more: "Many displays squeeze their last part together, so Windows may name a lower number. That one is then the better one." };
    if (w === "black") return { head: f.black ? `Below about ${light(f.black)} all is black` : "It shows the very deepest black", body: "Darker parts of a film are lifted to where you see them." };
    return never.has(w) ? { head: "The marks never went away", body: "Your display goes beyond DCI-P3, or it bends strong colors to fit. An eye cannot tell which. Choose what its data sheet says.", more: "No data sheet? Windows' report has the exact colors: go back to the start." }
      : typeof f.gamut !== "string" ? { head: "Its own colors are known already", body: `They were given in numbers, which is more exact than any test: ${host.gamutName(f.gamut)}.` }
      : { head: `It shows about ${host.gamutName(f.gamut)}`, body: "Stronger colors of a film are eased into that." };
  }
  const show = () => {
    clearTimeout(timer);
    const w = now(), start = w === "start", ok = host.hdr() && ready;
    if (isTest(w) && !settled.has(w)) { if (!test) { ask(); clearTimeout(timer); } } else test = null;
    const t = words(), sl = !test && sliders[w];
    d.dataset.step = w; d.toggleAttribute("data-asking", !!test);
    $("#guide-at").textContent = start ? "" : `${at} of ${WAYS[way].length - 1}`;
    $("#guide-head").textContent = t.head; $("#guide-body").textContent = t.body; $("#guide-more").textContent = t.more ?? "";
    $("#guide-ways").hidden = !start || !ok;
    $("#guide-file").hidden = w !== "file";
    $("#guide-answer").hidden = !test;
    $("#guide-slide").hidden = !sl;
    if (sl) { slide.max = String(sl.max); slide.value = String(sl.get()); }
    if (w === "file") {
      $("ol").hidden = !!displays.length;
      $("#guide-displays").replaceChildren(...displays.map(x => {
        const b = document.createElement("button"), n = document.createElement("b"), v = document.createElement("small");
        b.type = "button"; b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(x === chosen));
        n.textContent = x.name; v.textContent = `Peak ${light(x.peak!)}, black ${light(x.black ?? 0)}, ${x.colors ? `its own colors (${Math.round(100 * gamutSize(x.colors))}% DCI-P3)` : "colors not given"}`;
        b.append(n, v);
        b.addEventListener("click", () => { take(x); show(); next.focus(); });
        return b;
      }));
    }
    list.hidden = w !== "check";
    if (w === "check") list.replaceChildren(...([["Desktop white", light(f.white)], ["Peak", light(f.peak)], ["Black", light(f.black)], ["Colors", host.gamutName(f.gamut)]] as const).flatMap(([a, b]) => [Object.assign(document.createElement("dt"), { textContent: a }), Object.assign(document.createElement("dd"), { textContent: b })]));
    back.hidden = start;
    again.hidden = !(isTest(w) && !test);
    again.textContent = w === "gamut" && typeof f.gamut !== "string" ? "Test by eye" : "Test again";
    next.hidden = start || !!test || w === "file" && !chosen;
    next.textContent = w === "check" ? host.compares(f) ? "Compare on the film" : "Save and use" : "Next";
    tell(); paint();
    if (test && !test.place) ask();
  };
  const tell = () => { const sl = sliders[now()]; if (sl) { out.textContent = sl.text(); slide.setAttribute("aria-valuetext", sl.text()); } };
  // The whole page, not the dialog, which cannot be: the player's own bars stay below it then (main.ts). Not before the tests: a file could not be dropped
  const fill = () => { if (!document.fullscreenElement) void document.documentElement.requestFullscreen().catch(() => {}); };
  const go = (to: number) => {
    const w = now();
    if (to > at && w === "file" && chosen) { const v = usable(chosen, Math.min(f.white, chosen.peak! - 10), f.gamut); if (v) Object.assign(f, v); }
    if (to >= WAYS[way].length) {
      const v = { ...f };
      if (isHdrScreen(v)) result = v;
      d.close();
      return;
    }
    clearTimeout(timer); test = null;
    at = Math.max(0, to);
    if (isTest(now()) || now() === "check") fill();
    show();
    (test ? none : sliders[now()] ? slide : next.hidden ? now() === "file" ? $("#guide-copy") : $("[data-way]") : next).focus();
  };
  slide.addEventListener("input", () => { sliders[now()]!.set(Number(slide.value)); never.delete(now()); tell(); const t = words(); $("#guide-head").textContent = t.head; $("#guide-body").textContent = t.body; $("#guide-more").textContent = t.more ?? ""; paint(); });
  for (const b of d.querySelectorAll<HTMLButtonElement>("[data-by]")) b.addEventListener("click", () => { // until the value is another one: at the lower end a place of the slider is less than its rounding
    const by = Number(b.dataset.by), was = out.textContent;
    for (let v = Number(slide.value) + by; v >= 0 && v <= Number(slide.max) && out.textContent === was; v += by) { slide.value = String(v); slide.dispatchEvent(new Event("input")); }
  });
  for (const b of d.querySelectorAll<HTMLButtonElement>("[data-way]")) b.addEventListener("click", () => { way = b.dataset.way as "file" | "eye"; go(1); });
  for (const b of d.querySelectorAll<HTMLButtonElement>("[data-place]")) b.addEventListener("click", () => reply(b.dataset.place as Place));
  none.addEventListener("click", () => reply(null));
  canvas.addEventListener("click", e => { if (!test) return; const r = canvas.getBoundingClientRect(), p = placeAt(test.look, e.clientX - r.left, e.clientY - r.top, r.width, r.height); if (p) reply(p); });
  again.addEventListener("click", () => { settled.delete(now()); show(); none.focus(); });
  next.addEventListener("click", () => go(at + 1));
  back.addEventListener("click", () => { if (now() === "file" && displays.length) { displays = []; take(null); show(); } else go(at - 1); });
  $("#guide-copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(COMMAND); $("#guide-copy").textContent = "Copied"; } catch { getSelection()?.selectAllChildren($("code")); }
  });
  $("#guide-choose").addEventListener("click", () => fileBox.click());
  fileBox.addEventListener("change", () => { const x = fileBox.files?.[0]; fileBox.value = ""; if (x) void read(x); });
  for (const t of ["dragover", "drop"] as const) d.addEventListener(t, e => { e.preventDefault(); e.stopPropagation(); const x = t === "drop" && e.dataTransfer?.files[0]; if (x && now() === "file") void read(x); }); // or the player would open it as a video
  d.addEventListener("paste", e => { const x = e.clipboardData?.getData("text") ?? ""; if (now() === "file" && x) { e.preventDefault(); void read(e.clipboardData!.files[0] ?? x); } });
  $("form").addEventListener("submit", e => e.preventDefault());
  $("#guide-close").addEventListener("click", () => d.close());
  d.addEventListener("keydown", e => {
    const p = ({ ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" } as Record<string, Place>)[e.key];
    if (test && p) { e.preventDefault(); if (!e.repeat) reply(p); }
    else if (e.key === "Enter" && e.target === slide) { e.preventDefault(); go(at + 1); }
    e.stopPropagation(); // the player's keys are not for here
  });

  const changed = matchMedia("(dynamic-range: high)"), sizes = new ResizeObserver(paint);
  document.body.append(d);
  d.showModal();
  try { ready = await stage.open(); } catch (e) { ready = false; console.error("calibration:", e); }
  const done = Promise.withResolvers<HdrScreen | null>();
  const onChange = () => { if (!host.hdr()) { at = 0; test = null; } show(); };
  changed.addEventListener("change", onChange);
  sizes.observe(d);
  const end = () => {
    clearTimeout(timer);
    changed.removeEventListener("change", onChange);
    sizes.disconnect();
    stage.close();
    d.remove();
    if (!entered && document.fullscreenElement === document.documentElement) void document.exitFullscreen().catch(() => {});
    done.resolve(result);
  };
  if (!d.open) end(); else { d.addEventListener("close", end, { once: true }); show(); $("[data-way]").focus(); }
  return done.promise;
}
