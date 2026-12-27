"""State rule tests: the bundled data and how the engine applies it."""
import datetime as dt
import json
import unittest
from importlib import resources
from zoneinfo import ZoneInfo

import dataclasses
from unittest import mock

from tcpa_hours import can_call, state_records, state_rules
from tcpa_hours.rules import DAYS

UTC = dt.timezone.utc
FIFTY_ONE = set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT "
                "NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split())


def at(tz, *a):
    return dt.datetime(*a, tzinfo=ZoneInfo(tz))


def ok(when, **kw):
    return can_call(when, **kw).allowed


class DataFile(unittest.TestCase):
    def test_every_state_and_dc_is_researched(self):
        self.assertTrue(FIFTY_ONE <= set(state_records()))
        self.assertIn("PR", state_records())

    def test_records_are_complete(self):
        for st, o in state_records().items():
            with self.subTest(st):
                self.assertIsInstance(o["verified"], bool)
                self.assertTrue(o.get("citation"))
                self.assertTrue(o.get("source_url", "").startswith("http"))
                self.assertRegex(o.get("retrieved", ""), r"^\d{4}-\d{2}-\d{2}$")
                if o["has_state_hours"]:
                    self.assertEqual(set(o["windows"]), set(DAYS))
                    for spans in o["windows"].values():
                        for a, b in spans:
                            self.assertLess(a, b)
                            self.assertRegex(a, r"^\d\d:\d\d$")

    def test_json_parses_with_stdlib(self):
        raw = resources.files("tcpa_hours").joinpath("data", "rules", "states.json").read_text("utf-8")
        self.assertIn("states", json.loads(raw))


class Florida(unittest.TestCase):
    def test_8pm_cutoff_and_cap_note(self):
        tz = "America/New_York"
        self.assertTrue(ok(at(tz, 2026, 11, 4, 19, 59), phone="305-555-0100"))
        r = can_call(at(tz, 2026, 11, 4, 20, 0), phone="305-555-0100")
        self.assertFalse(r.allowed)
        self.assertTrue(any("3" in n and "24" in n for n in r.notes))

    def test_panhandle_central_time(self):
        # 850: 07:30 Central is 08:30 Eastern; both zones must be open.
        self.assertFalse(ok(at("America/New_York", 2026, 11, 4, 8, 30), phone="850-555-0100"))
        self.assertTrue(ok(at("America/New_York", 2026, 11, 4, 9, 0), phone="850-555-0100"))
        self.assertFalse(ok(at("America/Chicago", 2026, 11, 4, 19, 30), phone="850-555-0100"))  # 20:30 ET


class Texas(unittest.TestCase):
    def test_sunday_noon(self):
        tz = "America/Chicago"
        self.assertFalse(ok(at(tz, 2026, 11, 8, 11, 59), zip_code="75201"))
        self.assertTrue(ok(at(tz, 2026, 11, 8, 12, 0), zip_code="75201"))
        self.assertFalse(ok(at(tz, 2026, 11, 7, 8, 30), zip_code="75201"))  # Saturday 9 a.m. start
        self.assertTrue(ok(at(tz, 2026, 11, 7, 9, 0), zip_code="75201"))

    def test_el_paso_is_mountain(self):
        r = can_call(at("America/Denver", 2026, 11, 4, 8, 30), zip_code="79901")
        self.assertFalse(r.allowed)
        self.assertEqual(r.next_allowed, at("America/Denver", 2026, 11, 4, 9, 0).astimezone(UTC))


class Pennsylvania(unittest.TestCase):
    tz = "America/New_York"

    def test_new_window_and_sunday(self):
        self.assertFalse(ok(at(self.tz, 2026, 11, 4, 8, 30), state="PA"))
        self.assertTrue(ok(at(self.tz, 2026, 11, 4, 9, 0), state="PA"))
        self.assertFalse(ok(at(self.tz, 2026, 11, 4, 19, 0), state="PA"))
        r = can_call(at(self.tz, 2026, 11, 8, 12, 0), state="PA")  # Sunday
        self.assertFalse(r.allowed)
        self.assertEqual(r.next_allowed, at(self.tz, 2026, 11, 9, 9, 0).astimezone(UTC))

    def test_holiday(self):
        self.assertFalse(ok(at(self.tz, 2026, 11, 26, 12, 0), state="PA"))  # Thanksgiving
        r = can_call(at(self.tz, 2026, 11, 25, 19, 30), state="PA")
        self.assertEqual(r.next_allowed, at(self.tz, 2026, 11, 27, 9, 0).astimezone(UTC))


