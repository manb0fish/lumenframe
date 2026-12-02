import json, os, sys, numpy as np
TC = (os.environ.get("WP_TOOLCHAIN") or os.path.expanduser("~/mpv-build")).replace("\\", "/")  # the test toolchain folder
Y = np.load(TC + "/web/rec/syn/f000024/plane0.npy")[..., 0]; U = np.load(TC + "/web/rec/syn/f000024/plane1.npy")[..., 0]
for name in sys.argv[1:]:
    R = json.load(open(f"{TC}/web/lab/out/{name}.json")); print("=====", name, R.get("err") or "", R.get("decErr") or "", "\n cfg", R.get("cfg"), "\n frame", R.get("frame"))
    src = Y[30]; n = len(np.unique(src)); print(f" grey row: {n} distinct 10-bit codes, {src.min()}..{src.max()}")
    for k, p in R["paths"].items():
        if "err" in p: print(f"  {k:<48} ERROR {p['err'][:100]}"); continue
        if p.get("ok") is False: y = np.array(p["y"]); print(f"  {k:<48} planes readable; luma identical to mpv's decode: {np.array_equal(y[0], src)}"); continue
        a = np.array(p["rows"][0], float).reshape(-1, 4)[:, :3]; g = a[:, 1]
        d = len(np.unique(g)); mono = bool(np.all(np.diff(g[np.argsort(src, kind="stable")]) >= -1e-4)); sat = (g >= g.max()-1e-6).sum()
        dn = np.array([g[src == c].mean() for c in np.unique(src)]); resolved = int((np.diff(dn) > 1e-6).sum()) + 1
        print(f"  {k:<48} levels {resolved:>3}/{n}  range {g.min():.4f}..{g.max():.4f}  saturated px {sat:>3}  mono {mono}  neutral spread {np.abs(a[:,0]-a[:,1]).max():.4f}  min(any row) {min(np.array(r,float).reshape(-1,4)[:,:3].min() for r in p['rows']):.4f}  {p['ms']:.0f}ms")
