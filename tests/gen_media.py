"""Generates test clips whose every frame identifies itself.

  python tests/gen_media.py [name ...]

Picture: the top tenth is a barcode (frame number, 24 bits, least significant left, then its complement), below it a
moving test pattern. The block at the bottom left is white during the first 100 ms of every second, black otherwise.
Sound: seeded noise (so any recording can be located to the sample by correlation) plus a 1 kHz beep of 50 ms every
second, starting exactly with the white block: at its first frame, which at 23.976 fps comes up to 41 ms after the second
(the beep used to start on the second: the 4K clip's sound was 20 to 32 ms early where the A/V test measures).
"""
import json, os, pathlib, shutil, subprocess, sys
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

# PGS (Blu-ray subtitles), written segment by segment: FFmpeg can decode PGS but has no encoder.
PGS_W, PGS_H = 1920, 1080  # the composition: as on UHD discs, 1080p graphics over a video of another size (here 720p)
PGS_RGBA = [(0, 0, 0, 0), (255, 255, 255, 255), (16, 16, 16, 255), (40, 40, 40, 128), (230, 40, 40, 255), (40, 200, 60, 255),
            (40, 70, 230, 255), (250, 220, 40, 200), (255, 255, 255, 64), (120, 200, 255, 160)]

def pgs_ycbcr(r, g, b):
    """BT.709, limited range: what an HD disc's palette holds (players convert back with BT.709 above 576 lines)."""
    y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    return [int(round(16 + 219 * y / 255)), int(round(128 + 224 * 0.5 * (r - y) / (0.7874 * 255))), int(round(128 + 224 * 0.5 * (b - y) / (0.9278 * 255)))]

def pgs_rgb(yy, cr, cb):
    """The palette entry as a player shows it (BT.709 limited range back to full range RGB, rounded and clamped)."""
    y, cr, cb = (yy - 16) * 255 / 219, (cr - 128) * 255 / 224, (cb - 128) * 255 / 224
    return [max(0, min(255, int(round(v)))) for v in (y + 1.5748 * cr, y - 0.1873 * cb - 0.4681 * cr, y + 1.8556 * cb)]

def pgs_palette(alpha_scale=1.0):
    """Palette entries (id, Y, Cr, Cb, A) and the RGBA each shows as."""
    ent, shown = [], {}
    for i, (r, g, b, a) in enumerate(PGS_RGBA):
        yy, cb, cr = pgs_ycbcr(r, g, b)[0], pgs_ycbcr(r, g, b)[2], pgs_ycbcr(r, g, b)[1]
        a = int(round(a * alpha_scale))
        ent.append((i, yy, cr, cb, a))
        shown[i] = (*pgs_rgb(yy, cr, cb), a)
    return ent, shown

def pgs_rle(a):
    """PGS run-length code of an index image: a non-zero byte is one pixel; 0 starts a run (or ends the line)."""
    out = bytearray()
    for row in a:
        x, n = 0, len(row)
        while x < n:
            c, L = int(row[x]), 1
            while x + L < n and row[x + L] == c and L < 16383: L += 1
            if c and L < 3: out += bytes([c]) * L
            elif not c: out += bytes([0, L]) if L < 64 else bytes([0, 0x40 | L >> 8, L & 0xFF])
            else: out += bytes([0, 0x80 | L, c]) if L < 64 else bytes([0, 0xC0 | L >> 8, L & 0xFF, c])
            x += L
        out += b"\0\0"
    return bytes(out)

def pgs_seg(kind, p): return bytes([kind]) + len(p).to_bytes(2, "big") + p
def pgs_pcs(num, state, pal_update, objs):
    """objs: (object id, window id, x, y, forced, crop or None) with crop = (x, y, w, h) inside the object."""
    o = b"".join(i.to_bytes(2, "big") + bytes([w, (0x80 if c else 0) | (0x40 if f else 0)]) + x.to_bytes(2, "big") + y.to_bytes(2, "big")
                 + (b"".join(v.to_bytes(2, "big") for v in c) if c else b"") for i, w, x, y, f, c in objs)
    return pgs_seg(0x16, PGS_W.to_bytes(2, "big") + PGS_H.to_bytes(2, "big") + bytes([0x10]) + num.to_bytes(2, "big") + bytes([state, 0x80 if pal_update else 0, 0, len(objs)]) + o)
