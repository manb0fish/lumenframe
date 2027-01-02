import "@videojs/html/video/player";
import "@videojs/html/video/skin";
import "./player/media.ts";
import type { Notice, PathId } from "./core/engine.ts";
import { gamutSize, HDR_GAMMAS, HDR_WHITES, type HdrGamma, type HdrOutput, type HdrScreen, parsePrimaries, SCREEN_BLACKS, SCREEN_GAMUTS, SCREEN_PEAKS, type ScreenGamut, SCREEN_WHITES, type Vec8 } from "./color/params.ts";
import type { MediaInfo } from "./io/probe.ts";
import { AUDIO_DELAY_MAX } from "./player/media.ts";
import { languageName } from "./subs/controller.ts";

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const app = $("#app"), media = document.querySelector("precision-video")!, notices = $("#notices"), statsBox = $("#stats"), menu = $("#path-menu");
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
  keepPlace();
  place = "fresh";
  app.dataset.state = "playing";
  delete app.dataset.picking;
  $("#title").textContent = name;
  document.title = name;
  notices.replaceChildren();
  focusPlayer(); // its keys (space, arrows, f, ...) work only from inside it
}
// --- where a video was left: kept in this browser only, under a number made from the file's name and length, never the name itself ---
const PLACES_KEY = "lumenframe.places", TURNS_KEY = "lumenframe.turns", PLACES = 200;
/** "fresh": opened here, not asked for its place yet. "kept": its place is written down as it plays. Files a page opens by script are left alone. */
let place: "" | "fresh" | "kept" = "";
const places = (): Record<string, [number, number]> => { try { return JSON.parse(localStorage.getItem(PLACES_KEY) ?? "{}") ?? {}; } catch { return {}; } };
const turns = (): Record<string, number> => { try { return JSON.parse(localStorage.getItem(TURNS_KEY) ?? "{}") ?? {}; } catch { return {}; } };
function placeKey() {
  let name = media.currentSrc.split("/").pop()!, a = 0xdeadbeef, b = 0x41c6ce57;
  try { name = decodeURIComponent(name); } catch { /* as it is */ }
  name = `${name.replace(/^file:/, "")}|${media.info?.duration.toFixed(1)}`; // the file's own length: the <video> element's differs a little
  for (let k = 0; k < name.length; k++) { const c = name.charCodeAt(k); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  return ((a >>> 0) * 2 ** 21 + (b >>> 11)).toString(36);
}
/** Worth going back to: a video over 5 minutes long, half a minute into it, before its last 5% (the credits). */
const worthIt = (t: number, d: number) => d >= 300 && t > 30 && t < 0.95 * d;
function keepPlace() {
  const t = media.currentTime, d = media.duration;
  if (place !== "kept" || !Number.isFinite(d)) return;
  const all = places(), k = placeKey();
  if (worthIt(t, d)) all[k] = [+t.toFixed(2), Date.now()]; else if (all[k]) delete all[k]; else return;
  const old = Object.keys(all).sort((x, y) => all[y][1] - all[x][1]).slice(PLACES);
  for (const x of old) delete all[x];
  try { localStorage.setItem(PLACES_KEY, JSON.stringify(all)); } catch { /* private mode, or full */ }
}
const clockText = (t: number) => { const s = Math.floor(t), p = (v: number) => String(v).padStart(2, "0"); return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`; };
media.addEventListener("infochange", () => { // the file is read, nothing is shown yet: a time set now is where it starts
  if (place !== "fresh" || !media.info) return;
  place = "kept";
  media.rotation = turns()[placeKey()] ?? 0;
  const at = places()[placeKey()]?.[0];
  if (!at || media.currentTime > 0 || !worthIt(at, media.duration)) return;
  media.currentTime = at;
  toast(`Goes on at ${clockText(at)}`, 10000, "Start over", () => { media.currentTime = 0; });
});
let keptAt = 0;
media.addEventListener("timeupdate", () => { if (performance.now() - keptAt > 5000) { keptAt = performance.now(); keepPlace(); } });
for (const t of ["pause", "seeked"]) media.addEventListener(t, keepPlace);
addEventListener("pagehide", keepPlace);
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
addEventListener("keydown", e => { if (e.key === "Escape") delete app.dataset.picking; else if (e.key === "?" && !(e.target as HTMLElement)?.closest?.("input, select, textarea")) { e.preventDefault(); showKeys(); } });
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
/** Whether it came to that path. */
function choose(p: PathId) { (menu as any).hidePopover?.(); notices.replaceChildren(); return media.setPath(p).then(() => true, () => false); }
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
/** Its own with how many colors that is, against P3's: a name alone said nothing (round 79). */
const gamutName = (g: ScreenGamut = "p3") => typeof g === "string" ? GAMUT_NAMES[g] : `Its own (${Math.round(100 * gamutSize(g))}% P3)`;
// the display's own primaries, typed or pasted (exact, as mpv has them from Windows): kept while a preset is in use, the last step
const ownField = $<HTMLInputElement>("#screen-own"), OWN_KEY = "lumenframe.displayPrimaries";
let own: Vec8 | null = Array.isArray(media.hdrScreen.gamut) ? media.hdrScreen.gamut : (() => { try { return parsePrimaries(localStorage.getItem(OWN_KEY) ?? ""); } catch { return null; } })();
const gamuts = (): ScreenGamut[] => [...SCREEN_GAMUTS, ...(own ? [own] : [])].sort((a, b) => gamutSize(a) - gamutSize(b)); // its own where it belongs: last, it looked wider than P3 (round 78)
const gamutAt = (g: ScreenGamut = "p3") => gamuts().findIndex(x => String(x) === String(g));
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
  $("#screen-gamut").textContent = gamutName(sc.gamut).replace("Its own", "Own"); // one line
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
}
menu.addEventListener("beforetoggle", refresh);
for (const t of ["infochange", "pathchange", "loadeddata", "error"]) media.addEventListener(t, refresh);

// --- calibrating an HDR display ---
async function calibrate() {
  (menu as any).hidePopover?.();
  const playing = app.dataset.state === "playing" && !media.paused, path = media.path;
  media.pause();
  try {
    const { openGuide } = await import("./calibrate/guide.ts");
    const before = { screen: media.hdrScreen, on: media.hdrDisplayOn }, hdr = media.info?.video?.hdr, film = !!hdr && hdr !== "sdr";
    const other = (v: HdrScreen) => !before.on || v.peak !== before.screen.peak || v.white !== before.screen.white || (v.black ?? 0) !== (before.screen.black ?? 0) || String(v.gamut ?? "p3") !== String(before.screen.gamut ?? "p3");
    const found = await openGuide({ screen: media.hdrScreen, hdr: () => media.hdrDisplay, gamuts: gamuts(), gamutName, compares: v => film && path !== "native" && other(v) });
    if (found) {
      if (Array.isArray(found.gamut)) { own = found.gamut; try { localStorage.setItem(OWN_KEY, own.join(", ")); } catch { /* private mode */ } showOwn(); }
      media.hdrScreen = found; media.hdrDisplayOn = true;
    }
    refresh();
    if (!found) { /* left */ }
    else if (path === "native" && media.support.hardware.ok) toast("Saved. HDR output is drawn on Hardware and Software.", 12000, film && other(found) ? "Compare on Hardware" : "Switch to Hardware", async () => { if (await choose("hardware") && film && other(found)) compare(before, { screen: found, on: true }); });
    else if (!other(found)) toast("These are the values it had before.", 4000);
    else if (path !== "native" && film) compare(before, { screen: found, on: true });
    else toast("Saved. HDR video is fitted to this display now.", 4000);
  } catch (e) { toast(String((e as Error).message ?? e)); }
  if (playing) void media.play().catch(() => {});
  if (app.dataset.state === "playing" && app.dataset.picking === undefined) focusPlayer();
}
/** The film with the old values and the new ones, by turns: numbers say little, a picture shows it. */
function compare(before: { screen: HdrScreen; on: boolean }, after: typeof before) {
  const div = document.createElement("div"), p = document.createElement("p"), turn = document.createElement("button"), undo = document.createElement("button"), done = document.createElement("button");
  let old = false;
  const use = (v: typeof before) => { media.hdrScreen = v.screen; media.hdrDisplayOn = v.on; refresh(); };
  const say = () => { p.textContent = old ? "With the old values" : "With the new values"; turn.textContent = old ? "Show new" : "Show old"; };
  turn.addEventListener("click", () => { old = !old; use(old ? before : after); say(); });
  undo.textContent = "Keep old"; undo.addEventListener("click", () => { use(before); div.remove(); });
  done.textContent = "Keep new"; done.addEventListener("click", () => { use(after); div.remove(); });
  for (const b of [turn, undo, done]) b.type = "button";
  for (const o of notices.querySelectorAll("#compare")) o.remove();
  div.className = "notice"; div.id = "compare"; div.append(p, turn, undo, done);
  say();
  notices.append(div);
}
for (const id of ["#screen-guide", "#picker-guide"]) $(id).addEventListener("click", () => void calibrate());

// --- audio: track and delay ---
const audioMenu = $("#audio-menu");
const signed = (v: number, n: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(n)} s`;
function refreshAudio() {
  const tracks = media.info?.audio ?? [], names = new Map<string, number>();
  $("#audio-name").textContent = media.audioDelay && tracks.length ? ` ${signed(media.audioDelay, 2)}` : "";
  $("#audio-delay").textContent = signed(media.audioDelay, 2);
  $("#audio-list").replaceChildren(...tracks.map(t => {
    const b = document.createElement("button"), layout = { 1: "mono", 2: "stereo", 6: "5.1", 8: "7.1" }[t.channels] ?? `${t.channels} channels`;
    let label = `${languageName(t.language)}${t.name ? ` – ${t.name}` : ""} (${t.codec.toUpperCase()} ${layout})`;
    const n = (names.get(label) ?? 0) + 1;
    names.set(label, n);
    if (n > 1) label += ` ${n}`;
    b.type = "button"; b.setAttribute("role", "menuitemradio"); b.textContent = label; b.disabled = !t.canDecode;
    b.setAttribute("aria-checked", String(t.id === media.audioTrackId));
    b.addEventListener("click", () => { (audioMenu as any).hidePopover?.(); void media.setAudioTrack(t.id).then(refresh, () => {}); });
    return b;
  }), ...(tracks.length ? [] : [Object.assign(document.createElement("small"), { className: "menu-note", textContent: "This video has no sound." })]));
  for (const b of audioMenu.querySelectorAll<HTMLButtonElement>("[data-audio-delay]")) { const d = Number(b.dataset.audioDelay); b.disabled = !tracks.length || (d ? Math.abs(media.audioDelay + d) > AUDIO_DELAY_MAX + 1e-6 : !media.audioDelay); }
}
/** by: seconds more, 0: as the file has it. */
const moveSound = (by: number) => { media.audioDelay = by ? media.audioDelay + by : 0; };
for (const b of audioMenu.querySelectorAll<HTMLButtonElement>("[data-audio-delay]")) b.addEventListener("click", () => moveSound(Number(b.dataset.audioDelay)));
audioMenu.addEventListener("beforetoggle", refreshAudio);
for (const t of ["infochange", "audiodelaychange", "emptied"]) media.addEventListener(t, refreshAudio);

// --- chapters: a menu, the seek bar's own marks and names, Page Up and Page Down ---
const chaptersMenu = $("#chapters-menu"), playerStore = (document.querySelector("video-player") as any)?.store as { addTextTrack?(t: { kind: string; cues: { startTime: number; endTime?: number; text: string }[] }): string; removeTextTrack?(id: string): void } | undefined;
let chapterTrack: string | null = null;
/** The chapter playing at t; -1 before the first. */
const chapterAt = (t: number) => media.chapters.findLastIndex(c => c.time <= t + 0.05);
function refreshChapters() {
  const all = media.chapters, d = media.duration;
  $("#chapters-button").hidden = !all.length;
  if (chapterTrack) playerStore?.removeTextTrack?.(chapterTrack);
  chapterTrack = null;
  if (all.length && Number.isFinite(d)) chapterTrack = playerStore?.addTextTrack?.({ kind: "chapters", cues: [...(all[0].time > 1 ? [{ startTime: 0, endTime: all[0].time, text: "" }] : []), ...all.filter(c => c.time < d).map((c, k, l) => ({ startTime: c.time, endTime: l[k + 1]?.time ?? d, text: c.title }))] }) ?? null;
}
function toChapter(k: number) {
  const c = media.chapters[k];
  if (!c) return;
  media.seekExact(c.time);
  toast(c.title, 2000);
}
chaptersMenu.addEventListener("beforetoggle", e => {
  if ((e as ToggleEvent).newState !== "open") return;
  const now = chapterAt(media.currentTime);
  chaptersMenu.replaceChildren(...media.chapters.map((c, k) => {
    const b = document.createElement("button"), t = document.createElement("span"), n = document.createElement("span");
    b.type = "button"; b.setAttribute("role", "menuitemradio"); b.setAttribute("aria-checked", String(k === now));
    t.textContent = clockText(c.time); n.textContent = c.title;
    b.append(t, n);
    b.addEventListener("click", () => { (chaptersMenu as any).hidePopover?.(); toChapter(k); });
    return b;
  }));
});
for (const t of ["chapterschange", "durationchange"]) media.addEventListener(t, refreshChapters);

// --- a part again and again ---
const loopBand = Object.assign(document.createElement("div"), { className: "loop-band" }), band = new CSSStyleSheet();
band.replaceSync(".loop-band { position: absolute; top: 50%; height: 12px; translate: 0 -50%; border: solid oklch(82% 0.15 85); border-width: 0 2px; background: oklch(82% 0.15 85 / 0.28); pointer-events: none; min-width: 2px; } .loop-band[hidden] { display: none; }");
if (skinRoot) { skinRoot.adoptedStyleSheets = [...skinRoot.adoptedStyleSheets, band]; skinRoot.querySelector(".media-time-slider")?.append(loopBand); }
function refreshLoop() {
  const p = media.loopPart, d = media.duration;
  loopBand.hidden = !p || !Number.isFinite(d);
  if (p && Number.isFinite(d)) { loopBand.style.left = `${p.a / d * 100}%`; loopBand.style.width = p.b === null ? "0" : `${(p.b - p.a) / d * 100}%`; }
  $("#loop-name").textContent = !p ? "Repeat a part: start here" : p.b === null ? "Repeat a part: end here" : "Stop repeating";
  $("#loop-note").textContent = !p ? "Key: a, once at its start and once at its end." : p.b === null ? `From ${clockText(p.a)}. Key: a.` : `${clockText(p.a)} to ${clockText(p.b)}. Key: a.`;
}
/** Marks the start, then the end, then ends it (mpv's l; here l goes forward, as on YouTube). */
function markLoop() {
  const p = media.loopPart, t = media.currentTime;
  if (!p) { media.setLoop(t); toast("Repeat from here. Press a again where the part ends.", 4000); }
  else if (p.b !== null) { media.setLoop(null); toast("Repeating ended", 1500); }
  else if (!media.setLoop(p.a, t)) toast("Too short to repeat: press a a little later.", 3000);
  else { const q = media.loopPart!; toast(`Repeats ${clockText(q.a)} to ${clockText(q.b!)}. Press a to stop.`, 3000); if (t >= q.b! - 0.05 || t > q.a) media.seekExact(q.a); }
}
$("#loop-set").addEventListener("click", markLoop);
for (const t of ["loopchange", "durationchange", "emptied"]) media.addEventListener(t, refreshLoop);
refreshLoop();

// --- all keys on one page ---
const KEYS: [string, [string, string][]][] = [
  ["Playing", [["Space or K", "Play and pause"], ["← →", "Back and forward"], ["J, L", "The same"], ["0 to 9", "To 0% to 90% of the video"], ["Home, End", "To the start or the end"], [",  and  .", "One frame back, one on"], ["Page Up", "Next chapter"], ["Page Down", "This chapter again, or the one before"], ["A", "Repeat a part: its start, its end, stop"], ["< >", "Slower, faster"]]],
  ["Picture", [["F", "Full screen"], ["I", "Picture in picture (Native)"], ["+ −", "Zoom, also Ctrl + mouse wheel or pinch"], ["Shift + arrows", "Move the picture, also by dragging"], ["Backspace", "The whole picture, in the middle"], ["W", "Fill the player"], ["R, Shift + R", "Turn the picture right, left"], ["B", "Debanding (Hardware and Software)"], ["S", "Save this frame"], ["Shift + S", "Save it in SDR"]]],
  ["Sound and subtitles", [["↑ ↓", "Louder, quieter"], ["M", "Mute"], ["Shift + Z, X", "Sound earlier, later"], ["C", "Subtitles on and off"], ["Z, X", "Subtitles earlier, later"], ["?", "This page"]]],
];
const keysBox = $<HTMLDialogElement>("#keys");
function showKeys() {
  if (keysBox.open) { keysBox.close(); return; }
  if (!keysBox.childElementCount) {
    const h = document.createElement("h2"), all = document.createElement("div"), close = document.createElement("button");
    h.id = "keys-head"; h.textContent = "Keyboard shortcuts";
    all.className = "keys-groups";
    for (const [name, list] of KEYS) {
      const s = document.createElement("section"), t = document.createElement("h3"), dl = document.createElement("dl");
      t.textContent = name;
      for (const [k, what] of list) { const a = document.createElement("dt"), b = document.createElement("dd"); a.textContent = k; b.textContent = what; dl.append(a, b); }
      s.append(t, dl); all.append(s);
    }
    close.type = "button"; close.textContent = "Close"; close.autofocus = true;
    close.addEventListener("click", () => keysBox.close());
    keysBox.append(h, all, close);
  }
  for (const m of [menu, subsMenu, audioMenu, chaptersMenu, viewMenu]) (m as any).hidePopover?.();
  keysBox.showModal();
}
$("#keys-open").addEventListener("click", showKeys);
keysBox.addEventListener("keydown", e => { if (e.key === "?") keysBox.close(); e.stopPropagation(); }); // the player's keys rest meanwhile
keysBox.addEventListener("click", e => { if (e.target === keysBox) keysBox.close(); }); // beside it
keysBox.addEventListener("close", () => { if (app.dataset.state === "playing" && app.dataset.picking === undefined) focusPlayer(); });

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
  } else if (e.shiftKey && /^[zx]$/i.test(e.key)) { // the sound, as z and x the subtitles
    if (!media.info?.audio.length) return;
    moveSound(e.key.toLowerCase() === "z" ? -0.05 : 0.05);
    toast(`Audio delay ${signed(media.audioDelay, 2)}`, 1500);
  } else if (/^[zx]$/i.test(e.key)) { // as in mpv: subtitle delay
    media.subtitleDelay += e.key.toLowerCase() === "z" ? -0.1 : 0.1;
    toast(`Subtitle delay ${media.subtitleDelay > 0 ? "+" : ""}${media.subtitleDelay.toFixed(1)} s`, 1500);
  } else if (e.key === "b") { // as in mpv: debanding on and off
    media.deband = !media.deband;
    refresh();
    toast(`Debanding ${media.deband ? "on" : "off"}${media.path === "native" ? " (Hardware and Software only)" : ""}`, 1500);
  }
});

