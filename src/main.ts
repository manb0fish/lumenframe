import "@videojs/html/video/player";
import "@videojs/html/video/skin";
import "./player/media.ts";
import type { Notice, PathId } from "./core/engine.ts";
import { HDR_GAMMAS, HDR_WHITES, type HdrGamma, type HdrOutput, parsePrimaries, SCREEN_BLACKS, SCREEN_GAMUTS, SCREEN_PEAKS, type ScreenGamut, SCREEN_WHITES, type Vec8 } from "./color/params.ts";
import type { MediaInfo } from "./io/probe.ts";

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const app = $("#app"), media = document.querySelector("precision-video")!, notices = $("#notices"), statsBox = $("#stats"), menu = $("#path-menu"), audioSelect = $<HTMLSelectElement>("#audio-track");
// The skin blurs its controls as they hide (filter: blur on layers over the video). On the test machine the frame at that
// moment took 47 to 96 ms in 7 of 25 runs, never over 32 ms without the blur. The fade and the slide stay.
const noHideBlur = new CSSStyleSheet();
// Its shading behind the controls covered the lower half of the player and dimmed subtitles there (white text read 155 of
// 255): it now covers the controls' strip only, and text subtitles move up above the controls while they show.
// Its frosted glass (backdrop-filter) stayed on the hidden controls, at opacity 0. Chrome never puts a video under a
// backdrop filter on its own plane, whatever the opacity (dc_layer_overlay.cc, DC_LAYER_FAILED_BACKDROP_FILTERS), so on
// the native path it drew the video into the page every refresh, controls hidden or not (round 49: 1 plane on the
// test machine in every arm, 2 with the controls gone). The glass now goes once the controls have faded out. Not along
// with them, as it did for a while: Chrome has a shader for every few px of blur and compiles each when it is first
// drawn, 60 to 170 ms on the GPU thread that shows the video. Up to five such stalls in one fade, and other ones in the next.
// The shading as a picture (the skin's five steps, bottom to top, one pixel wide) instead of its gradient: Chrome compiles
// a gradient's shader when it is first drawn, which is when the first video starts to play. 31 to 49 ms on its GPU thread on the
// test machine, about 140 ms and 26 frames of 60 fps at 2x on another; only with an empty shader cache (a new visitor's).
const shading = (() => {
  const c = Object.assign(document.createElement("canvas"), { width: 1, height: 110 }), g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return "";
  const p = g.createImageData(1, 110), steps = [0.6, 0.507, 0.3, 0.093, 0];
  for (let y = 0; y < 110; y++) { const x = (109.5 - y) / 110 * 4, k = Math.min(3, Math.floor(x)); p.data[4 * y + 3] = Math.round(255 * (steps[k] + (steps[k + 1] - steps[k]) * (x - k))); }
  g.putImageData(p, 0, 0);
  return ` .video-controls-backdrop { background-image: url(${c.toDataURL()}); }`;
})();
noHideBlur.replaceSync(".media-skin { --media-hidden-blur: 0px; --media-hidden-popup-blur: 0px; --media-controls-bottom-gradient-height: 110px; }" + shading
  + " .video-controls-content:not([data-visible]), .video-controls-content:not([data-visible]) .video-controls-primary { backdrop-filter: none; transition: opacity var(--media-duration-controls) cubic-bezier(0, 0, .2, 1), scale var(--media-duration-controls) cubic-bezier(0, 0, .2, 1), translate var(--media-duration-controls) cubic-bezier(0, 0, .2, 1), backdrop-filter 0s var(--media-duration-controls); }"
  + " .video-controls-content:not([data-visible]) * { backdrop-filter: none; }"
  // the buffered part glides to each new length, a registered custom property: style and layout anew at every refresh meanwhile
  + " .media-time-slider[data-playing] { transition-property: none; }");
const skinRoot = document.querySelector("video-skin")?.shadowRoot;
if (skinRoot) skinRoot.adoptedStyleSheets = [...skinRoot.adoptedStyleSheets, noHideBlur];
const NAMES: Record<PathId, string> = { native: "Native", hardware: "Hardware", software: "Software" };
const HDR: Record<string, string> = { sdr: "SDR", hdr10: "HDR10", "hdr10+": "HDR10+", hlg: "HLG", "dolby-vision": "Dolby Vision", "dolby-vision-5": "Dolby Vision P5" };

