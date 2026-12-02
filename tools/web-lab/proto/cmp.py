"""Compare prototype stages with an mpv-probe recording: cmp.py REC FRAME OUT"""
import sys, pathlib, numpy as np
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "mpv-probe"))
import mpvprobe as M
rec, frame, out = M.Run(sys.argv[1]), int(sys.argv[2]), pathlib.Path(sys.argv[3])
f = rec.frame(frame)
for s in ["rgb", "linear", "tone-input", "tone-mapped", "linear-out", "mapped"]:
    p = out / (s + ".npy")
    if s not in f["stages"] or not p.exists(): continue
    a = np.load(p).astype(np.float64)[..., :3]; b, st = rec.stage(f, s); b = np.asarray(b, np.float64)[..., :3]
    tot = n = 0; mx = 0; hist = np.zeros(2001, np.int64); col = st["color"]
    for y in range(0, a.shape[0], 180):
        x, r = a[y:y+180], b[y:y+180]
        if s == "linear" or s.startswith("tone") or s == "linear-out": la, lb = x, r
        else: la, lb = M.linearize(x, col), M.linearize(r, col)
        pr = M.stage_prim(st); de = M.delta_e_itp(la, pr, lb, pr); tot += de.sum(); n += de.size; mx = max(mx, de.max()); hist += np.bincount(np.minimum((de * 200).astype(int), 2000).ravel(), minlength=2001)
    c = np.cumsum(hist) / n; q = lambda v: np.searchsorted(c, v) / 200
    e = np.abs(a - b); print(f"  {s:<12} dE_ITP mean {tot/n:.4f}  p99 {q(.99):.3f}  p99.9 {q(.999):.3f}  max {mx:.3f}   >1: {100*(1-c[199]):.4f}%   max|diff| {e.max():.5f}")
    if len(sys.argv) > 4 and s in ("rgb", "mapped"): print("     in 10-bit codes: mean %.4f max %.2f;  8-bit output differs after rounding on %.3f%% of samples, by at most %d" % (e.mean()*1023, e.max()*1023, 100*(np.round(np.clip(a,0,1)*255) != np.round(np.clip(b,0,1)*255)).mean(), np.abs(np.round(np.clip(a,0,1)*255) - np.round(np.clip(b,0,1)*255)).max()))
