#!/usr/bin/env python3
"""Record, inspect and compare frames captured with the mpv-probe build.

  mpvprobe.py run OUT FILE [--frames 0,10-20:2] [--stages all] [--size native] [-- mpv options]
  mpvprobe.py show DIR [--frame N]
  mpvprobe.py pixel DIR X Y [--frame N]
  mpvprobe.py compare A B [--stages rgb,output] [--tolerance 1.0]
  mpvprobe.py verify DIR [--frame N]
  mpvprobe.py png DIR STAGE OUT.png [--frame N]

Needs numpy (and Pillow for png). The directory format is described in README.md.
"""
import argparse, json, os, pathlib, re, subprocess, sys
import numpy as np

SDR_WHITE = 203.0
M1, M2 = 2610/4096/4, 2523/4096*128
C1, C2, C3 = 3424/4096, 2413/4096*32, 2392/4096*32
LINEAR_STAGES = ("linear", "tone-input", "tone-mapped", "linear-out")
TONE_STAGES = ("tone-input", "tone-mapped")
PRIMARIES = {
    "bt.709": ((.64, .33), (.30, .60), (.15, .06), (.3127, .3290)),
    "bt.2020": ((.708, .292), (.170, .797), (.131, .046), (.3127, .3290)),
    "display-p3": ((.680, .320), (.265, .690), (.150, .060), (.3127, .3290)),
}

# ---------------------------------------------------------------- color math

def pq_oetf(nits):
    x = (np.maximum(nits, 0.0)/1e4)**M1
    return ((C1 + C2*x)/(1 + C3*x))**M2

def pq_eotf(v):
    x = np.clip(v, 0.0, 1.0)**(1/M2)
    return 1e4*(np.maximum(x - C1, 0)/(C2 - C3*x))**(1/M1)

def prim_dict(p):
    if isinstance(p, str):
        r, g, b, w = PRIMARIES[p]
        return {"red": r, "green": g, "blue": b, "white": w}
    return p

def rgb2xyz(prim):
    p = prim_dict(prim)
    xyz = lambda c: np.array([c[0]/c[1], 1.0, (1 - c[0] - c[1])/c[1]])
    m = np.stack([xyz(p["red"]), xyz(p["green"]), xyz(p["blue"])], 1)
    return m*np.linalg.solve(m, xyz(p["white"]))

def apply(m, rgb):
    return np.einsum("ij,...j->...i", np.asarray(m), rgb)

def itp(linear, prim):
    """BT.2100 ICtCp (as ITP) from linear light with 1.0 = 203 cd/m^2."""
    rgb = apply(np.linalg.inv(rgb2xyz("bt.2020")) @ rgb2xyz(prim), linear)*SDR_WHITE
    lms = apply(np.array([[1688, 2146, 262], [683, 2951, 462], [99, 309, 3688]])/4096, rgb)
    v = pq_oetf(lms)
    return apply(np.array([[2048, 2048, 0], [3305, -6806.5, 3501.5], [17933, -17390, -543]])/4096, v)

def delta_e_itp(a, pa, b, pb):
    """BT.2124 color difference. About 1 is the visibility threshold."""
    d = itp(a, pa) - itp(b, pb)
    return 720*np.sqrt(np.sum(d*d, -1))

def linearize(v, color):
    """Encoded RGB to linear light, 1.0 = 203 cd/m^2, following libplacebo's conventions."""
    t = color["transfer"]
    lo, hi = color.get("min_luma", 0)/SDR_WHITE, color.get("max_luma", 0)/SDR_WHITE
    hi = hi or 1.0
    lo = 0.0 if color.get("min_luma", 0) <= 1e-6 else lo
    v = np.maximum(v, 0.0)
    if t == "linear":
        return v
    if t == "pq":
        return pq_eotf(v)/SDR_WHITE
    if t == "bt.1886":
        lb, lw = lo**(1/2.4), hi**(1/2.4)
        return ((lw - lb)*v + lb)**2.4
    if t == "srgb":
        e = np.where(v <= 0.04045, v/12.92, ((v + .055)/1.055)**2.4)
    elif t.startswith("gamma"):
        e = v**float(t[5:])
    else:
        raise ValueError("unsupported transfer " + t)
    return e*(hi - lo) + lo