// --- opening files ---
function opened(name: string) {
  app.dataset.state = "playing";
  delete app.dataset.picking;
  $("#title").textContent = name;
  document.title = name;
  notices.replaceChildren();
  focusPlayer(); // its keys (space, arrows, f, ...) work only from inside it
}
function focusPlayer() { document.querySelector("video-skin")?.shadowRoot?.querySelector<HTMLElement>("media-container")?.focus({ preventScroll: true }); }
function openUrl(url: string, name: string, subs: string[] = []) {
  opened(name);
  media.src = url;
  media.play().catch(() => {});
  offerSubtitles(subs);
}
/** Subtitle files beside a video on the server: offered in the menu, shown if their language was chosen last time. */
function offerSubtitles(subs: string[]) {
  for (const s of subs) media.addSubtitleFile({ url: "/media/" + encodeURIComponent(s), name: s }, false).catch(e => console.warn("subtitles:", e));
}
const SUBTITLE_FILE = /\.(srt|vtt|ass|ssa|sup)$/i;
function addSubtitles(f: File) {
  media.addSubtitleFile(f).catch(e => { if ((e as Error).name !== "AbortError") toast(String((e as Error).message ?? e)); });
}
function openFile(f: File) { opened(f.name); media.srcObject = f; media.play().catch(() => {}); }
$("#open").addEventListener("click", () => { if (document.fullscreenElement) void document.exitFullscreen(); /* the list is behind it */ if (app.dataset.picking !== undefined) delete app.dataset.picking; else { app.dataset.picking = ""; media.pause(); } });
$("#picker-back").addEventListener("click", () => { delete app.dataset.picking; focusPlayer(); });
$("#file-button").addEventListener("click", () => $("#file").click());
$<HTMLInputElement>("#file").addEventListener("change", e => { const i = e.target as HTMLInputElement, f = i.files?.[0]; i.value = ""; if (f) openFile(f); }); // emptied: the same file can be chosen again
addEventListener("dragover", e => { e.preventDefault(); app.dataset.drop = ""; });
addEventListener("dragleave", e => { if (!e.relatedTarget) delete app.dataset.drop; });
addEventListener("drop", e => {
  e.preventDefault(); delete app.dataset.drop;
  const files = [...e.dataTransfer?.files ?? []], video = files.find(f => !SUBTITLE_FILE.test(f.name));
  if (video) openFile(video);
  const subs = files.filter(f => SUBTITLE_FILE.test(f.name));
  if (app.dataset.state === "playing") subs.forEach(addSubtitles); else if (subs.length) toast("Open a video first, then drop its subtitles on it.");
});
addEventListener("keydown", e => { if (e.key === "Escape") delete app.dataset.picking; });
const library: Promise<{ name: string; size: number; subs?: string[] }[]> = fetch("/media.json").then(r => r.ok ? r.json() : []).catch(() => []);
void library.then(list => {
  $("#library").replaceChildren(...list.map(m => {
    const li = document.createElement("li"), b = document.createElement("button"), n = document.createElement("span"), s = document.createElement("span");
    n.textContent = m.name;
    s.textContent = m.size > 1e9 ? `${(m.size / 1e9).toFixed(1)} GB` : `${(m.size / 1e6).toFixed(0)} MB`;
    b.type = "button";
    b.append(n, s);
    b.addEventListener("click", () => openUrl("/media/" + encodeURIComponent(m.name), m.name, m.subs));
    li.append(b);
    return li;
  }));
}).catch(() => {});

