"""Generates test clips whose every frame identifies itself.

  python tests/gen_media.py [name ...]

Picture: the top tenth is a barcode (frame number, 24 bits, least significant left, then its complement), below it a
moving test pattern. The block at the bottom left is white during the first 100 ms of every second, black otherwise.
Sound: seeded noise (so any recording can be located to the sample by correlation) plus a 1 kHz beep of 50 ms every
second, starting exactly with the white block: at its first frame, which at 23.976 fps comes up to 41 ms after the second
(the beep used to start on the second: the 4K clip's sound was 20 to 32 ms early where the A/V test measures).
"""
import os, pathlib, shutil, subprocess, sys
import numpy as np

def _ffmpeg():
    """WP_FFMPEG, else the test toolchain's FFmpeg (WP_TOOLCHAIN, default ~/mpv-build), else ffmpeg on the PATH."""
    tc = pathlib.Path(os.environ.get("WP_TOOLCHAIN") or pathlib.Path.home() / "mpv-build") / "msys64/ucrt64/bin/ffmpeg.exe"
    return os.environ.get("WP_FFMPEG") or (str(tc) if tc.exists() else shutil.which("ffmpeg") or "ffmpeg")
FF = _ffmpeg()
OUT = pathlib.Path(__file__).parent / "media"
SR = 48000

