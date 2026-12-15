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
def srt_time(t):
    ms = int(round(t * 1000)); return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"
def ass_time(t):
    cs = int(round(t * 100)); return f"{cs // 360000}:{cs // 6000 % 60:02d}:{cs // 100 % 60:02d}.{cs % 100:02d}"
def vtt_time(t):
    return srt_time(t).replace(",", ".")
def sub_cues(prefix):
    """Cue k shows from 2k + 0.5 to 2k + 1.5 s (k < 28); cue 3 at the top, 4 in italics, 5 on two lines; two overlap at 58-59 s."""
    out = []
    for k in range(28):
        text = f"{prefix} {k}"
        if k == 3: text = "{\\an8}" + text
        if k == 4: text = f"<i>{text}</i>"
        if k == 5: text = f"{text}\nsecond line"
        out.append((2 * k + 0.5, 2 * k + 1.5, text))
    out += [(58.0, 59.0, f"{prefix} A"), (58.5, 59.5, f"{prefix} B")]
    return out
def write_subs(base, prefix, fmt):
    cues = sub_cues(prefix)
    if fmt == "srt":
        return "".join(f"{n + 1}\n{srt_time(a)} --> {srt_time(b)}\n{t}\n\n" for n, (a, b, t) in enumerate(cues))
    if fmt == "vtt":
        return "WEBVTT\n\n" + "".join(f"{vtt_time(a)} --> {vtt_time(b)}{' line:0' if '{' in t else ''}\n{t.replace('{\\an8}', '')}\n\n" for a, b, t in cues)
    head = ("[Script Info]\nScriptType: v4.00+\nPlayResX: 1280\nPlayResY: 720\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
            "Style: Default,Liberation Sans,48,&H0000FFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,0,2,40,40,40,1\n\n"
            "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")
    return head + "".join(f"Dialogue: 0,{ass_time(a)},{ass_time(b)},Default,,0,0,0,,{t.replace('<i>', '{\\i1}').replace('</i>', '{\\i0}').replace(chr(10), '\\N')}\n" for a, b, t in cues)
def subs(name):
    """A 60 s clip with subtitle tracks (MKV: SRT English, default; ASS Japanese; MP4: MP4 text), and sidecar files for subs.mkv."""
    base = f"{name}.base.mkv"
    make(base, 60, (1280, 720), (24, 1), ["-c:v", "libx264", "-preset", "veryfast", "-g", "48"], ["-c:a", "aac", "-b:a", "128k"])
    tmp = OUT / "tmp"
    (tmp / "e.srt").write_text(write_subs(name, "Embedded", "srt"), encoding="utf-8")
    (tmp / "e.ass").write_text(write_subs(name, "Styled", "ass"), encoding="utf-8")
    if name.endswith(".mkv"):
        cmd = [FF, "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / base), "-i", str(tmp / "e.srt"), "-i", str(tmp / "e.ass"), "-map", "0", "-map", "1", "-map", "2", "-c", "copy",
               "-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=jpn", "-disposition:s:0", "default", "-disposition:s:1", "0", str(OUT / name)]
        stem = name[:-4]
        (OUT / f"{stem}.en.srt").write_text(write_subs(name, "Sidecar", "srt"), encoding="utf-8")
        (OUT / f"{stem}.fr.vtt").write_text(write_subs(name, "Piste", "vtt"), encoding="utf-8")
        (OUT / f"{stem}.de.ass").write_text(write_subs(name, "Datei", "ass"), encoding="utf-8")
    else:
        cmd = [FF, "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / base), "-i", str(tmp / "e.srt"), "-map", "0", "-map", "1", "-c:v", "copy", "-c:a", "copy", "-c:s", "mov_text",
               "-metadata:s:s:0", "language=eng", "-movflags", "+faststart", str(OUT / name)]
    subprocess.run(cmd, check=True)
    (OUT / base).unlink()
    for f in ("e.srt", "e.ass"): (tmp / f).unlink(missing_ok=True)