class RhodeIsland(unittest.TestCase):
    def test_weekday_saturday_sunday(self):
        tz = "America/New_York"
        self.assertTrue(ok(at(tz, 2026, 11, 4, 17, 59), state="RI"))
        self.assertFalse(ok(at(tz, 2026, 11, 4, 18, 0), state="RI"))
        self.assertFalse(ok(at(tz, 2026, 11, 7, 9, 30), state="RI"))
        self.assertTrue(ok(at(tz, 2026, 11, 7, 10, 0), state="RI"))
        self.assertFalse(ok(at(tz, 2026, 11, 7, 17, 0), state="RI"))
        self.assertFalse(ok(at(tz, 2026, 11, 8, 12, 0), state="RI"))
        self.assertFalse(ok(at(tz, 2026, 12, 25, 12, 0), state="RI"))


class UtahAndAlabama(unittest.TestCase):
    def test_utah(self):
        tz = "America/Denver"
        self.assertTrue(ok(at(tz, 2026, 11, 7, 12, 0), state="UT"))
        self.assertFalse(ok(at(tz, 2026, 11, 8, 12, 0), state="UT"))   # Sunday
        self.assertFalse(ok(at(tz, 2026, 7, 3, 12, 0), state="UT"))    # observed July 4th

    def test_alabama(self):
        tz = "America/Chicago"
        self.assertFalse(ok(at(tz, 2026, 11, 4, 20, 0), state="AL"))
        self.assertFalse(ok(at(tz, 2026, 11, 8, 12, 0), state="AL"))
        self.assertFalse(ok(at(tz, 2026, 1, 19, 12, 0), state="AL"))   # MLK Day
        self.assertTrue(ok(at(tz, 2026, 1, 20, 12, 0), state="AL"))
        # Mardi Gras is now in the bundled list (Baldwin and Mobile Counties only).
        self.assertFalse(ok(at(tz, 2026, 2, 17, 12, 0), state="AL"))
        self.assertTrue(ok(at(tz, 2026, 2, 17, 12, 0), state="AL", local_holidays=False))


class Louisiana(unittest.TestCase):
    def test_emergency_and_sunday(self):
        tz = "America/Chicago"
        self.assertTrue(ok(at(tz, 2026, 11, 4, 12, 0), state="LA"))
        r = can_call(at(tz, 2026, 11, 4, 12, 0), state="LA", emergency_states={"la"})
        self.assertFalse(r.allowed)
        self.assertIsNone(r.next_allowed)
        self.assertFalse(ok(at(tz, 2026, 11, 8, 12, 0), state="LA"))


class AutodialerScopedRules(unittest.TestCase):
    def test_nebraska_sunday_and_holiday(self):
        tz = "America/Chicago"
        self.assertFalse(ok(at(tz, 2026, 11, 8, 12, 30), zip_code="68102"))
        self.assertTrue(ok(at(tz, 2026, 11, 8, 13, 0), zip_code="68102"))
        self.assertTrue(ok(at(tz, 2026, 11, 8, 12, 30), zip_code="68102", autodialed=False))
        self.assertFalse(ok(at(tz, 2026, 5, 25, 10, 0), zip_code="68102"))  # Memorial Day
        self.assertTrue(ok(at(tz, 2026, 5, 26, 10, 0), zip_code="68102"))

    def test_south_dakota_weekdays_only(self):
        tz = "America/Chicago"
        self.assertFalse(ok(at(tz, 2026, 11, 7, 12, 0), zip_code="57104"))
        self.assertTrue(ok(at(tz, 2026, 11, 7, 12, 0), zip_code="57104", autodialed=False))

    def test_illinois_autodialer_window(self):
        tz = "America/Chicago"
        self.assertFalse(ok(at(tz, 2026, 11, 4, 8, 30), phone="312-555-0100"))
        self.assertTrue(ok(at(tz, 2026, 11, 4, 8, 30), phone="312-555-0100", autodialed=False))

    def test_maine_business_hours(self):
        tz = "America/New_York"
        self.assertFalse(ok(at(tz, 2026, 11, 4, 17, 0), state="ME"))
        self.assertTrue(ok(at(tz, 2026, 11, 4, 17, 0), state="ME", autodialed=False))