// --- paths ---
function choose(p: PathId) { (menu as any).hidePopover?.(); notices.replaceChildren(); media.setPath(p).catch(() => {}); }
for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-path]")) b.addEventListener("click", () => choose(b.dataset.path as PathId));
const leanToggle = $<HTMLButtonElement>("#lean-toggle");
leanToggle.addEventListener("click", () => { (menu as any).hidePopover?.(); media.setLean(!media.lean).then(refresh, () => {}); });
const seekToggle = $<HTMLButtonElement>("#seek-toggle");
seekToggle.addEventListener("click", () => { media.seekMode = media.seekMode === "exact" ? "fast" : "exact"; refresh(); });
const debandToggle = $<HTMLButtonElement>("#deband-toggle"); // the menu stays open: on and off can be compared
debandToggle.addEventListener("click", () => { media.deband = !media.deband; refresh(); });
const hdrButtons = menu.querySelectorAll<HTMLButtonElement>("[data-hdr]");
for (const b of hdrButtons) b.addEventListener("click", () => { (menu as any).hidePopover?.(); media.hdrOutput = b.dataset.hdr as HdrOutput; refresh(); });
// brightness and gamma: a step from the output in use, which makes it the custom one (the menu stays open)
// BT.1886 sits between 2.2 and 2.4 in the mid-tones but keeps the deepest blacks: dark scenes get darker there (round 52)
const gammaName = (g: HdrGamma) => g === "bt.1886" ? "BT.1886 (deep blacks)" : `gamma ${g.slice(5)}`;
const nearest = (l: readonly number[], w: number) => l.reduce((best, v, i) => Math.abs(v - w) < Math.abs(l[best] - w) ? i : best, 0);
const nearestWhite = (w: number) => nearest(HDR_WHITES, w);
for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-hdr-white]")) b.addEventListener("click", () => {
  const s = media.hdrSpec, i = Math.min(HDR_WHITES.length - 1, Math.max(0, nearestWhite(s.white) - Number(b.dataset.hdrWhite))); // brighter: a lower white
  media.hdrCustom = { ...s, white: HDR_WHITES[i] }; refresh();
});
for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-hdr-gamma]")) b.addEventListener("click", () => {
  const s = media.hdrSpec, i = Math.min(HDR_GAMMAS.length - 1, Math.max(0, HDR_GAMMAS.indexOf(s.transfer) + Number(b.dataset.hdrGamma)));
  media.hdrCustom = { ...s, transfer: HDR_GAMMAS[i] }; refresh();
});
// HDR output on an HDR display: its peak and black, and the page's white, by steps (the menu stays open)
const screenToggle = $<HTMLButtonElement>("#screen-toggle");
screenToggle.addEventListener("click", () => { media.hdrDisplayOn = !media.hdrDisplayOn; refresh(); });
const step = (l: readonly number[], v: number, by: number) => l[Math.min(l.length - 1, Math.max(0, nearest(l, v) + by))];
const screenButtons = menu.querySelectorAll<HTMLButtonElement>("[data-screen-peak], [data-screen-black], [data-screen-white], [data-screen-gamut]");
const GAMUT_NAMES = { srgb: "100% sRGB", "p3-80": "80% DCI-P3", "p3-90": "90% DCI-P3", p3: "100% DCI-P3" };
// the display's own primaries, typed or pasted (exact, as mpv has them from Windows): kept while a preset is in use, the last step
const ownField = $<HTMLInputElement>("#screen-own"), OWN_KEY = "lumenframe.displayPrimaries";
let own: Vec8 | null = Array.isArray(media.hdrScreen.gamut) ? media.hdrScreen.gamut : (() => { try { return parsePrimaries(localStorage.getItem(OWN_KEY) ?? ""); } catch { return null; } })();
const gamuts = (): ScreenGamut[] => own ? [...SCREEN_GAMUTS, own] : [...SCREEN_GAMUTS];
const gamutAt = (g: ScreenGamut = "p3") => typeof g === "string" ? SCREEN_GAMUTS.indexOf(g) : gamuts().length - 1;
function setOwn() {
  const text = ownField.value.trim(), p = parsePrimaries(text), bad = !!text && !p;
  ownField.setAttribute("aria-invalid", String(bad));
  $("#screen-own-note").textContent = bad ? "Not understood: one display's x and y of red, green, blue and white are needed, such as 0.64, 0.33, 0.30, 0.60, 0.15, 0.06, 0.3127, 0.329." : OWN_NOTE;
  if (bad) return;
  own = p;
  try { if (p) localStorage.setItem(OWN_KEY, p.join(", ")); else localStorage.removeItem(OWN_KEY); } catch { /* private mode */ }
  if (p || typeof media.hdrScreen.gamut !== "string") media.hdrScreen = { ...media.hdrScreen, gamut: p ?? "p3" };
  showOwn(); refresh();
}
const OWN_NOTE = $("#screen-own-note").textContent!, showOwn = () => { ownField.value = own?.join(", ") ?? ""; };
showOwn();
ownField.addEventListener("change", setOwn);
ownField.addEventListener("paste", e => { const t = e.clipboardData?.getData("text") ?? ""; if (parsePrimaries(t)) { e.preventDefault(); ownField.value = t; setOwn(); } }); // all of them: in place of what was there
const stepped = (b: HTMLButtonElement) => { const s = media.hdrScreen, d = b.dataset; return d.screenGamut ? { ...s, gamut: gamuts()[Math.min(gamuts().length - 1, Math.max(0, gamutAt(s.gamut) + Number(d.screenGamut)))] } : d.screenPeak ? { ...s, peak: step(SCREEN_PEAKS, s.peak, Number(d.screenPeak)) } : d.screenBlack ? { ...s, black: step(SCREEN_BLACKS, s.black ?? 0, Number(d.screenBlack)) } : { ...s, white: step(SCREEN_WHITES, s.white, Number(d.screenWhite)) }; };
for (const b of screenButtons) b.addEventListener("click", () => { media.hdrScreen = stepped(b); refresh(); void peakTest(media.hdrScreen); });
// Two patches to find the peak by eye: as bright as the display goes, and at the peak set
let peakGpu: Promise<GPUDevice | null> | null = null;
async function peakTest(screen: { white: number; peak: number }) {
  const d = await (peakGpu ??= navigator.gpu ? navigator.gpu.requestAdapter().then(a => a?.requestDevice() ?? null).catch(() => null) : Promise.resolve(null));
  if (!d || !menu.matches(":popover-open")) return;
  $("#peak-test").hidden = false;
  $("#peak-test").querySelectorAll("canvas").forEach((c, k) => {
    const x = c.getContext("webgpu")!, v = (k ? screen.peak : 10000) / screen.white, e = d.createCommandEncoder();
    if (!x.getConfiguration()) x.configure({ device: d, format: "rgba16float", colorSpace: "display-p3-linear" as PredefinedColorSpace, toneMapping: { mode: "extended" } });
    e.beginRenderPass({ colorAttachments: [{ view: x.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [v, v, v, 1] }] }).end();
    d.queue.submit([e.finish()]);
  });
}
menu.addEventListener("toggle", e => { if ((e as ToggleEvent).newState === "open" && media.hdrDisplay) void peakTest(media.hdrScreen); });
function refresh() {
  const s = media.support, sc = media.hdrScreen, hdrNow = media.hdrDisplay;
  screenToggle.setAttribute("aria-checked", String(media.hdrDisplayOn));
  screenToggle.disabled = !hdrNow;
  $("#screen-note").textContent = hdrNow ? "Set the peak to your display's (Windows: Settings, Display, HDR), or raise it until the two patches look alike. Black: 0 on OLED, about 0.05 on LCD, where dark detail would be lost otherwise. Colors: how much of sRGB or DCI-P3 its data sheet says it covers, or its own values below. Page white: 80 + 4 × Windows' SDR content brightness; 203 shows the video's white as bright as the page's."
    : "This display does not show HDR now. On Windows: Settings, Display, Use HDR.";
  $("#screen-peak").textContent = `${sc.peak} cd/m²`;
  $("#screen-black").textContent = `${sc.black ?? 0} cd/m²`;
  $("#screen-white").textContent = `${sc.white} cd/m²`;
  $("#screen-gamut").textContent = typeof sc.gamut === "string" ? GAMUT_NAMES[sc.gamut] : "Its own";
  for (const b of screenButtons) { const n = stepped(b); b.disabled = !hdrNow || n.peak <= n.white || n.peak === sc.peak && n.white === sc.white && n.black === sc.black && String(n.gamut) === String(sc.gamut); }
  ownField.disabled = !hdrNow;
  $("#path-name").textContent = NAMES[media.path] + (media.lean && media.path !== "native" ? " (low GPU memory)" : "");
  leanToggle.setAttribute("aria-checked", String(media.lean));
  debandToggle.setAttribute("aria-checked", String(media.deband));
  seekToggle.setAttribute("aria-checked", String(media.seekMode === "exact"));
  for (const b of hdrButtons) b.setAttribute("aria-checked", String(b.dataset.hdr === media.hdrOutput));
  const hs = media.hdrSpec, hc = media.hdrCustom, wi = nearestWhite(hs.white), gi = HDR_GAMMAS.indexOf(hs.transfer);
  $("#hdr-white").textContent = `${hs.white} cd/m²`;
  $("#hdr-gamma").textContent = gammaName(hs.transfer);
  $("#hdr-custom").textContent = `White at ${hc.white} cd/m², ${gammaName(hc.transfer)}.`;
  for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-hdr-white]")) b.disabled = Number(b.dataset.hdrWhite) > 0 ? wi === 0 : wi === HDR_WHITES.length - 1;
  for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-hdr-gamma]")) b.disabled = Number(b.dataset.hdrGamma) > 0 ? gi === HDR_GAMMAS.length - 1 : gi === 0;
  for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-path]")) {
    const id = b.dataset.path as PathId;
    b.setAttribute("aria-checked", String(id === media.path));
    b.disabled = !s[id].ok;
    const small = b.querySelector("small")!;
    small.dataset.about ??= small.textContent!;
    small.textContent = s[id].ok || !media.info ? small.dataset.about : `Not for this file: ${s[id].reason}.`;
  }
  const i: MediaInfo | null = media.info, v = i?.video, a = i?.audio.find(x => x.id === media.audioTrackId);
  const badges = v ? [`${v.displayWidth}x${v.displayHeight}`, `${v.codec.toUpperCase()} ${v.depth}-bit`, HDR[v.hdr], a ? `${a.codec.toUpperCase()} ${a.channels}ch` : "no audio"] : [];
  $("#badges").replaceChildren(...badges.map(t => { const s = document.createElement("span"); s.textContent = t; return s; }));
  audioSelect.hidden = (i?.audio.length ?? 0) < 2;
  audioSelect.replaceChildren(...(i?.audio ?? []).map(t => { const o = new Option(`${t.language} ${t.name || t.codec} ${t.channels}ch`, String(t.id), false, t.id === media.audioTrackId); o.disabled = !t.canDecode; return o; }));
}
audioSelect.addEventListener("change", () => void media.setAudioTrack(Number(audioSelect.value)).then(refresh));
menu.addEventListener("beforetoggle", refresh);
for (const t of ["infochange", "pathchange", "loadeddata", "error"]) media.addEventListener(t, refresh);

