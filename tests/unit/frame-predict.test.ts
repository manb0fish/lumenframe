import { describe, expect, it } from "vitest";
import { FramePredictor } from "../../src/native/frame-predict.ts";

/**
 * Chrome's compositor on a steady display: each refresh shows the frame whose time the media clock has reached by the middle
 * of that refresh; requestVideoFrameCallback reports each new frame with that refresh's time. Returns the predictor fed with
 * the frames up to time `upto` (ms) and the true frame on screen at any refresh.
 */
function display(fps: number, hz: number, upto: number, phase = 0.37) {
  const vs = 1000 / hz, fd = 1 / fps, p = new FramePredictor();
  for (let t = 0; t < 2000; t += vs) p.tick(t);
  const onScreen = (k: number) => Math.floor(((k + 0.5) * vs / 1000 + phase * fd) / fd) * fd; // media time of refresh k's frame
  let last = NaN;
  for (let k = 0; k * vs <= upto; k++) { const m = onScreen(k); if (m !== last) { p.presented(m, k * vs); last = m; } }
  return { p, vs, fd, onScreen };
}

describe("the frame Chrome shows at a refresh (native path)", () => {
  for (const [fps, hz] of [[24, 120], [24000 / 1001, 120], [24000 / 1001, 60], [25, 60], [30, 144], [60, 60]]) {
    it(`${fps.toFixed(3)} fps at ${hz} Hz: the next 6 refreshes`, () => {
      const upto = 3000, { p, vs, onScreen } = display(fps, hz, upto), k0 = Math.floor(upto / vs);
      let wrong = 0;
      for (let k = k0; k <= k0 + 6; k++) if (!(Math.abs(p.at(k * vs, 1) - onScreen(k)) <= 1e-9)) wrong++;
      expect(wrong).toBe(0);
    });
  }
  it("over 20 s, 1 to 3 refreshes ahead: right almost always (the frame last reported: 29 to 83% wrong)", () => {
    for (const [fps, hz] of [[24, 120], [24000 / 1001, 120], [24000 / 1001, 60], [30000 / 1001, 60], [24, 165]]) {
      const vs = 1000 / hz, fd = 1 / fps, onScreen = (k: number) => Math.floor(((k + 0.5) * vs / 1000 + 0.37 * fd) / fd) * fd, p = new FramePredictor();
      for (let t = 0; t < 2000; t += vs) p.tick(t);
      let last = NaN, wrong = 0, n = 0;
      for (let k = 0; k * vs <= 20000; k++) {
        const m = onScreen(k);
        if (m !== last) { p.presented(m, k * vs); last = m; }
        if (k * vs >= 1000) for (let j = 1; j <= 3; j++) { n++; if (!(Math.abs(p.at((k + j) * vs, 1) - onScreen(k + j)) <= 1e-9)) wrong++; }
      }
      expect(wrong / n).toBeLessThan(0.005);
    }
  });
  it("a callback a refresh late does not stop the predictions", () => {
    const vs = 1000 / 120, fd = 1 / 24, p = new FramePredictor();
    for (let t = 0; t < 2000; t += vs) p.tick(t);
    for (let n = 0; n < 40; n++) p.presented(n * fd, n * 5 * vs + (n === 30 ? vs : 0));
    expect(p.at(40 * 5 * vs, 1)).toBeCloseTo(40 * fd, 9);
    expect(p.at(40 * 5 * vs - vs / 2, 1)).toBeCloseTo(39 * fd, 9);
  });
  it("frames shown at uneven times: nothing predicted (the frame last reported is used)", () => {
    const vs = 1000 / 60, fd = 1001 / 24000, p = new FramePredictor(), gaps = [3, 2, 4, 2, 3, 5, 2, 3, 2, 4, 1, 3, 3, 2];
    for (let t = 0; t < 2000; t += vs) p.tick(t);
    let e = 0;
    for (let n = 0; n < gaps.length; n++) { e += gaps[n] * vs; p.presented(n * fd, e); }
    expect(p.at(e + vs, 1)).toBeNaN();
  });
  it("the clock stopped and went on (a wait for data, a frame shown while paused): predicts again within a second", () => {
    // round 39: the frame shown while paused after a seek held predictions off for 1.3 s after each resume (the engine no
    // longer reports such frames, and starts anew on a wait for data: this is the predictor's own guard)
    for (const [fps, hz] of [[24, 120], [24000 / 1001, 60], [24, 144]]) for (const [gap, paused] of [[60, true], [12, true], [60, false], [12, false], [4, false]] as const) {
      // stops in refreshes: of the clock, 4 or more (the guard needs over 3.5; shorter ones: the engine starts anew on a wait
      // for data); on a paused frame, which is on no clock, 12 or more (the engine no longer reports those frames)
      const vs = 1000 / hz, fd = 1 / fps, p = new FramePredictor(), g = gap * vs / 1000, stop = paused ? 0 : 1;
      for (let t = 0; t < 2000; t += vs) p.tick(t);
      // the media clock at refresh k, stopped for the gap from `stop` s (paused: from the start, its frame shown at refresh 0)
      const clock = (k: number) => { const t = (k + 0.5) * vs / 1000 + 0.37 * fd; return t < stop ? t : t < stop + g ? stop : t - g; };
      const onScreen = (k: number) => Math.floor(clock(k) / fd) * fd;
      let last = NaN, wrong = 0, n = 0;
      for (let k = 0; k * vs <= (stop + g + 3) * 1000; k++) {
        const m = onScreen(k);
        if (m !== last) { p.presented(m, k * vs); last = m; }
        // from a second after the clock went on
        if ((k + 0.5) * vs / 1000 >= stop + g + 1) for (let j = 1; j <= 3; j++) { n++; if (!(Math.abs(p.at((k + j) * vs, 1) - onScreen(k + j)) <= 1e-9)) wrong++; }
      }
      expect(wrong / n, `${fps.toFixed(3)} fps at ${hz} Hz, the clock stopped ${gap} refreshes${paused ? " on a paused frame" : ""}`).toBeLessThan(0.005);
    }
  });
  it("a hiccup (a frame shown late, or up to 3 reports late): predicts again at once", () => {
    // round 41 (a film at 23.976 fps on 120 Hz): one such report stopped the predictions for 0.6 to 1.2 s (until it was
    // dropped, or a new run grew 16 frames long); here at most 0.1 s after a stall, 0.15 s after late reports (the predictor
    // of round 41: up to 1.4 s)
    const vsMissed = (fps: number, hz: number, o: { k0?: number; H?: number; late?: number[]; L?: number }) => {
      const vs = 1000 / hz, fd = 1 / fps, p = new FramePredictor(), k0 = o.k0 ?? Infinity, H = o.H ?? 0;
      for (let t = 0; t < 2000; t += vs) p.tick(t);
      // refresh k shows the frame the clock has reached by its middle, but during a stall of H refreshes from k0, the one before
      const shown: number[] = [];
      for (let k = 0; k * vs <= 6000; k++) shown.push(k >= k0 && k < k0 + H ? shown[k0 - 1] : Math.floor(((k + 0.5) * vs / 1000 + 0.37 * fd) / fd));
      const reports: [number, number][] = [];
      for (let k = 0; k < shown.length; k++) if (shown[k] !== reports.at(-1)?.[0]) reports.push([shown[k], k]);
      let next = 0, missed = 0;
      for (let k = 0; k < shown.length - 4; k++) {
        for (; next < reports.length && reports[next][1] <= k; next++) {
          const [n, kn] = reports[next];
          p.presented(n * fd, (kn + (o.late?.includes(n) ? o.L ?? 1 : 0)) * vs);
        }
        if (k * vs >= 3000) for (let j = 1; j <= 3; j++) if (!(Math.abs(p.at((k + j) * vs, 1) - shown[k + j] * fd) <= 1e-9)) missed++;
      }
      return missed / 3 * vs;
    };
    for (const [fps, hz] of [[24, 120], [24000 / 1001, 120], [24000 / 1001, 60], [24000 / 1001, 144]]) {
      for (const H of [2, 3, 4, 6, 8]) for (let s = 0; s < 6; s++) expect(vsMissed(fps, hz, { k0: Math.round(4000 * hz / 1000) + s, H }), `${fps.toFixed(3)} fps at ${hz} Hz, a stall of ${H} refreshes`).toBeLessThan(H * 1000 / hz + 100);
      for (const J of [1, 2, 3]) for (const L of [1, 2, 3]) if (L < hz / fps - 1) {
        const late = Array.from({ length: J }, (_, i) => Math.round(4 * fps) + i);
        expect(vsMissed(fps, hz, { late, L }), `${fps.toFixed(3)} fps at ${hz} Hz, ${J} reports ${L} refreshes late`).toBeLessThan(150);
      }
    }
  });
  it("Chrome's cadence (round 42): a frame held a cadence longer, a refresh more at 60 Hz, a frame dropped: predicts on", () => {
    // frames on a fixed cadence until the next cycle would start over 25 ms (60 Hz: 10) before or after its media time,
    // then one held a cadence (60 Hz: a refresh) longer, or one dropped; media times in whole ms (Matroska), display times
    // up to 0.8 ms off. Round 42 on real hardware: 0.75 s without predictions after each hold (every 34 s at 120 Hz), 1 s
    // after each refresh more (every 18 s at 60 Hz); the predictor of round 42 here: 0.75 to 1.25 s
    for (const o of [
      { hz: 120.03, fps: 24000 / 1001, cad: [5], hold: 5, D: 25 }, { hz: 119.88, fps: 24, cad: [5], hold: 5, D: 25 },
      { hz: 60, fps: 24000 / 1001, cad: [3, 2], hold: 1, D: 10 }, { hz: 144, fps: 24000 / 1001, cad: [6], hold: 6, D: 25 },
    ]) {
      const vs = 1000 / o.hz, fdMs = 1000 / o.fps, L = o.cad.length, start: number[] = [], idx: number[] = [];
      let R = 0, k = 0, c = 0, changes = 0, seed = 5;
      const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, mq = (i: number) => Math.round(i * fdMs) / 1000;
      while (R * vs < 120000) {
        start.push(R); idx.push(k);
        let len = o.cad[c % L];
        if (c % L === L - 1 && (R + len) * vs - Math.round((k + 1) * fdMs) < -o.D) { len += o.hold; changes++; }
        c++; R += len; k++;
        if (c % L === 0) while (R * vs - Math.round(k * fdMs) > o.D) { k++; changes++; }
      }
      const onScreen = (j: number) => { let i = start.length - 1; while (start[i] > j) i--; return mq(idx[i]); };
      const p = new FramePredictor();
      for (let t = -2000; t < 0; t += vs) p.tick(t);
      let next = 0, run = 0, longest = 0, early = 0, late = 0;
      for (let j = 0; j < R - 10; j++) {
        p.tick(j * vs);
        for (; next < start.length && start[next] <= j; next++) p.presented(mq(idx[next]), start[next] * vs + (rnd() * 2 - 1) * 0.8);
        if (j * vs < 2000) continue;
        const x = p.at((j + 1) * vs, 1), t = onScreen(j + 1);
        if (Number.isNaN(x)) longest = Math.max(longest, ++run * vs); else { run = 0; if (x > t + 0.01) early++; else if (x < t - 0.01) late++; }
      }
      const what = `${o.fps.toFixed(3)} fps at ${o.hz} Hz, ${changes} changes`;
      expect(changes, what).toBeGreaterThanOrEqual(3);
      expect(longest, what).toBeLessThan(100);
      // the frame before a hold: shown a cadence longer than predicted (nothing tells when Chrome will hold one)
      expect(early, what).toBeLessThanOrEqual(7 * changes);
      expect(late, what).toBeLessThanOrEqual(changes);
    }
  });
  it("stutters on a steady cadence display (round 44: two frames held 12 and 14 refreshes, or one held and caught up)", () => {
    // 120.03 Hz, 23.976 fps on a cadence of 5; frame steps [refreshes, frames advanced] at 20 s. Round 44's predictor: 0.86
    // and 1.4 s without predictions on real hardware, 0.33 to 1.08 s here (only one change of level could be moved back)
    const vs = 1000 / 120.03, fdMs = 1001 / 24, mt = (n: number) => Math.round(n * fdMs) / 1000;
    for (const steps of [[[12, 1], [14, 1]], [[18, 1], [12, 1]], [[18, 1], [5, 1], [5, 1], [5, 1], [5, 3]], [[9, 1], [16, 1]]]) {
      const shown: [number, number][] = [];
      let k = 0, i = 0;
      while (k * vs < 20000) { shown.push([k, i]); k += 5; i++; }
      for (const [dk, di] of steps) { shown.push([k, i]); k += dk; i += di; }
      while (k * vs < 24000) { shown.push([k, i]); k += 5; i++; }
      const p = new FramePredictor();
      for (let t = -2000; t < 0; t += vs) p.tick(t);
      let next = 0, run = 0, longest = 0;
      for (let j = 0; j < shown.at(-1)![0] - 10; j++) {
        p.tick(j * vs);
        for (; next < shown.length && shown[next][0] <= j; next++) p.presented(mt(shown[next][1]), shown[next][0] * vs);
        if (Number.isNaN(p.at((j + 1) * vs, 1)) && j * vs > 20000) longest = Math.max(longest, ++run * vs); else run = 0;
      }
      expect(longest, JSON.stringify(steps)).toBeLessThan(300);
    }
  });
  it("a hiccup a second after playing starts, refreshes regular: steady already (round 45: 1.2 s without predictions)", () => {
    const vs = 1000 / 120.03, fdMs = 1001 / 24, mt = (n: number) => Math.round(n * fdMs) / 1000;
    for (const at of [20, 25, 30]) {
      const shown: [number, number][] = [];
      let k = 0, i = 0;
      while (i < at) { shown.push([k, i]); k += 5; i++; }
      shown.push([k, i]); k += 7; i++; // a frame held 7 refreshes
      while (k * vs < 5000) { shown.push([k, i]); k += 5; i++; }
      const p = new FramePredictor();
      for (let t = -2000; t < 0; t += vs) p.tick(t);
      let next = 0, run = 0, longest = 0;
      for (let j = 0; j < shown.at(-1)![0] - 10; j++) {
        p.tick(j * vs);
        for (; next < shown.length && shown[next][0] <= j; next++) p.presented(mt(shown[next][1]), shown[next][0] * vs);
        if (Number.isNaN(p.at((j + 1) * vs, 1)) && j > 5 * (at - 2)) longest = Math.max(longest, ++run * vs); else run = 0;
      }
      expect(longest, `held at frame ${at}`).toBeLessThan(200);
    }
  });
  it("after a seek on a display already steady: predicts again from the 6th frame, the one shown before the clock ran left out", () => {
    // the seek: the clock stops for 6 refreshes, the frame at the new place shows 2 refreshes after the seek, before the
    // clock runs on from there (test VM: its report 56 to 93 ms below the ones after it), then frames by the clock. Round
    // 43 waited for 16 frames (0.7 s), following the frame last reported meanwhile: here 10 to 29% of the first second's
    // rendering frames with a subtitle for the wrong frame; now 4 to 13%
    for (const [fps, hz] of [[24, 120], [24000 / 1001, 60], [24000 / 1001, 144], [24, 165], [25, 60]]) {
      const vs = 1000 / hz, fd = 1 / fps;
      let wrong = 0, early = 0, n = 0;
      for (let trial = 0; trial < 8; trial++) {
        const p = new FramePredictor(), K = Math.round(20000 / vs) + 3 * trial, m1 = 300 + 7.77 * trial;
        for (let t = -2000; t < 0; t += vs) p.tick(t);
        const byClock = (k0: number, m0: number, k1: number) => {
          const out: [number, number][] = [];
          for (let i = Math.ceil(m0 / fd - 1e-9), k = k0; k < k1; i++) {
            while ((k + 0.5) * vs < k0 * vs + (i * fd - m0) * 1000) k++;
            if (!out.length || k > out.at(-1)![0]) out.push([k, i * fd]);
          }
          return out;
        };
        const after = byClock(K + 6, m1, K + Math.round(3000 / vs));
        const all = [...byClock(0, 0.37 * fd, K), [K + 2, after[0][1]] as [number, number], ...after.slice(1)];
        const shownAt = (j: number) => { let m = NaN; for (const [k, mm] of all) { if (k <= j) m = mm; else break; } return m; };
        let next = 0, last = NaN;
        for (let j = 0; (j - K) * vs <= 1000; j++) {
          p.tick(j * vs);
          if (j === K) p.reset();
          for (; next < all.length && all[next][0] <= j; next++) { p.presented(all[next][1], all[next][0] * vs); last = all[next][1]; }
          const x = p.at((j + 1) * vs, 1);
          if (j < K) continue;
          const y = Number.isNaN(x) ? last : x, t = shownAt(j + 1);
          n++;
          if (Math.abs(y - t) > fd / 2) { wrong++; if (y > t) early++; }
        }
      }
      expect(wrong / n, `${fps.toFixed(3)} fps at ${hz} Hz`).toBeLessThan(hz < 100 ? 0.14 : 0.075);
      expect(early, `${fps.toFixed(3)} fps at ${hz} Hz`).toBeLessThanOrEqual(2);
    }
  });
  it("knows nothing until it has seen a few frames, and after a seek", () => {
    const { p, vs } = display(24, 120, 3000);
    expect(p.at(3100, 1)).toBeGreaterThan(3);
    p.presented(100, 3100);
    expect(p.at(3100 + vs, 1)).toBeNaN();
    p.reset();
    expect(p.at(3200, 1)).toBeNaN();
  });
  it("a frame reported before it shows is not on screen before its time", () => {
    const { p, vs, onScreen } = display(24, 120, 3000), k = Math.floor(3000 / vs);
    expect(p.at((k - 1) * vs, 1)).toBeCloseTo(onScreen(k - 1), 9);
  });
});

