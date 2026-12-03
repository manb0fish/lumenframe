"""Clipped pixels of Dolby Vision 5 on the hardware path, offline: Chrome's conversion simulated on FFmpeg's planes, recovery
methods scored against the true planes as ΔE ITP of the reshaped picture (before tone mapping, so larger than in the player).

  python dvclip.py check OUT               the simulation against a real Chrome capture from dvhw.mjs (a stream rewritten to YCgCo)
  python dvclip.py score YUV RPU.json T [methods]
      YUV: one frame, ffmpeg -ss T -i FILM -frames:v 1 -f rawvideo -pix_fmt yuv420p10le; RPU.json: from dvrpu.mjs
      methods (comma separated): plain (no recovery), prompt (least squares toward gray, unbounded), bounded (toward gray,
      clipped channels on their side of the limit), rule (bounded + luma floor + gate: the shader's per-pixel recovery),
      joint<N> (rule, then N joint steps near clipped pixels; the player runs joint2)

Model (measured with dvhw): chroma upsampled bilinearly as if centered, YCgCo with the constants of YCGCO_CHROME in
src/color/renderer.ts, rounded to 8 bits and clipped. On a real capture it matches 97.9% of channel values exactly, the rest
within one step. Polynomial reshaping only (no MMR). 3840x2160.
"""
import json, sys
import numpy as np

W, H = 3840, 2160
KY, KU, KV, U0, V0 = 1024.23, 1025.7, 1025.6, 512.5, 512.47
FINV = np.array([[KY / 4, KY / 2, KY / 4], [-KU / 4, KU / 2, -KU / 4], [KV / 2, 0, -KV / 2]])  # rgb -> codes, minus OFF
OFF = np.array([0, U0, V0])
A = np.array([[-1, 1], [1, 0], [-1, -1]], float)  # R, G, B = Y + A @ (Cg, Co), normalized