// --- subtitles ---
const subsMenu = $("#subs-menu"), subsList = $("#subs-list");
let lastSubtitle: number | null = null;
function refreshSubs() {
  const tracks = media.subtitleTracks, cur = media.subtitleTrack, t = tracks.find(x => x.id === cur);
  if (cur !== null) lastSubtitle = cur;
  $("#subs-name").textContent = t ? (t.source === "external" ? t.label.replace(/ \(.*\)$/, "") : t.label.replace(/ \((ASS|SSA|PGS)\)$/, "")) : "Off";
  $("#subs-button").title = t ? `Subtitles: ${t.label}` : "";
  const item = (label: string, id: number | null, disabled = false) => {
    const b = document.createElement("button");
    b.type = "button"; b.setAttribute("role", "menuitemradio"); b.textContent = label; b.disabled = disabled;
    b.setAttribute("aria-checked", String(id === cur));
    b.addEventListener("click", () => { (subsMenu as any).hidePopover?.(); void media.setSubtitleTrack(id); });
    return b;
  };
  subsList.replaceChildren(item("Off", null), ...tracks.map(x => item(x.label, x.id, x.kind === "unsupported")));
  $("#subs-delay").textContent = `${media.subtitleDelay > 0 ? "+" : ""}${media.subtitleDelay.toFixed(1)} s`;
  $("#subs-size").textContent = `${Math.round(media.subtitleSize * 100)}%`;
  $("#subs-bg").setAttribute("aria-checked", String(media.subtitleBackground));
  $("#subs-forced").setAttribute("aria-checked", String(media.subtitleForcedOnly));
  $("#subs-hdr-bright").setAttribute("aria-checked", String(media.subtitleHdrBright));
}
for (const t of ["subtitletrackschange", "subtitlechange"]) media.addEventListener(t, refreshSubs);
subsMenu.addEventListener("beforetoggle", refreshSubs);
$("#subs-load").addEventListener("click", () => $("#subs-file").click());
$<HTMLInputElement>("#subs-file").addEventListener("change", e => { const i = e.target as HTMLInputElement, f = i.files?.[0]; i.value = ""; (subsMenu as any).hidePopover?.(); if (f) addSubtitles(f); });
for (const b of subsMenu.querySelectorAll<HTMLButtonElement>("[data-delay]")) b.addEventListener("click", () => { const d = Number(b.dataset.delay); media.subtitleDelay = d ? media.subtitleDelay + d : 0; });
for (const b of subsMenu.querySelectorAll<HTMLButtonElement>("[data-size]")) b.addEventListener("click", () => { const d = Number(b.dataset.size); media.subtitleSize = d ? Math.round((media.subtitleSize + d) * 10) / 10 : 1; });
$("#subs-bg").addEventListener("click", () => { media.subtitleBackground = !media.subtitleBackground; });
$("#subs-forced").addEventListener("click", () => { media.subtitleForcedOnly = !media.subtitleForcedOnly; });
$("#subs-hdr-bright").addEventListener("click", () => { media.subtitleHdrBright = !media.subtitleHdrBright; });
addEventListener("keydown", e => {
  if (e.ctrlKey || e.altKey || e.metaKey || (e.target as HTMLElement)?.closest?.("input, select, textarea") || app.dataset.state !== "playing") return;
  if (e.repeat && (e.key === "c" || e.key === "b")) return; // held down
  if (e.key === "c") { // as on YouTube: subtitles on and off
    const ok = media.subtitleTracks.filter(t => t.kind !== "unsupported");
    void media.setSubtitleTrack(media.subtitleTrack !== null ? null : ok.find(t => t.id === lastSubtitle)?.id ?? ok[0]?.id ?? null);
  } else if (e.key === "z" || e.key === "x") { // as in mpv: subtitle delay
    media.subtitleDelay += e.key === "z" ? -0.1 : 0.1;
    toast(`Subtitle delay ${media.subtitleDelay > 0 ? "+" : ""}${media.subtitleDelay.toFixed(1)} s`, 1500);
  } else if (e.key === "b") { // as in mpv: debanding on and off
    media.deband = !media.deband;
    refresh();
    toast(`Debanding ${media.deband ? "on" : "off"}${media.path === "native" ? " (Hardware and Software only)" : ""}`, 1500);
  }
});
/** A short message in the notice area. */
function toast(text: string, ms = 6000) {
  const div = document.createElement("div"), p = document.createElement("p");
  div.className = "notice"; div.dataset.level = "info"; p.textContent = text; div.append(p);
  for (const o of notices.querySelectorAll("[data-toast]")) o.remove();
  div.dataset.toast = "";
  notices.append(div);
  setTimeout(() => div.remove(), ms);
}

