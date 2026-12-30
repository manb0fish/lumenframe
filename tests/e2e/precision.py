"""Compares a raw RGBA float image with mpv-probe's "mapped" stage (BT.709, BT.1886, black 0.203, white 203 cd/m2; or as given:
precision.py REC RAW W H PTS [TRC WHITE], TRC bt.1886 or gamma1.8 to gamma2.6, black at WHITE/1000; or pq: ours linear in Display P3 with 1 = WHITE, below 0 for colors outside it, mpv's PQ in BT.2020)."""
import json, pathlib, sys
import numpy as np

rec, raw, w, h, pts = pathlib.Path(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), float(sys.argv[5])
trc, white = (sys.argv[6], float(sys.argv[7])) if len(sys.argv) > 7 else ("bt.1886", 203.0)
f = json.loads((rec / "frames.jsonl").open().readline())
a = np.load(rec / f["stages"]["mapped"]["file"])[..., :3].astype(np.float64)
b = np.fromfile(raw, np.float32).reshape(h, w, 4)[..., :3].astype(np.float64)
assert a.shape == b.shape, (a.shape, b.shape)
M1, M2, C1, C2, C3 = 2610 / 16384, 2523 / 4096 * 128, 3424 / 4096, 2413 / 4096 * 32, 2392 / 4096 * 32
M709 = np.array([[0.6274, 0.3293, 0.0433], [0.0691, 0.9195, 0.0114], [0.0164, 0.0880, 0.8956]])  # BT.709 to BT.2020
LMS = np.array([[1688, 2146, 262], [683, 2951, 462], [99, 309, 3688]]) / 4096
ITP = np.array([[2048, 2048, 0], [6610, -13613, 7003], [17933, -17390, -543]]) / 4096 * np.array([[1], [0.5], [1]])
P3 = np.array([[0.753833, 0.198597, 0.047570], [0.045744, 0.941777, 0.012479], [-0.001210, 0.017601, 0.983609]])  # Display P3 to BT.2020
if trc == "pq":  # mpv's PQ to our canvas's units
    e = np.clip(a, 0, 1) ** (1 / M2)
    a = 1e4 * (np.maximum(e - C1, 0) / (C2 - C3 * e)) ** (1 / M1) / white
    b = b @ P3.T  # both BT.2020
    M709 = np.eye(3)
def itp(x):
    if trc == "pq":
        nits = np.maximum(x, 0) * white
    elif trc.startswith("gamma"):
        nits = np.clip(x, 0, 1) ** float(trc[5:]) * (white - white / 1000) + white / 1000
    else:
        lb, lw = (white / 1000) ** (1 / 2.4), white ** (1 / 2.4)
        nits = (np.clip(x, 0, 1) * (lw - lb) + lb) ** 2.4
    l = np.maximum(nits @ M709.T, 0) @ LMS.T
    p = (l / 1e4) ** M1
    return ((C1 + C2 * p) / (1 + C3 * p)) ** M2 @ ITP.T
d = np.concatenate([720 * np.sqrt(((itp(a[y:y + 256]) - itp(b[y:y + 256])) ** 2).sum(-1)).ravel() for y in range(0, h, 256)])
print(json.dumps(dict(pts_mpv=f["pts"], pts=pts, same_frame=abs(f["pts"] - pts) < 0.003, mean=round(float(d.mean()), 3), p99=round(float(np.percentile(d, 99)), 2),
                      max=round(float(d.max()), 2), above1=round(float((d > 1).mean() * 100), 3), exposure_mpv=round(f["color_map"].get("exposure") or 1, 4))))
