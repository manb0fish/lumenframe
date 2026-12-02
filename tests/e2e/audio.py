"""Locates a recording in the original sound, sample by sample.

  audio.py MEDIA START SECONDS RECORDING.f32 FRAMES [--rate 1.0]

The original is decoded by FFmpeg and downmixed like the player does. The recording is cut into 4096-sample windows, each
is found in the original by correlation. A perfect recording is one straight line: every window at the previous position
plus 4096. Jumps are lost or repeated sound, unmatched windows between matched ones are gaps or damage.
"""
import json, os, pathlib, re, shutil, subprocess, sys
import numpy as np

def _ffmpeg():
    """WP_FFMPEG, else the test toolchain's FFmpeg (WP_TOOLCHAIN, default ~/mpv-build), else ffmpeg on the PATH."""
    tc = pathlib.Path(os.environ.get("WP_TOOLCHAIN") or pathlib.Path.home() / "mpv-build") / "msys64/ucrt64/bin/ffmpeg.exe"
    return os.environ.get("WP_FFMPEG") or (str(tc) if tc.exists() else shutil.which("ffmpeg") or "ffmpeg")
FF = _ffmpeg()
FP = re.sub(r"ffmpeg(\.exe)?$", r"ffprobe\1", FF)
media, start, seconds, rec, frames = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), sys.argv[4], int(sys.argv[5])
SR = 48000
PAD = 2.0
s0 = max(0.0, start - PAD)
raw = subprocess.run([FF, "-v", "error", "-ss", f"{s0:.6f}", "-i", media, "-map", "0:a:0", "-t", f"{seconds + 2 * PAD:.3f}", "-f", "f32le", "-ar", str(SR), "-"], capture_output=True, check=True).stdout
ch = int(json.loads(subprocess.run([FP, "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "json", media], capture_output=True, check=True).stdout)["streams"][0]["channels"])
x = np.frombuffer(raw, np.float32).reshape(-1, ch)
k = np.sqrt(0.5)
ref = (x[:, 0] + k * x[:, 2] + k * x[:, 4]) if ch >= 6 else x[:, 0]
d = np.fromfile(rec, np.float32)
y = d[:frames]

def locate(w, lo, hi):
    """Best match of w in ref[lo:hi]: position and normalized correlation."""
    lo, hi = max(lo, 0), min(hi, len(ref))
    seg = ref[lo:hi]
    if len(seg) < len(w): return None, 0.0
    n = 1 << int(np.ceil(np.log2(len(seg) + len(w))))
    c = np.fft.irfft(np.fft.rfft(seg, n) * np.conj(np.fft.rfft(w, n)), n)[:len(seg) - len(w) + 1]
    e = np.concatenate([[0], np.cumsum(seg.astype(np.float64) ** 2)])
    en = np.sqrt(np.maximum(e[len(w):] - e[:-len(w)], 1e-12))[:len(c)]
    r = c / (en * np.linalg.norm(w) + 1e-12)
    p = int(np.argmax(r))
    return lo + p, float(r[p])

N = 4096
out, pos, quiet = [], None, 0
for i in range(0, len(y) - N + 1, N):
    w = y[i:i + N].astype(np.float64)
    if np.sqrt(np.mean(w * w)) < 1e-4: out.append((i, None, 0.0)); quiet += 1; continue
    p, r = (locate(w, pos + N - 64, pos + 2 * N + 64) if pos is not None else (None, 0))
    if r < 0.9: p, r = locate(w, 0, len(ref))
    if r < 0.5: p = None
    out.append((i, p, r))
    pos = p if p is not None else (pos + N if pos is not None else None)
good = [(i, p, r) for i, p, r in out if p is not None and r > 0.9][:-2]  # the last windows contain the pause
jumps = []
for (i0, p0, _), (i1, p1, _) in zip(good, good[1:]):
    dj = (p1 - p0) - (i1 - i0)
    if abs(dj) > 2: jumps.append((round(i1 / SR, 3), dj))
inside = [o for o in out if good and good[0][0] < o[0] < good[-1][0]]
bad = [round(i / SR, 3) for i, p, r in inside if p is None or r <= 0.9]
gains = [float(np.dot(y[i:i + N], ref[p:p + N]) / max(np.dot(ref[p:p + N], ref[p:p + N]), 1e-9)) for i, p, r in good[::50]]
resid = [float(np.sqrt(np.mean((y[i:i + N] - g * ref[p:p + N]) ** 2)) / (np.sqrt(np.mean(ref[p:p + N] ** 2)) + 1e-9)) for (i, p, r), g in zip(good[::50], gains)]
# Where the sound really begins: walk back from the first good window in steps of 128 samples while it still fits the original
begin = None
if good:
    i0, p0, _ = good[0]
    b = i0
    while b >= 128 and p0 - i0 + b - 128 >= 0:
        u, v = y[b - 128:b], ref[p0 - i0 + b - 128:p0 - i0 + b]
        if np.sqrt(np.mean(u ** 2)) < 1e-5 or np.linalg.norm(u - v) > 0.7 * np.linalg.norm(v) + 1e-3: break
        b -= 128
    begin = round((p0 - i0 + b) / SR + s0, 5)
print(json.dumps(dict(begin=begin, seconds=round(len(y) / SR, 2), windows=len(out), matched=len(good), silent=quiet, jumps=jumps[:20], jumpCount=len(jumps), damaged=len(bad), damagedAt=bad[:12],
                      firstMediaTime=round(good[0][1] / SR + s0, 5) if good else None, firstAt=round(good[0][0] / SR, 5) if good else None,
                      gain=round(float(np.median(gains)), 4) if gains else None, residual=round(float(np.median(resid)), 5) if resid else None)))