class Mississippi(unittest.TestCase):
    def test_central_standard_time_wording(self):
        tz = "America/Chicago"
        # Summer: 08:30 CDT is 07:30 CST, so it is blocked; 09:00 CDT passes.
        self.assertFalse(ok(at(tz, 2026, 7, 15, 8, 30), state="MS"))
        self.assertTrue(ok(at(tz, 2026, 7, 15, 9, 0), state="MS"))
        r = can_call(at(tz, 2026, 7, 15, 8, 30), state="MS")
        self.assertEqual(r.next_allowed, at(tz, 2026, 7, 15, 9, 0).astimezone(UTC))
        # Winter: CST is local time, so 08:00 passes.
        self.assertTrue(ok(at(tz, 2026, 1, 14, 8, 0), state="MS"))
        self.assertFalse(ok(at(tz, 2026, 11, 8, 12, 0), state="MS"))  # Sunday


class OtherWindows(unittest.TestCase):
    def test_kentucky_10am(self):
        tz = "America/New_York"
        self.assertFalse(ok(at(tz, 2026, 11, 4, 9, 59), zip_code="40202"))
        self.assertTrue(ok(at(tz, 2026, 11, 4, 10, 0), zip_code="40202"))

    def test_washington_and_oklahoma_8pm(self):
        self.assertFalse(ok(at("America/Los_Angeles", 2026, 11, 4, 20, 0), phone="206-555-0100"))
        self.assertFalse(ok(at("America/Chicago", 2026, 11, 4, 20, 0), phone="405-555-0100"))

    def test_states_with_no_extra_rule_follow_federal(self):
        self.assertTrue(ok(at("America/Denver", 2026, 11, 4, 8, 0), zip_code="80202"))   # CO
        self.assertTrue(ok(at("America/Chicago", 2026, 11, 4, 20, 30), zip_code="50309"))  # IA


class UnverifiedRules(unittest.TestCase):
    def test_which_rules_are_still_unverified(self):
        # Changing this list means a rule was confirmed (or lost its source): update README too.
        self.assertEqual({st for st, o in state_records().items() if not o["verified"]}, set())

    def test_no_rule_rests_on_an_agent_reading(self):
        self.assertFalse([st for st, o in state_records().items() if o.get("verified_by")])

    def test_unverified_applied_by_default_and_skippable(self):
        # No bundled rule is unverified now, so mark Oklahoma's as unverified for this test.
        rules = dict(state_rules())
        rules["OK"] = dataclasses.replace(rules["OK"], verified=False)
        with mock.patch("tcpa_hours.check.state_rules", return_value=rules):
            self._check(rules)

    def _check(self, rules):
        tz = "America/Chicago"
        self.assertFalse(rules["OK"].verified)
        r = can_call(at(tz, 2026, 11, 4, 20, 30), state="OK")
        self.assertFalse(r.allowed)
        self.assertIn(rules["OK"], r.unverified_rules)
        r2 = can_call(at(tz, 2026, 11, 4, 20, 30), state="OK", include_unverified=False)
        self.assertTrue(r2.allowed)
        self.assertTrue(any("skipped" in n for n in r2.notes))



