"""Insert hand-packed HDR10+ (ST 2094-40) SEI messages into a HEVC test clip."""
import subprocess, pathlib
import os
TC = (os.environ.get("WP_TOOLCHAIN") or os.path.expanduser("~/mpv-build")).replace("\\", "/")  # the test toolchain folder
OUT = pathlib.Path(TC) / "clips"
FF = os.environ.get("WP_FFMPEG") or TC + "/msys64/ucrt64/bin/ffmpeg.exe"

class Bits:
    def __init__(self): self.b = ""
    def u(self, v, n): self.b += format(v, f"0{n}b"); return self
    def bytes(self):
        b = self.b + "0"*(-len(self.b) % 8)
        return bytes(int(b[i:i+8], 2) for i in range(0, len(b), 8))

b = Bits()
b.u(1, 2).u(400, 27).u(0, 1)                             # windows, target nits, no actual peak
for v in (12000, 11000, 10000): b.u(v, 17)               # maxscl: 1200, 1100, 1000 cd/m2
b.u(800, 17)                                             # average maxRGB: 80 cd/m2
dist = [(1, 10), (5, 9000), (10, 50), (25, 100), (50, 400), (75, 3000), (90, 8000), (95, 9000), (99, 10000)]
b.u(len(dist), 4)
for p, v in dist: b.u(p, 7).u(v, 17)
b.u(0, 10).u(0, 1)                                       # fraction bright, no mastering peak
anchors = [200, 400, 600, 700, 800, 900, 950, 980, 1000]
b.u(1, 1).u(409, 12).u(490, 12).u(len(anchors), 4)       # tone mapping: knee (0.1, 0.12)
for a in anchors: b.u(a, 10)
b.u(0, 1)
payload = bytes([0xB5, 0x00, 0x3C, 0x00, 0x01, 4, 1]) + b.bytes()
sei = bytes([4, len(payload)]) + payload + b"\x80"
esc, z = bytearray(), 0
for c in sei:
    if z >= 2 and c <= 3: esc.append(3); z = 0
    esc.append(c); z = z + 1 if c == 0 else 0
nal = b"\x00\x00\x00\x01" + bytes([39 << 1, 1]) + bytes(esc)

src = subprocess.run([FF, "-v", "error", "-i", str(OUT/"hdr10_p3_1000.mkv"), "-c", "copy", "-bsf:v", "hevc_mp4toannexb",
                      "-f", "hevc", "-"], capture_output=True, check=True).stdout
out, i, n = bytearray(), 0, 0
starts = []
while True:
    j = src.find(b"\x00\x00\x01", i)
    if j < 0: break
    starts.append(j); i = j + 3
for k, s in enumerate(starts):
    e = starts[k+1] if k+1 < len(starts) else len(src)
    while k+1 < len(starts) and src[e-1] == 0: e -= 1
    body = src[s+3:e]
    typ = (body[0] >> 1) & 63
    if typ < 32 and body[2] & 0x80:
        out += nal; n += 1
    out += b"\x00\x00\x00\x01" + body
(OUT/"hdr10plus.hevc").write_bytes(out)
r = subprocess.run([FF, "-v", "error", "-y", "-r", "24", "-i", str(OUT/"hdr10plus.hevc"), "-c", "copy", str(OUT/"hdr10plus.mp4")], capture_output=True)
print(n, "SEI inserted", r.stderr.decode()[:300])
