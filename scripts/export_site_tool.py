#!/usr/bin/env python3
"""Copy the public auditor into a checkout of RFD_IT_Services_Site.

    python3 scripts/export_site_tool.py SITE_DIR [--check]

The copy differs from auditor/ in three ways: no owner unlock, no third-party fonts, and it is
marked noindex. --check exits 1 when the site copy is out of date.
"""
import re
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "auditor"
FILES = ["app.js", "sample.js", "style.css"]


def cut(pattern, repl, text):
    text, n = re.subn(pattern, repl, text, flags=re.S)
    if n < 1:
        raise SystemExit(f"index.html no longer matches {pattern!r}")
    return text


def build():
    out = {name: (SRC / name).read_text(encoding="utf-8") for name in FILES}
    for path in sorted((SRC / "engine").glob("*.js")):
        out[f"engine/{path.name}"] = path.read_text(encoding="utf-8")
    html = (SRC / "index.html").read_text(encoding="utf-8")
    html = cut(r'<link rel="(?:preconnect|stylesheet)" href="https://fonts[^>]*>\n', "", html)
    html = cut(r'\s*<label class="check-toggle owner".*?Nothing is sent anywhere\.</p>', "", html)
    html = cut(r'<meta name="claude:search"[^>]*>', '<meta name="robots" content="noindex">', html)
    html = cut(r'<p class="brand">RFD IT Services</p>',
               '<p class="brand"><a href="/call-log-audit/">RFD IT Services</a></p>', html)
    out["index.html"] = html
    return out


def main(argv):
    if not argv:
        raise SystemExit(__doc__)
    dest = Path(argv[0]) / "static" / "call-log-audit" / "app"
    files = build()
    stale = [n for n, text in files.items()
             if not (dest / n).is_file() or (dest / n).read_text(encoding="utf-8") != text]
    if "--check" in argv:
        print("out of date: " + ", ".join(stale) if stale else "up to date")
        return 1 if stale else 0
    for name, text in files.items():
        (dest / name).parent.mkdir(parents=True, exist_ok=True)
        (dest / name).write_text(text, encoding="utf-8", newline="\n")
    print(f"wrote {len(files)} files to {dest}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
