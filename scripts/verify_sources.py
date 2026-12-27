#!/usr/bin/env python3
"""Re-check every rule source and record what changed.

Reads the four rule data files, fetches each record's ``source_url`` and checks
that the stored ``quote`` still appears on the page. Writes its findings to
``verification/`` and never edits the rule data: it only raises the flag, a
person or a reviewing agent changes the rules.

Standard library only. See docs/SOURCE_CHECKS.md for how to read the output.

Exit code: 1 if any record is ``quote_missing``, else 0. ``unreachable`` alone
does not fail the run, but it is counted and listed and is never a pass.
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import hashlib
import html.parser
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "src" / "tcpa_hours" / "data"
DATA_FILES = (
    "rules/federal.json",
    "rules/states.json",
    "rules/federal_extras.json",
    "holidays.json",
)
STATE_DIR = ROOT / "verification"

# Generic on purpose: no name, e-mail address or project URL.
USER_AGENT = "Mozilla/5.0 (compatible; rule-source-checker/1.0; automated nightly check of public statute pages)"
TIMEOUT = 30
RETRIES = 2
HOST_DELAY = 2.0
MAX_WORKERS = 4
MAX_BYTES = 40 * 1024 * 1024
HISTORY_LIMIT = 20  # distinct hashes kept per URL
VOLATILE_WINDOW = 5  # a page whose text changed in 3 of its last 5 checks is "volatile"
VOLATILE_CHANGES = 3

STATUSES = (
    "quote_missing",
    "unreachable",
    "pdf_unparsed",
    "changed",
    "no_quote",
    "quote_found",
    "unchanged",
)


# --------------------------------------------------------------------------
# Collecting records
# --------------------------------------------------------------------------

def _walk(node, path, out, file_name, file_retrieved):
    if isinstance(node, dict):
        if isinstance(node.get("source_url"), str) and node["source_url"].strip():
            jurisdiction = node.get("jurisdiction")
            if not jurisdiction:
                last = path[-1] if path else ""
                jurisdiction = last if re.fullmatch(r"[A-Z]{2}", last) else "US"
            extra = node.get("sources")
            out.append({
                "id": "%s#%s" % (file_name, "/".join(path)),
                "file": file_name,
                "path": "/".join(path),
                "jurisdiction": jurisdiction,
                "citation": node.get("citation", ""),
                "source_url": node["source_url"].strip(),
                "extra_urls": [u for u in extra if isinstance(u, str) and u.startswith("http")]
                if isinstance(extra, list) else [],
                "quote": node.get("quote") or "",
                "has_quote_field": "quote" in node,
                "verified": node.get("verified"),
                "retrieved": node.get("retrieved") or file_retrieved,
            })
        for key, value in node.items():
            _walk(value, path + [key], out, file_name, file_retrieved)
    elif isinstance(node, list):
        for index, value in enumerate(node):
            label = str(index)
            if isinstance(value, dict) and isinstance(value.get("jurisdiction"), str):
                label = value["jurisdiction"]
            _walk(value, path + [label], out, file_name, file_retrieved)


def collect_records(data_dir=DATA_DIR, files=DATA_FILES):
    """Every object with a ``source_url`` in the rule data, in file order."""
    records = []
    for name in files:
        path = Path(data_dir) / name
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        file_retrieved = data.get("retrieved") if isinstance(data, dict) else None
        _walk(data, [], records, name, file_retrieved)
    return records


def load_extra_sources(state_dir):
    """Optional verification/extra_sources.json: {record id: [more URLs to search]}.

    For records whose quote joins text from two statutes that live on different
    pages. Kept outside the rule data so this script never has to edit it.
    """
    path = Path(state_dir) / "extra_sources.json"
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    return {k: v for k, v in data.items() if isinstance(v, list)}


# --------------------------------------------------------------------------
# Text normalisation and quote matching
# --------------------------------------------------------------------------

_CHAR_MAP = {
    "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'", "\u2032": "'", "`": "'", "\u00b4": "'",
    "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u201f": '"', "\u2033": '"', "\u00ab": '"', "\u00bb": '"',
    "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2015": "-", "\u2212": "-",
    "\u00a0": " ", "\u2007": " ", "\u202f": " ", "\u2009": " ", "\u200a": " ", "\u2002": " ", "\u2003": " ",
    "\u00ad": "", "\u200b": "", "\u200c": "", "\u200d": "", "\ufeff": "", "\u2060": "",
    "\u2026": "...",
}
_CHAR_TABLE = {ord(k): v for k, v in _CHAR_MAP.items()}


def normalise(text):
    """Straight quotes, plain dashes, one section sign, single spaces."""
    text = unicodedata.normalize("NFKC", text).translate(_CHAR_TABLE)
    text = re.sub(r"\u00a7\s*\u00a7", "\u00a7", text)  # "§§" -> "§"
    text = re.sub(r"\u00a7\s*", "\u00a7 ", text)       # "§5-61" -> "§ 5-61"
    return re.sub(r"\s+", " ", text).strip()


def squash(text):
    """Lower-case letters and digits only: ignores whitespace and punctuation."""
    return re.sub(r"[^a-z0-9]+", "", normalise(text).lower())


_ENUMERATOR = re.compile(r"\(\s*[0-9a-zA-Z]{1,4}\s*\)|(?<![\w.])[0-9]{1,2}\.(?=\s)")


def squash_loose(text):
    """Like squash, but also drops list markers such as "(3)", "(a)" and "3."."""
    return re.sub(r"[^a-z0-9]+", "", _ENUMERATOR.sub(" ", normalise(text)).lower())


_LABELLED = re.compile(r'^\s*[^"\u201c]{1,80}:\s*"')
MIN_FRAGMENT = 6  # squashed characters; shorter leftovers ("and", "(1)") are not checked


def split_quote(quote):
    """Break a stored quote into the pieces that must each appear in the source.

    Split points: ``|`` (two provisions), an ellipsis (text skipped), and
    ``[...]`` (words the researcher added). A part written as
    ``label: "text" ... "more text"`` contributes only the text inside the
    straight double quotes; the labels are the researcher's, not the statute's.
    """
    if not quote or not quote.strip():
        return []
    fragments = []
    for part in quote.split("|"):
        pieces = [part]
        if _LABELLED.match(part) and part.count('"') % 2 == 0:
            pieces = re.findall(r'"([^"]+)"', part)
        for piece in pieces:
            piece = re.sub(r"\[[^\]]*\]", "\u2026", piece)
            for frag in re.split(r"\.{3,}|\u2026", piece):
                frag = frag.strip(" \t\r\n:;,")
                if len(squash(frag)) >= MIN_FRAGMENT:
                    fragments.append(frag)
    return fragments


class PageText:
    """Fetched text prepared once for the match levels.

    ``numbered_lines`` is set for PDF text, where bill printings carry a line
    number at the start of every line ("after 7 9 p.m." is "after 7 p.m." with
    line 9 starting in the middle).
    """

    def __init__(self, text, numbered_lines=False):
        self.text = normalise(text)
        self.lower = self.text.lower()
        self.squashed = squash(self.text)
        self.loose = squash_loose(self.text)
        self.numbered_lines = numbered_lines


_GAP_PLAIN = r"(?:[^a-z0-9]|\[[^\]\[]{0,300}\])*"
_GAP_NUMBERED = r"(?:[^a-z0-9]|\[[^\]\[]{0,300}\]|(?<=\s)\d{1,2}(?=\s))*"


def gapped_match(fragment, page):
    """True when the fragment's words appear in order with only punctuation,
    bracketed text (a bill's struck-out words, an editor's note) or, in PDFs,
    stray line numbers between them. Every word and number of the fragment must
    still be there, so "8 p.m." never matches a page that says "9 p.m."."""
    words = re.findall(r"[a-z0-9]+", normalise(fragment).lower())
    if len(words) < 4:
        return False
    gap = _GAP_NUMBERED if page.numbered_lines else _GAP_PLAIN
    pattern = r"(?<![a-z0-9])" + gap.join(re.escape(w) for w in words) + r"(?![a-z0-9])"
    try:
        return re.search(pattern, page.lower) is not None
    except re.error:
        return False


def _shingle_score(fragment, page):
    words = re.findall(r"[a-z0-9]+", normalise(fragment).lower())
    size = 4
    if len(words) < size:
        return 0.0
    grams = ["".join(words[i:i + size]) for i in range(len(words) - size + 1)]
    return sum(1 for g in grams if g in page.squashed) / len(grams)


def match_quote(quote, page):
    """Return how much of ``quote`` is on ``page`` and at which tolerance."""
    fragments = split_quote(quote)
    result = {"parts_total": len(fragments), "parts_found": 0, "matched_fraction": None,
              "match_level": None, "missing_parts": []}
    if not fragments:
        return result
    order = ["exact", "tolerant", "loose", "gapped"]
    worst = 0
    weight_total = 0.0
    weight_found = 0.0
    for frag in fragments:
        weight = len(squash(frag))
        weight_total += weight
        if normalise(frag).lower() in page.lower:
            level = 0
        elif squash(frag) in page.squashed:
            level = 1
        elif len(squash_loose(frag)) >= MIN_FRAGMENT and squash_loose(frag) in page.loose:
            level = 2
        elif gapped_match(frag, page):
            level = 3
        else:
            level = None
        if level is None:
            score = _shingle_score(frag, page)
            weight_found += weight * min(score, 0.99)
            result["missing_parts"].append({"text": frag if len(frag) <= 160 else frag[:157] + "...",
                                            "similar": round(score, 2)})
        else:
            worst = max(worst, level)
            weight_found += weight
            result["parts_found"] += 1
    result["matched_fraction"] = round(weight_found / weight_total, 3) if weight_total else None
    if result["parts_found"] == len(fragments):
        result["match_level"] = order[worst]
        result["matched_fraction"] = 1.0
    return result


# --------------------------------------------------------------------------
# HTML and PDF text extraction
# --------------------------------------------------------------------------

class _TextExtractor(html.parser.HTMLParser):
    SKIP = {"script", "style", "noscript", "template", "svg", "head", "iframe", "select"}
    BLOCK = {"p", "div", "br", "li", "ul", "ol", "tr", "td", "th", "table", "section", "article",
             "header", "footer", "nav", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "blockquote",
             "dd", "dt", "dl", "hr", "span", "a"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skip_depth = 0
        self.title = []
        self.in_title = False

    def handle_starttag(self, tag, attrs):
        if tag == "title":
            self.in_title = True
        if tag in self.SKIP:
            self.skip_depth += 1
        elif tag in self.BLOCK and tag not in ("span", "a"):
            self.parts.append(" ")

    def handle_startendtag(self, tag, attrs):
        if tag in self.BLOCK and tag not in ("span", "a"):
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False
        if tag in self.SKIP:
            self.skip_depth = max(0, self.skip_depth - 1)
        elif tag in self.BLOCK and tag not in ("span", "a"):
            self.parts.append(" ")

    def handle_data(self, data):
        if self.in_title:
            self.title.append(data)
        if not self.skip_depth:
            self.parts.append(data)


def html_to_text(markup):
    """Visible text of an HTML page, plus its <title>."""
    parser = _TextExtractor()
    try:
        parser.feed(markup)
        parser.close()
    except Exception:  # malformed markup: keep what was read
        pass
    return normalise("".join(parser.parts)), normalise("".join(parser.title))


def decode_bytes(body, content_type=""):
    match = re.search(r"charset=([\w.:-]+)", content_type or "", re.I)
    candidates = [match.group(1)] if match else []
    meta = re.search(rb"<meta[^>]+charset=[\"']?([\w.:-]+)", body[:4096], re.I)
    if meta:
        candidates.append(meta.group(1).decode("ascii", "replace"))
    for name in candidates + ["utf-8", "cp1252"]:
        try:
            return body.decode(name)
        except (LookupError, UnicodeDecodeError):
            continue
    return body.decode("latin-1")


def _json_strings(node, out):
    if isinstance(node, str):
        out.append(node)
    elif isinstance(node, dict):
        for value in node.values():
            _json_strings(value, out)
    elif isinstance(node, list):
        for value in node:
            _json_strings(value, out)


def _pdf_literal(data, i):
    """Parse a PDF literal string starting at data[i] == '('. Return (bytes, next index)."""
    out = bytearray()
    depth = 1
    i += 1
    n = len(data)
    escapes = {ord("n"): 10, ord("r"): 13, ord("t"): 9, ord("b"): 8, ord("f"): 12}
    while i < n:
        c = data[i]
        if c == 0x5C and i + 1 < n:  # backslash
            d = data[i + 1]
            if d in escapes:
                out.append(escapes[d])
                i += 2
            elif 0x30 <= d <= 0x37:
                j = i + 1
                digits = b""
                while j < n and len(digits) < 3 and 0x30 <= data[j] <= 0x37:
                    digits += bytes([data[j]])
                    j += 1
                out.append(int(digits, 8) & 0xFF)
                i = j
            elif d in (10, 13):
                i += 2
                if d == 13 and i < n and data[i] == 10:
                    i += 1
            else:
                out.append(d)
                i += 2
        elif c == 0x28:
            depth += 1
            out.append(c)
            i += 1
        elif c == 0x29:
            depth -= 1
            i += 1
            if depth == 0:
                break
            out.append(c)
        else:
            out.append(c)
            i += 1
    return bytes(out), i


def _parse_cmap(data):
    mapping = {}
    width = 1

    def to_text(hexstr):
        raw = bytes.fromhex(hexstr if len(hexstr) % 2 == 0 else hexstr + "0")
        try:
            return raw.decode("utf-16-be")
        except UnicodeDecodeError:
            return ""

    for block in re.findall(rb"beginbfchar(.*?)endbfchar", data, re.S):
        for src, dst in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>", block):
            width = max(width, len(src) // 2)
            mapping[int(src, 16)] = to_text(dst.decode())
    for block in re.findall(rb"beginbfrange(.*?)endbfrange", data, re.S):
        for lo, hi, dst in re.findall(
                rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]*>|\[[^\]]*\])", block):
            width = max(width, len(lo) // 2)
            lo_i, hi_i = int(lo, 16), int(hi, 16)
            if hi_i - lo_i > 65535:
                continue
            if dst.startswith(b"["):
                items = re.findall(rb"<([0-9A-Fa-f]*)>", dst)
                for offset, item in enumerate(items[: hi_i - lo_i + 1]):
                    mapping[lo_i + offset] = to_text(item.decode())
            else:
                base = dst[1:-1].decode()
                if not base:
                    continue
                start = int(base, 16)
                digits = len(base)
                for offset in range(hi_i - lo_i + 1):
                    mapping[lo_i + offset] = to_text(("%0" + str(digits) + "X") % (start + offset))
    return mapping, width


def _decode_pdf_string(raw, cmap):
    if cmap:
        mapping, width = cmap
        out = []
        for k in range(0, len(raw) - width + 1, width):
            out.append(mapping.get(int.from_bytes(raw[k:k + width], "big"), ""))
        return "".join(out)
    if raw[:2] == b"\xfe\xff":
        return raw[2:].decode("utf-16-be", "replace")
    return raw.decode("latin-1")


_PDF_TOKEN = re.compile(
    rb"\((?s:.)|<<|>>|<[0-9A-Fa-f\s]*>|\[|\]|/[^\s/\[\]()<>]*|[-+]?\d*\.?\d+|[A-Za-z'\"*]+")


def _content_stream_text(data, fonts):
    out = []
    stack = []
    cmap = None
    in_array = False
    pos = 0
    n = len(data)
    while pos < n:
        m = _PDF_TOKEN.search(data, pos)
        if not m:
            break
        tok = m.group(0)
        pos = m.end()
        if tok[:1] == b"(":
            raw, pos = _pdf_literal(data, m.start())
            if in_array:
                out.append(_decode_pdf_string(raw, cmap))
            else:
                stack.append(("s", raw))
        elif tok[:1] == b"<" and tok != b"<<":
            hexdigits = re.sub(rb"\s", b"", tok[1:-1]).decode()
            raw = bytes.fromhex(hexdigits + ("0" if len(hexdigits) % 2 else ""))
            if in_array:
                out.append(_decode_pdf_string(raw, cmap))
            else:
                stack.append(("s", raw))
        elif tok == b"[":
            in_array = True
        elif tok == b"]":
            in_array = False
        elif tok[:1] == b"/":
            stack.append(("n", tok[1:].decode("latin-1")))
        elif re.fullmatch(rb"[-+]?\d*\.?\d+", tok):
            if in_array:
                try:
                    if float(tok) < -180:
                        out.append(" ")
                except ValueError:
                    pass
            else:
                stack.append(("d", tok))
        else:
            if tok == b"Tf":
                names = [v for k, v in stack if k == "n"]
                cmap = fonts.get(names[-1]) if names else None
            elif tok in (b"Tj", b"'", b'"'):
                for kind, value in stack:
                    if kind == "s":
                        out.append(_decode_pdf_string(value, cmap))
                if tok != b"Tj":
                    out.append(" ")
            elif tok in (b"Td", b"TD", b"T*", b"Tm", b"ET", b"BT"):
                out.append(" ")
            stack = []
    return "".join(out)


def _pdf_objects(data):
    objects = {}
    for m in re.finditer(rb"(\d+)\s+(\d+)\s+obj\b(.*?)endobj", data, re.S):
        objects[int(m.group(1))] = m.group(3)
    return objects


def _pdf_stream(body):
    m = re.search(rb"stream\r?\n", body)
    if not m:
        return body, None
    head = body[:m.start()]
    end = body.rfind(b"endstream")
    raw = body[m.end():end if end > m.end() else len(body)]
    if b"FlateDecode" in head or b"/Fl " in head:
        try:
            raw = zlib.decompressobj().decompress(raw)
        except zlib.error:
            return head, None
    elif re.search(rb"/Filter\s*(\[|/)", head):
        return head, None  # a filter this small reader does not know
    return head, raw


def pdf_to_text_builtin(data):
    """Best-effort text from a simple PDF. Returns "" when it cannot read one."""
    if b"/Encrypt" in data[-4096:] or re.search(rb"/Encrypt\s+\d+\s+\d+\s+R", data):
        return ""
    objects = {}
    streams = {}
    for num, body in _pdf_objects(data).items():
        head, raw = _pdf_stream(body)
        objects[num] = head
        if raw is not None:
            streams[num] = raw
    # Objects packed inside object streams (PDF 1.5+).
    for num, head in list(objects.items()):
        if b"/ObjStm" in head and num in streams:
            count = re.search(rb"/N\s+(\d+)", head)
            first = re.search(rb"/First\s+(\d+)", head)
            if not (count and first):
                continue
            raw = streams[num]
            offset0 = int(first.group(1))
            pairs = re.findall(rb"(\d+)\s+(\d+)", raw[:offset0])[: int(count.group(1))]
            for index, (obj_num, offset) in enumerate(pairs):
                start = offset0 + int(offset)
                stop = offset0 + int(pairs[index + 1][1]) if index + 1 < len(pairs) else len(raw)
                objects.setdefault(int(obj_num), raw[start:stop])
    cmaps = {}
    for num, head in objects.items():
        ref = re.search(rb"/ToUnicode\s+(\d+)\s+\d+\s+R", head)
        if ref and int(ref.group(1)) in streams:
            cmaps[num] = _parse_cmap(streams[int(ref.group(1))])
    fonts = {}
    for head in objects.values():
        for block in re.findall(rb"/Font\s*<<(.*?)>>", head, re.S):
            for name, ref in re.findall(rb"/([^\s/]+)\s+(\d+)\s+\d+\s+R", block):
                if int(ref) in cmaps:
                    fonts[name.decode("latin-1")] = cmaps[int(ref)]
    # Font dictionaries referenced indirectly: "/Font 12 0 R".
    for head in list(objects.values()):
        for ref in re.findall(rb"/Font\s+(\d+)\s+\d+\s+R", head):
            block = objects.get(int(ref), b"")
            for name, fref in re.findall(rb"/([^\s/]+)\s+(\d+)\s+\d+\s+R", block):
                if int(fref) in cmaps:
                    fonts[name.decode("latin-1")] = cmaps[int(fref)]
    texts = []
    for num in sorted(streams):
        raw = streams[num]
        if b"BT" in raw and re.search(rb"T[jJ]", raw) and b"beginbfchar" not in raw \
                and b"beginbfrange" not in raw:
            texts.append(_content_stream_text(raw, fonts))
    return normalise(" ".join(texts))


_COMMON = {"the", "of", "and", "to", "a", "in", "or", "for", "is", "by", "be", "that", "shall", "any"}


def looks_like_prose(text):
    """True when extracted PDF text reads as language rather than font noise."""
    words = re.findall(r"[^\s]+", text)
    if len(words) < 40:
        return False
    alpha = sum(1 for w in words if re.fullmatch(r"[A-Za-z][A-Za-z'\-]*[.,;:)]?", w))
    common = sum(1 for w in words if w.lower() in _COMMON)
    return alpha / len(words) > 0.6 and common / len(words) > 0.08


def _pdftotext(data):
    """Text from the optional ``pdftotext`` program, or "" if it is absent or fails."""
    if not shutil.which("pdftotext"):
        return ""
    try:
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as handle:
            handle.write(data)
            tmp = handle.name
        try:
            done = subprocess.run(["pdftotext", "-q", "-enc", "UTF-8", tmp, "-"],
                                  capture_output=True, timeout=180)
        finally:
            os.unlink(tmp)
        text = normalise(done.stdout.decode("utf-8", "replace"))
        if done.returncode == 0 and looks_like_prose(text):
            return text
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def pdf_to_text(data, use_external=True):
    """Return (text, method, second_reading).

    The built-in reader goes first, so the text (and its hash) is the same on
    every machine. Where the ``pdftotext`` program happens to be installed, its
    output is used when the built-in reader fails, and otherwise kept as a
    second reading that the quote may also be found in: two readers disagree
    about spacing and reading order often enough that one alone would raise
    false alarms. method is "builtin", "pdftotext" or "" (unreadable).
    """
    try:
        text = pdf_to_text_builtin(data)
    except Exception:
        text = ""
    if not looks_like_prose(text):
        text = ""
    external = _pdftotext(data) if use_external else ""
    if text:
        return text, "builtin", external
    if external:
        return external, "pdftotext", ""
    return "", "", ""


_BOT_MARKERS = (
    "just a moment", "attention required", "access denied", "verify you are human",
    "are you a robot", "captcha", "enable javascript and cookies", "request unsuccessful",
    "incapsula", "pardon our interruption", "checking your browser", "unusual traffic",
    "request blocked", "bot detection", "security check", "403 forbidden", "the requested url was rejected",
)


def bot_check_reason(text, title):
    """Name the block page, or None. Only short pages are judged, so a long
    statute that happens to contain the word "captcha" is not thrown away."""
    if len(text) > 3000:
        return None
    haystack = (title + " " + text).lower()
    for marker in _BOT_MARKERS:
        if marker in haystack:
            return "bot check or block page (%r)" % marker
    return None


def extract(body, content_type, url, use_external_pdf=True):
    """Turn a response body into text.

    Returns a dict: kind (html/pdf/json/text), text, method, problem (None,
    "pdf_unparsed" or an unreachable reason).
    """
    ctype = (content_type or "").lower()
    is_pdf = body[:1024].lstrip().startswith(b"%PDF") or "application/pdf" in ctype
    if is_pdf:
        text, method, second = pdf_to_text(body, use_external_pdf)
        if not text:
            return {"kind": "pdf", "text": "", "method": "", "problem": "pdf_unparsed"}
        return {"kind": "pdf", "text": text, "method": method, "problem": None, "second_reading": second}
    decoded = decode_bytes(body, content_type)
    stripped = decoded.lstrip()
    if "json" in ctype or (stripped[:1] in "{[" and "<html" not in stripped[:2000].lower()):
        try:
            strings = []
            _json_strings(json.loads(decoded), strings)
            text, _ = html_to_text(" <br> ".join(strings))
            return {"kind": "json", "text": text, "method": "json", "problem": None}
        except ValueError:
            pass
    if "<" in decoded[:4000] or "html" in ctype:
        text, title = html_to_text(decoded)
        problem = bot_check_reason(text, title)
        if not problem and len(text) < 200:
            problem = "page has almost no text (%d characters); it may need JavaScript" % len(text)
        return {"kind": "html", "text": text, "method": "html", "problem": problem}
    return {"kind": "text", "text": normalise(decoded), "method": "text", "problem": None}


# --------------------------------------------------------------------------
# Fetching
# --------------------------------------------------------------------------

def decompress(body, encoding):
    """Undo gzip or deflate transfer compression; other bodies pass through."""
    encoding = (encoding or "").lower()
    if "gzip" in encoding or body[:2] == b"\x1f\x8b":
        return gzip.decompress(body)
    if "deflate" in encoding:
        try:
            return zlib.decompress(body)
        except zlib.error:
            return zlib.decompress(body, -zlib.MAX_WBITS)
    return body


class _RedirectRecorder(urllib.request.HTTPRedirectHandler):
    """Follows redirects as usual and remembers where each one pointed."""

    def __init__(self):
        self.local = threading.local()

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        chain = getattr(self.local, "chain", None)
        if chain is not None:
            chain.append(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class Fetcher:
    """Polite HTTP: one request per host at a time, a pause between requests
    to the same host, a small retry budget and a cap on total concurrency."""

    def __init__(self, timeout=TIMEOUT, retries=RETRIES, host_delay=HOST_DELAY, sleep=time.sleep,
                 opener=None):
        self.timeout = timeout
        self.retries = retries
        self.host_delay = host_delay
        self.sleep = sleep
        self._redirects = _RedirectRecorder()
        # Proxy settings and the CA bundle come from the environment as usual;
        # certificate checks are never switched off.
        self.opener = opener or urllib.request.build_opener(self._redirects)
        self._locks = {}
        self._last = {}
        self._guard = threading.Lock()

    def _host_lock(self, host):
        with self._guard:
            return self._locks.setdefault(host, threading.Lock())

    def fetch(self, url):
        """Return {"status", "content_type", "body", "error", "attempts", "final_url"}.

        A plain-http URL that cannot be reached at all is tried once more over
        https on the same host (some networks carry only https); the result
        says so in ``final_url``.
        """
        result = self._fetch(url)
        if result["status"] is None and result["error"] and url.lower().startswith("http://"):
            secure = "https://" + url[len("http://"):]
            again = self._fetch(secure)
            if not again["error"]:
                again["attempts"] += result["attempts"]
                return again
        return result

    def _fetch(self, url):
        host = urllib.parse.urlsplit(url).netloc.lower()
        result = {"status": None, "content_type": "", "body": b"", "error": None, "attempts": 0,
                  "final_url": url}
        with self._host_lock(host):
            for attempt in range(self.retries + 1):
                self._redirects.local.chain = chain = []
                wait = self.host_delay - (time.monotonic() - self._last.get(host, -1e9))
                if wait > 0:
                    self.sleep(wait)
                result["attempts"] = attempt + 1
                result["error"] = None  # a retry that succeeds must not keep the earlier error
                retry = False
                try:
                    request = urllib.request.Request(url, headers={
                        "User-Agent": USER_AGENT,
                        "Accept": "text/html,application/xhtml+xml,application/xml,text/xml,application/pdf,"
                                  "application/json;q=0.9,*/*;q=0.8",
                        "Accept-Language": "en-US,en;q=0.8",
                        "Accept-Encoding": "gzip, deflate",  # some official APIs refuse without it
                    })
                    with self.opener.open(request, timeout=self.timeout) as response:
                        result["status"] = getattr(response, "status", None) or response.getcode()
                        result["final_url"] = response.geturl() or url
                        result["content_type"] = response.headers.get("Content-Type", "")
                        body = response.read(MAX_BYTES + 1)
                        if len(body) > MAX_BYTES:
                            result["error"] = "response larger than %d MB" % (MAX_BYTES // 1048576)
                        result["body"] = decompress(body[:MAX_BYTES],
                                                    response.headers.get("Content-Encoding", ""))
                except urllib.error.HTTPError as exc:
                    result["status"] = exc.code
                    result["error"] = "HTTP %s" % exc.code
                    result["body"] = b""
                    retry = exc.code in (408, 425, 429, 500, 502, 503, 504)
                except Exception as exc:  # URLError, timeout, TLS, connection reset, ...
                    reason = getattr(exc, "reason", exc)
                    result["status"] = None
                    result["error"] = ("%s: %s" % (type(exc).__name__, reason))[:200]
                    retry = True
                finally:
                    self._last[host] = time.monotonic()
                if result["error"] and chain:
                    result["final_url"] = chain[-1]
                    if "redirected to" not in result["error"]:
                        result["error"] = ("%s (after redirect to %s)" % (
                            result["error"], urllib.parse.urlsplit(chain[-1]).netloc))[:300]
                if not retry:
                    break
                if attempt < self.retries:
                    self.sleep(2.0 * (attempt + 1))
        return result


class FixtureFetcher:
    """Reads pages from a directory instead of the network (tests, dry runs).

    ``DIR/index.json`` maps each URL to a file name, or to an object with any of
    ``file``, ``status``, ``content_type``, ``error``. A URL that is not listed
    is reported as unreachable.
    """

    def __init__(self, directory):
        self.directory = Path(directory)
        index = self.directory / "index.json"
        self.index = json.loads(index.read_text(encoding="utf-8")) if index.exists() else {}

    def fetch(self, url):
        entry = self.index.get(url)
        if entry is None:
            return {"status": None, "content_type": "", "body": b"", "attempts": 1,
                    "error": "no fixture for this URL", "final_url": url}
        if isinstance(entry, str):
            entry = {"file": entry}
        status = entry.get("status", 200)
        error = entry.get("error")
        body = b""
        if entry.get("file"):
            body = (self.directory / entry["file"]).read_bytes()
        if error:
            status = entry.get("status")
        elif status >= 400:
            error = "HTTP %s" % status
        ctype = entry.get("content_type")
        if not ctype:
            ctype = "application/pdf" if str(entry.get("file", "")).lower().endswith(".pdf") else "text/html"
        return {"status": status, "content_type": ctype, "body": body, "error": error, "attempts": 1,
                "final_url": entry.get("final_url", url)}


def fetch_all(urls, fetcher, max_workers=MAX_WORKERS, use_external_pdf=True):
    """Fetch and extract each distinct URL once. Returns {url: page dict}."""
    def one(url):
        got = fetcher.fetch(url)
        page = {"url": url, "final_url": got.get("final_url") or url,
                "http_status": got["status"], "error": got["error"], "kind": None,
                "text": "", "text_hash": None, "method": "", "problem": None, "bytes": len(got["body"])}
        if got["error"]:
            page["problem"] = "unreachable"
            return page
        try:
            info = extract(got["body"], got["content_type"], url, use_external_pdf)
        except Exception as exc:
            page["problem"] = "unreachable"
            page["error"] = "could not read the response: %s" % type(exc).__name__
            return page
        page["kind"] = info["kind"]
        page["method"] = info["method"]
        if info["problem"] == "pdf_unparsed":
            page["problem"] = "pdf_unparsed"
            page["text_hash"] = "bytes:" + hashlib.sha256(got["body"]).hexdigest()
        elif info["problem"]:
            page["problem"] = "unreachable"
            page["error"] = info["problem"]
        else:
            page["text"] = info["text"]
            page["second_reading"] = info.get("second_reading") or ""
            page["text_hash"] = "text:" + hashlib.sha256(info["text"].encode("utf-8")).hexdigest()
        return page

    unique = list(dict.fromkeys(urls))
    if not unique:
        return {}
    with ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(unique)))) as pool:
        return dict(zip(unique, pool.map(one, unique)))


# --------------------------------------------------------------------------
# Deciding a status for each record
# --------------------------------------------------------------------------

def _combined_hash(pages):
    hashes = [p["text_hash"] for p in pages if p.get("text_hash")]
    if not hashes:
        return None
    if len(hashes) == 1:
        return hashes[0]
    return "multi:" + hashlib.sha256("|".join(hashes).encode()).hexdigest()


def _hash_method(page):
    """How a page's hash was made: the text extractor used, or "bytes"."""
    if (page.get("text_hash") or "").startswith("bytes:"):
        return "bytes"
    return page.get("method") or ""