describe("expected display times 0 or 1 refresh after the callback (Chrome sessions differ, round 38)", () => {
  const feed = (after: number, late: number[] = []) => {
    const vs = 1000 / 120, p = new FramePredictor();
    for (let t = 0; t < 2000; t += vs) p.tick(t);
    for (let n = 0; n < 48; n++) { const now = n * 5 * vs + (late.includes(n) ? vs : 0); p.presented(n / 24, n * 5 * vs + after * vs, now); }
    return p;
  };
  it("the shift in whole refreshes (after the first 24 callbacks, from 16)", () => {
    expect(feed(0).shift).toBe(0);
    expect(feed(1).shift).toBe(1);
    expect(feed(1, [27, 35, 43]).shift).toBe(1); // a few callbacks a refresh late
    const p = new FramePredictor();
    for (let t = 0; t < 2000; t += 1000 / 120) p.tick(t);
    for (let n = 0; n < 39; n++) p.presented(n / 24, n * 40 + 8.33, n * 40);
    expect(p.shift).toBe(0); // too few callbacks yet (24 passed by, 15 known)
  });
  it("callbacks a refresh apart in about equal numbers: the shift holds (round 41: it went back and forth)", () => {
    for (const share of [0.4, 0.5, 0.6]) {
      const vs = 1000 / 120, fd = 1001 / 24000, p = new FramePredictor();
      for (let t = 0; t < 2000; t += vs) p.tick(t);
      let seed = 11, changes = 0, prev = 0;
      const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      for (let i = 0; i < 60 * 24; i++) {
        const e = 3000 + i * fd * 1000;
        p.presented(i * fd, e, e - (rnd() < share ? vs : 0));
        if (i >= 8 && p.shift !== prev) changes++;
        prev = p.shift;
      }
      expect(changes, `${share * 100}% a refresh later`).toBeLessThan(10); // the median alone: about 100 in a minute
    }
  });
  it("a session that goes over is followed; callbacks a refresh earlier for a while after starting or a seek are not", () => {
    const vs = 1000 / 120, p = new FramePredictor();
    for (let t = 0; t < 2000; t += vs) p.tick(t);
    let i = 0;
    const feed = (after: number, count: number) => { for (const end = i + count; i < end; i++) p.presented(i / 24, 3000 + i * 5 * vs + after * vs, 3000 + i * 5 * vs); };
    // round 45 (a film at 120 Hz): after playing starts or a seek, callbacks a refresh earlier for up to ~1.3 s (a shift of
    // 1 then put subtitles a refresh early); the session's own is 0
    feed(1, 24);
    expect(p.shift).toBe(0); // passed by
    feed(0, 40);
    expect(p.shift).toBe(0);
    feed(1, 17);
    expect(p.shift).toBe(0); // under three in four
    feed(1, 2);
    expect(p.shift).toBe(1); // the session went over (round 39)
    feed(0, 24);
    expect(p.shift).toBe(0);
    p.reset();
    feed(1, 30); // 24 passed by, 6 known
    expect(p.shift).toBe(0);
    feed(0, 30);
    expect(p.shift).toBe(0);
    p.reset();
    feed(1, 24 + 20); // after a seek the session did go over
    expect(p.shift).toBe(1);
  });
  it("the paint 2 refreshes after the frame reported in its callback: the same frame in both kinds of session", () => {
    for (const [fps, hz] of [[24, 120], [24000 / 1001, 60], [24000 / 1001, 144]]) for (const after of [0, 1]) {
      const vs = 1000 / hz, fd = 1 / fps, p = new FramePredictor();
      // the frame reported in the callback of rendering frame k (as display() above)
      const reported = (k: number) => Math.floor(((k + 0.5) * vs / 1000 + 0.37 * fd) / fd) * fd;
      for (let t = 0; t < 2000; t += vs) p.tick(t);
      let last = NaN, wrong = 0, n = 0;
      for (let k = 0; k * vs <= 10000; k++) {
        const m = reported(k);
        if (m !== last) { p.presented(m, (k + after) * vs, k * vs); last = m; }
        // the subtitle drawn in rendering frame k shows with the frame reported 2 rendering frames later
        if (k * vs >= 2000) { n++; if (!(Math.abs(p.at((k + 2 + p.shift) * vs, 1) - reported(k + 2)) <= 1e-9)) wrong++; }
      }
      expect(wrong / n, `${fps.toFixed(3)} fps at ${hz} Hz, ${after} refresh after`).toBeLessThan(0.005);
    }
  });
});