// --- notices ---
media.addEventListener("notice", e => {
  const n = (e as CustomEvent<Notice>).detail, div = document.createElement("div"), p = document.createElement("p");
  div.className = "notice";
  div.dataset.level = n.level;
  p.textContent = n.message;
  div.append(p);
  const button = (label: string, f: () => void) => { const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.addEventListener("click", f); div.append(b); };
  if (n.suggest) button(`Switch to ${NAMES[n.suggest]}`, () => choose(n.suggest!));
  button("Dismiss", () => div.remove());
  for (const o of notices.children) if (o.querySelector("p")?.textContent === n.message) o.remove();
  notices.append(div);
  if (n.level !== "error") setTimeout(() => div.remove(), 12000);
});

// --- idle: hide our bar like the player's own controls (text subtitles move up above the controls while they show) ---
const CONTROLS_PX = 76;
let idle: ReturnType<typeof setTimeout>;
function awake() {
  delete app.dataset.idle;
  media.subtitleLift = CONTROLS_PX;
  clearTimeout(idle);
  idle = setTimeout(() => { if (!media.paused && !menu.matches(":popover-open") && !subsMenu.matches(":popover-open")) { app.dataset.idle = ""; media.subtitleLift = 0; } }, 2500);
}
for (const t of ["pointermove", "pointerdown", "keydown"]) addEventListener(t, awake);
for (const t of ["play", "pause"]) media.addEventListener(t, awake);