def _same_method(snap, page):
    """False when the stored hash came from a different extractor (say pdftotext
    on one machine, the built-in PDF reader on another): the two hashes cannot be
    compared, so the page is re-baselined instead of being called changed."""
    return snap.get("method") in (None, _hash_method(page))


def evaluate(record, pages, snapshots, now):
    """Status for one record given its fetched page(s) and the last snapshot."""
    primary = pages[0]
    readable = [p for p in pages if not p["problem"]]
    entry = {
        "id": record["id"],
        "jurisdiction": record["jurisdiction"],
        "file": record["file"],
        "path": record["path"],
        "citation": record["citation"],
        "source_url": record["source_url"],
        "extra_urls": [p["url"] for p in pages[1:]],
        "verified_in_data": record["verified"],
        "retrieved": record["retrieved"],
        "status": None,
        "reason": None,
        "http_status": primary["http_status"],
        "final_url": primary["final_url"] if primary["final_url"] != primary["url"] else None,
        "text_hash": _combined_hash(pages),
        "extracted_with": primary["method"] or None,
        "page_changed": False,
        "volatile_page": False,
        "matched_fraction": None,
        "match_level": None,
        "parts_total": 0,
        "parts_found": 0,
        "missing_parts": [],
        "checked_at": now,
    }
    # Has any of this record's pages changed since the last successful read?
    for page in pages:
        snap = snapshots.get("urls", {}).get(page["url"], {})
        if page["text_hash"] and snap.get("hash") and snap["hash"] != page["text_hash"] \
                and _same_method(snap, page):
            entry["page_changed"] = True
        if snap.get("volatile"):
            entry["volatile_page"] = True

    fragments = split_quote(record["quote"])
    entry["parts_total"] = len(fragments)

    if primary["problem"] == "unreachable":
        entry["status"] = "unreachable"
        entry["reason"] = primary["error"]
        return entry
    if primary["problem"] == "pdf_unparsed" and not readable:
        entry["status"] = "pdf_unparsed"
        entry["reason"] = "PDF text could not be extracted; only its byte hash is tracked"
        return entry
    if not fragments:
        entry["status"] = "no_quote"
        entry["reason"] = ("record has no quote field" if not record["has_quote_field"]
                           else "record's quote is empty")
        return entry

    combined = PageText(" ".join(p["text"] + " " + p.get("second_reading", "") for p in readable),
                        numbered_lines=any(p["kind"] == "pdf" for p in readable))
    found = match_quote(record["quote"], combined)
    for key in ("matched_fraction", "match_level", "parts_found", "missing_parts"):
        entry[key] = found[key]
    unread = [p for p in pages if p["problem"]]
    if found["parts_found"] == found["parts_total"]:
        if entry["page_changed"]:
            entry["status"] = "changed"
            entry["reason"] = "page text changed since the last check; the quote is still there"
        elif any(snapshots.get("urls", {}).get(p["url"], {}).get("hash") for p in readable):
            entry["status"] = "unchanged"
        else:
            entry["status"] = "quote_found"
            entry["reason"] = "first successful check of this page"
    elif unread:
        # Part of the quote may live on a page we could not read: not a pass, not an alarm.
        worst = unread[0]
        entry["status"] = "pdf_unparsed" if worst["problem"] == "pdf_unparsed" else "unreachable"
        entry["reason"] = "%d of %d quote parts found; %s could not be read (%s)" % (
            found["parts_found"], found["parts_total"], worst["url"], worst["error"] or worst["problem"])
    else:
        entry["status"] = "quote_missing"
        entry["reason"] = "%d of %d quote parts found on the page" % (
            found["parts_found"], found["parts_total"])
    return entry


