// Plays the shared ring and publishes the clock. Nothing here allocates or waits.
import { F, I, type RingBuffers } from "../core/shared.ts";

declare const currentFrame: number, sampleRate: number;
declare class AudioWorkletProcessor { constructor(); readonly port: MessagePort }
declare function registerProcessor(name: string, c: unknown): void;

const FADE = 128; // frames of fade-in and fade-out, against clicks

class RingPlayer extends AudioWorkletProcessor {
  i: Int32Array; f: Float64Array; data: Float32Array;
  channels: number; capacity: number;
  epoch = -1; running = 0; fadeIn = 0; alive = true;
  last: Float32Array;
  constructor(options: { processorOptions: RingBuffers }) {
    super();
    const o = options.processorOptions;
    this.i = new Int32Array(o.ctrl); this.f = new Float64Array(o.ctrl); this.data = new Float32Array(o.data);
    this.channels = o.channels; this.capacity = o.capacity;
    this.last = new Float32Array(o.channels);
    this.port.onmessage = () => { this.alive = false; };
  }
  publish(running: number, read: number, rendered: number) {
    const { i, f } = this;
    const media = f[F.Start] + (read / sampleRate) * f[F.Rate];
    Atomics.add(i, I.Seq, 1);
    f[F.AnchorCtx] = (currentFrame + rendered) / sampleRate;
    f[F.AnchorMedia] = media;
    if (running !== this.running) {
      if (running) f[F.RunStart] = media - (rendered / sampleRate) * f[F.Rate];
      Atomics.store(i, I.Running, running);
      this.running = running;
    }
    Atomics.add(i, I.Seq, 1);
  }
  /** Decays from the last output sample so that stopping never clicks. */
  fadeOut(out: Float32Array[], from: number) {
    const n = out[0].length;
    for (let c = 0; c < out.length; c++) {
      const s = this.last[c] ?? 0, o = out[c];
      if (s !== 0) for (let k = from; k < n; k++) o[k] = s * Math.max(0, 1 - (k - from + 1) / FADE);
    }
    this.last.fill(0);
  }
  process(_: Float32Array[][], outputs: Float32Array[][]) {
    const out = outputs[0], n = out[0].length, { i } = this;
    if (!this.alive) { this.fadeOut(out, 0); this.port.postMessage(0); return false; } // the engine closes the context now
    Atomics.add(i, I.Quanta, 1);
    const epoch = Atomics.load(i, I.Epoch);
    if (epoch !== this.epoch) {
      this.epoch = epoch; this.fadeIn = 0; this.running = 0;
      Atomics.add(i, I.Seq, 1);
      Atomics.store(i, I.Read, 0); Atomics.store(i, I.Ended, 0); Atomics.store(i, I.Running, 0);
      Atomics.store(i, I.Ack, epoch);
      Atomics.add(i, I.Seq, 1);
      this.fadeOut(out, 0);
      return this.alive;
    }
    const ready = Atomics.load(i, I.WriteEpoch) === epoch, playing = ready && Atomics.load(i, I.State) === 1;
    let read = Atomics.load(i, I.Read);
    if (!playing) {
      this.fadeIn = 0;
      this.fadeOut(out, 0);
      if (ready && this.running) {
        // stopping: keep the anchor at the last sample that was rendered
        Atomics.add(i, I.Seq, 1);
        Atomics.store(i, I.Running, 0); this.running = 0;
        Atomics.add(i, I.Seq, 1);
      } else if (ready && read === 0) this.publish(0, 0, 0);
      return this.alive;
    }
    const avail = Atomics.load(i, I.Write) - read, take = Math.min(n, Math.max(avail, 0)), { data, capacity, channels } = this;
    for (let c = 0; c < out.length; c++) {
      const o = out[c], base = Math.min(c, channels - 1) * capacity;
      for (let k = 0; k < take; k++) o[k] = data[base + ((read + k) % capacity)];
      if (this.fadeIn < FADE) for (let k = 0; k < take; k++) o[k] *= Math.min(1, (this.fadeIn + k + 1) / FADE);
      if (take) this.last[c] = o[take - 1];
    }
    this.fadeIn += take;
    read += take;
    Atomics.store(i, I.Read, read);
    if (take < n) {
      this.fadeOut(out, take);
      this.fadeIn = 0;
      if (Atomics.load(i, I.Eos)) Atomics.store(i, I.Ended, 1);
      else { if (this.running) Atomics.add(i, I.Underruns, 1); Atomics.add(i, I.UnderrunFrames, n - take); }
      if (take || this.running) this.publish(0, read, take);
    } else this.publish(1, read, n);
    return this.alive;
  }
}
registerProcessor("ring-player", RingPlayer);