def pgs_wds(wins): return pgs_seg(0x17, bytes([len(wins)]) + b"".join(bytes([i]) + b"".join(v.to_bytes(2, "big") for v in r) for i, r in enumerate(wins)))
def pgs_pds(version, ent): return pgs_seg(0x14, bytes([0, version]) + b"".join(bytes(e) for e in ent))
def pgs_ods(oid, a):
    """One object, in as many segments as it needs (a segment holds at most 65535 bytes)."""
    h, w = a.shape
    data, segs, first = pgs_rle(a), [], True
    while first or data:
        head = oid.to_bytes(2, "big") + bytes([0])
        room = 65535 - len(head) - 1 - (7 if first else 0)
        part, data = data[:room], data[room:]
        flags = (0x80 if first else 0) | (0x40 if not data else 0)
        size = (len(pgs_rle(a)) + 4).to_bytes(3, "big") + w.to_bytes(2, "big") + h.to_bytes(2, "big") if first else b""
        segs.append(pgs_seg(0x15, head + bytes([flags]) + size + part))
        first = False
    return segs

def pgs_label(n, w=600, h=120):
    """An object that tells which display set it belongs to: white box, black border, translucent rim and shadow, and the
    number n as 8 bars (red = 1, blue = 0, least significant left)."""
    a = np.zeros((h, w), np.uint8)
    a[:, :] = 8; a[2:-2, 2:-2] = 2; a[6:-6, 6:-6] = 1
    a[-4:, 8:] = 3
    for k in range(8):
        x0 = 40 + k * 66
        a[30:90, x0:x0 + 50] = 4 if n >> k & 1 else 6
    return a