ANIM_FONT = pathlib.Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts" / "msyh.ttc"
def anim_ass():
    """Fansub-style ASS for anim.mkv (1920 x 1080): fading dialogue in a CJK font, karaoke, turning and revealed signs, and
    a sync mark: a 40 x 16 red box in the barcode band (y 88 to 104, black and white only) that \\move slides from x 100 to
    1700 over each 4 s event, so its position tells the
    time it was rendered for (x = 100 + 400 * (t - start)), to compare with the video frame shown with it."""
    font = "Microsoft YaHei" if ANIM_FONT.exists() else "Liberation Sans"
    head = ("[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
            f"Style: Default,{font},62,&H00FFFFFF,&H000000FF,&H00301010,&H90000000,0,0,0,0,100,100,0,0,1,3.5,1.5,2,80,80,60,1\n"
            f"Style: Kara,{font},64,&H00FFFFFF,&H0000A5FF,&H00402000,&H80000000,1,0,0,0,100,100,2,0,1,3,0,8,60,60,160,1\n"
            f"Style: Sign,{font},84,&H0000FFAA,&H000000FF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,4,0,5,0,0,0,1\n"
            "Style: Mark,Liberation Sans,40,&H000000FF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1\n\n"
            "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")
    ev = []
    d = lambda a, b, style, text, layer=0: ev.append(f"Dialogue: {layer},{ass_time(a)},{ass_time(b)},{style},,0,0,0,,{text}")
    for n in range(40):  # dialogue every 3 s
        a = 3 * n + 0.4
        d(a, a + 2.6, "Default", "{\\fad(150,150)}" + (f"第{n + 1}行：这是一个测试字幕，看看字体" if n % 2 else f"Line {n + 1}: a test of styled dialogue\\Nwith a second line"))
    for k in range(15):  # karaoke with fill sweeps, every 8 s
        a = 8 * k + 1.0
        d(a, a + 5, "Kara", "{\\blur1}" + "".join(f"{{\\kf35}}{s}" for s in ["春", "の", "風", " ", "に", "乗", "っ", "て", " ", "sing", " a", "long"]), 1)
        # as a karaoke template makes them: one line per syllable, all starting together, each popping up and fading in turn
        for j, s in enumerate("春の風に乗って"):
            x, t0 = 560 + 110 * j, 350 * j
            d(a, a + 5, "Kara", f"{{\\an5\\move({x},300,{x},260,{t0},{t0 + 350})\\blur2\\fad(0,400)\\t({t0},{t0 + 350},\\fscx140\\fscy140\\3c&H0000FF&)\\t({t0 + 350},{t0 + 700},\\fscx100\\fscy100)}}{s}", 4)
    for k in range(10):  # typesetting: a turning, growing, blurred sign and a revealed one
        a = 12 * k
        d(a + 0.5, a + 6.5, "Sign", "{\\pos(1500,620)\\blur3\\t(0,6000,\\frz360\\fscx150\\fscy150)}旋转标志 Sign", 2)
        d(a + 3, a + 8, "Sign", "{\\pos(420,620)\\bord6\\3c&H402080&\\clip(0,0,0,1080)\\t(0,2500,\\clip(0,0,900,1080))}揭示 Reveal", 2)
    for k in range(12):  # the sync mark
        a = 10 * k + 5
        d(a, a + 4, "Mark", "{\\move(100,88,1700,88)\\p1}m 0 0 l 40 0 40 16 0 16{\\p0}", 3)
    return head + "\n".join(ev) + "\n"
