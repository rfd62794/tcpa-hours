"""Offline tests for scripts/verify_sources.py. Every page here is invented."""
import contextlib
import datetime as dt
import importlib.util
import io
import json
import re
import tempfile
import unittest
import urllib.error
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("verify_sources", ROOT / "scripts" / "verify_sources.py")
vs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(vs)

STATUTE = (
    "<html><head><title>Sec. 12-3</title><style>p{color:red}</style>"
    "<script>var x = 'before the hour of 6 a.m.';</script></head><body>"
    "<nav>Home | Statutes</nav>"
    "<p>(a) A telephone solicitor shall not make a call to any residential "
    "subscriber before the hour of 8&nbsp;a.m. or after 9 p.m.,\n local time at the "
    "called party\u2019s location.</p>"
    "<p>(b) A solicitor shall not call a person more than three times in any "
    "24\u2011hour period \u2014 regardless of the number used.</p>"
    "<p>(c) \u201cHoliday\u201d means a day listed in \u00a7\u00a712-9.</p>"
    "<p>(d) The division may adopt rules to carry out this section and shall "
    "publish them for the use of the public in the manner that the law requires.</p>"
    "</body></html>"
)
GOOD_QUOTE = "shall not make a call to any residential subscriber before the hour of 8 a.m. or after 9 p.m."


def make_pdf(lines, compress=False):
    """A one-page PDF with plain Tj text, enough for the built-in reader."""
    ops = ["BT", "/F1 11 Tf", "72 720 Td"]
    for line in lines:
        escaped = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        ops.append("(%s) Tj" % escaped)
        ops.append("0 -14 Td")
    ops.append("ET")
    stream = "\n".join(ops).encode("latin-1")
    extra = b""
    if compress:
        stream = zlib.compress(stream)
        extra = b" /Filter /FlateDecode"
    return (b"%PDF-1.4\n1 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"
            b"2 0 obj\n<< /Length " + str(len(stream)).encode() + extra + b" >>\nstream\n"
            + stream + b"\nendstream\nendobj\ntrailer\n<< >>\n%%EOF\n")


PDF_LINES = [
    "An Act relating to telephone solicitation and the hours in which a call may be made.",
    "1 Section 5. The following acts are prohibited for any person in this state:",
    "2 (1) [Conducting telemarketing after 9 p.m.] Initiating or causing to be",
    "3 initiated a telephone solicitation on a Sunday or after 7",
    "4 p.m. or before 9 a.m. in the time zone of the person that is called.",
    "5 (2) Initiating a telephone solicitation or message on a legal holiday.",
    "6 The provisions of this act shall be enforced by the office of the attorney general",
    "7 and any person that is harmed by a violation of the act may bring an action for it.",
]