def pgs_stripes(w=400, h=100):
    a = np.zeros((h, w), np.uint8)
    yy, xx = np.mgrid[0:h, 0:w]
    a[(xx + yy) // 20 % 3 == 0] = 5
    a[(xx + yy) // 20 % 3 == 1] = 7
    return a

def pgs_noise(w=1800, h=400, seed=7):
    """Random runs of every colour: enough code to need several segments."""
    rng = np.random.default_rng(seed)
    a = np.zeros((h, w), np.uint8)
    for y in range(h):
        x = 0
        while x < w:
            L = int(rng.integers(1, 9)); a[y, x:x + L] = int(rng.integers(0, len(PGS_RGBA))); x += L
    return a

def pgs_stream(fps):
    """The display sets of tests/media/pgs.sup (times on frame starts), each with the picture a player should show."""
    t = lambda s: round(s * fps) / fps
    ent, shown = pgs_palette(); ent2, shown2 = pgs_palette(0.5)
    A1, A2, A9, B, C = pgs_label(1), pgs_label(2), pgs_label(9), pgs_stripes(), pgs_noise()
    sets = []  # (time, segments, [(object, x, y, crop)], palette shown, note)
    def ds(s, segs, objs, pal, note): sets.append((t(s), segs, objs, pal, note))
    w1 = [(660, 900, 600, 120)]; w2 = [(660, 900, 600, 120), (100, 80, 400, 100)]; w3 = [(60, 600, 1800, 400)]
    ds(1.0, [pgs_pcs(0, 0x80, False, [(0, 0, 660, 900, False, None)]), pgs_wds(w1), pgs_pds(0, ent), *pgs_ods(0, A1)], [(A1, 660, 900, None)], shown, "epoch start, one object")
    ds(2.5, [pgs_pcs(1, 0x00, False, []), pgs_wds(w1)], [], shown, "clear")
    ds(3.0, [pgs_pcs(2, 0x80, False, [(0, 0, 660, 900, False, None), (1, 1, 100, 80, False, None)]), pgs_wds(w2), pgs_pds(0, ent), *pgs_ods(0, A2), *pgs_ods(1, B)],
       [(A2, 660, 900, None), (B, 100, 80, None)], shown, "epoch start, two objects")
    ds(4.0, [pgs_pcs(3, 0x00, True, [(0, 0, 660, 900, False, None), (1, 1, 100, 80, False, None)]), pgs_pds(1, ent2)],
       [(A2, 660, 900, None), (B, 100, 80, None)], shown2, "palette update only (fade to half)")
    ds(5.0, [pgs_pcs(4, 0x00, False, [(0, 0, 660, 900, False, None), (1, 1, 300, 80, False, (100, 0, 200, 100))]), pgs_wds(w2)],
       [(A2, 660, 900, None), (B, 300, 80, (100, 0, 200, 100))], shown2, "object 1 cropped and moved, earlier objects and palette")
    ds(6.0, [pgs_pcs(5, 0x00, False, []), pgs_wds(w2)], [], shown2, "clear")
    ds(7.0, [pgs_pcs(6, 0x80, False, [(2, 0, 60, 600, False, None)]), pgs_wds(w3), pgs_pds(0, ent), *pgs_ods(2, C)], [(C, 60, 600, None)], shown, "epoch start, an object in several segments")
    ds(9.0, [pgs_pcs(7, 0x40, False, [(2, 0, 60, 600, False, None)]), pgs_wds(w3), pgs_pds(0, ent), *pgs_ods(2, C)], [(C, 60, 600, None)], shown, "acquisition point (all sent again)")
    ds(11.0, [pgs_pcs(8, 0x00, False, []), pgs_wds(w3)], [], shown, "clear")
    ds(12.0, [pgs_pcs(9, 0x80, False, [(0, 0, 660, 60, True, None)]), pgs_wds([(660, 60, 600, 120)]), pgs_pds(0, ent), *pgs_ods(0, A9)], [(A9, 660, 60, None)], shown, "epoch start, forced object at the top")
    ds(13.5, [pgs_pcs(10, 0x00, False, []), pgs_wds([(660, 60, 600, 120)])], [], shown, "clear")
    return sets

def pgs_picture(objs, pal):
    """The composition a player shows for a display set: objects at their places (cropped where asked), RGBA."""
    img = np.zeros((PGS_H, PGS_W, 4), np.uint8)
    lut = np.array([pal.get(i, (0, 0, 0, 0)) for i in range(256)], np.uint8)
    for a, x, y, crop in objs:
        if crop: cx, cy, cw, ch = crop; a = a[cy:cy + ch, cx:cx + cw]
        h, w = a.shape
        img[y:y + h, x:x + w] = lut[a]
    return img

def pgs(name):
    """A 16 s 720p 23.976 fps clip with a PGS track (1080p graphics), the same stream as tests/media/pgs.sup, and the picture
    each display set should show (pgs-expected/ds<k>.png, RGBA; pgs.json lists the display sets)."""
    fps = 24000 / 1001
    sets = pgs_stream(fps)
    sup = b"".join(b"PG" + round(tm * 90000).to_bytes(4, "big") + b"\0\0\0\0" + s for tm, segs, *_ in sets for s in [*segs, pgs_seg(0x80, b"")])
    (OUT / "pgs.sup").write_bytes(sup)
    exp = OUT / "pgs-expected"
    exp.mkdir(exist_ok=True)
    meta = []
    for k, (tm, segs, objs, pal, note) in enumerate(sets):
        subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{PGS_W}x{PGS_H}", "-i", "-", str(exp / f"ds{k}.png")],
                       input=pgs_picture(objs, pal).tobytes(), check=True)
        meta.append({"k": k, "t": tm, "end": sets[k + 1][0] if k + 1 < len(sets) else None, "objects": len(objs), "note": note})
    (OUT / "pgs.json").write_text(json.dumps({"w": PGS_W, "h": PGS_H, "sets": meta}, indent=1), encoding="utf-8")
    base = f"{name}.base.mkv"
    make(base, 16, (1280, 720), (24000, 1001), ["-c:v", "libx264", "-preset", "veryfast", "-g", "48"], ["-c:a", "aac", "-b:a", "96k"])
    subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", "-i", str(OUT / base), "-i", str(OUT / "pgs.sup"), "-map", "0", "-map", "1", "-c", "copy", "-copyts",
                    "-metadata:s:s:0", "language=eng", "-disposition:s:0", "default", str(OUT / name)], check=True)
    (OUT / base).unlink()

def pgs_hdr(name):
    """4 s of 1080p HDR10 video with a PGS track: one display set at 0.5 s, five boxes 300x200 at x 60 + 370i, y 800 (Y 133
    and 152 grey as UHD discs' subtitles have, white, black, an orange), for how a player maps PGS of HDR video."""
    ent = [(0, 16, 128, 128, 0), (1, 133, 128, 128, 255), (2, 152, 128, 128, 255), (3, 235, 128, 128, 255), (4, 16, 128, 128, 255), (5, 150, 170, 70, 255)]
    a = np.zeros((200, 1780), np.uint8)
    for i in range(5): a[:, i * 370:i * 370 + 300] = i + 1
    segs = [pgs_pcs(0, 0x80, False, [(0, 0, 60, 800, False, None)]), pgs_wds([(60, 800, 1780, 200)]), pgs_pds(0, ent), *pgs_ods(0, a), pgs_seg(0x80, b"")]
    sup, base = OUT / f"{name}.sup.tmp", OUT / f"{name}.base.mkv"
    sup.write_bytes(b"".join(b"PG" + round(0.5 * 90000).to_bytes(4, "big") + b"\0\0\0\0" + s for s in segs))
    subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x303030:size=1920x1080:rate=24", "-t", "4", "-pix_fmt", "yuv420p10le",
                    "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "keyint=24:log-level=error:hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:"
                    "master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400",
                    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", str(base)], check=True)
    subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", "-i", str(base), "-f", "sup", "-i", str(sup), "-map", "0", "-map", "1", "-c", "copy", "-copyts",
                    "-metadata:s:s:0", "language=eng", "-disposition:s:0", "default", str(OUT / name)], check=True)
    base.unlink(); sup.unlink()

