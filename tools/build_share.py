#!/usr/bin/env python3
"""Build the shareable single-file edition: index.html, the optional sw.js and a zip of both.

The output goes to share/ (kept out of this repository) or to the folder given as the first argument,
for example a checkout of the separate distribution repository.

index.html carries two kinds of markers:
  /*@mine*/ ... /*@end*/   and  <!--@mine--> ... <!--@end-->     personal parts, dropped here
  /*@share ... @end*/      and  <!--@share ... @end-->           shared-edition parts, switched on here
Run from the repository root:  python3 tools/build_share.py [output folder]
"""
import base64, pathlib, re, sys

root = pathlib.Path(__file__).resolve().parent.parent
src = (root / "index.html").read_text(encoding="utf-8")

# 1) drop personal parts, switch shared parts on
out = re.sub(r"/\*@mine\*/.*?/\*@end\*/", "", src, flags=re.S)
out = re.sub(r"<!--@mine-->.*?<!--@end-->", "", out, flags=re.S)
out = re.sub(r"/\*@share (.*?) @end\*/", r"\1", out, flags=re.S)
out = re.sub(r"<!--@share (.*?) @end-->", r"\1", out, flags=re.S)

# 2) icons travel inside the file
svg = (root / "icon.svg").read_bytes()
png = (root / "tools" / "share-icon.png").read_bytes()  # a neutral icon: the personal one must not travel with the shared file
icons = (
    '<link rel="icon" href="data:image/svg+xml;base64,%s" type="image/svg+xml" />\n'
    '    <link rel="apple-touch-icon" href="data:image/png;base64,%s" />'
    % (base64.b64encode(svg).decode(), base64.b64encode(png).decode())
)
assert out.count("__SHARE_ICONS__") == 1
out = out.replace("__SHARE_ICONS__", icons)

assert base64.b64encode((root / "apple-touch-icon.png").read_bytes()).decode()[:200] not in out, "the personal icon is in the shared file"
# 3) nothing personal may be left
leftovers = ["@mine", "@share", "@end", "제스테", "설아", "세레니티", "0901", "photos/p", "cats/", "서울본부", "manifest.webmanifest", "./vendor/"]
bad = [w for w in leftovers if w in out]
if bad:
    for w in bad:
        i = out.index(w)
        print("left over:", w, "->", out[max(0, i - 60): i + 60].replace("\n", " "), file=sys.stderr)
    sys.exit(1)

dest = pathlib.Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else root / "share"
dest.mkdir(parents=True, exist_ok=True)
(dest / "index.html").write_text(out, encoding="utf-8")

# 4) the optional service worker (only needed for push notifications and offline start)
sw = (root / "sw.js").read_text(encoding="utf-8")
sw = re.sub(r'const VERSION = "[^"]+";', 'const VERSION = "talk-v1";', sw)
sw = re.sub(r"const SHELL = \[[^\]]*\];", 'const SHELL = ["./", "./index.html"];', sw)
sw = sw.replace('icon: "icon-192.png", badge: "icon-192.png", ', "")
sw = sw.replace("// Jeste Phone service worker: offline shell + cached photos", "// Service worker: offline start + push notifications")
assert "icon-192" not in sw and "Jeste" not in sw
(dest / "sw.js").write_text(sw, encoding="utf-8")
# 5) both files in one download (fixed timestamps so an unchanged build gives an identical zip)
import zipfile
with zipfile.ZipFile(dest / "character-talk.zip", "w", zipfile.ZIP_DEFLATED) as z:
    # maker.html (the log-to-character page) lives in the distribution repository; it joins the zip when it is in the output folder
    for name in [n for n in ("index.html", "sw.js", "maker.html") if (dest / n).exists()]:
        info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0)); info.compress_type = zipfile.ZIP_DEFLATED; info.external_attr = 0o644 << 16
        z.writestr(info, (dest / name).read_bytes())
print(dest, "· index.html", len(out.encode("utf-8")) // 1024, "KB · sw.js", len(sw), "bytes · character-talk.zip")