class Workspace:
    """A throwaway data directory, fixture directory and state directory."""

    def __init__(self, test):
        self.tmp = tempfile.TemporaryDirectory()
        test.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.data = root / "data"
        self.fixtures = root / "fixtures"
        self.state = root / "state"
        (self.data / "rules").mkdir(parents=True)
        self.fixtures.mkdir()
        self.index = {}
        self.states = []
        self.write_data()

    def add_state(self, code, url, quote, retrieved="2026-11-04", **more):
        record = {"jurisdiction": code, "citation": "%s Code 12-3" % code, "source_url": url,
                  "quote": quote, "retrieved": retrieved, "verified": True}
        record.update(more)
        self.states.append(record)
        self.write_data()

    def write_data(self):
        (self.data / "rules" / "states.json").write_text(
            json.dumps({"retrieved": "2026-11-04", "states": self.states}), encoding="utf-8")

    def page(self, url, body=None, **entry):
        if body is not None:
            name = "page%d%s" % (len(self.index), ".pdf" if isinstance(body, bytes) else ".html")
            path = self.fixtures / name
            if isinstance(body, bytes):
                path.write_bytes(body)
            else:
                path.write_text(body, encoding="utf-8")
            entry["file"] = name
        self.index[url] = entry
        (self.fixtures / "index.json").write_text(json.dumps(self.index), encoding="utf-8")

    def run(self, now="2026-12-01T03:17:00Z", **kwargs):
        records = vs.collect_records(self.data)
        return vs.run(records, vs.FixtureFetcher(self.fixtures), self.state, now=now, **kwargs)

    def main(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = vs.main(["--data-dir", str(self.data), "--state-dir", str(self.state),
                            "--offline-fixtures", str(self.fixtures)] + list(args))
        return code, out.getvalue()

    def changelog(self):
        path = self.state / "CHANGELOG.md"
        return path.read_text(encoding="utf-8") if path.exists() else ""

    def status(self, report, code):
        return [e for e in report["records"] if e["jurisdiction"] == code][0]


class NormaliseTests(unittest.TestCase):
    def test_quotes_dashes_sections_spaces(self):
        text = vs.normalise("\u201cHours\u201d \u2014 see \u00a7\u00a75-61\u20112 ,\u00a0 it\u2019s\n\n here\u2026")
        self.assertEqual(text, '"Hours" - see \u00a7 5-61-2 , it\'s here...')

    def test_html_strips_scripts_styles_and_tags(self):
        text, title = vs.html_to_text(STATUTE)
        self.assertEqual(title, "Sec. 12-3")
        self.assertNotIn("6 a.m.", text)
        self.assertNotIn("color:red", text)
        self.assertNotIn("<p>", text)
        self.assertIn("before the hour of 8 a.m. or after 9 p.m., local time at the called party's location.", text)

    def test_split_quote_parts(self):
        self.assertEqual(vs.split_quote("first provision here | second provision here"),
                         ["first provision here", "second provision here"])
        self.assertEqual(vs.split_quote("opening words of it ... closing words of it"),
                         ["opening words of it", "closing words of it"])
        self.assertEqual(vs.split_quote("opening words of it \u2026 closing words of it"),
                         ["opening words of it", "closing words of it"])
        self.assertEqual(vs.split_quote("may not call [a subscriber] before eight in the morning"),
                         ["may not call", "before eight in the morning"])
        self.assertEqual(vs.split_quote(""), [])
        self.assertEqual(vs.split_quote("  "), [])

    def test_split_quote_drops_researcher_labels(self):
        parts = vs.split_quote('Sec. 3(a): "no calls on a Sunday at all" and Sec. 9: "holiday means a listed day"')
        self.assertEqual(parts, ["no calls on a Sunday at all", "holiday means a listed day"])


class MatchTests(unittest.TestCase):
    def setUp(self):
        self.page = vs.PageText(vs.html_to_text(STATUTE)[0])

    def found(self, quote, page=None):
        result = vs.match_quote(quote, page or self.page)
        return result["parts_found"] == result["parts_total"] and result["parts_total"] > 0

    def test_exact(self):
        result = vs.match_quote(GOOD_QUOTE, self.page)
        self.assertEqual((result["parts_found"], result["parts_total"], result["match_level"]), (1, 1, "exact"))

    def test_smart_and_straight_quotes(self):
        self.assertTrue(self.found("local time at the called party's location"))
        self.assertTrue(self.found("local time at the called party\u2019s location"))
        self.assertTrue(self.found('"Holiday" means a day listed in \u00a7 12-9'))
        self.assertTrue(self.found("\u201cHoliday\u201d means a day listed in \u00a712-9"))

    def test_whitespace_punctuation_and_dashes(self):
        self.assertTrue(self.found("more than three times in any 24-hour period - regardless of the number used"))
        self.assertTrue(self.found("before the hour of 8 a.m.  or after 9 p.m.; local time"))
        self.assertEqual(vs.match_quote("before the hour of 8 a.m or after 9 pm", self.page)["match_level"], "tolerant")

    def test_bracketed_insertion_in_quote(self):
        self.assertTrue(self.found(
            "A telephone solicitor shall not make a call [i.e. a sales call] to any residential subscriber"))
        self.assertTrue(self.found("[The] division may adopt rules to carry out this section"))

    def test_multi_part_quotes(self):
        self.assertTrue(self.found("before the hour of 8 a.m. or after 9 p.m. | more than three times in any 24-hour period"))
        self.assertTrue(self.found("A telephone solicitor shall not make a call ... after 9 p.m."))
        result = vs.match_quote("before the hour of 8 a.m. | not more than five times in a week", self.page)
        self.assertEqual((result["parts_found"], result["parts_total"]), (1, 2))
        self.assertIsNone(result["match_level"])
        self.assertEqual(len(result["missing_parts"]), 1)
        self.assertIn("five times", result["missing_parts"][0]["text"])

    def test_different_hour_is_not_found(self):
        self.assertFalse(self.found("before the hour of 9 a.m. or after 9 p.m."))
        self.assertFalse(self.found("before the hour of 8 a.m. or after 8 p.m."))
        self.assertFalse(self.found("more than two times in any 24-hour period"))

    def test_list_markers_ignored_at_loose_level(self):
        page = vs.PageText("A person may not call: (1) before 8 a.m.; (2) after 9 p.m.; or (3) on a Sunday.")
        result = vs.match_quote("A person may not call before 8 a.m.; after 9 p.m.; or on a Sunday.", page)
        self.assertEqual(result["match_level"], "loose")

    def test_bracketed_text_on_the_page(self):
        page = vs.PageText("may use the device only between the hours of [9] 8 a.m. and [9 p.m.] 8 p.m. each day")
        result = vs.match_quote("only between the hours of 8 a.m. and 8 p.m.", page)
        self.assertEqual(result["match_level"], "gapped")
        self.assertFalse(self.found("only between the hours of 9 a.m. and 9 p.m.", page))

    def test_line_numbers_only_tolerated_in_pdf_text(self):
        text = "a telephone solicitation on a Sunday or after 7 9 p.m. or before 9 a.m. 10 (2) next"
        quote = "a telephone solicitation on a Sunday or after 7 p.m. or before 9 a.m."
        self.assertTrue(self.found(quote, vs.PageText(text, numbered_lines=True)))
        self.assertFalse(self.found(quote, vs.PageText(text)))
        self.assertFalse(self.found(quote.replace("after 7", "after 8"), vs.PageText(text, numbered_lines=True)))


class ExtractTests(unittest.TestCase):
    def test_bot_check_page(self):
        info = vs.extract(b"<html><head><title>Just a moment...</title></head><body>Checking your browser"
                          b" before accessing the site.</body></html>", "text/html", "https://x.example/")
        self.assertIn("bot check", info["problem"])

    def test_empty_shell_page(self):
        info = vs.extract(b"<html><body><div id='app'></div><script>boot()</script></body></html>",
                          "text/html", "https://x.example/")
        self.assertIn("almost no text", info["problem"])

    def test_long_page_mentioning_captcha_is_not_a_bot_check(self):
        body = ("<html><body><p>" + "The seller shall not use a captcha to hide the terms of the sale. " * 80
                + "</p></body></html>").encode()
        self.assertIsNone(vs.extract(body, "text/html", "https://x.example/")["problem"])

    def test_json_api_response(self):
        body = json.dumps({"rule": {"html": "<p>No calls are allowed on Sundays or holidays.</p>" * 6}}).encode()
        info = vs.extract(body, "application/json", "https://x.example/api")
        self.assertEqual(info["kind"], "json")
        self.assertIn("No calls are allowed on Sundays or holidays.", info["text"])
        self.assertNotIn("<p>", info["text"])

    def test_simple_pdf_with_builtin_reader(self):
        for compress in (False, True):
            info = vs.extract(make_pdf(PDF_LINES, compress), "application/pdf", "https://x.example/a.pdf",
                              use_external_pdf=False)
            self.assertEqual((info["kind"], info["method"], info["problem"]), ("pdf", "builtin", None))
            self.assertIn("telephone solicitation on a Sunday", info["text"])

    def test_optional_second_pdf_reader_only_adds_evidence(self):
        ws = Workspace(self)
        ws.add_state("AA", "https://a.example/bill.pdf", "words that only the second reader could see in it")
        ws.page("https://a.example/bill.pdf", make_pdf(PDF_LINES))
        self.assertEqual(ws.status(ws.run(write=False, use_external_pdf=False), "AA")["status"], "quote_missing")
        original = vs._pdftotext
        vs._pdftotext = lambda data: "These are words that only the second reader could see in it."
        try:
            report = ws.run(write=True)
        finally:
            vs._pdftotext = original
        entry = ws.status(report, "AA")
        self.assertEqual((entry["status"], entry["extracted_with"]), ("quote_found", "builtin"))
        # The hash is of the built-in text, so it is the same with or without the second reader.
        first = json.loads((ws.state / "snapshots.json").read_text(encoding="utf-8"))["urls"]
        self.assertEqual(first["https://a.example/bill.pdf"]["method"], "builtin")
        self.assertEqual(ws.status(ws.run(use_external_pdf=False, write=False), "AA")["page_changed"], False)

    def test_unreadable_pdf(self):
        body = b"%PDF-1.7\n1 0 obj\n<< /Filter /DCTDecode /Length 9 >>\nstream\n\xff\xd8\xff\xe0scan\nendstream\nendobj\n%%EOF"
        info = vs.extract(body, "application/pdf", "https://x.example/scan.pdf", use_external_pdf=False)
        self.assertEqual(info["problem"], "pdf_unparsed")

    def test_charset_fallback(self):
        self.assertEqual(vs.decode_bytes("caf\u00e9 \u00a7 5".encode("cp1252"), "text/html"), "caf\u00e9 \u00a7 5")
        self.assertEqual(vs.decode_bytes("\u00a7 5".encode("utf-8"), "text/html; charset=utf-8"), "\u00a7 5")


class CollectTests(unittest.TestCase):
    def test_real_data_files(self):
        records = vs.collect_records()
        self.assertGreater(len(records), 50)
        self.assertEqual({r["file"] for r in records}, set(vs.DATA_FILES))
        ids = [r["id"] for r in records]
        self.assertEqual(len(ids), len(set(ids)))
        for record in records:
            self.assertTrue(record["source_url"].startswith("http"), record["id"])
            self.assertTrue(record["jurisdiction"], record["id"])
            self.assertTrue(record["retrieved"], record["id"])
        by_id = {r["id"]: r for r in records}
        self.assertEqual(by_id["rules/federal.json#"]["jurisdiction"], "US")
        self.assertEqual(by_id["rules/states.json#states/FL"]["jurisdiction"], "FL")
        self.assertIn("8 a.m.", by_id["rules/federal.json#"]["quote"])

    def test_nested_and_unnamed_records(self):
        ws = Workspace(self)
        (ws.data / "rules" / "federal_extras.json").write_text(json.dumps({
            "retrieved": "2026-12-26",
            "dnc": {"national": {"citation": "47 CFR 64.1200(c)(2)", "source_url": "https://a.example/dnc"}},
            "attempt_caps": {"OK": {"citation": "15 O.S. 775C.4", "source_url": "https://b.example/ok"}},
            "no_source": {"citation": "none", "source_url": ""},
        }), encoding="utf-8")
        records = {r["id"]: r for r in vs.collect_records(ws.data)}
        self.assertEqual(set(records), {"rules/federal_extras.json#dnc/national",
                                        "rules/federal_extras.json#attempt_caps/OK"})
        self.assertEqual(records["rules/federal_extras.json#dnc/national"]["jurisdiction"], "US")
        self.assertEqual(records["rules/federal_extras.json#attempt_caps/OK"]["jurisdiction"], "OK")
        self.assertEqual(records["rules/federal_extras.json#attempt_caps/OK"]["retrieved"], "2026-12-26")
        self.assertFalse(records["rules/federal_extras.json#attempt_caps/OK"]["has_quote_field"])


class RunTests(unittest.TestCase):
    def setUp(self):
        self.ws = Workspace(self)

    def test_every_status(self):
        ws = self.ws
        ws.add_state("AA", "https://a.example/found", GOOD_QUOTE)
        ws.add_state("BB", "https://b.example/missing", "before the hour of 10 a.m. or after 6 p.m.")
        ws.add_state("CC", "https://c.example/404", GOOD_QUOTE)
        ws.add_state("DD", "https://d.example/botcheck", GOOD_QUOTE)
        ws.add_state("EE", "https://e.example/timeout", GOOD_QUOTE)
        ws.add_state("FF", "https://f.example/noquote", "")
        ws.add_state("GG", "https://g.example/scan.pdf", GOOD_QUOTE)
        ws.add_state("HH", "https://h.example/not-in-index", GOOD_QUOTE)
        ws.add_state("II", "https://i.example/bill.pdf",
                     "Initiating or causing to be initiated a telephone solicitation on a Sunday or after 7 p.m. "
                     "or before 9 a.m. | Initiating a telephone solicitation or message on a legal holiday.")
        ws.page("https://a.example/found", STATUTE)
        ws.page("https://b.example/missing", STATUTE)
        ws.page("https://c.example/404", status=404)
        ws.page("https://d.example/botcheck",
                "<html><head><title>Attention Required!</title></head><body>Please verify you are human.</body></html>")
        ws.page("https://e.example/timeout", error="timeout: timed out")
        ws.page("https://f.example/noquote", STATUTE)
        ws.page("https://g.example/scan.pdf", b"%PDF-1.7\n1 0 obj\n<< /Filter /DCTDecode >>\nstream\nxx\nendstream\nendobj\n")
        ws.page("https://i.example/bill.pdf", make_pdf(PDF_LINES))
        report = ws.run(use_external_pdf=False)
        got = {e["jurisdiction"]: e["status"] for e in report["records"]}
        self.assertEqual(got, {"AA": "quote_found", "BB": "quote_missing", "CC": "unreachable",
                               "DD": "unreachable", "EE": "unreachable", "FF": "no_quote",
                               "GG": "pdf_unparsed", "HH": "unreachable", "II": "quote_found"})
        self.assertEqual(ws.status(report, "CC")["reason"], "HTTP 404")
        self.assertIn("bot check", ws.status(report, "DD")["reason"])
        self.assertIn("timed out", ws.status(report, "EE")["reason"])
        self.assertEqual(ws.status(report, "II")["match_level"], "gapped")
        self.assertEqual(report["counts"]["unreachable"], 4)
        self.assertEqual(report["quote_missing"], ["rules/states.json#states/BB"])
        self.assertEqual(len(report["unreachable"]), 4)
        missing = ws.status(report, "BB")
        self.assertEqual((missing["parts_found"], missing["parts_total"]), (0, 1))
        self.assertLess(missing["matched_fraction"], 1)
        # State files
        latest = json.loads((ws.state / "latest.json").read_text(encoding="utf-8"))
        self.assertEqual(latest["counts"], report["counts"])
        self.assertEqual(latest["scope"], "full")
        snaps = json.loads((ws.state / "snapshots.json").read_text(encoding="utf-8"))
        self.assertTrue(snaps["urls"]["https://a.example/found"]["hash"].startswith("text:"))
        self.assertTrue(snaps["urls"]["https://g.example/scan.pdf"]["hash"].startswith("bytes:"))
        self.assertIsNone(snaps["urls"]["https://c.example/404"]["hash"])
        self.assertEqual(snaps["urls"]["https://c.example/404"]["last_error"], "HTTP 404")
        log = ws.changelog()
        self.assertIn("## 2026-12-01", log)
        self.assertIn("first run: 9 records", log)
        self.assertIn("**QUOTE MISSING** on first check: BB", log)

    def test_unchanged_then_changed_then_missing(self):
        ws = self.ws
        url = "https://a.example/s"
        ws.add_state("AA", url, GOOD_QUOTE)
        ws.page(url, STATUTE)
        self.assertEqual(ws.status(ws.run(now="2026-12-01T03:17:00Z"), "AA")["status"], "quote_found")
        log1 = ws.changelog()

        report = ws.run(now="2026-12-02T03:17:00Z")
        self.assertEqual(ws.status(report, "AA")["status"], "unchanged")
        self.assertEqual(report["changelog_lines"], [])
        self.assertEqual(ws.changelog(), log1, "a quiet night must not touch the change log")

        ws.page(url, STATUTE.replace("Home | Statutes", "Home | Statutes | New session laws"))
        report = ws.run(now="2026-12-03T03:17:00Z")
        entry = ws.status(report, "AA")
        self.assertEqual(entry["status"], "changed")
        self.assertTrue(entry["page_changed"])
        self.assertIn("## 2026-12-03", ws.changelog())
        self.assertIn("page text changed", ws.changelog())
        snap = json.loads((ws.state / "snapshots.json").read_text(encoding="utf-8"))["urls"][url]
        self.assertEqual(len(snap["history"]), 2)
        self.assertEqual(snap["last_changed"], "2026-12-03T03:17:00Z")
        self.assertEqual(snap["first_seen"], "2026-12-01T03:17:00Z")

        report = ws.run(now="2026-12-04T03:17:00Z")
        self.assertEqual(ws.status(report, "AA")["status"], "unchanged")
        self.assertNotIn("## 2026-12-04", ws.changelog())

        ws.page(url, STATUTE.replace("8&nbsp;a.m.", "9&nbsp;a.m."))  # the law changed
        report = ws.run(now="2026-12-05T03:17:00Z")
        entry = ws.status(report, "AA")
        self.assertEqual(entry["status"], "quote_missing")
        self.assertEqual(entry["previous_status"], "unchanged")
        self.assertGreater(entry["missing_parts"][0]["similar"], 0.5)
        self.assertIn("**QUOTE MISSING** (was unchanged): AA", ws.changelog())

        report = ws.run(now="2026-12-06T03:17:00Z")  # still wrong the next night: logged again
        self.assertEqual(ws.status(report, "AA")["status"], "quote_missing")
        self.assertEqual(ws.status(report, "AA")["missing_since"], "2026-12-05T03:17:00Z")
        self.assertIn("**QUOTE STILL MISSING** (since 2026-12-05): AA", ws.changelog())

        ws.page(url, STATUTE)  # fixed
        report = ws.run(now="2026-12-07T03:17:00Z")
        self.assertIn(ws.status(report, "AA")["status"], ("changed", "unchanged"))
        self.assertIn("status quote_missing -> changed", ws.changelog())

    def test_unreachable_is_never_a_pass_and_keeps_the_old_hash(self):
        ws = self.ws
        url = "https://a.example/s"
        ws.add_state("AA", url, GOOD_QUOTE)
        ws.page(url, STATUTE)
        ws.run(now="2026-12-01T03:17:00Z")
        ws.page(url, status=503)
        report = ws.run(now="2026-12-02T03:17:00Z")
        entry = ws.status(report, "AA")
        self.assertEqual((entry["status"], entry["reason"], entry["unreachable_streak"]), ("unreachable", "HTTP 503", 1))
        self.assertIn("status quote_found -> unreachable", ws.changelog())
        report = ws.run(now="2026-12-03T03:17:00Z")
        self.assertEqual(ws.status(report, "AA")["unreachable_streak"], 2)
        self.assertNotIn("## 2026-12-03", ws.changelog())
        snaps = json.loads((ws.state / "snapshots.json").read_text(encoding="utf-8"))
        self.assertTrue(snaps["urls"][url]["hash"].startswith("text:"))
        self.assertEqual(snaps["records"]["rules/states.json#states/AA"]["last_ok"], "2026-12-01T03:17:00Z")
        ws.page(url, STATUTE)
        report = ws.run(now="2026-12-04T03:17:00Z")
        self.assertEqual(ws.status(report, "AA")["status"], "unchanged")
        self.assertIn("status unreachable -> unchanged", ws.changelog())

    def test_extractor_switch_is_not_reported_as_a_change(self):
        ws = self.ws
        url = "https://a.example/s"
        ws.add_state("AA", url, GOOD_QUOTE)
        ws.page(url, STATUTE)
        ws.run(now="2026-12-01T03:17:00Z")
        path = ws.state / "snapshots.json"
        snaps = json.loads(path.read_text(encoding="utf-8"))
        snaps["urls"][url]["method"] = "pdftotext"
        snaps["urls"][url]["hash"] = "text:" + "0" * 64
        path.write_text(json.dumps(snaps), encoding="utf-8")
        report = ws.run(now="2026-12-02T03:17:00Z")
        self.assertEqual(ws.status(report, "AA")["status"], "unchanged")
        self.assertIn("different extractor", ws.changelog())
        self.assertNotIn("page text changed", ws.changelog())

    def test_quote_spread_over_two_pages(self):
        ws = self.ws
        ws.add_state("AA", "https://a.example/def",
                     'Sec. 6(a): "no calls except during hours of operation as defined in this chapter" '
                     'Sec. 2: "more than three times in any 24-hour period"')
        ws.page("https://a.example/def", STATUTE)
        ws.page("https://a.example/sec6", "<html><body><p>" + "Filler words of the chapter go here. " * 10
                + "A seller shall make no calls except during hours of operation as defined in this chapter.</p></body></html>")
        self.assertEqual(ws.status(ws.run(write=False), "AA")["status"], "quote_missing")
        ws.state.mkdir(exist_ok=True)
        (ws.state / "extra_sources.json").write_text(
            json.dumps({"rules/states.json#states/AA": ["https://a.example/sec6"]}), encoding="utf-8")
        entry = ws.status(ws.run(write=False), "AA")
        self.assertEqual((entry["status"], entry["parts_found"]), ("quote_found", 2))
        # If the second page cannot be read, the record is neither a pass nor an alarm.
        ws.page("https://a.example/sec6", status=403)
        entry = ws.status(ws.run(write=False), "AA")
        self.assertEqual(entry["status"], "unreachable")
        self.assertIn("1 of 2 quote parts found", entry["reason"])

    def test_sources_list_in_record_is_searched_too(self):
        ws = self.ws
        ws.add_state("AA", "https://a.example/one", "a provision that lives on the second page only",
                     sources=["https://a.example/one", "https://a.example/two"])
        ws.page("https://a.example/one", STATUTE)
        ws.page("https://a.example/two", "<html><body><p>" + "Other words of the act. " * 12
                + "This is a provision that lives on the second page only.</p></body></html>")
        self.assertEqual(ws.status(ws.run(write=False), "AA")["status"], "quote_found")

    def test_rule_data_is_never_modified(self):
        ws = self.ws
        ws.add_state("AA", "https://a.example/s", "words that are not on the page at all")
        ws.page("https://a.example/s", STATUTE)
        before = (ws.data / "rules" / "states.json").read_bytes()
        ws.run()
        self.assertEqual((ws.data / "rules" / "states.json").read_bytes(), before)
        self.assertEqual(sorted(p.name for p in ws.state.iterdir()),
                         ["CHANGELOG.md", "latest.json", "snapshots.json"])

    def test_volatile_page_stops_filling_the_log(self):
        ws = self.ws
        url = "https://a.example/s"
        ws.add_state("AA", url, GOOD_QUOTE)
        for day in range(1, 9):
            ws.page(url, STATUTE.replace("Home | Statutes", "Visitor number %d" % day))
            report = ws.run(now="2026-12-%02dT03:17:00Z" % day)
        self.assertEqual(ws.status(report, "AA")["status"], "changed")
        self.assertTrue(ws.status(report, "AA")["volatile_page"])
        log = ws.changelog()
        self.assertIn("changes on most checks", log)
        self.assertNotIn("## 2026-12-08", log)


class CommandLineTests(unittest.TestCase):
    def setUp(self):
        self.ws = Workspace(self)
        self.ws.add_state("FL", "https://fl.example/s", GOOD_QUOTE, retrieved="2026-01-15")
        self.ws.add_state("TX", "https://tx.example/s", GOOD_QUOTE, retrieved="2026-11-30")
        self.ws.add_state("ZZ", "https://zz.example/s", "words that are not on the page at all")
        for host in ("fl", "tx", "zz"):
            self.ws.page("https://%s.example/s" % host, STATUTE)

    def test_exit_code_one_when_a_quote_is_missing(self):
        code, out = self.ws.main()
        self.assertEqual(code, 1)
        self.assertIn("| quote_missing | 1 |", out)
        self.assertIn("| quote_found | 2 |", out)
        self.assertIn("Quote parts not found for `rules/states.json#states/ZZ`", out)

    def test_only_and_exit_zero(self):
        code, out = self.ws.main("--only", "fl, TX")
        self.assertEqual(code, 0)
        self.assertIn("| total | 2 |", out)
        self.assertIn("partial run: --only fl, TX", out)
        latest = json.loads((self.ws.state / "latest.json").read_text(encoding="utf-8"))
        self.assertIn("PARTIAL", latest["note"])
        self.assertEqual(len(latest["records"]), 2)

    def test_partial_run_keeps_other_records(self):
        self.ws.main()
        code, _ = self.ws.main("--only", "FL")
        self.assertEqual(code, 0)
        latest = json.loads((self.ws.state / "latest.json").read_text(encoding="utf-8"))
        self.assertEqual(len(latest["records"]), 3)
        self.assertEqual(latest["counts"]["quote_missing"], 1)
        self.assertEqual(latest["counts"]["unchanged"], 1)

    def test_only_hosts(self):
        code, out = self.ws.main("--only-hosts", "tx.example", "--json")
        self.assertEqual(code, 0)
        self.assertEqual([e["jurisdiction"] for e in json.loads(out)["records"]], ["TX"])

    def test_unreachable_alone_exits_zero_but_is_listed(self):
        self.ws.page("https://zz.example/s", status=500)
        code, out = self.ws.main()
        self.assertEqual(code, 0)
        self.assertIn("| unreachable | 1 |", out)
        self.assertIn("| unreachable | ZZ |", out)
        self.assertIn("HTTP 500", out)

    def test_json_output(self):
        code, out = self.ws.main("--json", "--max-age-days", "90")
        payload = json.loads(out)
        self.assertEqual(code, 1)
        self.assertEqual(payload["records_checked"], 3)
        self.assertEqual(payload["max_age_days"], 90)
        self.assertIn("FL", [s["jurisdiction"] for s in payload["stale"]])

    def test_max_age_days(self):
        today = dt.date(2026, 12, 27)
        records = vs.collect_records(self.ws.data)
        stale = vs.stale_records(records, 60, today)
        self.assertEqual([(s["jurisdiction"], s["age_days"]) for s in stale], [("FL", 346)])
        self.assertEqual(len(vs.stale_records(records, 10, today)), 3)
        code, out = self.ws.main("--max-age-days", "0", "--no-fetch")
        self.assertEqual(code, 0)
        self.assertIn("older than 0 days: 3", out)
        self.assertFalse(self.ws.state.exists(), "--no-fetch must not write state")

    def test_no_write(self):
        code, _ = self.ws.main("--no-write")
        self.assertEqual(code, 1)
        self.assertFalse(self.ws.state.exists())


class _FakeResponse:
    def __init__(self, url, body=b"<html>ok</html>"):
        self._url, self._body, self.status = url, body, 200
        self.headers = {"Content-Type": "text/html"}

    def read(self, n=-1):
        return self._body

    def geturl(self):
        return self._url

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _FakeOpener:
    def __init__(self, script):
        self.script = script  # {url: [exception or body, ...]}
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append((request, timeout))
        steps = self.script[request.full_url]
        step = steps.pop(0) if len(steps) > 1 else steps[0]
        if isinstance(step, Exception):
            raise step
        return _FakeResponse(request.full_url, step)


class FetcherTests(unittest.TestCase):
    def fetcher(self, script, **kwargs):
        self.sleeps = []
        self.opener = _FakeOpener(script)
        return vs.Fetcher(sleep=self.sleeps.append, opener=self.opener, **kwargs)

    def test_user_agent_has_no_personal_details(self):
        fetcher = self.fetcher({"https://a.example/x": [b"<html>ok</html>"]})
        result = fetcher.fetch("https://a.example/x")
        self.assertIsNone(result["error"])
        request, timeout = self.opener.requests[0]
        agent = request.get_header("User-agent")
        self.assertEqual(agent, vs.USER_AGENT)
        self.assertEqual(timeout, vs.TIMEOUT)
        self.assertNotIn("@", agent)
        self.assertNotIn("http", agent.lower())
        for word in ("rfd", "dugger", "robert", "tcpa", "github"):
            self.assertNotIn(word, agent.lower())

    def test_two_retries_then_gives_up(self):
        fetcher = self.fetcher({"https://a.example/x": [TimeoutError("timed out")]})
        result = fetcher.fetch("https://a.example/x")
        self.assertEqual(result["attempts"], 3)
        self.assertEqual(len(self.opener.requests), 3)
        self.assertIn("timed out", result["error"])
        self.assertIsNone(result["status"])

    def test_retry_recovers(self):
        err = urllib.error.HTTPError("https://a.example/x", 503, "busy", {}, None)
        fetcher = self.fetcher({"https://a.example/x": [err, b"<html>fine</html>"]})
        result = fetcher.fetch("https://a.example/x")
        self.assertEqual((result["attempts"], result["status"], result["error"]), (2, 200, None))

    def test_404_and_403_are_not_retried(self):
        for code in (403, 404):
            err = urllib.error.HTTPError("https://a.example/x", code, "no", {}, None)
            fetcher = self.fetcher({"https://a.example/x": [err]})
            result = fetcher.fetch("https://a.example/x")
            self.assertEqual((result["attempts"], result["error"]), (1, "HTTP %d" % code))

    def test_pause_between_requests_to_one_host(self):
        fetcher = self.fetcher({"https://a.example/1": [b"x"], "https://a.example/2": [b"x"],
                                "https://b.example/1": [b"x"]}, host_delay=5.0)
        fetcher.fetch("https://a.example/1")
        self.assertEqual(self.sleeps, [])
        fetcher.fetch("https://b.example/1")
        self.assertEqual(self.sleeps, [], "a different host needs no pause")
        fetcher.fetch("https://a.example/2")
        self.assertEqual(len(self.sleeps), 1)
        self.assertGreater(self.sleeps[0], 4.0)

    def test_one_request_per_host_at_a_time(self):
        import threading
        active, peak, guard = [0], [0], threading.Lock()

        class SlowOpener:
            def open(self, request, timeout=None):
                with guard:
                    active[0] += 1
                    peak[0] = max(peak[0], active[0])
                threading.Event().wait(0.02)
                with guard:
                    active[0] -= 1
                return _FakeResponse(request.full_url, ("<html><body>%s</body></html>" % ("words " * 60)).encode())

        fetcher = vs.Fetcher(opener=SlowOpener(), host_delay=0)
        pages = vs.fetch_all(["https://a.example/%d" % i for i in range(6)], fetcher, max_workers=4)
        self.assertEqual(len(pages), 6)
        self.assertEqual(peak[0], 1)

    def test_compressed_responses(self):
        import gzip
        raw = b"<html><body>plain words</body></html>"
        self.assertEqual(vs.decompress(gzip.compress(raw), "gzip"), raw)
        self.assertEqual(vs.decompress(zlib.compress(raw), "deflate"), raw)
        self.assertEqual(vs.decompress(raw, ""), raw)
        fetcher = self.fetcher({"https://a.example/x": [gzip.compress(raw)]})
        self.assertEqual(fetcher.fetch("https://a.example/x")["body"], raw)
        self.assertIn("gzip", self.opener.requests[0][0].get_header("Accept-encoding"))

    def test_http_url_falls_back_to_https(self):
        fetcher = self.fetcher({"http://a.example/x": [OSError("Name or service not known")],
                                "https://a.example/x": [b"<html>ok</html>"]})
        result = fetcher.fetch("http://a.example/x")
        self.assertIsNone(result["error"])
        self.assertEqual(result["final_url"], "https://a.example/x")

    def test_each_url_fetched_once(self):
        ws = Workspace(self)
        ws.add_state("AA", "https://a.example/s", GOOD_QUOTE)
        ws.add_state("BB", "https://a.example/s", "more than three times in any 24-hour period")
        ws.page("https://a.example/s", STATUTE)
        calls = []
        fixture = vs.FixtureFetcher(ws.fixtures)

        class Counting:
            def fetch(self, url):
                calls.append(url)
                return fixture.fetch(url)

        report = vs.run(vs.collect_records(ws.data), Counting(), ws.state, write=False)
        self.assertEqual(calls, ["https://a.example/s"])
        self.assertEqual(report["counts"]["quote_found"], 2)


class WorkflowFileTests(unittest.TestCase):
    """Cheap text checks; the workflow itself only runs on GitHub."""

    def setUp(self):
        path = ROOT / ".github" / "workflows" / "verify-sources.yml"
        if not path.exists():
            self.skipTest("workflow file not present")
        self.text = path.read_text(encoding="utf-8")

    def test_schedule_and_dispatch(self):
        cron = re.search(r"cron:\s*['\"]([^'\"]+)['\"]", self.text)
        self.assertTrue(cron)
        minute = cron.group(1).split()[0]
        self.assertNotIn(minute, ("0", "00", "30", "*"))
        self.assertIn("workflow_dispatch", self.text)

    def test_only_pinned_first_party_actions(self):
        uses = re.findall(r"uses:\s*(\S+)", self.text)
        self.assertTrue(uses)
        for action in uses:
            self.assertRegex(action, r"^actions/(checkout|setup-python)@v\d+$")

    def test_minimal_permissions(self):
        block = re.search(r"^permissions:\n((?:[ \t]+.*\n)+)", self.text, re.M)
        self.assertTrue(block)
        granted = dict(re.findall(r"^\s+([\w-]+):\s*(\w+)", block.group(1), re.M))
        self.assertEqual(granted, {"contents": "write", "issues": "write"})

    def test_issue_title_and_branch(self):
        self.assertIn("Rule source check: action needed", self.text)
        self.assertIn("verification-log", self.text)
        self.assertIn("scripts/verify_sources.py", self.text)


if __name__ == "__main__":
    unittest.main()