# --------------------------------------------------------------------------
# State: snapshots.json, latest.json, CHANGELOG.md
# --------------------------------------------------------------------------

def _read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def update_snapshots(snapshots, pages, entries, now, partial=False):
    """Fold this run into the snapshot store. Returns change-log lines."""
    lines = []
    urls = snapshots.setdefault("urls", {})
    records = snapshots.setdefault("records", {})
    for url, page in pages.items():
        snap = urls.setdefault(url, {"hash": None, "first_seen": None, "last_checked": None,
                                     "last_changed": None, "history": [], "recent_changes": [],
                                     "volatile": False})
        snap["last_checked"] = now
        snap["last_http_status"] = page["http_status"]
        if not page["text_hash"] or page["problem"] == "unreachable":
            snap["last_error"] = page["error"]
            continue
        snap["last_error"] = None
        method = _hash_method(page)
        if snap["hash"] is None or not _same_method(snap, page):
            if snap["hash"] is not None:
                lines.append("- page is now read with a different extractor (%s -> %s), so its hash "
                             "was re-baselined; this is not a text change: %s" % (
                                 snap.get("method"), method, url))
            else:
                snap["first_seen"] = now
            snap["hash"] = page["text_hash"]
            snap["method"] = method
            snap["history"] = (snap["history"] + [{"hash": page["text_hash"], "seen": now,
                                                   "method": method}])[-HISTORY_LIMIT:]
            continue
        snap["method"] = method
        changed = snap["hash"] != page["text_hash"]
        snap["recent_changes"] = (snap.get("recent_changes", []) + [changed])[-VOLATILE_WINDOW:]
        was_volatile = snap.get("volatile", False)
        snap["volatile"] = sum(snap["recent_changes"]) >= VOLATILE_CHANGES
        if changed:
            old = snap["hash"]
            snap["hash"] = page["text_hash"]
            snap["last_changed"] = now
            snap["history"] = (snap["history"] + [{"hash": page["text_hash"], "seen": now,
                                                   "method": method}])[-HISTORY_LIMIT:]
            if snap["volatile"] and not was_volatile:
                lines.append("- page now changes on most checks (dynamic content); further hash-only "
                             "changes for it are not logged: %s" % url)
            elif not snap["volatile"]:
                lines.append("- page text changed (%s -> %s): %s" % (old[-12:], page["text_hash"][-12:], url))
    first_run = not records
    baseline = 0
    for entry in entries:
        prev = records.get(entry["id"], {})
        old_status = prev.get("status")
        new_status = entry["status"]
        streak = prev.get("unreachable_streak", 0) + 1 if new_status == "unreachable" else 0
        entry["unreachable_streak"] = streak
        entry["previous_status"] = old_status
        # "changed" then "unchanged" (and the first "quote_found") are the same good state.
        calm = {"quote_found", "unchanged", "changed"}
        if old_status is None:
            baseline += 1
            if new_status in ("quote_missing",):
                lines.append("- **QUOTE MISSING** on first check: %s (%s) %s - %s" % (
                    entry["jurisdiction"], entry["citation"], entry["source_url"], entry["reason"]))
        elif old_status != new_status and not (old_status in calm and new_status in calm):
            if new_status == "quote_missing":
                lines.append("- **QUOTE MISSING** (was %s): %s (%s) %s - %s" % (
                    old_status, entry["jurisdiction"], entry["citation"], entry["source_url"], entry["reason"]))
            else:
                lines.append("- status %s -> %s: %s `%s`%s" % (
                    old_status, new_status, entry["jurisdiction"], entry["id"],
                    " - " + entry["reason"] if entry["reason"] else ""))
        elif new_status == "quote_missing":
            lines.append("- **QUOTE STILL MISSING** (since %s): %s (%s) %s - %s" % (
                (prev.get("missing_since") or prev.get("checked_at") or "?")[:10], entry["jurisdiction"],
                entry["citation"], entry["source_url"], entry["reason"]))
        missing_since = None
        if new_status == "quote_missing":
            missing_since = prev.get("missing_since") if old_status == "quote_missing" else None
            missing_since = missing_since or now
        entry["missing_since"] = missing_since
        records[entry["id"]] = {"status": new_status, "checked_at": now, "unreachable_streak": streak,
                                "missing_since": missing_since,
                                "last_ok": now if new_status in calm else prev.get("last_ok")}
    if baseline:
        counts = {}
        for entry in entries:
            if entry["previous_status"] is None:
                counts[entry["status"]] = counts.get(entry["status"], 0) + 1
        label = "first run" if first_run else "first check of new records"
        if partial:
            label += " (partial: only some records were checked)"
        lines.insert(0, "- %s: %d records (%s)" % (
            label, baseline,
            ", ".join("%s %d" % (s, counts[s]) for s in STATUSES if s in counts)))
    return lines


