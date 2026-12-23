// Video frames as external textures, and the memory Chrome keeps for them.

const LIMIT = 512, STEP = 8 << 20, MAX = 48;
let mark: WeakRef<GPUExternalTexture> | null = null, since = 0, collecting = false;

/**
 * device.importExternalTexture, counted. For each one Dawn makes a small uniform buffer, which takes 64 KB on Direct3D 12 and
 * is freed only when the GPUExternalTexture is garbage collected: there is no destroy(), and neither expiring nor closing the
 * frame frees it (measured: 64 KB each on an RX 6600 XT, 66 KB on the test VM). A worker makes little garbage, and V8 does not
 * know of the GPU's: about 430 were alive at a time at 23.976 fps, up to 950 while the window was resized, 1800 at 60 fps
 * without the frame queue (115 MB, which Dawn then keeps for reuse). So once LIMIT (32 MB) were made since the last full
 * collection, one is brought about.
 */
export function importExternal(device: GPUDevice, source: VideoFrame): GPUExternalTexture {
  const t = device.importExternalTexture({ source });
  if (!mark || (since % 32 === 0 && !mark.deref())) { mark = new WeakRef(t); since = 0; } // the oldest is gone: a collection ran by itself
  if (++since >= LIMIT && !collecting) collect();
  return t;
}

/**
 * Buffers count towards the next full collection, so a few are made, never touched, and held until one has run: 56 to 256 MB of
 * address space for 0.2 to 1 s, no gap over 9 ms (test VM). Buffers dropped at once go in the quick collections and bring about
 * none; much larger ones do not work reliably. A plain object's WeakRef would be cleared by the quick ones too.
 */
function collect() {
  const held: ArrayBuffer[] = [], seen = mark!;
  collecting = true;
  const step = () => {
    let more = held.length < MAX && !!seen.deref();
    if (more) try { held.push(new ArrayBuffer(STEP)); } catch { more = false; } // no room: again after LIMIT more
    if (more) { setTimeout(step, 30); return; }
    collecting = false; mark = null;
  };
  setTimeout(step, 0);
}
