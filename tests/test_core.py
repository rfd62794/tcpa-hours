"""Tests for the federal window, time zones, DST, location signals and holidays.

Run with:  python -m unittest discover -s tests   (from the repo root, with src on PYTHONPATH)
"""
import datetime as dt
import unittest
from zoneinfo import ZoneInfo

from tcpa_hours import LocationError, can_call, federal_rule
from tcpa_hours.holidays import federal_holidays, is_holiday
from tcpa_hours.location import from_phone, from_zip, normalize_phone

UTC = dt.timezone.utc


def utc(*a):
    return dt.datetime(*a, tzinfo=UTC)


def local(tz, *a):
    return dt.datetime(*a, tzinfo=ZoneInfo(tz))


class FederalWindow(unittest.TestCase):
    def test_boundaries(self):
        rule = federal_rule()
        ny = "America/New_York"
        self.assertFalse(rule.allows(local(ny, 2026, 11, 4, 7, 59, 59)))
        self.assertTrue(rule.allows(local(ny, 2026, 11, 4, 8, 0)))
        self.assertTrue(rule.allows(local(ny, 2026, 11, 4, 20, 59, 59)))
        self.assertFalse(rule.allows(local(ny, 2026, 11, 4, 21, 0)))  # end is exclusive
        self.assertFalse(rule.allows(local(ny, 2026, 11, 4, 0, 0)))

    def test_every_day_of_week(self):
        rule = federal_rule()
        for day in range(2, 9):  # 2026-11-02 is a Monday
            self.assertTrue(rule.allows(local("America/Chicago", 2026, 11, day, 12, 0)))

    def test_federal_rule_is_verified_and_cited(self):
        rule = federal_rule()
        self.assertTrue(rule.verified)
        self.assertEqual(rule.citation, "47 CFR 64.1200(c)(1)")
        self.assertTrue(rule.source_url.startswith("https://"))


class TimeZonesAndDST(unittest.TestCase):
    # Guam has no state-specific rule, so only the federal window applies.
    def test_naive_datetime_rejected(self):
        with self.assertRaises(ValueError):
            can_call(dt.datetime(2026, 11, 4, 12, 0), state="GU")

    def test_default_now_works(self):
        r = can_call(state="GU")
        self.assertIsInstance(r.allowed, bool)

    def test_spring_forward(self):
        # 2026-03-08: US clocks jump 02:00 -> 03:00. 12:00 UTC is 08:00 EDT that day,
        # but was 07:00 EST the day before.
        before = local("America/New_York", 2026, 3, 7, 7, 0).astimezone(UTC)
        after = local("America/New_York", 2026, 3, 8, 8, 0).astimezone(UTC)
        self.assertEqual(before.hour, 12)
        self.assertEqual(after.hour, 12)
        rule = federal_rule()
        self.assertFalse(rule.allows(before.astimezone(ZoneInfo("America/New_York"))))
        self.assertTrue(rule.allows(after.astimezone(ZoneInfo("America/New_York"))))

    def test_fall_back(self):
        # 2026-11-01: 02:00 EDT -> 01:00 EST. 12:30 UTC is 07:30 EST (not allowed),
        # 13:00 UTC is 08:00 EST (allowed).
        rule = federal_rule()
        ny = ZoneInfo("America/New_York")
        self.assertFalse(rule.allows(utc(2026, 11, 1, 12, 30).astimezone(ny)))
        self.assertTrue(rule.allows(utc(2026, 11, 1, 13, 0).astimezone(ny)))
        self.assertFalse(rule.allows(utc(2026, 11, 1, 6, 30).astimezone(ny)))  # the repeated 01:30

    def test_arizona_has_no_dst(self):
        rule = federal_rule()
        # July: Phoenix is UTC-7, Denver is UTC-6.
        t = utc(2026, 7, 15, 14, 30)  # 07:30 Phoenix, 08:30 Denver
        self.assertFalse(rule.allows(t.astimezone(ZoneInfo("America/Phoenix"))))
        self.assertTrue(rule.allows(t.astimezone(ZoneInfo("America/Denver"))))

    def test_next_allowed_crosses_dst_change(self):
        # Pair a no-state-rule territory code with an Eastern zone so only the
        # federal window applies. Saturday 2026-03-07 22:00 EST: the next window
        # opens Sunday 08:00 EDT, which is 12:00 UTC (not 13:00).
        r = can_call(local("America/New_York", 2026, 3, 7, 22, 0), state="GU", timezone="America/New_York")
        self.assertFalse(r.allowed)
        self.assertEqual(r.next_allowed, utc(2026, 3, 8, 12, 0))

    def test_next_allowed_after_fall_back(self):
        r = can_call(utc(2026, 11, 1, 1, 30), state="GU", timezone="America/New_York")  # Sat 21:30 EDT
        self.assertEqual(r.next_allowed, utc(2026, 11, 1, 13, 0))  # Sun 08:00 EST

    def test_result_reports_local_reason(self):
        r = can_call(utc(2026, 11, 4, 20, 0), state="GU")  # 06:00 Thursday in Guam
        self.assertFalse(r)
        self.assertIn("06:00", r.reasons[0])


