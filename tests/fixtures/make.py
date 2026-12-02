"""Condenses mpv-probe recordings (metadata only, no pictures) into fixtures for tests/unit/params.test.ts."""
import json, os, pathlib, sys
R = pathlib.Path(os.environ.get("WP_TOOLCHAIN") or pathlib.Path.home() / "mpv-build") / "web" / "rec"
def cut(f):
    c, p = f["color_map"], f["peak"]
    k = dict(src=f["image"]["color"], dst=f["target"]["color"], peak=None, map=None)
    if p.get("valid"):
        k["peak"] = dict(workgroups=p["workgroups"], active=p["active_workgroups"], measured=p["measured"], smoothed=p["smoothed"])
    if c.get("valid"):
        t = c["tone"]; g = c.get("gamut") or {}
        k["map"] = {x: c.get(x) for x in ("need_tone_map", "need_gamut_map", "mastering_space", "exposure", "mastering_clip", "flare", "knee_in", "knee_gain", "space_mat", "rgb2lms", "lms2rgb")}
        k["map"]["tone"] = {x: t[x] for x in ("input_min", "input_max", "input_avg", "output_min", "output_max")} if t else None
        k["map"]["gamut"] = {x: g.get(x) for x in ("min_luma", "max_luma", "input", "output")} if g else None
    return k
for d in sys.argv[1:]:
    out = [cut(json.loads(l)) for l in (R / d / "frames.jsonl").open()]
    dst = pathlib.Path(__file__).parent / (d.removeprefix("m_") + ".json")
    dst.write_text(json.dumps(out, separators=(",", ":")))
    print(dst, len(out), dst.stat().st_size)