# ---------------------------------------------------------------- loading

class Run:
    def __init__(self, path):
        self.path = pathlib.Path(path)
        with open(self.path/"frames.jsonl", encoding="utf-8") as f:
            self.frames = [json.loads(l) for l in f if l.strip()]
        rj = self.path/"run.json"
        self.info = json.loads(rj.read_text(encoding="utf-8")) if rj.exists() else {}

    def frame(self, index):
        if index is None:
            return self.frames[0]
        for f in self.frames:
            if f["index"] == index:
                return f
        sys.exit(f"{self.path}: frame {index} was not recorded")

    def array(self, name):
        return np.load(self.path/name)

    def stage(self, frame, name):
        s = frame["stages"][name]
        return self.array(s["file"]), s

def stage_linear(img, st, name):
    rgb = img[..., :3].astype(np.float64)
    if name in LINEAR_STAGES:
        return rgb
    return linearize(rgb, st["color"])

def stage_prim(st):
    return st.get("primaries") or st["color"]["primaries"]

# ---------------------------------------------------------------- commands

def find_mpv(arg):
    cand = [arg, os.environ.get("MPV_PROBE"), os.path.join(os.environ.get("WP_TOOLCHAIN") or os.path.expanduser("~/mpv-build"), "dist", "mpv.com")]
    for c in cand:
        if c and pathlib.Path(c).exists():
            return c
    sys.exit("mpv-probe build not found; pass --mpv or set MPV_PROBE")

def cmd_run(a):
    out = pathlib.Path(a.out).resolve()
    if (out/"frames.jsonl").exists() and not a.force:
        sys.exit(f"{out} already holds a recording; use --force to replace its files")
    cmd = [find_mpv(a.mpv), "--no-config", "--vo=gpu-next", "--no-audio", "--untimed",
           "--framedrop=no", "--osd-level=0", "--no-osc", "--keep-open=no", "--sid=no",
           "--hdr-reference-white=203", "--msg-level=all=warn,vo/gpu-next/probe=info",
           f"--probe-dir={out}", f"--probe-frames={a.frames}", f"--probe-stages={a.stages}",
           f"--probe-size={a.size}", *a.mpvopts, a.file]
    out.mkdir(parents=True, exist_ok=True)
    (out/"command.json").write_text(json.dumps(cmd, indent=1), encoding="utf-8")
    r = subprocess.run(cmd)
    n = sum(1 for _ in open(out/"frames.jsonl", encoding="utf-8")) if (out/"frames.jsonl").exists() else 0
    print(f"recorded {n} frames to {out}")
    return r.returncode or (0 if n else 1)

def cmd_show(a):
    run = Run(a.dir)
    print("mpv", run.info.get("mpv"), "| libplacebo", run.info.get("libplacebo"), "|", run.info.get("context"))
    if a.frame is None:
        print(f"{'frame':>6} {'pts':>9} {'avg nits':>9} {'peak nits':>10} {'scene avg':>10} {'target':>8} {'exposure':>9}")
        for f in run.frames:
            m, k = f.get("color_map", {}), f.get("peak", {})
            s = k.get("smoothed", {})
            t = m.get("tone", {})
            nit = lambda v: f"{float(pq_eotf(v)):.1f}" if v else "-"
            print(f"{f['index']:>6} {f['pts']:>9.3f} {nit(s.get('avg_pq')):>9} {nit(s.get('max_pq')):>10} "
                  f"{m.get('scene_avg', 0):>10.1f} {nit(t.get('output_max')):>8} {m.get('exposure', 1):>9.4f}")
        return 0
    f = json.loads(json.dumps(run.frame(a.frame)))
    lut = f.get("color_map", {}).get("tone", {}).get("lut")
    if lut:
        f["color_map"]["tone"]["lut"] = f"[{len(lut)} values]"
    print(json.dumps(f, indent=1))
    return 0

ORDER = ["rgb", "scaled", "map-input", "linear", "tone-input", "tone-mapped", "linear-out", "mapped", "output"]