class AreaCodes(unittest.TestCase):
    def test_normalize(self):
        self.assertEqual(normalize_phone("+1 (212) 555-0100"), "2125550100")
        self.assertEqual(normalize_phone("12125550100"), "2125550100")
        for bad in ("555-0100", "112-555-0100", "212-055-0100", "", "2125550100999"):
            with self.assertRaises(LocationError):
                normalize_phone(bad)

    def test_single_zone_area_code(self):
        c, _ = from_phone("212-555-0100")
        self.assertEqual({(x.state, x.timezone) for x in c}, {("NY", "America/New_York")})

    def test_split_area_code_returns_every_zone(self):
        # 850 is the Florida panhandle: mostly Central, with an Eastern part.
        c, _ = from_phone("850-555-0100")
        zones = {x.timezone for x in c}
        self.assertEqual({x.state for x in c}, {"FL"})
        self.assertIn("America/Chicago", zones)
        self.assertIn("America/New_York", zones)

    def test_split_area_code_needs_both_zones_open(self):
        # 12:30 UTC Wed = 08:30 Eastern but 07:30 Central -> blocked until 13:00 UTC.
        r = can_call(utc(2026, 11, 4, 12, 30), phone="208-555-0100")
        self.assertFalse(r.allowed)
        r = can_call(utc(2026, 11, 4, 15, 30), phone="208-555-0100")  # 07:30 Pacific in north Idaho
        self.assertFalse(r.allowed)
        self.assertEqual(r.next_allowed, utc(2026, 11, 4, 16, 0))

    def test_overlay_covers_the_same_zones_as_the_older_code(self):
        want = {
            "364": ("KY", {"America/Chicago", "America/New_York"}),
            "448": ("FL", {"America/Chicago", "America/New_York"}),
            "458": ("OR", {"America/Denver", "America/Los_Angeles"}),
            "689": ("FL", {"America/New_York"}),
            "930": ("IN", {"America/Chicago", "America/New_York"}),
            "986": ("ID", {"America/Boise", "America/Denver", "America/Los_Angeles"}),
        }
        for npa, (state, zones) in want.items():
            c, _ = from_phone(f"{npa}-555-0100")
            self.assertEqual({x.state for x in c}, {state}, npa)
            self.assertEqual({x.timezone for x in c}, zones, npa)

    def test_overlay_is_closed_when_part_of_it_is(self):
        # 15:30 UTC on a winter Wednesday is 10:30 Eastern but 9:30 Central; Kentucky opens at 10.
        self.assertFalse(can_call(utc(2026, 11, 4, 15, 30), phone="364-555-0100").allowed)
        self.assertTrue(can_call(utc(2026, 11, 4, 16, 30), phone="364-555-0100").allowed)
        # 1:30 UTC is 8:30 p.m. in Orlando, after Florida's 8 p.m. close.
        self.assertFalse(can_call(utc(2026, 11, 5, 1, 30), phone="689-555-0100").allowed)

    def test_use_exchange_narrows(self):
        # 208-245 is listed as Pacific (north Idaho) in libphonenumber.
        wide, _ = from_phone("208-245-0100")
        narrow, _ = from_phone("208-245-0100", use_exchange=True)
        self.assertGreater(len(wide), len(narrow))
        self.assertEqual({x.timezone for x in narrow}, {"America/Los_Angeles"})

    def test_toll_free_has_no_location(self):
        r = can_call(utc(2026, 11, 4, 17, 0), phone="800-555-0100")
        self.assertFalse(r.allowed)
        self.assertIsNone(r.next_allowed)
        self.assertTrue(any("not tied to a location" in n for n in r.notes))

    def test_canadian_area_code_unsupported(self):
        c, notes = from_phone("416-555-0100")
        self.assertEqual(c, [])
        self.assertIn("outside the United States", notes[0])

    def test_territories_resolve(self):
        for npa, st in (("787", "PR"), ("939", "PR"), ("340", "VI"), ("671", "GU"), ("670", "MP"), ("684", "AS")):
            c, _ = from_phone(f"{npa}-555-0100")
            self.assertEqual({x.state for x in c}, {st}, npa)

    def test_hawaii_and_alaska(self):
        self.assertEqual({x.timezone for x in from_phone("808-555-0100")[0]}, {"Pacific/Honolulu"})
        ak = {x.timezone for x in from_phone("907-555-0100")[0]}
        self.assertIn("America/Anchorage", ak)
        self.assertIn("America/Adak", ak)  # the Aleutians are an hour behind