// --- keys, focus and fullscreen ---
// After a click the keys belong to the player again; who uses the keyboard stays where they are
let byPointer = false;
addEventListener("pointerdown", () => { byPointer = true; }, true);
addEventListener("keydown", () => { byPointer = false; }, true);
$("#bar").addEventListener("click", e => { if (byPointer && !(e.target as HTMLElement).closest("[popovertarget], [popover], select, #open")) focusPlayer(); });
audioSelect.addEventListener("change", () => { if (byPointer) focusPlayer(); });
notices.addEventListener("click", () => { if (byPointer) focusPlayer(); }); // its button is gone with the message
for (const m of [menu, subsMenu]) {
  const items = () => [...m.querySelectorAll<HTMLElement>("button:enabled, input:enabled:not([hidden])")];
  m.addEventListener("toggle", e => {
    if ((e as ToggleEvent).newState === "closed") { if (byPointer && document.activeElement !== audioSelect) focusPlayer(); return; } // the select's own list would close
    m.scrollTop = 0;
    if (!byPointer) (m.querySelector<HTMLElement>('[aria-checked="true"]:enabled') ?? items()[0])?.focus();
  });
  m.addEventListener("keydown", e => {
    const all = items(), at = all.indexOf(document.activeElement as HTMLElement), to = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined || (e.key === "Home" || e.key === "End") && e.target instanceof HTMLInputElement) return; // there they move the cursor
    e.preventDefault(); e.stopPropagation();
    all.at(to % all.length)?.focus();
  });
}
// The skin makes its own container fullscreen, which hid all of this: menus, messages, the offer to switch paths after a
// failure. As popovers they go to the top layer, above it, and are ordinary parts of the page again afterwards.
document.addEventListener("fullscreenchange", () => {
  const on = !!document.fullscreenElement && !document.fullscreenElement.contains(app);
  for (const el of [$("#bar"), notices, statsBox]) {
    if (on) { el.popover = "manual"; el.showPopover(); } else if (el.popover) { el.hidePopover(); el.popover = null; }
  }
});