def cmd_pixel(a):
    run = Run(a.dir)
    f = run.frame(a.frame)
    print(f"frame {f['index']} pts {f['pts']}  pixel ({a.x}, {a.y})")
    for p in f["source"].get("planes", {}).get("planes", []):
        pl = run.array(p)
        full = run.array(f["source"]["planes"]["planes"][0]).shape
        y, x = a.y*pl.shape[0]//full[0], a.x*pl.shape[1]//full[1]
        print(f"  {p.split('/')[-1]:<14} {pl[y, x].tolist()}")
    for n in ORDER:
        if n not in f["stages"]:
            continue
        img, st = run.stage(f, n)
        if a.y >= img.shape[0] or a.x >= img.shape[1]:
            continue
        v = img[a.y, a.x, :3]
        nits = stage_linear(img[a.y:a.y+1, a.x:a.x+1], st, n)[0, 0]*SDR_WHITE
        print(f"  {n:<14} {v[0]:10.6f} {v[1]:10.6f} {v[2]:10.6f}   cd/m2 "
              f"{nits[0]:9.3f} {nits[1]:9.3f} {nits[2]:9.3f}")
    return 0

def flatten(d, pre=""):
    if isinstance(d, dict):
        for k, v in d.items():
            yield from flatten(v, f"{pre}{k}.")
    elif isinstance(d, list):
        for i, v in enumerate(d):
            yield from flatten(v, f"{pre}{i}.")
    else:
        yield pre[:-1], d

META = ("source", "image", "target", "peak", "color_map")

def match(a, b):
    by_pts = {round(f["pts"], 3): f for f in b.frames if f.get("pts") is not None}
    for f in a.frames:
        g = by_pts.get(round(f["pts"], 3)) if f.get("pts") is not None else None
        if g is None:
            g = next((x for x in b.frames if x["index"] == f["index"] and x.get("pts") is None), None)
        if g is not None:
            yield f, g

