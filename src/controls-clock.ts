// When the player's controls are written. Video.js (@videojs/core 10.7) reads the playback time at every refresh of the display and
// what is buffered at every "progress", and writes every control anew each time, hidden or not: about 2 ms of style and layout.
// Each write is also a picture of the page between those of the video, which can push a frame to the next refresh (round 66).
// So: nothing while the controls are hidden, and while they show one write for a pixel of the slider or a new second.
// The build puts these in place of Video.js's own (vite.config.ts).

const everyFrame = () => !!(globalThis as { __lumenframeTest?: { controlsEveryFrame?: boolean } }).__lumenframeTest?.controlsEveryFrame;
/** Changes that came while a write was due: read along with the time. */
const late = new Set<() => void>(); let waiting = false;
const catchUp = () => { waiting = false; const all = [...late]; late.clear(); for (const f of all) f(); };

/** ms until the slider moves a pixel or the clock a second. */
function wait(video: HTMLMediaElement, root: ShadowRoot): number {
  const px = (root.querySelector("media-time-slider")?.clientWidth || 1000) * devicePixelRatio, second = 1 - video.currentTime % 1;
  return 1000 * Math.min(video.duration / px, second) / video.playbackRate || 0; // NaN: no duration yet
}

/** Video.js's nextFrame, which only its time uses: calls back before a coming refresh, unless cancelled. While the controls are hidden: once they show. */
export function nextFrame(callback: () => void): () => void {
  const video = document.querySelector<HTMLMediaElement>("precision-video"), root = document.querySelector("video-skin")?.shadowRoot, controls = root?.querySelector(".video-controls-content");
  let frame = 0, timer: ReturnType<typeof setTimeout> | undefined, shown: MutationObserver | undefined;
  const call = () => { catchUp(); callback(); }, next = () => { frame = requestAnimationFrame(call); };
  if (!video || !root || !controls || everyFrame()) next();
  else {
    waiting = true;
    if (!controls.hasAttribute("data-visible")) {
      shown = new MutationObserver(() => { if (controls.hasAttribute("data-visible") || !controls.isConnected) { shown!.disconnect(); call(); } });
      shown.observe(controls, { attributeFilter: ["data-visible"] });
    } else {
      const ms = wait(video, root);
      if (ms < 20) next(); else timer = setTimeout(next, ms);
    }
  }
  return () => { clearTimeout(timer); cancelAnimationFrame(frame); shown?.disconnect(); catchUp(); };
}

/** For "progress": reads the state now, or with the time if that is about to be read. */
export const withTime = (sync: () => void) => () => { if (waiting) late.add(sync); else sync(); };
