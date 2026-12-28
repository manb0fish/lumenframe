// How often the player's controls read the playback time. Video.js (@videojs/core 10.7) does it at every refresh of the
// display and then writes every control anew, hidden or not: about 2 ms of style and layout a refresh, a quarter of a core at 45 Hz.
// The build puts this in place of its nextFrame (vite.config.ts), which nothing else uses.

/** ms until the time is worth reading again: a pixel of the slider or a new second while the controls show, 4 times a second while not. */
function wait(): number {
  if ((globalThis as { __lumenframeTest?: { controlsEveryFrame?: boolean } }).__lumenframeTest?.controlsEveryFrame) return 0;
  const video = document.querySelector("precision-video"), root = document.querySelector("video-skin")?.shadowRoot;
  if (!video || !root) return 0;
  if (!root.querySelector(".video-controls-content")?.hasAttribute("data-visible")) return 250;
  const px = (root.querySelector("media-time-slider")?.clientWidth || 1000) * devicePixelRatio, second = 1 - video.currentTime % 1;
  return Math.min(250, 1000 * Math.min(video.duration / px, second) / video.playbackRate) || 0; // NaN: no duration yet
}

/** Video.js's nextFrame: calls back before a coming refresh, unless cancelled. */
export function nextFrame(callback: () => void): () => void {
  const ms = wait();
  let frame = 0;
  const timer = ms < 20 ? 0 : setTimeout(() => { frame = requestAnimationFrame(callback); }, ms);
  if (!timer) frame = requestAnimationFrame(callback);
  return () => { clearTimeout(timer); cancelAnimationFrame(frame); };
}
