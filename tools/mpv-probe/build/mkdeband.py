"""Lossless test clips with banding, for debanding against mpv (synthetic, no downloads): deband8.mkv (8-bit BT.709 SDR)
and deband10.mkv (10-bit HDR10). 640x360, 48 frames at 24 fps, the same picture throughout. Four rows of bands:
1. a luma ramp in steps of one code (8-bit) or two (10-bit), neutral chroma: what debanding smooths
2. a dark radial gradient with banded chroma
3. detail well above the threshold: what it must keep
4. steps of 2 and 4 codes (8-bit) or 4 and 8 (10-bit) in flat blocks: kept too
Run with the toolchain's Python: python mkdeband.py [OUT_DIR] (default: the clips folder next to this toolchain's FFmpeg)."""
import pathlib, subprocess, sys
import numpy as np

ROOT = pathlib.Path.home() / "mpv-build"
OUT = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "clips"
FF = ROOT / "msys64/ucrt64/bin/ffmpeg.exe"
W, H, N = 640, 360, 48


def planes(bits):
    k = 2 ** (bits - 8)
    step = 1 if bits == 8 else 2  # code steps of the bands
    x = np.arange(W)[None, :] / (W - 1)
    y = np.arange(H)[:, None]
    Y = np.zeros((H, W)); Cb = np.full((H // 2, W // 2), 128.0 * k); Cr = Cb.copy()
    # 1: ramp over 32 steps (8-bit: codes 16 to 48; 10-bit: 64 to 128)
    Y[0:90] = 16 * k + np.floor(x * 32) * step
    # 2: radial gradient, dark, chroma banded as well
    yy, xx = np.mgrid[90:180, 0:W]
    r = np.hypot(xx - W / 2, (yy - 135) * 2) / (W / 2)
    Y[90:180] = 40 * k + np.floor(np.clip(r, 0, 1) * 24) * step
    cy, cx = np.mgrid[45:90, 0:W // 2]
    Cb[45:90] = 128 * k + np.floor(cx / (W // 2) * 12) * step
    Cr[45:90] = 128 * k - np.floor((cy - 45) / 45 * 8) * step
    # 3: detail (amplitude well above the threshold)
    Y[180:270] = 60 * k + np.round(12 * k * np.sin(xx[:, :] / 3.0)[:90] * np.sin(np.arange(180, 270)[:, None] / 4.0))
    # 4: flat blocks, small steps that are real edges
    blk = (np.arange(W)[None, :] // 40) % 2
    Y[270:315] = 30 * k + blk * 2 * step
    Y[315:360] = 30 * k + blk * 4 * step
    return [np.round(p).astype("<u2" if bits > 8 else "u1") for p in (Y, Cb, Cr)]


def encode(name, bits, params, meta):
    raw = b"".join(p.tobytes() for p in planes(bits)) * N
    pix = "yuv420p10le" if bits > 8 else "yuv420p"
    cmd = [str(FF), "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", pix, "-s", f"{W}x{H}", "-r", "24", "-color_range", "tv", "-i", "-",
           *meta, "-c:v", "libx265", "-x265-params", "lossless=1:log-level=error" + params, "-pix_fmt", pix, str(OUT / name)]
    r = subprocess.run(cmd, input=raw, capture_output=True)
    print(name, r.returncode, r.stderr.decode()[:400])


OUT.mkdir(exist_ok=True)
encode("deband8.mkv", 8, ":colorprim=bt709:transfer=bt709:colormatrix=bt709", ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"])
encode("deband10.mkv", 10, ":colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:hdr10=1:repeat-headers=1"
       ":master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400",
       ["-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc"])