def anim(name):
    """A 2 minute 1080p 23.976 fps clip with a fansub-style ASS track (Chinese, default) and an attached CJK font."""
    base = f"{name}.base.mkv"
    make(base, 120, (1920, 1080), (24000, 1001), ["-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-g", "96"], ["-c:a", "aac", "-b:a", "128k"])
    tmp = OUT / "tmp"
    (tmp / "anim.ass").write_text(anim_ass(), encoding="utf-8")
    att = ["-attach", str(ANIM_FONT), "-metadata:s:t:0", "mimetype=application/x-truetype-font", "-metadata:s:t:0", f"filename={ANIM_FONT.name}"] if ANIM_FONT.exists() else []
    subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / base), "-i", str(tmp / "anim.ass"), "-map", "0", "-map", "1", "-c", "copy", *att,
                    "-metadata:s:s:0", "language=chi", "-metadata:s:s:0", "title=Fansub", "-disposition:s:0", "default", str(OUT / name)], check=True)
    (OUT / base).unlink()
    (tmp / "anim.ass").unlink(missing_ok=True)

def subs_long(name):
    """A 10 minute small clip with an SRT cue every second (cue k from k + 0.1 to k + 0.9 s, "Cue k"): subtitle packets spread
    through the whole file, for reading a track over a slow server."""
    base = f"{name}.base.mkv"
    make(base, 600, (320, 180), (24, 1), ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "35", "-g", "48"], ["-c:a", "aac", "-b:a", "48k"])
    tmp = OUT / "tmp"
    (tmp / "long.srt").write_text("".join(f"{k + 1}\n{srt_time(k + 0.1)} --> {srt_time(k + 0.9)}\nCue {k}\n\n" for k in range(600)), encoding="utf-8")
    subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / base), "-i", str(tmp / "long.srt"), "-map", "0", "-map", "1", "-c", "copy",
                    "-metadata:s:s:0", "language=eng", "-disposition:s:0", "default", str(OUT / name)], check=True)
    (OUT / base).unlink()
    (tmp / "long.srt").unlink(missing_ok=True)

def inband_pq(name):
    """3 s of HDR10 HEVC muxed as a stream with its parameter sets in the key frames: an hvcC without arrays and no Matroska
    Colour element, so only the SPS in the first packet says PQ (as an MKV muxed from a WEB-DL stream can be)."""
    tmp = OUT / f"{name}.tmp.mkv"
    subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24,format=yuv420p10le", "-t", "3",
                    "-c:v", "libx265", "-preset", "ultrafast", "-crf", "28", "-x265-params", "keyint=24:min-keyint=24:repeat-headers=1:log-level=error:hdr10=1:"
                    "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400",
                    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", str(tmp)], check=True)
    b = bytearray(tmp.read_bytes())
    def size_at(p):
        n = 1
        while not b[p] & (0x80 >> (n - 1)):
            n += 1
        v = b[p] & (0xFF >> n)
        for k in range(1, n):
            v = (v << 8) | b[p + k]
        return v, n
    def put_size(p, v, n):
        for k in range(n - 1, -1, -1):
            b[p + k] = v & 255
            v >>= 8
        b[p] |= 0x80 >> (n - 1)
    # CodecPrivate (63 A2): the hvcC head with numOfArrays 0, then a Void element where the arrays were
    p = b.find(b"\x63\xA2")
    size, n = size_at(p + 2)
    data = p + 2 + n
    assert b[data] == 1 and size > 40
    put_size(p + 2, 23, n)
    b[data + 22] = 0
    rest = size - 23
    b[data + 23] = 0xEC
    put_size(data + 24, rest - 9, 8)
    b[data + 32:data + 23 + rest] = bytes(rest - 9)
    # Colour (55 B0): an ID nothing knows, so readers skip the element
    c = b.find(b"\x55\xB0")
    assert c > 0
    b[c:c + 2] = b"\x5F\xFF"
    (OUT / name).write_bytes(b)
    tmp.unlink()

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
    "subs.mkv": subs,
    "subs.mp4": subs,
    "anim.mkv": anim,
    "subs-long.mkv": subs_long,
    "inband-pq.mkv": inband_pq,
}
if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for name in sys.argv[1:] or CLIPS:
        if sys.argv[1:] or not (OUT / name).exists():
            CLIPS[name](name)
            print("  ", round((OUT / name).stat().st_size / 1e6, 1), "MB", flush=True)