class ZipCodes(unittest.TestCase):
    def test_zip_zone(self):
        self.assertEqual(from_zip("32501")[0][0].timezone, "America/Chicago")   # Pensacola FL
        self.assertEqual(from_zip("79901")[0][0].timezone, "America/Denver")    # El Paso TX
        self.assertEqual(from_zip("83814")[0][0].timezone, "America/Los_Angeles")  # Coeur d'Alene ID
        self.assertEqual(from_zip("97914")[0][0].timezone, "America/Boise")     # Ontario OR
        self.assertEqual(from_zip("86044")[0][0].timezone, "America/Denver")    # Navajo Nation AZ (DST)
        self.assertEqual(from_zip("99546")[0][0].timezone, "America/Adak")      # Adak AK

    def test_zip_plus_four(self):
        self.assertEqual(from_zip("10001-1234")[0][0].state, "NY")
        self.assertEqual(from_zip("100011234")[0][0].state, "NY")

    def test_bad_zip(self):
        for bad in ("1234", "abcde", "123456"):
            with self.assertRaises(LocationError):
                from_zip(bad)

    def test_unknown_and_military_zip(self):
        self.assertEqual(from_zip("00000")[0], [])
        self.assertEqual(from_zip("09001")[0], [])  # APO/FPO style code

    def test_conflicting_signals_must_all_pass(self):
        # A 212 (New York) number whose ZIP is in Beverly Hills.
        t = utc(2026, 11, 4, 15, 30)  # 10:30 Eastern, 07:30 Pacific
        r = can_call(t, phone="212-555-0100", zip_code="90210")
        self.assertEqual({c.state for c in r.candidates}, {"NY", "CA"})
        self.assertFalse(r.allowed)
        # Hand-dialed: only the federal 8 a.m. Pacific start matters.
        manual = can_call(t, phone="212-555-0100", zip_code="90210", autodialed=False)
        self.assertEqual(manual.next_allowed, utc(2026, 11, 4, 16, 0))
        # Autodialed: California's 9 a.m. rule for prerecorded-message devices applies.
        self.assertEqual(r.next_allowed, utc(2026, 11, 4, 17, 0))


class Holidays(unittest.TestCase):
    def test_2026(self):
        h = federal_holidays(2026)
        for d in [dt.date(2026, 1, 1), dt.date(2026, 1, 19), dt.date(2026, 2, 16),
                  dt.date(2026, 5, 25), dt.date(2026, 6, 19), dt.date(2026, 7, 3),
                  dt.date(2026, 7, 4), dt.date(2026, 9, 7), dt.date(2026, 10, 12),
                  dt.date(2026, 11, 11), dt.date(2026, 11, 26), dt.date(2026, 12, 25)]:
            self.assertIn(d, h, d)
        self.assertNotIn(dt.date(2026, 11, 27), h)

    def test_new_year_observed_on_dec_31(self):
        # 2028-01-01 is a Saturday, observed Friday 2027-12-31.
        self.assertIn(dt.date(2027, 12, 31), federal_holidays(2027))

    def test_extra_holidays(self):
        d = dt.date(2026, 8, 16)  # e.g. a state-only holiday
        self.assertFalse(is_holiday(d))
        self.assertTrue(is_holiday(d, {d}))


if __name__ == "__main__":
    unittest.main()
