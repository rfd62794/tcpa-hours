#!/usr/bin/env python3
"""Copy the auditor page into build/preview with the owner notes added."""
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC, OUT = ROOT / "auditor", ROOT / "build" / "preview"

shutil.rmtree(OUT, ignore_errors=True)
(OUT / "engine").mkdir(parents=True)
for name in ("app.js", "sample.js"):
    shutil.copy(SRC / name, OUT / name)
for path in (SRC / "engine").glob("*.js"):
    shutil.copy(path, OUT / "engine" / path.name)

panel = (ROOT / "preview" / "owner_panel.html").read_text(encoding="utf-8")
html = (SRC / "index.html").read_text(encoding="utf-8")
if html.count('<main class="wrap">') != 1:
    raise SystemExit("index.html no longer has the expected <main> to put the notes before")
(OUT / "index.html").write_text(html.replace('<main class="wrap">', panel + '<main class="wrap">'), encoding="utf-8")
css = (SRC / "style.css").read_text(encoding="utf-8")
css += (ROOT / "preview" / "owner_panel.css").read_text(encoding="utf-8")
(OUT / "style.css").write_text(css, encoding="utf-8")
print(*sorted(str(p.relative_to(OUT)) for p in OUT.rglob("*") if p.is_file()))
