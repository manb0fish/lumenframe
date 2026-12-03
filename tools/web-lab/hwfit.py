"""Chrome's conversion of hardware frames, fitted directly (calibration clips from calclips.sh, captured with dvhw.mjs):
each 8-bit RGB channel (x255) = a*Y + b*U + c*V + d, from 10-bit codes with chroma
upsampled bilinearly (centered), over pixels where that channel is not clipped. python hwfit.py DIR"""
import json, sys, pathlib
import numpy as np
sys.path.insert(0, str(pathlib.Path(__file__).parent))
import dvclip as D
d = pathlib.Path(sys.argv[1]); r = json.loads((d / "result.json").read_text())["variants"]["none"]; W, H = r["W"], r["H"]
a = np.fromfile(d / "ref.yuv", np.uint16).astype(np.float64)
y = a[:W * H].reshape(H, W); u = a[W * H:W * H * 5 // 4].reshape(H // 2, W // 2); v = a[W * H * 5 // 4:W * H * 3 // 2].reshape(H // 2, W // 2)
D.W, D.H = W, H
U, V = D.up(u), D.up(v)
rgb = np.fromfile(d / "none-u8.raw", np.uint8).reshape(H, W, 4)[..., :3].astype(np.float64)
X = np.stack([y.ravel(), U.ravel(), V.ravel(), np.ones(y.size)], 1)
out = {"cs": r["cs"], "rows": [], "rms": []}
for k in range(3):
    c = rgb[..., k].ravel(); ok = (c > 0) & (c < 255)
    coef, *_ = np.linalg.lstsq(X[ok], c[ok], rcond=None)
    out["rows"].append(coef.tolist()); out["rms"].append(float(np.sqrt(((X[ok] @ coef - c[ok]) ** 2).mean())))
M = np.array(out["rows"])  # rgb = M[:, :3] @ [Y U V] + M[:, 3]
inv = np.linalg.inv(M[:, :3])  # codes = inv @ (rgb - M[:, 3])
out["inv"] = (inv * 255).tolist(); out["off"] = (-inv @ M[:, 3]).tolist()
print(json.dumps(r["cs"]), "rms (8-bit steps)", np.round(out["rms"], 3))
print("  codes = inv*rgb + off; inv rows (rgb 0..1):", np.round(inv * 255, 2).tolist(), "off", np.round(-inv @ M[:, 3], 3).tolist())
json.dump(out, open(d / "affine.json", "w"))