class FourStateHours(unittest.TestCase):
    """CO, GA, IN and OK encodings, checked against the statutes."""

    def test_colorado_follows_federal(self):
        tz = "America/Denver"
        self.assertIsNone(state_rules().get("CO"))
        self.assertFalse(state_records()["CO"]["has_state_hours"])
        self.assertTrue(ok(at(tz, 2026, 11, 4, 8, 0), state="CO"))
        self.assertTrue(ok(at(tz, 2026, 11, 4, 20, 30), state="CO"))
        self.assertFalse(ok(at(tz, 2026, 11, 4, 21, 0), state="CO"))

    def test_georgia_adad_matches_federal_window(self):
        tz = "America/New_York"
        self.assertTrue(state_rules()["GA"].autodialer_only)
        self.assertTrue(ok(at(tz, 2026, 11, 4, 8, 0), state="GA"))
        self.assertFalse(ok(at(tz, 2026, 11, 4, 21, 0), state="GA"))
        # Live calls skip the ADAD-only state rule and still follow federal 8-9.
        self.assertTrue(ok(at(tz, 2026, 11, 4, 8, 0), state="GA", autodialed=False))
        self.assertFalse(ok(at(tz, 2026, 11, 4, 21, 0), state="GA", autodialed=False))

    def test_indiana_live_federal_recorded_9_to_8(self):
        # Pin the zone: state="IN" alone also tests Central-time counties.
        tz = "America/Indiana/Indianapolis"
        kw = dict(state="IN", timezone=tz)
        self.assertTrue(state_rules()["IN"].autodialer_only)
        self.assertFalse(ok(at(tz, 2026, 11, 4, 8, 30), **kw))  # ADAD default
        self.assertTrue(ok(at(tz, 2026, 11, 4, 9, 0), **kw))
        self.assertFalse(ok(at(tz, 2026, 11, 4, 20, 0), **kw))
        self.assertTrue(ok(at(tz, 2026, 11, 4, 8, 0), autodialed=False, **kw))
        self.assertTrue(ok(at(tz, 2026, 11, 4, 20, 30), autodialed=False, **kw))
        self.assertFalse(ok(at(tz, 2026, 11, 4, 21, 0), autodialed=False, **kw))

    def test_oklahoma_live_8_to_8_adad_9_to_8_and_cap_note(self):
        tz = "America/Chicago"
        r = can_call(at(tz, 2026, 11, 4, 19, 59), state="OK")
        self.assertTrue(r.allowed)
        self.assertTrue(any("3" in n and "24" in n for n in r.notes))
        self.assertFalse(ok(at(tz, 2026, 11, 4, 20, 0), state="OK"))
        # Default autodialed=True uses the 9 a.m.-8 p.m. ADAD intersection.
        self.assertFalse(ok(at(tz, 2026, 11, 4, 8, 30), state="OK"))
        self.assertTrue(ok(at(tz, 2026, 11, 4, 9, 0), state="OK"))
        # Live commercial solicitation stays 8 a.m.-8 p.m.
        self.assertTrue(ok(at(tz, 2026, 11, 4, 8, 0), state="OK", autodialed=False))
        self.assertFalse(ok(at(tz, 2026, 11, 4, 20, 0), state="OK", autodialed=False))


class TimezoneOnly(unittest.TestCase):
    def test_eastern_zone_without_state_uses_strictest_eastern_state(self):
        r = can_call(at("America/New_York", 2026, 11, 4, 20, 30), timezone="America/New_York")
        self.assertFalse(r.allowed)
        self.assertIn("FL", {c.state for c in r.candidates})


class DatedAndAddedRules(unittest.TestCase):
    def local(self, y, m, d, h, mi=0, tz="America/New_York"):
        return dt.datetime(y, m, d, h, mi, tzinfo=ZoneInfo(tz))

    def allowed(self, when, **kw):
        return can_call(when, find_next=False, **kw).allowed

    def test_pennsylvania_uses_the_old_window_before_october_18(self):
        self.assertTrue(self.allowed(self.local(2026, 9, 15, 20, 30), state="PA"))
        self.assertTrue(self.allowed(self.local(2026, 9, 20, 13), state="PA"))  # Sunday
        self.assertFalse(self.allowed(self.local(2026, 9, 7, 13), state="PA"))  # Labor Day
        self.assertFalse(self.allowed(self.local(2026, 10, 20, 20, 30), state="PA"))

    def test_south_dakota_bars_sunday_calls_by_hand_too(self):
        sunday = self.local(2026, 12, 6, 13, tz="America/Chicago")
        self.assertFalse(self.allowed(sunday, state="SD", autodialed=False))
        saturday = self.local(2026, 12, 5, 13, tz="America/Chicago")
        self.assertTrue(self.allowed(saturday, state="SD", autodialed=False))
        self.assertFalse(self.allowed(saturday, state="SD", autodialed=True))

    def test_south_carolina_recorded_calls_stop_at_7pm(self):
        when = self.local(2026, 12, 7, 19, 30)
        self.assertFalse(self.allowed(when, state="SC"))
        self.assertTrue(self.allowed(when, state="SC", autodialed=False))


class PennsylvaniaEffectiveDate(unittest.TestCase):
    """Act 47 of 2026 was approved July 20, 2026 and takes effect in 90 days."""

    def test_pa_effective_date_is_october_18(self):
        import json
        from pathlib import Path
        import tcpa_hours

        data = Path(tcpa_hours.__file__).parent / "data" / "rules" / "states.json"
        raw = json.loads(data.read_text(encoding="utf-8"))
        rows = raw if isinstance(raw, list) else raw.get("states", raw)
        if isinstance(rows, dict):
            rows = list(rows.values())
        pa = [row for row in rows if row.get("jurisdiction") == "PA"]
        self.assertEqual(len(pa), 1)
        self.assertEqual(pa[0]["effective"], "2026-10-18")


if __name__ == "__main__":
    unittest.main()
