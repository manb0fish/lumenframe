// The decoder's pictures a render worker holds. They are closed before it ends: one left open may keep
// the graphics driver's memory for all of the decoder's (reported in round 67 for the lean renderer on AMD, one run each way).

export class OpenFrames {
  private open = new Set<VideoFrame>();
  add(f: VideoFrame | undefined) { if (f) this.open.add(f); }
  /** f has been closed. */
  drop(f: VideoFrame | undefined) { if (f) this.open.delete(f); }
  /** The worker ends: closes what still comes, waits for the GPU to be done with the rest (not for long), closes that too. */
  async end(port: MessagePort | undefined, device: GPUDevice | undefined, limitMs = 500) {
    if (port) port.onmessage = ({ data }) => (data.frame as VideoFrame | undefined)?.close();
    if (device && this.open.size) await Promise.race([device.queue.onSubmittedWorkDone().catch(() => {}), new Promise(r => setTimeout(r, limitMs))]);
    for (const f of this.open) f.close();
    this.open.clear();
  }
}