def odd(name):
    """Valid files that are out of the ordinary (tests/e2e/unusual.mjs). Picture: four quarters, red and green over blue and
    white, and a yellow bar at the right edge, so that a wrong crop, aspect or turn shows. Sound: a 1 kHz tone."""
    k = name.split(".")[0][4:]
    long = k == "paused51"
    d, rate, ch = 60 if long else 8, 192000 if k == "192k" else 48000, 6 if long else 2
    w, h = (320, 240) if long else (1440, 1080)
    pic = (f"color=c=red:s={w}x{h}:r=24:d={d},drawbox=x=iw/2:y=0:w=iw/2:h=ih/2:c=lime:t=fill,drawbox=x=0:y=ih/2:w=iw/2:h=ih/2:c=blue:t=fill,"
           f"drawbox=x=iw/2:y=ih/2:w=iw/2:h=ih/2:c=white:t=fill,drawbox=x=iw*23/24:y=0:w=iw/24:h=ih:c=yellow:t=fill,setsar={'4/3' if k == 'anamorphic' else '1'}")
    tone = f"aevalsrc={'|'.join(['0.3*sin(2*PI*1000*t)'] * ch)}:s={rate}:d={d}" + (":c=5.1" if ch == 6 else "")
    off_v, off_a = ["-itsoffset", "2"] if k == "latevideo" else [], ["-itsoffset", {"lateaudio": "1.5", "badaudio": "0.02"}[k]] if k in ("lateaudio", "badaudio") else []
    ac = {"192k": ["-c:a", "flac", "-sample_fmt", "s16"], "lateaudio": ["-c:a", "libopus"], "twoaudio": ["-c:a", "aac"], "gap": ["-c:a", "libopus"]}.get(k, ["-c:a", "ac3", "-b:a", "448k" if ch == 6 else "192k"])
    two = k in ("lateaudio", "twoaudio", "gap")  # the first track is an ordinary one
    dst = OUT / ("tmp/" + name if k == "rotated" else name)
    (OUT / "tmp").mkdir(parents=True, exist_ok=True)
    print("making", name, flush=True)
    run = lambda *a: subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", *a], check=True)
    run(*off_v, "-f", "lavfi", "-i", pic, *(["-f", "lavfi", "-i", tone] if two else []), *off_a, "-f", "lavfi", "-i", tone,
        "-map", "0:v", "-map", "1:a", *(["-map", "2:a"] if two else []), "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "24", "-pix_fmt", "yuv420p",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", *ac, str(dst))
    if k == "rotated":
        run("-display_rotation", "90", "-i", str(dst), "-c", "copy", str(OUT / name))
        dst.unlink()
    if k == "gap":  # the second track without its packets from 2.5 to 5.5 s
        cut = dst.with_suffix(".tmp.mkv"); dst.rename(cut)
        run("-i", str(cut), "-map", "0", "-c", "copy", "-cluster_time_limit", "500", "-bsf:a:1", "noise=amount=0:drop='between(pts*tb,2.5,5.5)'", str(dst)); cut.unlink()
        # A default duration for that track, as mkvmerge writes and FFmpeg does not, in place of its SeekPreRoll (7 bytes both; 16.8 ms fit):
        # without one a packet's length is the way to the next, and there is no hole
        b = bytearray(dst.read_bytes())
        i = b.rfind(b"\x56\xbb\x84", 0, b.find(b"\x1f\x43\xb6\x75"))
        assert i > 0
        b[i:i + 7] = b"\x23\xe3\x83\x83\xff\xff\xff"
        dst.write_bytes(b)
    if k == "badaudio":  # AC-3 packets without their sync word: the first two, one at 2 s, 20 in a row at 4 s
        b = bytearray(dst.read_bytes())
        head, at, pos = None, [], 0
        while (pos := b.find(b"\x0b\x77", pos)) >= 0:
            head = head or bytes(b[pos + 4:pos + 6])
            if bytes(b[pos + 4:pos + 6]) == head: at.append(pos)
            pos += 2
        assert abs(len(at) - d * SR / 1536) < 3, len(at)
        for i in [0, 1, 62, *range(125, 145)]: b[at[i]:at[i] + 2] = b"\0\0"
        dst.write_bytes(b)
    if k == "twoaudio":  # the second track's CodecPrivate (63 A2) under an ID nobody knows
        b = bytearray(dst.read_bytes())
        i = b.rfind(b"\x63\xa2", 0, b.find(b"\x1f\x43\xb6\x75"))
        b[i:i + 2] = b"\x63\xa4"
        dst.write_bytes(b)

