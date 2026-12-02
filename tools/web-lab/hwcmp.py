import os, sys, numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "mpv-probe")); import mpvprobe as M
TC = (os.environ.get("WP_TOOLCHAIN") or os.path.expanduser("~/mpv-build")).replace("\\", "/")  # the test toolchain folder
R = TC + "/web/rec/real/"
L = lambda n: np.fromfile(f"out/{n}/webgl8.raw", np.uint8).reshape(2160, 3840, 4)[..., :3]
a = L("hw_hdr10")/255.; b = np.load(R+"hdr10/f000002/rgb.npy", mmap_mode="r")[..., :3]
tot = n = 0; mx = 0; H = np.zeros(4001, int); E = 0
for y in range(0, 2160, 180):
    x, r = a[y:y+180], np.clip(np.array(b[y:y+180], float), 0, 1); de = M.delta_e_itp(M.pq_eotf(x)/203, "bt.2020", M.pq_eotf(r)/203, "bt.2020")
    tot += de.sum(); n += de.size; mx = max(mx, de.max()); H += np.bincount(np.minimum((de*100).astype(int), 4000).ravel(), minlength=4001); E += np.abs(x-r).sum()
c = np.cumsum(H)/n; print("HDR10 HW/WebGL vs mpv rgb: dE mean %.3f p50 %.2f p99 %.2f max %.2f, >1: %.1f%%, >2: %.1f%%; mean err %.2f codes(10b)" % (tot/n, np.searchsorted(c,.5)/100, np.searchsorted(c,.99)/100, mx, 100*(1-c[99]), 100*(1-c[199]), E/n/3*1023))
P = [np.load(R+f"dv/f000002/plane{k}.npy")[..., 0] for k in range(3)]
print("DV planes ranges", [(int(p.min()), int(p.max())) for p in P])
for nm in ("hw_dv", "hw_dv_rgb", "hw_dv_full"):
    x = L(nm); print(nm, "saturated 0: %.2f%%  255: %.2f%%" % (100*(x==0).any(-1).mean(), 100*(x==255).any(-1).mean()), "ranges", [(int(x[...,k].min()), int(x[...,k].max())) for k in range(3)])
    if nm == "hw_dv_rgb":
        for k in range(3): print("   chan", k, "vs Y corr", np.corrcoef(x[..., k].ravel()[::97], P[0].ravel()[::97])[0,1], "err in 10b codes", np.abs(x[...,k]/255*1023 - P[0]).mean())