// --- statistics ---
$("#stats-button").addEventListener("click", e => {
  statsBox.hidden = !statsBox.hidden;
  (e.currentTarget as HTMLElement).setAttribute("aria-pressed", String(!statsBox.hidden));
});
setInterval(async () => {
  if (statsBox.hidden) return;
  const s = await media.stats();
  if (!s.path) { statsBox.textContent = "nothing playing"; return; }
  const r = s.render ?? {}, a = s.audio ?? {}, d = s.decode, lines = [
    `path      ${s.path}${s.backend ? ` (${s.backend})` : ""}${s.reason ? ` ${s.plan}: ${s.reason}` : ""}`,
    `time      ${media.currentTime.toFixed(3)} / ${media.duration.toFixed(1)}`,
    `frames    shown ${r.shown ?? "-"}  missed ${r.missed ?? r.dropped ?? "-"}  queue ${r.queue ?? "-"}`,
  ];
  if (r.vsyncMs) lines.push(`display   ${(1000 / r.vsyncMs).toFixed(1)} Hz  upload ${r.uploadMs.toFixed(1)} ms`);
  if (d) lines.push(`decoder   ${d.decoded} frames  ${d.busyMs ? `${(d.decoded / d.busyMs * 1000).toFixed(0)} fps capacity  ` : ""}${d.wasmMB ? `${d.wasmMB.toFixed(0)} MB${d.wasmUsedMB ? ` (${d.wasmUsedMB.toFixed(0)} in use, ${d.frameBuffers} pictures)` : ""}` : ""}`);
  if (a.sampleRate) lines.push(`audio     ${a.sampleRate} Hz ${a.channels}ch  latency ${(a.latency * 1000).toFixed(0)} ms  underruns ${a.underruns}`);
  if (r.map) lines.push(`tone map  peak ${(r.map.inputMax).toFixed(3)} PQ -> ${r.map.outputMax.toFixed(3)} PQ  exposure ${r.map.exposure.toFixed(3)}`);
  for (const e of r.errors ?? []) lines.push(`gpu       ${e.slice(0, 120)}`);
  statsBox.textContent = lines.join("\n");
}, 500);

// Direct links: ?src=/media/x.mkv&path=software&seek=exact
const q = new URLSearchParams(location.search);
const linkPath = q.get("path"), linkSrc = q.get("src");
if (q.get("seek")) { media.setAttribute("seek-mode", q.get("seek")!); refresh(); }
if (q.get("renderer") === "lean") media.setLean(true).catch(() => {});
if (linkPath === "native" || linkPath === "hardware" || linkPath === "software") media.setPath(linkPath).catch(() => {});
if (linkSrc) { const last = linkSrc.split("/").pop()!; let name = last; try { name = decodeURIComponent(last); } catch { /* shown as written */ } openUrl(linkSrc, name); if (linkSrc.startsWith("/media/")) void library.then(list => { if (media.currentSrc.endsWith(linkSrc)) offerSubtitles(list.find(m => m.name === name)?.subs ?? []); }); }
(globalThis as any).player = media; // for the console and the tests
