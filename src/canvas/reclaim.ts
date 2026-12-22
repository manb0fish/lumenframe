// Lets the browser clean up after a resize.

const STEP = 8 << 20, MAX = 48, SETTLE = 1000;
let timer: ReturnType<typeof setTimeout> | undefined;

/**
 * Call at every change of the output's size. On Direct3D, GPU memory from before a resize stays until this worker's garbage is
 * collected, which its few small objects bring about rarely: each time a window was made small and large again added 5 to 27
 * MB (RX 6600 XT; with this, under 1 MB in the lean renderer and up to 2 in the standard one, and no more dropped frames). What holds
 * it is not known: the worker's own textures and buffers are all destroyed by then, a bare WebGPU canvas does not show it, and
 * drawing without the frame queue does.
 * Buffers count towards the next full collection, so a few are made, never touched, and held until one has run: 56 to 256 MB of
 * address space for 0.2 to 1 s, no gap over 9 ms (test VM). Buffers dropped at once go in the quick collections and bring about
 * none. mark: makes a small WebGPU object, to see the collection by (the quick ones clear a plain object's WeakRef too).
 */
export function reclaimSoon(mark: () => object) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const seen = new WeakRef(mark()), held: ArrayBuffer[] = [];
    const step = () => {
      if (held.length >= MAX || !seen.deref()) return;
      try { held.push(new ArrayBuffer(STEP)); } catch { return; } // no room: not worth more
      timer = setTimeout(step, 30);
    };
    timer = setTimeout(step, 0); // the mark is held until this task ends
  }, SETTLE);
}