def append_changelog(path, lines, now):
    if not lines:
        return
    path = Path(path)
    existing = path.read_text(encoding="utf-8") if path.exists() else (
        "# Rule source check log\n\nWritten by `scripts/verify_sources.py`. Newest entries are at the bottom.\n")
    heading = "## %s" % now[:10]
    block = ""
    if heading not in existing:
        block += "\n%s\n\n" % heading
    elif not existing.endswith("\n"):
        block += "\n"
    block += "\n".join(lines) + "\n"
    path.write_text(existing + block, encoding="utf-8")


def stale_records(records, max_age_days, today):
    out = []
    for record in records:
        try:
            when = dt.date.fromisoformat(str(record["retrieved"])[:10])
            age = (today - when).days
        except (TypeError, ValueError):
            when, age = None, None
        if age is None or age > max_age_days:
            out.append({"id": record["id"], "jurisdiction": record["jurisdiction"],
                        "citation": record["citation"], "retrieved": record["retrieved"],
                        "age_days": age})
    return out


# --------------------------------------------------------------------------
# Running and reporting
# --------------------------------------------------------------------------

def run(records, fetcher, state_dir, now=None, write=True, max_workers=MAX_WORKERS,
        use_external_pdf=True, partial=False, scope=None):
    """Check ``records`` and (optionally) write state. Returns the report dict."""
    now = now or dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    state_dir = Path(state_dir)
    snapshots = _read_json(state_dir / "snapshots.json", {})
    if not isinstance(snapshots, dict):
        snapshots = {}
    extra = load_extra_sources(state_dir)
    record_urls = {}
    for record in records:
        urls = [record["source_url"]]
        for url in record["extra_urls"] + extra.get(record["id"], []):
            if url not in urls:
                urls.append(url)
        record_urls[record["id"]] = urls
    pages = fetch_all([u for urls in record_urls.values() for u in urls], fetcher, max_workers,
                      use_external_pdf)
    entries = [evaluate(r, [pages[u] for u in record_urls[r["id"]]], snapshots, now) for r in records]
    lines = update_snapshots(snapshots, pages, entries, now, partial)
    counts = {status: 0 for status in STATUSES}
    for entry in entries:
        counts[entry["status"]] += 1
    report = {
        "checked_at": now,
        "scope": scope or ("partial" if partial else "full"),
        "records_checked": len(entries),
        "counts": counts,
        "quote_missing": [e["id"] for e in entries if e["status"] == "quote_missing"],
        "unreachable": [e["id"] for e in entries if e["status"] == "unreachable"],
        "changelog_lines": lines,
        "records": entries,
    }
    if write:
        state_dir.mkdir(parents=True, exist_ok=True)
        latest = report
        if partial:
            # A --only run refreshes its records and keeps the rest of the last full run.
            previous = _read_json(state_dir / "latest.json", {})
            merged = {e["id"]: e for e in previous.get("records", []) if isinstance(e, dict) and "id" in e}
            merged.update({e["id"]: e for e in entries})
            all_entries = list(merged.values())
            all_counts = {status: 0 for status in STATUSES}
            for e in all_entries:
                if e.get("status") in all_counts:
                    all_counts[e["status"]] += 1
            latest = dict(report, records=all_entries, counts=all_counts, records_checked=len(all_entries),
                          quote_missing=[e["id"] for e in all_entries if e.get("status") == "quote_missing"],
                          unreachable=[e["id"] for e in all_entries if e.get("status") == "unreachable"],
                          note="PARTIAL: the last run checked only some records (%s). Records it did "
                               "not check keep their earlier result, or are absent if never checked."
                               % (scope or "partial"))
        (state_dir / "latest.json").write_text(json.dumps(latest, indent=1, ensure_ascii=False) + "\n",
                                               encoding="utf-8")
        (state_dir / "snapshots.json").write_text(
            json.dumps(snapshots, indent=1, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")
        append_changelog(state_dir / "CHANGELOG.md", lines, now)
    return report


def format_summary(report, stale=None, max_age_days=None):
    """Markdown table: readable in a terminal and in a GitHub issue."""
    out = []
    if report is not None:
        out.append("Rule source check, %s (%s)" % (report["checked_at"], report.get("scope", "full")))
        out.append("")
        out.append("| Status | Records |")
        out.append("|---|---|")
        for status in STATUSES:
            out.append("| %s | %d |" % (status, report["counts"][status]))
        out.append("| total | %d |" % report["records_checked"])
        attention = [e for e in report["records"]
                     if e["status"] in ("quote_missing", "unreachable", "pdf_unparsed", "changed")]
        if attention:
            out.append("")
            out.append("| Status | Jurisdiction | Record | Matched | Detail | Source |")
            out.append("|---|---|---|---|---|---|")
            order = {s: i for i, s in enumerate(STATUSES)}
            for e in sorted(attention, key=lambda e: (order[e["status"]], e["id"])):
                detail = e["reason"] or ""
                if e["status"] == "unreachable" and e.get("unreachable_streak", 0) > 1:
                    detail += " (unreachable %d checks in a row)" % e["unreachable_streak"]
                matched = "" if e["matched_fraction"] is None else "%d%%" % round(e["matched_fraction"] * 100)
                out.append("| %s | %s | `%s` | %s | %s | %s |" % (
                    e["status"], e["jurisdiction"], e["id"], matched,
                    detail.replace("|", "/"), e["source_url"]))
        for e in report["records"]:
            if e["status"] == "quote_missing":
                out.append("")
                out.append("Quote parts not found for `%s` (%s):" % (e["id"], e["citation"]))
                for part in e["missing_parts"]:
                    out.append("- (%d%% similar wording on page) \"%s\"" % (
                        round(part["similar"] * 100), part["text"]))
        if report["changelog_lines"]:
            out.append("")
            out.append("Changes logged this run:")
            out.extend(report["changelog_lines"])
    if stale is not None:
        if out:
            out.append("")
        out.append("Records whose `retrieved` date is older than %d days: %d" % (max_age_days, len(stale)))
        for item in stale:
            age = "no date" if item["age_days"] is None else "%d days" % item["age_days"]
            out.append("- %s `%s` retrieved %s (%s)" % (item["jurisdiction"], item["id"], item["retrieved"], age))
    return "\n".join(out)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--only", help="comma-separated jurisdictions to check, e.g. FL,TX (US = federal)")
    parser.add_argument("--only-hosts", metavar="HOSTS",
                        help="comma-separated host names; check only records whose source_url is on one "
                             "(for machines that can reach only some sites)")
    parser.add_argument("--offline-fixtures", metavar="DIR",
                        help="read pages from DIR (see FixtureFetcher) instead of the network")
    parser.add_argument("--json", action="store_true", help="print the full report as JSON")
    parser.add_argument("--max-age-days", type=int, metavar="N",
                        help="also list records whose retrieved date is older than N days")
    parser.add_argument("--no-fetch", action="store_true",
                        help="skip the source check (use with --max-age-days for the age list alone)")
    parser.add_argument("--no-write", action="store_true", help="do not write anything to the state directory")
    parser.add_argument("--state-dir", default=str(STATE_DIR), help="where state is kept (default: verification/)")
    parser.add_argument("--data-dir", default=str(DATA_DIR), help=argparse.SUPPRESS)
    parser.add_argument("--timeout", type=float, default=TIMEOUT)
    parser.add_argument("--host-delay", type=float, default=HOST_DELAY,
                        help="seconds between two requests to the same host")
    parser.add_argument("--workers", type=int, default=MAX_WORKERS, help="hosts contacted at the same time")
    parser.add_argument("--no-pdftotext", action="store_true",
                        help="use only the built-in PDF reader even if pdftotext is installed")
    args = parser.parse_args(argv)

    records = collect_records(args.data_dir)
    if args.only:
        wanted = {x.strip().upper() for x in args.only.split(",") if x.strip()}
        unknown = wanted - {r["jurisdiction"].upper() for r in records}
        if unknown:
            print("warning: no records for %s" % ", ".join(sorted(unknown)), file=sys.stderr)
        records = [r for r in records if r["jurisdiction"].upper() in wanted]

    scope = []
    if args.only:
        scope.append("--only " + args.only)
    if args.only_hosts:
        hosts = {x.strip().lower() for x in args.only_hosts.split(",") if x.strip()}
        records = [r for r in records if urllib.parse.urlsplit(r["source_url"]).netloc.lower() in hosts]
        scope.append("--only-hosts " + ",".join(sorted(hosts)))
    scope = "partial run: " + " ".join(scope) if scope else "full run"

    stale = None
    if args.max_age_days is not None:
        stale = stale_records(records, args.max_age_days, dt.datetime.now(dt.timezone.utc).date())

    report = None
    if not args.no_fetch:
        if args.offline_fixtures:
            fetcher = FixtureFetcher(args.offline_fixtures)
        else:
            fetcher = Fetcher(timeout=args.timeout, host_delay=args.host_delay)
        report = run(records, fetcher, args.state_dir, write=not args.no_write, max_workers=args.workers,
                     use_external_pdf=not args.no_pdftotext, partial=bool(args.only or args.only_hosts),
                     scope=scope)

    if args.json:
        payload = dict(report or {})
        if stale is not None:
            payload["stale"] = stale
            payload["max_age_days"] = args.max_age_days
        print(json.dumps(payload, indent=1, ensure_ascii=False))
    else:
        print(format_summary(report, stale, args.max_age_days))
    return 1 if report and report["counts"]["quote_missing"] else 0


if __name__ == "__main__":
    sys.exit(main())
