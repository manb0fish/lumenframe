"""What Chrome's hardware path does to Dolby Vision 5 planes, from a dvhw.mjs run: python dvhw.py OUT [variant] [matrix]

matrix: ycgco (default, for a stream rewritten to YCgCo), bt709 or bt2020. Prints
  - clipped pixels, by channel
  - Chrome's scale and offset per component (10-bit codes from its 8-bit RGB), fitted on unclipped pixels:
    the constants of YCGCO_CHROME in src/color/renderer.ts
  - Chrome's chroma upsampling: weights of the 4x4 chroma samples around a pixel, per pixel phase
"""
import json, sys, pathlib
import numpy as np

out = pathlib.Path(sys.argv[1]); variant = sys.argv[2] if len(sys.argv) > 2 else "none"; matrix = sys.argv[3] if len(sys.argv) > 3 else "ycgco"
r = json.loads((out / "result.json").read_text())["variants"][variant]
W, H = r["W"], r["H"]
y = np.fromfile(out / "ref.yuv", np.uint16, W * H).reshape(H, W).astype(np.float64)
c = np.fromfile(out / "ref.yuv", np.uint16, offset=W * H * 2).reshape(2, H // 2, W // 2).astype(np.float64)
a8 = np.fromfile(out / f"{variant}-u8.raw", np.uint8).reshape(H, W, 4)[..., :3]
a = a8.astype(np.float64)
print("frame color space as reported:", r["cs"])
if matrix == "ycgco":
    Y = (a[..., 0] + 2 * a[..., 1] + a[..., 2]) / 4; U = (-a[..., 0] + 2 * a[..., 1] - a[..., 2]) / 4; V = (a[..., 0] - a[..., 2]) / 2
else:
    kr, kb = (0.2627, 0.0593) if matrix == "bt2020" else (0.2126, 0.0722); Y = kr * a[..., 0] + (1 - kr - kb) * a[..., 1] + kb * a[..., 2]
    U = (a[..., 2] - Y) / (2 * (1 - kb)); V = (a[..., 0] - Y) / (2 * (1 - kr))
lo, hi = a8 == 0, a8 == 255
for nm, m in [("R at 0", lo[..., 0]), ("G at 0", lo[..., 1]), ("B at 0", lo[..., 2]), ("two or three at 0", lo.sum(-1) >= 2), ("any at 255", hi.any(-1))]:
    print(f"  {nm:18s} {m.mean() * 100:6.2f}%   luma code median {np.median(y[m]) if m.any() else 0:.0f}")
ok = ~(lo | hi).any(-1)
s = np.linalg.lstsq(np.stack([Y[ok], np.ones(ok.sum())], 1), y[ok], rcond=None)[0]
print(f"luma:   code = {s[0] * 255:.2f} * Yn + {s[1]:.3f}   (Yn in 0..1)")
okb = ok.reshape(H // 2, 2, W // 2, 2).all((1, 3))
for nm, P, ref in [("chroma U", U, c[0]), ("chroma V", V, c[1])]:
    pb = P.reshape(H // 2, 2, W // 2, 2).mean((1, 3))[okb]
    s = np.linalg.lstsq(np.stack([pb, np.ones(okb.sum())], 1), ref[okb], rcond=None)[0]
    print(f"{nm}: code = {s[0] * 255:.2f} * Cn + {s[1]:.3f}")
rng = np.random.default_rng(1)
for py in range(2):
    for px in range(2):
        yy, xx = np.meshgrid(np.arange(4 + py, H - 8, 2), np.arange(4 + px, W - 8, 2), indexing="ij")
        sel = rng.random(yy.shape) < 0.05; yy, xx = yy[sel], xx[sel]; m = ok[yy, xx]; yy, xx = yy[m], xx[m]
        cols = [c[0][yy // 2 + j, xx // 2 + i] for j in range(-1, 3) for i in range(-1, 3)]
        w = np.linalg.lstsq(np.stack(cols + [np.ones_like(cols[0])], 1), U[yy, xx], rcond=None)[0][:16].reshape(4, 4)
        print(f"chroma weights, pixel phase y{py} x{px} (rows and columns: samples -1..2):\n{np.round(w / w.sum(), 3)}")
