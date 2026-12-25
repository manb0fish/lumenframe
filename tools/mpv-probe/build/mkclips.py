"""Generate lossless test clips with known code values (synthetic, no downloads)."""
import subprocess, sys, numpy as np, pathlib
import os
TC = (os.environ.get("WP_TOOLCHAIN") or os.path.expanduser("~/mpv-build")).replace("\\", "/")  # the test toolchain folder
OUT = pathlib.Path(TC) / "clips"; OUT.mkdir(exist_ok=True)
FF = os.environ.get("WP_FFMPEG") or TC + "/msys64/ucrt64/bin/ffmpeg.exe"
W, H = 640, 360
M1, M2 = 2610/4096/4, 2523/4096*128
C1, C2, C3 = 3424/4096, 2413/4096*32, 2392/4096*32
def pq(n):
    x = (np.maximum(n, 0)/1e4)**M1
    return ((C1+C2*x)/(1+C3*x))**M2
def hlg(e):  # scene linear 0..1 -> signal
    a, b, c = 0.17883277, 0.28466892, 0.55991073
    return np.where(e <= 1/12, np.sqrt(3*np.maximum(e, 0)), a*np.log(np.maximum(12*e-b, 1e-9))+c)

def scene(t, gain):
    """Linear BT.2020 light in cd/m^2: ramps, saturated ramps, grey detail, moving highlight."""
    x = np.linspace(0, 1, W)[None, :]
    img = np.zeros((H, W, 3))
    ramp = 4000*x**4
    img[0:60] = ramp[..., None]
    for i, col in enumerate([(1,0,0),(0,1,0),(0,0,1),(0,1,1),(1,0,1),(1,1,0)]):
        img[60+30*i:90+30*i] = 1000*(x**3)[..., None]*np.array(col)
    yy, xx = np.mgrid[0:120, 0:W]
    img[240:] = (20 + 15*np.sin(xx/5.0)*np.sin(yy/7.0))[..., None]
    cx = int(60 + 10*t) % W
    img[260:300, max(cx-20, 0):cx+20] = (1500, 1100, 300)
    return img*gain

def encode(name, frames, extra, meta):
    # full precision RGB -> lossless gbrp10 HEVC would not be 4:2:0, so convert to BT.2020 YCbCr here
    Kr, Kb = 0.2627, 0.0593
    raw = bytearray()
    for f in frames:
        R, G, B = f[..., 0], f[..., 1], f[..., 2]
        Y = Kr*R+(1-Kr-Kb)*G+Kb*B
        Cb = (B-Y)/(2*(1-Kb)); Cr = (R-Y)/(2*(1-Kr))
        y = np.round(64+876*Y).astype("<u2")
        ds = lambda p: p.reshape(H//2, 2, W//2, 2).mean((1, 3))
        cb = np.round(512+896*ds(Cb)).astype("<u2"); cr = np.round(512+896*ds(Cr)).astype("<u2")
        raw += y.tobytes()+cb.tobytes()+cr.tobytes()
    cmd = [FF, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p10le", "-s", f"{W}x{H}", "-r", "24",
           "-color_range", "tv", "-i", "-", *meta, "-c:v", "libx265", "-x265-params", "lossless=1:log-level=error"+extra,
           "-pix_fmt", "yuv420p10le", str(OUT/name)]
    r = subprocess.run(cmd, input=bytes(raw), capture_output=True, cwd=str(OUT))
    print(name, r.returncode, r.stderr.decode()[:400])

def gains():
    for t in range(48):
        yield t, (0.25 if t < 24 else 1.0)    # hard scene change at frame 24

MD = ":hdr10=1:repeat-headers=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(%d,50):max-cll=%d,400"
T = lambda trc: ["-color_primaries", "bt2020", "-color_trc", trc, "-colorspace", "bt2020nc"]
C = lambda trc: ":colorprim=bt2020:transfer=%s:colormatrix=bt2020nc" % trc
encode("hdr10_p3_1000.mkv", [pq(scene(t, g)) for t, g in gains()], C("smpte2084")+MD % (10000000, 1000), T("smpte2084"))
encode("hdr10_nometa.mkv", [pq(scene(t, g)) for t, g in gains()], C("smpte2084"), T("smpte2084"))
encode("hlg.mkv", [hlg(np.clip(scene(t, g)/4000, 0, 1)) for t, g in gains()], C("arib-std-b67"), T("arib-std-b67"))
encode("sdr.mkv", [np.clip(scene(t, g)/1000, 0, 1)**(1/2.4) for t, g in gains()], C("bt2020-10"), T("bt2020-10"))

# 10-bit H.264 of two of them (B-frames, weighted prediction, CABAC, 8x8 transform), nearly lossless
def h264_10(src, name, trc):
    r = subprocess.run([FF, "-v", "error", "-y", "-i", str(OUT/src), "-c:v", "libx264", "-preset", "slow", "-crf", "6", "-pix_fmt", "yuv420p10le",
                        "-color_range", "tv", "-color_primaries", "bt2020", "-color_trc", trc, "-colorspace", "bt2020nc", str(OUT/name)], capture_output=True)
    print(name, r.returncode, r.stderr.decode()[:400])
h264_10("sdr.mkv", "h264_10.mkv", "bt2020-10")
h264_10("hdr10_nometa.mkv", "h264_10pq.mkv", "smpte2084")