def cmd_compare(a):
    A, B = Run(a.a), Run(a.b)
    want = a.stages.split(",") if a.stages else None
    worst, pairs = 0.0, 0
    for f, g in match(A, B):
        pairs += 1
        print(f"frame {f['index']} (pts {f['pts']})")
        for n in ORDER:
            if n not in f["stages"] or n not in g["stages"] or (want and n not in want):
                continue
            (x, sx), (y, sy) = A.stage(f, n), B.stage(g, n)
            if x.shape[:2] != y.shape[:2]:
                print(f"  {n:<12} size differs: {x.shape[1]}x{x.shape[0]} / {y.shape[1]}x{y.shape[0]}")
                worst = float("inf")
                continue
            x3, y3 = x[..., :3].astype(np.float64), y[..., :3].astype(np.float64)
            if np.array_equal(x3, y3) and sx.get("color") == sy.get("color"):
                print(f"  {n:<12} identical")
                continue
            lx, ly = stage_linear(x, sx, n), stage_linear(y, sy, n)
            de = delta_e_itp(lx, stage_prim(sx), ly, stage_prim(sy))
            px, py = np.unravel_index(int(np.argmax(de)), de.shape)[::-1]
            d = np.abs(x3 - y3)
            print(f"  {n:<12} dE_ITP mean {de.mean():8.4f}  p99 {np.percentile(de, 99):8.4f}  "
                  f"max {de.max():8.4f} at ({px},{py})   value max diff {d.max():.6f}")
            worst = max(worst, float(de.max()))
        if not a.no_meta:
            fa = {k: v for m in META for k, v in flatten(f.get(m, {}), m + ".")}
            fb = {k: v for m in META for k, v in flatten(g.get(m, {}), m + ".")}
            shown = 0
            for k in fa:
                if k not in fb or ".lut" in k or k.endswith(("planes.planes.0", "planes.planes.1", "planes.planes.2")):
                    continue
                u, v = fa[k], fb[k]
                num = isinstance(u, (int, float)) and isinstance(v, (int, float)) and not isinstance(u, bool)
                if u == v or (num and abs(u - v) <= a.meta_tolerance*max(abs(u), abs(v), 1e-9)):
                    continue
                if shown < a.max_meta:
                    print(f"    {k}: {u} / {v}")
                shown += 1
            if shown > a.max_meta:
                print(f"    ... and {shown - a.max_meta} more differences")
    if not pairs:
        print("no matching frames")
        return 2
    ok = worst <= a.tolerance
    print(f"{pairs} frame(s), worst dE_ITP {worst:.4f}, tolerance {a.tolerance}: {'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1

# Independent re-implementation of the pipeline, from the recorded parameters

def lut1d(lut, x, lo, hi):
    return np.interp(np.clip((x - lo)/(hi - lo), 0, 1)*(len(lut) - 1), np.arange(len(lut)), lut)

LMS2IPT = np.array([[.4, .4, .2], [4.455, -4.851, .396], [.8056, .3572, -1.1628]])

def lut3d(lut, idx):  # lut[h][C][I], idx = (I, C, h) in 0..1, clamped
    h, c, i = lut.shape[:3]
    out, pos, base = 0, [], []
    for k, n in zip(range(3), (i, c, h)):
        p = np.clip(idx[..., k], 0, 1)*(n - 1)
        b = np.minimum(np.floor(p).astype(int), n - 2)
        base.append(b); pos.append(p - b)
    for di in (0, 1):
        for dc in (0, 1):
            for dh in (0, 1):
                w = (pos[0] if di else 1 - pos[0])*(pos[1] if dc else 1 - pos[1])*(pos[2] if dh else 1 - pos[2])
                out = out + w[..., None]*lut[base[2] + dh, base[1] + dc, base[0] + di]
    return out

# Independent decoder: planes -> RGB, for 4:2:0 YCbCr and Dolby Vision

def to_half(x, toward_zero):
    """What a 16-bit float texture stores. The tested GPU truncates."""
    h = x.astype(np.float16)
    if toward_zero:
        h = np.where(np.abs(h.astype(float)) > np.abs(x), np.nextafter(h, np.float16(0)), h)
    return h.astype(float)

def lanczos_2x(p, n, shift, axis):
    p = np.moveaxis(p, axis, 0)
    u = (np.arange(n) - 0.5 - shift)/2
    b = np.floor(u).astype(int)
    out, total = 0, 0
    for k in range(-2, 4):
        d = u - (b + k)
        w = np.where(np.abs(d) < 3, np.sinc(d)*np.sinc(d/3), 0)
        out = out + p[np.clip(b + k, 0, p.shape[0] - 1)]*w.reshape(-1, *[1]*(p.ndim - 1))
        total = total + w
    return np.moveaxis(out/total.reshape(-1, *[1]*(p.ndim - 1)), 0, axis)

def dovi_reshape(sig, dovi):
    piv = [c["pivots"] for c in dovi["components"]]
    sig = np.clip(sig, [p[0] for p in piv], [p[-1] for p in piv])
    out = sig.copy()
    for k, c in enumerate(dovi["components"]):
        pv = np.float32(c["pivots"]).astype(float)  # exact, codes may be equal to pivots
        seg = np.clip(np.searchsorted(pv[1:-1], sig[..., k], side="right"), 0, len(pv) - 2)
        for i, s in enumerate(c["segments"]):
            m = seg == i
            if not m.any():
                continue
            x = sig[m]
            if s["method"] == "poly":
                v = (s["coeffs"][2]*x[:, k] + s["coeffs"][1])*x[:, k] + s["coeffs"][0]
            else:
                v = np.full(len(x), s["constant"])
                q = np.stack([x[:, 0]*x[:, 1], x[:, 0]*x[:, 2], x[:, 1]*x[:, 2], x.prod(1)], 1)
                for n, co in enumerate(s["coeffs"], 1):
                    v = v + x**n @ np.array(co[:3]) + q**n @ np.array(co[3:])
            out[..., k][m] = v
        out[..., k] = np.clip(out[..., k], 0, 1)
    return out

DOVI_LMS2RGB = np.array([[3.064396767855625, -2.165961226711146, .1015574148869036],
                         [-.65613130540261551, 1.7855694129834121, -.12943951030147041],
                         [.017360633500538487, -.047244531564539943, 1.0298894699757705]])
YUV = {"bt.2020-ncl": (.2627, .0593), "bt.709": (.2126, .0722), "bt.601": (.299, .114)}

def decode_rows(run, f, y0, y1, toward_zero):
    s, rep = f["source"], f["source"]["repr"]
    comp = s["planes"]["components"]
    arrs = [np.load(run.path/p, mmap_mode="r") for p in s["planes"]["planes"]]
    H, W = arrs[0].shape[:2]
    bits = comp[0]["size"] - abs(comp[0]["pad"])
    # Components of one plane are interleaved, and may be padded below the LSB
    pick = lambda k, a, b: np.array(arrs[comp[k]["plane"]][a:b, :, comp[k]["offset"]//(8*arrs[0].dtype.itemsize)], float)
    low = 2**max(comp[0]["pad"], 0)
    # Scale of the intermediate texture. Full range is normalized to 1.0 first.
    texmax = 2.0**bits - 1 if rep["levels"] == "full" else (2.0**(8*arrs[0].dtype.itemsize) - 1)/low
    a, b = max(y0//2 - 4, 0), min(y1//2 + 4, H//2)
    ch = []
    for k in (1, 2):
        shift = f["image"]["planes"][comp[k]["plane"]]
        c = pick(k, a, b)/low/texmax
        v = to_half(lanczos_2x(c, 2*(b - a), shift["shift_y"], 0)[y0 - 2*a:y1 - 2*a], toward_zero)
        ch.append(lanczos_2x(v, W, shift["shift_x"], 1)*texmax)
    code = np.stack([pick(0, y0, y1)/low, *ch], -1)
    if rep["system"] == "dolbyvision":
        d = s["dovi"]
        sig = apply(d["nonlinear"], dovi_reshape(code/2**bits, d) - np.array(d["nonlinear_offset"]))
        return pq_oetf(apply(DOVI_LMS2RGB @ np.array(d["linear"]), pq_eotf(sig))), bits
    Kr, Kb = YUV[rep["system"]]
    k = 2.0**(bits - 8)
    if rep["levels"] == "limited":
        y, cb, cr = (code[..., 0] - 16*k)/(219*k), (code[..., 1] - 128*k)/(224*k), (code[..., 2] - 128*k)/(224*k)
    else:
        m = 2**bits - 1
        y, cb, cr = code[..., 0]/m, (code[..., 1] - 128*k)/(m - 128*k)/2, (code[..., 2] - 128*k)/(m - 128*k)/2
    R, B = y + 2*(1 - Kr)*cr, y + 2*(1 - Kb)*cb
    return np.stack([R, (y - Kr*R - Kb*B)/(1 - Kr - Kb), B], -1), bits

def why_not_decodable(run, f, options):
    s = f["source"]
    if "rgb" not in f["stages"] or not s.get("planes"):
        return "planes or rgb not recorded"
    if not re.match(r"(yuv420p1?\d?|nv12|p01[06])$", s["planes"]["format"]):
        return "format " + s["planes"]["format"]
    if s["repr"]["system"] not in (*YUV, "dolbyvision"):
        return "matrix " + s["repr"]["system"]
    if s["enhancement_layer"] or s["rotate"] or s["fields"] & 0x20:
        return "enhancement layer, rotation or interlacing"
    if any("grain" in x["type"].lower() for x in s["side_data"]):
        return "film grain"
    h, w = np.load(run.path/s["planes"]["planes"][0], mmap_mode="r").shape[:2]
    if f["stages"]["rgb"]["rect"] != [0, 0, w, h]:
        return "cropped"
    if "plane_upscaler=lanczos" not in options or "deband=yes" in options:
        return "needs default chroma scaler, and no debanding"
    return None

def cmd_verify(a):
    run = Run(a.dir)
    frames = [run.frame(a.frame)] if a.frame is not None else run.frames
    toward_zero = not a.round_half
    options, last = {}, ""
    for f in run.frames:
        options[f["index"]] = last = f.get("options") or last
    bad, checks = 0, 0
    def check(name, got, ref, prim, limit):
        nonlocal bad, checks
        checks += 1
        de = delta_e_itp(got[..., :3].astype(np.float64), prim, ref, prim)
        ok = de.max() <= limit
        bad += not ok
        print(f"  {name:<37} dE_ITP mean {de.mean():.4f} max {de.max():.4f} (limit {limit})  {'ok' if ok else 'MISMATCH'}")
    for f in frames:
        print(f"frame {f['index']}")
        m, st = f.get("color_map", {}), f["stages"]
        skip = why_not_decodable(run, f, options[f["index"]])
        if skip:
            print(f"  {'rgb = decode(planes)':<37} skipped: {skip}")
        else:
            got = run.stage(f, "rgb")[0]
            total, hist = 0.0, np.zeros(4001, np.int64)
            for y0 in range(0, got.shape[0], 240):
                y1 = min(y0 + 240, got.shape[0])
                ref, bits = decode_rows(run, f, y0, y1, toward_zero)
                e = np.abs(got[y0:y1, :, :3] - ref).max(-1)*(2**bits - 1)
                total += e.sum()
                hist += np.bincount(np.minimum((e*100).astype(int), 4000).ravel(), minlength=4001)
            mean = total/hist.sum()
            p999 = np.searchsorted(np.cumsum(hist), .999*hist.sum())/100
            ok = mean <= 0.05 and p999 <= 0.5
            checks += 1
            bad += not ok
            print(f"  {'rgb = decode(planes)':<37} {bits}-bit codes: mean {mean:.4f} (limit 0.05) "
                  f"p99.9 {p999:.2f} (limit 0.5)  {'ok' if ok else 'MISMATCH'}")
        get = lambda n: run.stage(f, n)[0]
        if {"mapped", "output"} <= st.keys() and run.info.get("offscreen"):
            x, y = get("mapped")[..., :3], get("output")[..., :3]
            if x.shape == y.shape:
                e = np.abs(x - y).max(-1)
                frac = (e > 1e-6).mean()
                try:
                    d = [stage_linear(v, st["mapped"], "mapped") for v in (x, y)]
                    de = delta_e_itp(d[0], stage_prim(st["mapped"]), d[1], stage_prim(st["mapped"])).max()
                except ValueError:
                    de = 0.0
                ok = frac <= 0.005 and de <= 0.6
                checks += 1
                bad += not ok
                print(f"  {'mapped = output (replay is exact)':<37} {100*frac:.4f}% of pixels differ, dE_ITP max {de:.4f} (limit 0.5%, 0.6)  {'ok' if ok else 'MISMATCH'}")
        if not m.get("valid"):
            print("  no color mapping on this frame")
            continue
        if {"map-input", "linear"} <= st.keys() and m["src"]["transfer"] == "pq" and not m["prelinearized"]:
            check("linear = PQ_EOTF(map-input)", get("linear"), pq_eotf(get("map-input")[..., :3].astype(float))/SDR_WHITE, m["src"]["primaries"], 0.05)
        if {"linear", "tone-input"} <= st.keys():
            c = apply(m["space_mat"], get("linear")[..., :3].astype(float))
            if m["mastering_clip"] > 1e-3:
                n = m["mastering_peak"]/SDR_WHITE
                x = c/n
                t = np.maximum(x - .95, 0)/.05
                x = np.minimum(x, .95) + .05*t/(1 + t)
                c = c*(1 - m["mastering_clip"]) + n*x*m["mastering_clip"]
            check("tone-input = space + mastering clip", get("tone-input"), c, m["tone_space"], 0.05)
        t = m.get("tone", {})
        lo, hi = t.get("input_min"), t.get("input_max")
        prim = m["tone_space"]
        lms2rgb_src = np.linalg.inv(np.array(m["rgb2lms"]))
        if m["need_tone_map"] and "lut" in t and {"tone-input", "tone-mapped"} <= st.keys() and not m["feature_map"]:
            rgb = get("tone-input")[..., :3].astype(float)
            E = lambda v: pq_eotf(v)/1e4
            tm = lambda v: lut1d(np.array(t["lut"]), v, lo, hi)
            lms = apply(m["rgb2lms"], rgb)
            o = E(tm(pq_oetf(lms*SDR_WHITE)))
            x = np.clip(rgb.max(-1)*SDR_WHITE/1e4, 0, 1)
            fl = m["flare"]
            g = np.maximum(E(tm(pq_oetf(x*1e4))) - fl, 0)/np.maximum(x, 1e-9)
            u = np.where(x > m["knee_in"], np.clip(1 - g/m["knee_gain"], 0, 1), 0)**2
            s = np.clip(lms/np.maximum(lms.max(-1, keepdims=True), 1e-9), 0, 1)
            w = m["film_strength"]*(s*(1 - u[..., None]) + u[..., None])
            r = lms*g[..., None]*SDR_WHITE/1e4*(1 - w) + (o - fl)*w
            c = m["exposure"]*1e4/SDR_WHITE*apply(lms2rgb_src, fl + r)
            check("tone-mapped = curve + film + exposure", get("tone-mapped"), c, m["tone_space"], 0.1)
        if m["need_gamut_map"] and "lut" in m["gamut"] and {"tone-mapped", "linear-out"} <= st.keys():
            ipt = apply(LMS2IPT, pq_oetf(apply(m["rgb2lms"], get("tone-mapped")[..., :3].astype(float))*SDR_WHITE))
            gl, gh = m["gamut"]["min_luma"], m["gamut"]["max_luma"]
            idx = np.stack([(ipt[..., 0] - gl)/(gh - gl), 2*np.hypot(ipt[..., 1], ipt[..., 2]),
                            .5/np.pi*np.arctan2(ipt[..., 2], ipt[..., 1]) + .5], -1)
            q = lut3d(run.array(m["gamut"]["lut"]).astype(float), idx)
            q = np.round(q*65535)/65535
            lms = pq_eotf(apply(np.linalg.inv(LMS2IPT), q))/SDR_WHITE
            check("linear-out = gamut LUT", get("linear-out"), apply(m["lms2rgb"], lms), m["dst"]["primaries"], 0.5)
        if {"linear-out", "mapped"} <= st.keys():
            lin = np.maximum(get("linear-out")[..., :3].astype(float), m["dst"]["min_luma"]/SDR_WHITE)
            try:
                check("linear-out = decode(mapped)", np.maximum(linearize(get("mapped")[..., :3].astype(float), m["dst"]), 0), lin, m["dst"]["primaries"], 0.15)
            except ValueError as e:
                print("  mapped:", e)
    if not checks:
        print("verify: nothing could be checked")
        return 2
    print("verify:", f"PASS ({checks} checks)" if not bad else f"{bad} mismatch(es) in {checks} checks")
    return 1 if bad else 0

def cmd_png(a):
    from PIL import Image
    run = Run(a.dir)
    f = run.frame(a.frame)
    img, st = run.stage(f, a.stage)
    v = img[..., :3]
    if a.stage in LINEAR_STAGES:
        v = np.clip(v, 0, 1)**(1/2.2)   # preview only: clips at 203 cd/m^2
    Image.fromarray((np.clip(v, 0, 1)*255 + .5).astype(np.uint8)).save(a.out)
    print("wrote", a.out)
    return 0

def main():
    argv, extra = sys.argv[1:], []
    if "--" in argv:
        i = argv.index("--")
        argv, extra = argv[:i], argv[i+1:]
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    s = p.add_subparsers(dest="cmd", required=True)
    q = s.add_parser("run"); q.add_argument("out"); q.add_argument("file")
    q.add_argument("--frames", default="all"); q.add_argument("--stages", default="all")
    q.add_argument("--size", default="native"); q.add_argument("--mpv"); q.add_argument("--force", action="store_true")
    q.set_defaults(fn=cmd_run, mpvopts=extra)
    q = s.add_parser("show"); q.add_argument("dir"); q.add_argument("--frame", type=int); q.set_defaults(fn=cmd_show)
    q = s.add_parser("pixel"); q.add_argument("dir"); q.add_argument("x", type=int); q.add_argument("y", type=int)
    q.add_argument("--frame", type=int); q.set_defaults(fn=cmd_pixel)
    q = s.add_parser("compare"); q.add_argument("a"); q.add_argument("b"); q.add_argument("--stages")
    q.add_argument("--tolerance", type=float, default=1.0); q.add_argument("--meta-tolerance", type=float, default=1e-3)
    q.add_argument("--max-meta", type=int, default=12); q.add_argument("--no-meta", action="store_true")
    q.set_defaults(fn=cmd_compare)
    q = s.add_parser("verify"); q.add_argument("dir"); q.add_argument("--frame", type=int); q.set_defaults(fn=cmd_verify)
    q.add_argument("--round-half", action="store_true", help="for GPUs that round when writing 16-bit float textures")
    q = s.add_parser("png"); q.add_argument("dir"); q.add_argument("stage"); q.add_argument("out")
    q.add_argument("--frame", type=int); q.set_defaults(fn=cmd_png)
    a = p.parse_args(argv)
    sys.exit(a.fn(a))

if __name__ == "__main__":
    main()
