import { expect, test } from "vitest";
import { OpenFrames } from "../../src/canvas/open-frames.ts";

const frame = () => { const f = { closed: 0, close() { this.closed++; } }; return f as typeof f & VideoFrame; };
const gpu = (done: Promise<undefined>) => ({ queue: { onSubmittedWorkDone: () => done } }) as unknown as GPUDevice;

test("the frames a worker still holds are closed when it ends, once the GPU is done", async () => {
  const o = new OpenFrames(), held = frame(), back = frame(), late = frame(), port = {} as MessagePort;
  let finish!: () => void;
  o.add(held); o.add(back); o.add(undefined); back.close(); o.drop(back);
  const ended = o.end(port, gpu(new Promise(r => { finish = () => r(undefined); })));
  port.onmessage!({ data: { type: "frame", frame: late } } as MessageEvent);
  port.onmessage!({ data: { type: "eos" } } as MessageEvent);
  await Promise.resolve();
  expect([held.closed, late.closed]).toEqual([0, 1]); // one that still comes: at once
  finish(); await ended;
  expect([held.closed, back.closed]).toEqual([1, 1]);
});
test("a GPU that hangs, was lost or was never there does not keep them", async () => {
  for (const make of [() => gpu(new Promise(() => {})), () => gpu(Promise.reject(new Error("lost"))), () => undefined]) { // made in turn: a rejection must not wait unhandled
    const o = new OpenFrames(), f = frame(); o.add(f); await o.end(undefined, make(), 20); expect(f.closed).toBe(1);
  }
});
