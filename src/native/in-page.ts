// Chrome on Windows shows a <video> on a display plane of its own (DirectComposition; a hardware overlay where the GPU and
// display offer one) unless something with a backdrop filter lies over it; then it draws the video into the page, at any
// opacity of that element (components/viz/service/display/dc_layer_overlay.cc: DC_LAYER_FAILED_BACKDROP_FILTERS).
//
// On its own plane the video and the page reach the screen separately. A film's animated ASS signs drawn by the page, at
// 60 Hz (rounds 49-51, the page drawing every sign for the frame Chrome expected on screen): with the video on its own
// plane the signs drifted a refresh off their frames for part of the run in 4 of 10 runs, drawn into the page in none of
// 18. Both ways some runs had every sign a refresh off throughout (4 of 10, 4 of 18), which this does not change.
// HDR: with Windows HDR off Chrome draws a PQ video into the page anyway (round 51); with it on, on its own plane
// DirectComposition would convert it instead of Chrome's compositor, untested, so it stays in the page as it always was.
// So while the page draws ASS, or the video is HDR, a 1-pixel element with an identity backdrop filter at the picture's
// centre (in the picture whatever its shape) keeps the video in the page: on the test VM one tiny layer, 0.1-0.4 ms a
// frame. Other video gets its plane (round 51: the same cadence; colour on 136 matched frames within half a level on
// average, 0.7% of pixels, at sharp coloured edges, off by more than 2).

/** Keeps the video drawn into the page until the returned function is called. */
export function keepInPage(host: HTMLElement): () => void {
  const el = document.createElement("div");
  el.className = "in-page";
  el.style.cssText = "position:absolute;left:50%;top:50%;width:1px;height:1px;pointer-events:none;backdrop-filter:opacity(1)";
  host.append(el);
  return () => el.remove();
}
