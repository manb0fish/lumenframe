import "@videojs/html/video/player";
import "@videojs/html/video/skin";
import "./player/media.ts";
import type { Notice, PathId } from "./core/engine.ts";
import type { MediaInfo } from "./io/probe.ts";

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const app = $("#app"), media = document.querySelector("precision-video")!, notices = $("#notices"), statsBox = $("#stats"), menu = $("#path-menu"), audioSelect = $<HTMLSelectElement>("#audio-track");
// The skin blurs its controls as they hide (filter: blur on layers over the video). On the test machine the frame at that
// moment took 47 to 96 ms in 7 of 25 runs, never over 32 ms without the blur. The fade and the slide stay.
const noHideBlur = new CSSStyleSheet();
noHideBlur.replaceSync(".media-skin { --media-hidden-blur: 0px; --media-hidden-popup-blur: 0px; }");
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
}
function openUrl(url: string, name: string) { opened(name); media.src = url; media.play().catch(() => {}); }
function openFile(f: File) { opened(f.name); media.srcObject = f; media.play().catch(() => {}); }
$("#open").addEventListener("click", () => { if (app.dataset.picking !== undefined) delete app.dataset.picking; else { app.dataset.picking = ""; media.pause(); } });
$<HTMLInputElement>("#file").addEventListener("change", e => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) openFile(f); });
addEventListener("dragover", e => { e.preventDefault(); app.dataset.drop = ""; });
addEventListener("dragleave", e => { if (!e.relatedTarget) delete app.dataset.drop; });
addEventListener("drop", e => { e.preventDefault(); delete app.dataset.drop; const f = e.dataTransfer?.files[0]; if (f) openFile(f); });
addEventListener("keydown", e => { if (e.key === "Escape") delete app.dataset.picking; });
fetch("/media.json").then(r => r.ok ? r.json() : []).then((list: { name: string; size: number }[]) => {
  $("#library").replaceChildren(...list.map(m => {
    const li = document.createElement("li"), b = document.createElement("button"), n = document.createElement("span"), s = document.createElement("span");
    n.textContent = m.name;
    s.textContent = m.size > 1e9 ? `${(m.size / 1e9).toFixed(1)} GB` : `${(m.size / 1e6).toFixed(0)} MB`;
    b.type = "button";
    b.append(n, s);
    b.addEventListener("click", () => openUrl("/media/" + encodeURIComponent(m.name), m.name));
    li.append(b);
    return li;
  }));
}).catch(() => {});

// --- paths ---
function choose(p: PathId) { (menu as any).hidePopover?.(); notices.replaceChildren(); media.setPath(p).catch(() => {}); }
for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-path]")) b.addEventListener("click", () => choose(b.dataset.path as PathId));
const leanToggle = $<HTMLButtonElement>("#lean-toggle");
leanToggle.addEventListener("click", () => { (menu as any).hidePopover?.(); media.setLean(!media.lean).then(refresh, () => {}); });
function refresh() {
  const s = media.support;
  $("#path-name").textContent = NAMES[media.path] + (media.lean && media.path !== "native" ? " (low GPU memory)" : "");
  leanToggle.setAttribute("aria-checked", String(media.lean));
  for (const b of menu.querySelectorAll<HTMLButtonElement>("[data-path]")) {
    const id = b.dataset.path as PathId;
    b.setAttribute("aria-checked", String(id === media.path));
    b.disabled = !s[id].ok;
    b.title = s[id].ok ? "" : s[id].reason;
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

// --- idle: hide our bar like the player's own controls ---
let idle: ReturnType<typeof setTimeout>;
function awake() {
  delete app.dataset.idle;
  clearTimeout(idle);
  idle = setTimeout(() => { if (!media.paused && !menu.matches(":popover-open")) app.dataset.idle = ""; }, 2500);
}
for (const t of ["pointermove", "pointerdown", "keydown"]) addEventListener(t, awake);
for (const t of ["play", "pause"]) media.addEventListener(t, awake);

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
    `frames    shown ${r.shown ?? "-"}  dropped ${r.dropped ?? "-"}  queue ${r.queue ?? "-"}`,
  ];
  if (r.vsyncMs) lines.push(`display   ${(1000 / r.vsyncMs).toFixed(1)} Hz  upload ${r.uploadMs.toFixed(1)} ms`);
  if (d) lines.push(`decoder   ${d.decoded} frames  ${d.busyMs ? `${(d.decoded / d.busyMs * 1000).toFixed(0)} fps capacity  ` : ""}${d.wasmMB ? `${d.wasmMB.toFixed(0)} MB${d.wasmUsedMB ? ` (${d.wasmUsedMB.toFixed(0)} in use, ${d.frameBuffers} pictures)` : ""}` : ""}`);
  if (a.sampleRate) lines.push(`audio     ${a.sampleRate} Hz ${a.channels}ch  latency ${(a.latency * 1000).toFixed(0)} ms  underruns ${a.underruns}`);
  if (r.map) lines.push(`tone map  peak ${(r.map.inputMax).toFixed(3)} PQ -> ${r.map.outputMax.toFixed(3)} PQ  exposure ${r.map.exposure.toFixed(3)}`);
  for (const e of r.errors ?? []) lines.push(`gpu       ${e.slice(0, 120)}`);
  statsBox.textContent = lines.join("\n");
}, 500);

// Direct links: ?src=/media/x.mkv&path=software
const q = new URLSearchParams(location.search);
const linkPath = q.get("path"), linkSrc = q.get("src");
if (q.get("renderer") === "lean") media.setLean(true).catch(() => {});
if (linkPath === "native" || linkPath === "hardware" || linkPath === "software") media.setPath(linkPath).catch(() => {});
if (linkSrc) { const last = linkSrc.split("/").pop()!; let name = last; try { name = decodeURIComponent(last); } catch { /* shown as written */ } openUrl(linkSrc, name); }
(globalThis as any).player = media; // for the console and the tests