// --- view: zoom and pan, frame by frame, saving a frame ---
const viewMenu = $("#view-menu"), zoomText = () => `${Math.round(media.zoom * 100)}%`;
function refreshView() {
  const z = media.zoom, some = z > 1.0001, turn = media.rotation;
  $("#view-name").textContent = (turn ? ` ${turn}°` : "") + (some ? ` ${zoomText()}` : "");
  $("#view-turn").textContent = `${turn}°`;
  $<HTMLButtonElement>("#view-turn").disabled = !turn;
  $("#view-along").hidden = !turn;
  $("#view-along").setAttribute("aria-checked", String(media.subtitlesTurn));
  $("#view-zoom").textContent = zoomText();
  $("#view-fill").setAttribute("aria-checked", String(media.view.zoom === "fill"));
  for (const b of viewMenu.querySelectorAll<HTMLButtonElement>("[data-zoom]")) b.disabled = Number(b.dataset.zoom) > 1 ? z >= 7.999 : !some && !(b.dataset.zoom === "0" && offMiddle());
  $("#view-reset").hidden = !some && !offMiddle();
  app.toggleAttribute("data-zoomed", some);
}
for (const t of ["viewchange", "resize", "infochange"]) media.addEventListener(t, refreshView);
addEventListener("resize", refreshView);
viewMenu.addEventListener("beforetoggle", refreshView);
/** by: so many times what it is; 0: the whole picture. Close to the whole or the filling size it stops there. */
function zoomBy(by: number, x?: number, y?: number) {
  const z = media.zoom, to = by ? z * by : 1, stop = [1, media.fillZoom].find(s => s !== z && Math.abs(to / s - 1) < 0.04 && Math.sign(s - z) === Math.sign(to - z));
  media.zoomTo(stop ?? to, x, y);
}
const sayZoom = () => toast(media.view.zoom === "fill" ? `Fills the player (${zoomText()})` : `Zoom ${zoomText()}`, 1200);
const toggleFill = () => { media.view = { ...media.view, zoom: media.view.zoom === "fill" ? 1 : "fill", x: 0.5, y: 0.5 }; };
const whole = () => { media.view = { zoom: 1, x: 0.5, y: 0.5 }; }, offMiddle = () => (media.view.bar ?? 0.5) !== 0.5;
/** by degrees, or 0: as the file has it. Kept for this file, as its place is: a recording on its side stays upright. */
function rotate(by: number) {
  media.rotation = by ? media.rotation + by : 0;
  if (!place) return;
  const all = turns(), k = placeKey();
  delete all[k]; // the newest comes last
  if (media.rotation) all[k] = media.rotation;
  try { localStorage.setItem(TURNS_KEY, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-PLACES)))); } catch { /* private mode, or full */ }
}
for (const b of viewMenu.querySelectorAll<HTMLButtonElement>("[data-rotate]")) b.addEventListener("click", () => rotate(Number(b.dataset.rotate)));
$("#view-along").addEventListener("click", () => { media.subtitlesTurn = !media.subtitlesTurn; });
let steps = 0;
function stepFrame(dir: 1 | -1, held = false) { if (held && steps) return; steps++; void media.step(dir).finally(() => { steps--; }); } // a key held down: as fast as they come, none waiting
async function saveFrame(sdr = false) {
  try {
    const { png, time, hdr } = await media.snapshot({ sdr }), a = document.createElement("a"), t = Math.max(0, time), ms = String(Math.floor(t * 1000) % 1000).padStart(3, "0");
    a.download = `${$("#title").textContent!.replace(/\.\w{2,4}$/, "").replace(/[\\/:*?"<>|]/g, "_")} ${clockText(t).replaceAll(":", "-")}.${ms}.png`;
    a.href = URL.createObjectURL(png);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast(hdr ? "Frame saved to your downloads in HDR (Shift + S: in SDR)" : "Frame saved to your downloads", hdr ? 4000 : 2000);
  } catch (e) { toast(String((e as Error).message ?? e)); }
}
for (const b of viewMenu.querySelectorAll<HTMLButtonElement>("[data-zoom]")) b.addEventListener("click", () => { const by = Number(b.dataset.zoom); if (by) zoomBy(by); else whole(); });
for (const b of viewMenu.querySelectorAll<HTMLButtonElement>("[data-step]")) b.addEventListener("click", () => stepFrame(Number(b.dataset.step) as 1 | -1));
$("#view-fill").addEventListener("click", toggleFill);
$("#view-reset").addEventListener("click", whole);
$("#view-save").addEventListener("click", () => { (viewMenu as any).hidePopover?.(); void saveFrame(); });
addEventListener("keydown", e => {
  if (e.ctrlKey || e.altKey || e.metaKey || (e.target as HTMLElement)?.closest?.("input, select, textarea") || app.dataset.state !== "playing" || app.dataset.picking !== undefined) return;
  const arrow = e.shiftKey ? { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key] : undefined;
  if (e.key === "." || e.key === ",") stepFrame(e.key === "." ? 1 : -1, e.repeat); // as in mpv and on YouTube
  else if (e.key === "+" || e.key === "=" || e.key === "-") { zoomBy(e.key === "-" ? 0.8 : 1.25); sayZoom(); }
  else if (e.key === "Backspace") { if (media.zoom > 1 || offMiddle()) { whole(); sayZoom(); } }
  else if (e.key === "w" && !e.repeat) { toggleFill(); sayZoom(); }
  else if (e.key.toLowerCase() === "r" && !e.repeat) { if (!media.info?.video) return; rotate(e.shiftKey ? -90 : 90); toast(media.rotation ? `Turned by ${media.rotation}°` : "As the file has it", 1200); }
  else if (e.key.toLowerCase() === "a" && !e.repeat) markLoop();
  else if ((e.key === "PageUp" || e.key === "PageDown") && media.chapters.length) { // as in mpv: on; back to the start of this one, or, near it, of the one before
    const t = media.currentTime, k = chapterAt(t);
    if (e.key === "PageUp") toChapter(k + 1); else toChapter(Math.max(0, k > 0 && t - media.chapters[k].time < 3 ? k - 1 : k));
  }
  else if (e.key.toLowerCase() === "s" && !e.repeat) void saveFrame(e.shiftKey);
  else if (arrow && (media.zoom > 1 || media.barRoom > 1)) { const k = media.zoom > 1 ? 0.08 : -0.08; media.panBy(arrow[0] * media.clientWidth * k, arrow[1] * media.clientHeight * k); } // enlarged: looks that way; between its bars: goes that way
  else return;
  e.preventDefault();
});
const skin = document.querySelector<HTMLElement>("video-skin")!, inPlayer = (e: MouseEvent): [number, number] => { const r = media.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
skin.addEventListener("wheel", e => { // a touchpad's pinch comes as this too, in small steps
  if (!e.ctrlKey || app.dataset.state !== "playing") return;
  e.preventDefault(); // or the page would be zoomed
  const px = e.deltaY * (e.deltaMode ? 33 : 1);
  if (Math.abs(px) >= 50) zoomBy(px < 0 ? 1.25 : 0.8, ...inPlayer(e)); else media.zoomTo(media.zoom * Math.exp(-px * 0.01), ...inPlayer(e));
  sayZoom();
}, { passive: false });
// Dragging moves the enlarged picture, two fingers zoom it. The skin takes a press under 0.25 s for a click, moved or not: it does not get to see the end of a drag.
const held = new Map<number, [number, number]>();
let moved = false;
const onControl = (e: Event) => e.composedPath().some(x => x instanceof Element && x.matches("button, input, select, a, [role=slider], [role^=menu], [popover], .video-controls-primary, .video-controls-secondary"));
addEventListener("pointerdown", e => {
  if (e.button !== 0 || !e.composedPath().includes(skin) || onControl(e)) return;
  if (!held.size) moved = false;
  held.set(e.pointerId, inPlayer(e));
}, true);
addEventListener("pointermove", e => {
  const from = held.get(e.pointerId);
  if (!from) return;
  const to = inPlayer(e), other = [...held].find(([id]) => id !== e.pointerId)?.[1];
  if (other) {
    const apart = (p: [number, number]) => Math.max(20, Math.hypot(p[0] - other[0], p[1] - other[1]));
    moved = true;
    media.zoomTo(media.zoom * apart(to) / apart(from), (to[0] + other[0]) / 2, (to[1] + other[1]) / 2);
    media.panBy((to[0] - from[0]) / 2, (to[1] - from[1]) / 2);
  } else {
    // not zoomed it moves between its black bars, if it has any; a click that slips a little is still a click
    if (!moved && Math.hypot(to[0] - from[0], to[1] - from[1]) < (media.zoom > 1 ? 5 : 12)) return;
    if (!media.panBy(to[0] - from[0], to[1] - from[1]) && !moved) return;
    moved = true;
    app.dataset.panning = "";
  }
  held.set(e.pointerId, to);
}, true);
for (const t of ["pointerup", "pointercancel"] as const) addEventListener(t, e => {
  if (!held.delete(e.pointerId)) return;
  if (moved) e.stopPropagation();
  if (moved && offMiddle() && Math.abs(media.view.bar! - 0.5) * media.barRoom < 12) media.view = { ...media.view, bar: 0.5 }; // let go close to the middle: in the middle
  if (!held.size) delete app.dataset.panning;
}, true);

/** A short message in the notice area. */
function toast(text: string, ms = 6000, label = "", act = () => {}) {
  const div = document.createElement("div"), p = document.createElement("p");
  div.className = "notice"; div.dataset.level = "info"; p.textContent = text; div.append(p);
  if (label) { const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.addEventListener("click", () => { div.remove(); act(); }); div.append(b); }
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
  idle = setTimeout(() => { if (!media.paused && ![menu, subsMenu, audioMenu, chaptersMenu, viewMenu].some(m => m.matches(":popover-open"))) { app.dataset.idle = ""; media.subtitleLift = 0; } }, 2500);
}
for (const t of ["pointermove", "pointerdown", "keydown"]) addEventListener(t, awake);
for (const t of ["play", "pause"]) media.addEventListener(t, awake);

// --- keys, focus and fullscreen ---
// After a click the keys belong to the player again; who uses the keyboard stays where they are
let byPointer = false;
addEventListener("pointerdown", () => { byPointer = true; }, true);
addEventListener("keydown", () => { byPointer = false; }, true);
$("#bar").addEventListener("click", e => { if (byPointer && !(e.target as HTMLElement).closest("[popovertarget], [popover], select, #open")) focusPlayer(); });
notices.addEventListener("click", () => { if (byPointer) focusPlayer(); }); // its button is gone with the message
for (const m of [menu, subsMenu, audioMenu, chaptersMenu, viewMenu]) {
  const items = () => [...m.querySelectorAll<HTMLElement>("button:enabled, input:enabled:not([hidden])")];
  m.addEventListener("toggle", e => {
    if ((e as ToggleEvent).newState === "closed") { if (byPointer && !document.querySelector("dialog[open]")) focusPlayer(); return; }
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

// Direct links: ?src=/media/x.mkv&path=software&seek=exact&t=90
const q = new URLSearchParams(location.search);
const linkPath = q.get("path"), linkSrc = q.get("src");
if (q.get("seek")) { media.setAttribute("seek-mode", q.get("seek")!); refresh(); }
if (q.get("renderer") === "lean") media.setLean(true).catch(() => {});
if (linkPath === "native" || linkPath === "hardware" || linkPath === "software") media.setPath(linkPath).catch(() => {});
if (linkSrc) { const last = linkSrc.split("/").pop()!; let name = last; try { name = decodeURIComponent(last); } catch { /* shown as written */ } openUrl(linkSrc, name); if (Number(q.get("t")) > 0) media.currentTime = Number(q.get("t")); if (linkSrc.startsWith("/media/")) void library.then(list => { if (media.currentSrc.endsWith(linkSrc)) offerSubtitles(list.find(m => m.name === name)?.subs ?? []); }); }
if (q.has("calibrate")) void calibrate();
(globalThis as any).player = media; // for the console and the tests