def silent(name):
    """The 4K clip's first minute without sound: its video runs dry on a slow network while nothing else does."""
    subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", "-t", "60", "-i", str(OUT / "sync4k.mkv"), "-an", "-c", "copy", str(OUT / name)], check=True)

def recording(name):
    """MPEG-TS as a receiver writes it: start codes, time stamps from 10 hours on. HEVC HDR10 with E-AC-3, or H.264 with AAC."""
    src, t = ("sync1080.mp4", ["-t", "20"]) if "avc" in name else ("short.mkv", [])
    subprocess.run([FF, "-y", "-hide_banner", "-loglevel", "error", *t, "-i", str(OUT / src), "-c", "copy", "-output_ts_offset", "36000", "-f", "mpegts", str(OUT / name)], check=True)

ODD = ["odd-anamorphic.mkv", "odd-rotated.mp4", "odd-192k.mkv", "odd-latevideo.mkv", "odd-lateaudio.mkv", "odd-badaudio.mkv", "odd-twoaudio.mkv", "odd-gap.mkv", "odd-paused51.mkv"]

CLIPS = {
    # like the films: 4K HDR10, 8 s between key frames, E-AC-3 5.1
    "sync4k.mkv": lambda n: make(n, 180, (3840, 2160), (24000, 1001), X265("ultrafast", 192), ["-c:a", "eac3", "-b:a", "640k"], 6, "yuv420p10le", hdr=True, noise=6),
    "sync1080.mp4": lambda n: make(n, 600, (1920, 1080), (30, 1), ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-g", "150"], ["-c:a", "aac", "-b:a", "192k"], extra=["-movflags", "+faststart"]),
    "av1.mkv": lambda n: make(n, 120, (1920, 1080), (24, 1), ["-c:v", "libsvtav1", "-preset", "10", "-crf", "35", "-g", "120"], ["-c:a", "libopus", "-b:a", "160k"], pix="yuv420p10le", hdr=True),
    "vp9.webm": lambda n: make(n, 60, (1280, 720), (25, 1), ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "3M", "-g", "100", "-row-mt", "1"], ["-c:a", "libopus"]),
    "hevc60.mkv": lambda n: make(n, 120, (1920, 1080), (60000, 1001), X265("ultrafast", 90), ["-c:a", "flac"], pix="yuv420p10le"),
    "noaudio.mp4": lambda n: make(n, 40, (1280, 720), (24, 1), ["-c:v", "libx264", "-preset", "veryfast", "-g", "72"], None),
    "shortaudio.mkv": lambda n: make(n, 40, (1280, 720), (24, 1), ["-c:v", "libx264", "-preset", "veryfast", "-g", "72"], ["-c:a", "ac3"], audio_seconds=25),
    "longaudio.mkv": lambda n: make(n, 10, (1280, 720), (24, 1), X265("ultrafast", 48), ["-c:a", "eac3"], 6, "yuv420p10le", audio_seconds=14),
    "high10.mkv": lambda n: make(n, 12, (1280, 720), (24, 1), ["-c:v", "libx264", "-preset", "veryfast", "-g", "48"], ["-c:a", "aac"], pix="yuv420p10le"),
    "short.mkv": lambda n: make(n, 12, (1280, 720), (24, 1), X265("ultrafast", 48), ["-c:a", "eac3"], 6, "yuv420p10le"),
    "subs.mkv": subs,
    "subs.mp4": subs,
    "anim.mkv": anim,
    "subs-long.mkv": subs_long,
    "inband-pq.mkv": inband_pq,
    "pgs.mkv": pgs,
    "pgs-hdr.mkv": pgs_hdr,
    **{n: odd for n in ODD},
    "odd-silent.mkv": silent,
    "odd-hevc.ts": recording, "odd-avc.ts": recording,
}
if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for name in sys.argv[1:] or CLIPS:
        if sys.argv[1:] or not (OUT / name).exists():
            CLIPS[name](name)
            print("  ", round((OUT / name).stat().st_size / 1e6, 1), "MB", flush=True)