def audio(seconds, channels=2, fps=(30, 1)):
    n = int(round(seconds * SR))
    rng = np.random.default_rng(1234)
    noise = rng.standard_normal(n) * 0.03
    t = np.arange(n)
    num, den = fps
    start = np.ceil(np.arange(int(seconds) + 2) * num / den - 1e-9) * den / num  # each second's first frame
    s0 = np.round(start * SR).astype(np.int64)[np.minimum(t // SR, len(start) - 1)]
    s0 = np.where(t >= s0, s0, np.round(start * SR).astype(np.int64)[np.maximum(t // SR - 1, 0)])
    d = t - s0
    beep = np.where((d >= 0) & (d < SR * 0.05), 0.5 * np.sin(2 * np.pi * 1000 * d / SR), 0.0)
    x = (noise + beep).astype(np.float32)
    y = np.zeros((n, channels), np.float32)
    if channels == 2:
        y[:, 0] = x; y[:, 1] = x
    else:  # everything in the center, so downmixing is exercised
        y[:, 2] = x
        y[:, 0] = noise * 0.5; y[:, 1] = -noise * 0.5
    return y

def marks(frames, fps_num, fps_den):
    """48 x 1 barcode images and 1 x 1 flash images, raw 8-bit grey."""
    k = np.arange(frames)[:, None]
    bits = (k >> np.arange(24)[None, :]) & 1
    bar = np.concatenate([bits, 1 - bits], 1).astype(np.uint8) * 255
    sec = (np.arange(frames) * fps_den / fps_num) % 1.0
    flash = np.where(sec < 0.1 - 1e-6, 255, 0).astype(np.uint8)
    return bar.tobytes(), flash.tobytes()

def make(name, seconds, size, fps, vcodec, acodec, channels=2, pix="yuv420p", extra=(), hdr=False, audio_seconds=None, noise=0):
    w, h = size
    num, den = fps
    frames = int(round(seconds * num / den))
    tmp = OUT / "tmp"
    tmp.mkdir(parents=True, exist_ok=True)
    bar, flash = marks(frames, num, den)
    (tmp / f"{name}.bar").write_bytes(bar)
    (tmp / f"{name}.flash").write_bytes(flash)
    rate = f"{num}/{den}"
    bh = (h // 10) & ~1
    fw, fh = (w // 6) & ~1, (h // 5) & ~1
    f = (f"testsrc2=s={w // 4 * 4}x{h}:r={rate}:d={seconds},format=yuv420p" + (f",noise=alls={noise}:allf=t" if noise else "") + "[v0];"
         f"[0:v]scale={w}:{bh}:flags=neighbor,format=yuv420p[bar];[1:v]scale={fw}:{fh}:flags=neighbor,format=yuv420p[fl];"
         f"[v0][bar]overlay=0:0:shortest=1[v1];[v1][fl]overlay=0:{h - fh}[v2];[v2]format={pix}")
    if hdr:
        f += ",setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc"
    f += "[v]"
    cmd = [FF, "-y", "-hide_banner", "-loglevel", "error",
           "-f", "rawvideo", "-pix_fmt", "gray", "-s", "48x1", "-r", rate, "-i", str(tmp / f"{name}.bar"),
           "-f", "rawvideo", "-pix_fmt", "gray", "-s", "1x1", "-r", rate, "-i", str(tmp / f"{name}.flash")]
    maps = ["-map", "[v]"]
    if acodec:
        a = audio(audio_seconds or seconds, channels, fps)
        (tmp / f"{name}.pcm").write_bytes(a.tobytes())
        cmd += ["-f", "f32le", "-ar", str(SR), "-ac", str(channels), "-i", str(tmp / f"{name}.pcm")]
        maps += ["-map", "2:a"]
    cmd += ["-filter_complex", f, *maps, *vcodec, *(acodec or []), *extra, str(OUT / name)]
    print("making", name, flush=True)
    subprocess.run(cmd, check=True)
    for s in ("bar", "flash", "pcm"):
        (tmp / f"{name}.{s}").unlink(missing_ok=True)

X265 = lambda p, key: ["-c:v", "libx265", "-preset", p, "-crf", "24", "-x265-params", f"keyint={key}:min-keyint={key}:scenecut=0:bframes=4:open-gop=1:log-level=error:hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400" if key > 100 else f"keyint={key}:log-level=error", "-tag:v", "hvc1"]
CLIPS = {
    # like the films: 4K HDR10, 8 s between key frames, E-AC-3 5.1
    "sync4k.mkv": lambda n: make(n, 180, (3840, 2160), (24000, 1001), X265("ultrafast", 192), ["-c:a", "eac3", "-b:a", "640k"], 6, "yuv420p10le", hdr=True, noise=6),
    "sync1080.mp4": lambda n: make(n, 600, (1920, 1080), (30, 1), ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-g", "150"], ["-c:a", "aac", "-b:a", "192k"], extra=["-movflags", "+faststart"]),
    "av1.mkv": lambda n: make(n, 120, (1920, 1080), (24, 1), ["-c:v", "libsvtav1", "-preset", "10", "-crf", "35", "-g", "120"], ["-c:a", "libopus", "-b:a", "160k"], pix="yuv420p10le", hdr=True),
    "vp9.webm": lambda n: make(n, 60, (1280, 720), (25, 1), ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "3M", "-g", "100", "-row-mt", "1"], ["-c:a", "libopus"]),
    "hevc60.mkv": lambda n: make(n, 120, (1920, 1080), (60000, 1001), X265("ultrafast", 90), ["-c:a", "flac"], pix="yuv420p10le"),
    "noaudio.mp4": lambda n: make(n, 40, (1280, 720), (24, 1), ["-c:v", "libx264", "-preset", "veryfast", "-g", "72"], None),
    "shortaudio.mkv": lambda n: make(n, 40, (1280, 720), (24, 1), ["-c:v", "libx264", "-preset", "veryfast", "-g", "72"], ["-c:a", "ac3"], audio_seconds=25),
    "short.mkv": lambda n: make(n, 12, (1280, 720), (24, 1), X265("ultrafast", 48), ["-c:a", "eac3"], 6, "yuv420p10le"),
}
if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for name in sys.argv[1:] or CLIPS:
        if sys.argv[1:] or not (OUT / name).exists():
            CLIPS[name](name)
            print("  ", round((OUT / name).stat().st_size / 1e6, 1), "MB", flush=True)
