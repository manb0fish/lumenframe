// The HDR calibration guide: five screens that find what a display can show (params.ts HdrScreen), as games have them. The player keeps
// playing nothing meanwhile. Loaded when it is opened.
import "./guide.css";
import { isHdrScreen, type HdrScreen, SCREEN_GAMUTS, type ScreenGamut } from "../color/params.ts";
import { atBlack, atPeak, blackAt, type Found, type Patch, peakAt, picture, type Step, STEPS, whiteOfWindows, windowsOfWhite } from "./patterns.ts";

export interface GuideHost {
  screen: HdrScreen;
  /** The display shows HDR now, and the browser can draw it. */
  hdr(): boolean;
  /** The display's own primaries, if they were given: a choice beside the presets. */
  own: ScreenGamut | null;
  gamutName(g: ScreenGamut): string;
  save(s: HdrScreen): void;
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

const TEXT: Record<Step, { head: string; body: string; more?: string }> = {
  white: { head: "How bright is your desktop's white?", body: "In Windows, open Settings, System, Display, HDR. Set the slider here to the same number as “SDR content brightness” there.", more: "The next screens are measured against this white, and a web page cannot find out how bright it is." },
  peak: { head: "The brightest white", body: "Move the slider right until the mark just disappears.", more: "If it never quite goes, stop at the peak brightness your display is sold with." },
  black: { head: "The darkest grey", body: "Move the slider left until the mark just disappears.", more: "Dim the room as you do for a film. On an OLED it is still there almost to the very left." },
  gamut: { head: "The strongest colors", body: "Move the slider right until both marks have just disappeared.", more: "Some displays change colors on their own and a mark stays: then take what the data sheet says it covers." },
  check: { head: "Does this look right?", body: "Every step in both rows should differ from the one beside it.", more: "If the bright ones run together, go back and lower the peak. If the first dark ones do, raise the darkest grey." },
};

/** Opens the guide over the page. Resolves when it is closed: whether its values were saved. */
export async function openGuide(host: GuideHost): Promise<boolean> {
  const s = host.screen, f: Found = { white: s.white, peak: s.peak, black: s.black ?? 0, gamut: s.gamut ?? "p3" };
  const gamuts: ScreenGamut[] = host.own ? [...SCREEN_GAMUTS, host.own] : [...SCREEN_GAMUTS];
  const d = document.createElement("dialog");
  d.id = "guide";
  d.setAttribute("aria-labelledby", "guide-head");
  d.innerHTML = `<canvas aria-hidden="true"></canvas>
    <button type="button" id="guide-close">Leave</button>
    <form method="dialog"><p id="guide-at"></p><h2 id="guide-head"></h2><p id="guide-body"></p>
      <div id="guide-slide"><button type="button" data-by="-1" aria-label="Lower">−</button><input type="range" aria-labelledby="guide-head"><button type="button" data-by="1" aria-label="Higher">+</button><output></output></div>
      <dl></dl><p id="guide-more"></p>
      <div id="guide-go"><button type="button" id="guide-back">Back</button><button type="button" id="guide-next">Next</button></div></form>`;
  const $ = <T extends HTMLElement>(q: string) => d.querySelector<T>(q)!;
  const canvas = $<HTMLCanvasElement>("canvas"), slide = $<HTMLInputElement>("input"), out = $("output"), next = $<HTMLButtonElement>("#guide-next"), back = $<HTMLButtonElement>("#guide-back"), list = $("dl");
  const stage = new Stage(canvas);
  let at = -1, saved = false, ready = false; // at -1: the start
  const step = () => at < 0 ? null : STEPS[at];

  /** The slider of each screen: its places, where it stands, what a place means. */
  const sliders: Partial<Record<Step, { max: number; get(): number; set(v: number): void; text(): string }>> = {
    white: { max: 100, get: () => windowsOfWhite(f.white), set: v => { f.white = whiteOfWindows(v); f.peak = Math.max(f.peak, peakAt(0, f.white)); }, text: () => `${windowsOfWhite(f.white)} (${f.white} cd/m²)` },
    peak: { max: 400, get: () => Math.round(atPeak(f.peak) * 400), set: v => { f.peak = peakAt(v / 400, f.white); }, text: () => `${f.peak} cd/m²` },
    black: { max: 200, get: () => Math.round(atBlack(f.black) * 200), set: v => { f.black = blackAt(v / 200); }, text: () => f.black ? `${f.black} cd/m²` : "0 (black)" },
    gamut: { max: gamuts.length - 1, get: () => typeof f.gamut === "string" ? SCREEN_GAMUTS.indexOf(f.gamut) : gamuts.length - 1, set: v => { f.gamut = gamuts[v]; }, text: () => host.gamutName(f.gamut) },
  };
  const paint = () => {
    const k = devicePixelRatio, w = Math.max(1, Math.round(d.clientWidth * k)), h = Math.max(1, Math.round(d.clientHeight * k));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (ready) stage.draw(picture(step() ?? "white", f, w, h));
  };
  const show = () => {
    const now = step(), hdr = host.hdr() && ready, sl = now && sliders[now];
    d.dataset.step = now ?? "start";
    $("#guide-at").textContent = now ? `${at + 1} of ${STEPS.length}` : "";
    const t = now ? TEXT[now] : hdr ? { head: "Set up your HDR display", body: "Five short screens find out what it can show, so that films are fitted to it.", more: "Sit where you usually watch, in the light you usually have. Turn off Night light and picture modes that change by themselves." }
      : host.hdr() ? { head: "The test pictures cannot be drawn", body: "This browser gives the page no WebGPU, which HDR needs here.", more: "In Chrome or Edge, check that graphics acceleration is on in Settings, System." }
      : { head: "This display does not show HDR now", body: "In Windows, open Settings, System, Display and turn on “Use HDR”.", more: "This page goes on by itself once it is on. With several displays, move this window to the HDR one." };
    $("#guide-head").textContent = t.head; $("#guide-body").textContent = t.body; $("#guide-more").textContent = t.more ?? "";
    $("#guide-slide").hidden = !sl;
    if (sl) { slide.max = String(sl.max); slide.value = String(sl.get()); }
    list.hidden = now !== "check";
    if (now === "check") list.replaceChildren(...([["Desktop white", `${f.white} cd/m²`], ["Peak", `${f.peak} cd/m²`], ["Black", `${f.black} cd/m²`], ["Colors", host.gamutName(f.gamut)]] as const).flatMap(([a, b]) => [Object.assign(document.createElement("dt"), { textContent: a }), Object.assign(document.createElement("dd"), { textContent: b })]));
    back.hidden = !now;
    next.hidden = !now && !hdr;
    next.textContent = !now ? "Start" : now === "check" ? "Save and use" : "Next";
    tell(); paint();
  };
  const tell = () => { const sl = sliders[step()!]; if (sl) { out.textContent = sl.text(); slide.setAttribute("aria-valuetext", sl.text()); } };
  const go = (to: number) => {
    if (to >= STEPS.length) {
      const v = { ...f };
      if (isHdrScreen(v)) { host.save(v); saved = true; }
      d.close();
      return;
    }
    at = Math.max(-1, to);
    show();
    if (sliders[step()!]) slide.focus(); else next.focus();
  };
  slide.addEventListener("input", () => { sliders[step()!]!.set(Number(slide.value)); tell(); paint(); });
  for (const b of d.querySelectorAll<HTMLButtonElement>("[data-by]")) b.addEventListener("click", () => { // until the value is another one: at the lower end a place of the slider is less than its rounding
    const by = Number(b.dataset.by), was = out.textContent;
    for (let v = Number(slide.value) + by; v >= 0 && v <= Number(slide.max) && out.textContent === was; v += by) { slide.value = String(v); slide.dispatchEvent(new Event("input")); }
  });
  next.addEventListener("click", () => go(at + 1));
  back.addEventListener("click", () => go(at - 1));
  $("form").addEventListener("submit", e => e.preventDefault());
  $("#guide-close").addEventListener("click", () => d.close());
  d.addEventListener("keydown", e => { if (e.key === "Enter" && e.target === slide) { e.preventDefault(); go(at + 1); } e.stopPropagation(); }); // the player's keys are not for here

  const changed = matchMedia("(dynamic-range: high)"), sizes = new ResizeObserver(paint), was = document.fullscreenElement;
  // The whole page, not the dialog, which cannot be: the player's own bars stay below it then (main.ts)
  if (!was) await document.documentElement.requestFullscreen().catch(() => {});
  document.body.append(d);
  d.showModal();
  try { ready = await stage.open(); } catch (e) { ready = false; console.error("calibration:", e); }
  const done = Promise.withResolvers<boolean>();
  const onChange = () => { if (!host.hdr()) at = -1; show(); };
  changed.addEventListener("change", onChange);
  sizes.observe(d);
  const end = () => {
    changed.removeEventListener("change", onChange);
    sizes.disconnect();
    stage.close();
    d.remove();
    if (!was && document.fullscreenElement === document.documentElement) void document.exitFullscreen().catch(() => {});
    done.resolve(saved);
  };
  if (!d.open) end(); else { d.addEventListener("close", end, { once: true }); show(); if (!next.hidden) next.focus(); }
  return done.promise;
}