def load(path):
    a = np.fromfile(path, np.uint16).astype(np.float64)
    return a[:W * H].reshape(H, W), a[W * H:W * H * 5 // 4].reshape(H // 2, W // 2), a[W * H * 5 // 4:W * H * 3 // 2].reshape(H // 2, W // 2)

def up(c):
    """Chrome's chroma upsampling: bilinear, centered (3/4 nearest sample, 1/4 the next), edges clamped"""
    def ax(c, axis):
        n = c.shape[axis]; i = np.arange(n)
        even = 0.75 * c + 0.25 * np.take(c, np.maximum(i - 1, 0), axis); odd = 0.75 * c + 0.25 * np.take(c, np.minimum(i + 1, n - 1), axis)
        return np.stack([even, odd], axis + 1).reshape(c.shape[:axis] + (2 * n,) + c.shape[axis + 1:])
    return ax(ax(c, 0), 1)

def adj(x, sq=False):
    """adjoint of up(): pixels back onto chroma samples (sq: squared weights, the diagonal of the normal equations)"""
    w0, w1 = (0.5625, 0.0625) if sq else (0.75, 0.25)
    def ax(x):
        n = x.shape[0] // 2; i = np.arange(n); g = np.zeros((n,) + x.shape[1:]); ev, od = x[0::2], x[1::2]
        np.add.at(g, i, w0 * ev); np.add.at(g, np.maximum(i - 1, 0), w1 * ev); np.add.at(g, i, w0 * od); np.add.at(g, np.minimum(i + 1, n - 1), w1 * od)
        return g
    return ax(ax(x).T).T

def chrome(y, u, v):
    Y = y / KY; Cg = (up(u) - U0) / KU; Co = (up(v) - V0) / KV
    return np.clip(np.round(np.stack([Y - Cg + Co, Y + Cg, Y - Cg - Co], -1) * 255), 0, 255) / 255

def deconv(b):  # one step back from [1/8 3/4 1/8] both ways (chromaDeconv)
    w = [0.125, 0.75, 0.125]; p = np.pad(b, 1, mode="edge"); k = np.zeros_like(b)
    for j in range(3):
        for i in range(3): k += w[j] * w[i] * p[j:j + b.shape[0], i:i + b.shape[1]]
    return 2 * b - k

def planes(c):  # per-pixel codes -> luma, chroma planes (rgbSplit's block average, then chromaDeconv)
    blk = c[..., 1:].reshape(H // 2, 2, W // 2, 2, 2).mean((1, 3))
    return c[..., 0], deconv(blk[..., 0]), deconv(blk[..., 1])

# --- Dolby Vision reshaping and the picture's ITP ---
LMS2RGB_DV = np.array([[3.064396767855625, -2.165961226711146, 0.1015574148869036], [-0.65613130540261551, 1.7855694129834121, -0.12943951030147041], [0.017360633500538487, -0.047244531564539943, 1.0298894699757705]])
M1, M2, C1, C2, C3 = 2610 / 16384, 2523 / 4096 * 128, 3424 / 4096, 2413 / 4096 * 32, 2392 / 4096 * 32
LMS = np.array([[1688, 2146, 262], [683, 2951, 462], [99, 309, 3688]]) / 4096
ITP = np.array([[2048, 2048, 0], [6610, -13613, 7003], [17933, -17390, -543]]) / 4096 * np.array([[1], [0.5], [1]])
def pq_eotf(v): x = np.clip(v, 0, 1) ** (1 / M2); return (np.maximum(x - C1, 0) / (C2 - C3 * x)) ** (1 / M1)
def pq_oetf(v): x = np.maximum(v, 0) ** M1; return ((C1 + C2 * x) / (1 + C3 * x)) ** M2

def reshape(d, k, s):
    b = 32 + 168 * k; n = int(d[b])
    if n < 2: return s
    s = np.clip(s, d[b + 1], d[b + n]); seg = np.zeros(s.shape, int)
    for i in range(1, n - 1): seg[s >= d[b + 1 + i]] = i
    g = b + 12 + 4 * seg
    if np.any(d[g + 3]): raise SystemExit("MMR reshaping: not modelled here")
    return np.clip((d[g + 2] * s + d[g + 1]) * s + d[g], 0, 1)

class Rpu:
    def __init__(s, values):
        s.d = np.array(values, np.float64); s.N = s.d[3:12].reshape(3, 3); s.off = s.d[0:3]; s.lin = LMS2RGB_DV @ s.d[12:21].reshape(3, 3)
        s.gray, s.w = np.zeros(2), np.ones(2)  # as doviNeutral in src/color/renderer.ts
        for k in (1, 2):
            x, h = 0.5, 1e-3
            for _ in range(20):
                f = reshape(s.d, k, np.array(x)) - s.off[k]; df = (reshape(s.d, k, np.array(x + h)) - reshape(s.d, k, np.array(x - h))) / (2 * h)
                if abs(df) < 1e-4: s.w[k - 1] = 0; break
                x = float(np.clip(x - f / df, 0, 1))
            s.gray[k - 1] = x * 1024
    def itp(s, y, u, v):
        out = []
        for i in range(0, H, 216):  # in bands, to keep memory low
            sig = np.stack([reshape(s.d, k, c / 1024) for k, c in enumerate((y[i:i + 216], up(u[i // 2:i // 2 + 108]), up(v[i // 2:i // 2 + 108])))], -1)
            lin = pq_eotf((sig - s.off) @ s.N.T) @ s.lin.T
            out.append(pq_oetf(np.maximum(lin, 0) @ LMS.T) @ ITP.T)
        return np.concatenate(out)

# --- recovery ---
def per_pixel(rgb, rpu, bounded):
    """rgbSplit's recover(): of the codes giving the same RGB, the one nearest to gray (bounded: clipped channels stay on their side)"""
    c = rgb @ FINV.T + OFF
    lo, hi = rgb <= 0, rgb >= 1; clip = lo | hi
    mask = clip[..., 0] * 1 + clip[..., 1] * 2 + clip[..., 2] * 4; idx = np.nonzero(mask)
    c0, m, L, Hh = c[idx], mask[idx], lo[idx], hi[idx]
    w = rpu.w; r = w * (rpu.gray - c0[:, 1:]); best = c0.copy(); cost = (r ** 2).sum(-1)
    for s in range(1, 8):
        ok = (s & ~m) == 0 if bounded else m == s
        sel = np.array([(s >> k) & 1 for k in range(3)], float); cols = (w[:, None] * FINV[1:, :]) * sel
        t = (r @ cols) @ np.linalg.inv(cols.T @ cols + 1e-3 * np.eye(3)).T
        if bounded: ok &= ~((L & (t > 0.5 / 255)) | (Hh & (t < -0.5 / 255))).any(-1)
        cc = c0 + t @ FINV.T; q = ((w * (rpu.gray - cc[:, 1:])) ** 2).sum(-1); better = ok & (q < cost - 1e-6)
        best[better] = cc[better]; cost[better] = q[better]
    c[idx] = best
    return c

def rule(rgb, rpu, gate=32.0):
    """rgbSplit's recover(): bounded, then the move limited by the luma floor (first luma pivot) and faded by the chroma
    distance it could not remove"""
    c0 = rgb @ FINV.T + OFF; c = per_pixel(rgb, rpu, True); ymin = rpu.d[33] * 1024 if rpu.d[32] >= 2 else 0
    dy = c0[..., 0] - c[..., 0]; need = (c[..., 0] < ymin) & (dy > 1e-6) & (c0[..., 0] >= ymin)
    c = c0 + np.where(need, (c0[..., 0] - ymin) / np.where(dy > 1e-6, dy, 1), 1.0)[..., None] * (c - c0)
    q = ((rpu.w * (rpu.gray - c[..., 1:])) ** 2).sum(-1)
    return c0 + np.exp(-q / (2 * gate * gate))[..., None] * (c - c0)

def joint(rgb, rpu, steps, step=0.5, lam=1e-4):
    """jointPixel + jointChroma: Jacobi steps of least squares for the chroma samples near clipped pixels"""
    y, u, v = planes(rule(rgb, rpu))
    lo, hi = rgb <= 0, rgb >= 1; free = ~(lo | hi); near = adj((~free).any(-1).astype(float)) > 0
    g = np.array([(rpu.gray[0] - U0) / KU, (rpu.gray[1] - V0) / KV]); cg, co = (u - U0) / KU, (v - V0) / KV; y0 = y / KY
    def luma(cg, co):
        pc = up(cg)[..., None] * A[:, 0] + up(co)[..., None] * A[:, 1]; n = free.sum(-1)
        Y = np.where(n > 0, ((rgb - pc) * free).sum(-1) / np.maximum(n, 1), y0)
        Y = np.where(n == 0, np.clip(Y, np.where(hi, 1 - pc, -9).max(-1), np.where(lo, -pc, 9).min(-1)), Y)
        return Y, pc
    for _ in range(steps):
        Y, pc = luma(cg, co); pred = Y[..., None] + pc
        act = free | (lo & (pred > 0)) | (hi & (pred < 1)); res = np.where(act, rgb - pred, 0)
        ncg = cg + step * (adj((res * A[:, 0]).sum(-1)) + lam * 16 * (g[0] - cg)) / (adj((act * A[:, 0] ** 2).sum(-1), True) + lam * 16)
        nco = co + step * (adj((res * A[:, 1]).sum(-1)) + lam * 16 * (g[1] - co)) / (adj((act * A[:, 1] ** 2).sum(-1), True) + lam * 16)
        cg, co = np.where(near, ncg, cg), np.where(near, nco, co)
    Y, _ = luma(cg, co)
    return Y * KY, cg * KU + U0, co * KV + V0

def method(name, rgb, rpu):
    if name == "plain": return planes(rgb @ FINV.T + OFF)
    if name == "prompt": return planes(per_pixel(rgb, rpu, False))
    if name == "bounded": return planes(per_pixel(rgb, rpu, True))
    if name == "rule": return planes(rule(rgb, rpu))
    if name.startswith("joint"): return joint(rgb, rpu, int(name[5:] or 2))
    raise SystemExit(f"unknown method {name}")

if __name__ == "__main__":
    if sys.argv[1] == "check":
        import pathlib
        d = pathlib.Path(sys.argv[2]); y, u, v = load(d / "ref.yuv")
        real = np.fromfile(d / "none-u8.raw", np.uint8).reshape(H, W, 4)[..., :3].astype(np.float64) / 255
        e = np.abs(real - chrome(y, u, v)) * 255; cr, cs = ((real == 0) | (real == 1)).any(-1), ((chrome(y, u, v) == 0) | (chrome(y, u, v) == 1)).any(-1)
        print(f"channel values identical {(e < 0.5).mean() * 100:.1f}%, within one 8-bit step {(e < 1.5).mean() * 100:.2f}%; clipped pixels real {cr.mean() * 100:.2f}% simulated {cs.mean() * 100:.2f}%")
    else:
        yuv, rpus, t = sys.argv[2], json.load(open(sys.argv[3])), sys.argv[4]
        rpu = Rpu(rpus[t]["v"]); y, u, v = load(yuv); rgb = chrome(y, u, v); clip = ((rgb <= 0) | (rgb >= 1)).any(-1)
        print(f"t {t}: chroma that reshapes to gray {np.round(rpu.gray, 1)}, clipped pixels {clip.mean() * 100:.2f}%")
        T = rpu.itp(y, u, v)
        for nm in (sys.argv[5] if len(sys.argv) > 5 else "plain,prompt,bounded,rule,joint2").split(","):
            de = 720 * np.sqrt(((rpu.itp(*method(nm, rgb, rpu)) - T) ** 2).sum(-1))
            print(f"  {nm:8s} mean {de.mean():.3f}  p99 {np.percentile(de, 99):7.2f}  clipped pixels {de[clip].mean():7.2f}  others {de[~clip].mean():.3f}")
