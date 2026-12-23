"""State holiday lists: the bundled data, the date math, and how the checker uses them."""
import datetime as dt
import unittest
from zoneinfo import ZoneInfo

from tcpa_hours import can_call, state_holiday_names, state_holidays, state_rules
from tcpa_hours.holidays import easter, election_day, federal_holidays, holiday_data

D = dt.date


def at(tz, *a):
    return dt.datetime(*a, tzinfo=ZoneInfo(tz))


def ok(when, **kw):
    return can_call(when, **kw).allowed


class DateMath(unittest.TestCase):
    def test_easter(self):
        for y, d in [(2024, D(2024, 3, 31)), (2025, D(2025, 4, 20)), (2026, D(2026, 4, 5)),
                     (2027, D(2027, 3, 28)), (2038, D(2038, 4, 25)), (2000, D(2000, 4, 23))]:
            self.assertEqual(easter(y), d)

    def test_election_day(self):
        self.assertEqual(election_day(2026), D(2026, 11, 3))
        self.assertEqual(election_day(2027), D(2027, 11, 2))
        self.assertEqual(election_day(2022), D(2022, 11, 8))  # Nov 1 is a Tuesday: not election day


class DataFile(unittest.TestCase):
    def test_every_holiday_state_has_a_list(self):
        rules = state_rules()
        named = {st for st, r in rules.items() if r.holidays_banned or r.holiday_windows is not None}
        self.assertEqual(named, set(holiday_data()["states"]))

    def test_records_are_complete(self):
        for st, rec in holiday_data()["states"].items():
            with self.subTest(st):
                self.assertTrue(rec["citation"])
                self.assertTrue(rec["source_url"].startswith("https://"))
                self.assertRegex(rec["retrieved"], r"^\d{4}-\d{2}-\d{2}$")
                self.assertTrue(rec["holidays"])
                for year in range(2024, 2032):
                    self.assertTrue(state_holiday_names(st, year))


class Lists(unittest.TestCase):
    def test_alabama_matches_state_personnel_2026_calendar(self):
        names = state_holiday_names("AL", 2026)
        for d in [D(2026, 1, 19), D(2026, 2, 16), D(2026, 2, 17), D(2026, 4, 27), D(2026, 6, 1),
                  D(2026, 6, 19), D(2026, 7, 3), D(2026, 10, 12), D(2026, 11, 27)]:
            self.assertIn(d, names)
        self.assertNotIn(D(2026, 12, 1), names)  # Rosa Parks Day is commemoration only
        self.assertNotIn(D(2026, 2, 17), state_holiday_names("AL", 2026, local=False))

    def test_louisiana_state_only_days(self):
        days = state_holidays("LA", 2027)
        for d in [D(2027, 1, 8), D(2027, 2, 9), D(2027, 3, 26), D(2027, 8, 30), D(2027, 11, 1)]:
            self.assertIn(d, days)
        self.assertIn(D(2027, 6, 18), days)  # federal Juneteenth (observed) is always added

    def test_pennsylvania_flag_day_and_election_day(self):
        days = state_holidays("PA", 2027)
        self.assertIn(D(2027, 6, 14), days)
        self.assertIn(D(2027, 11, 2), days)
        self.assertIn(D(2027, 3, 26), days)   # Good Friday

    def test_rhode_island_victory_day_and_even_year_election(self):
        self.assertIn(D(2026, 8, 10), state_holidays("RI", 2026))
        self.assertIn(D(2026, 5, 4), state_holidays("RI", 2026))
        self.assertIn(D(2026, 11, 3), state_holidays("RI", 2026))
        self.assertNotIn(D(2027, 11, 2), state_holidays("RI", 2027))
        # Weekend Juneteenth moves to Monday for RI.
        self.assertIn(D(2027, 6, 21), state_holidays("RI", 2027))

    def test_utah_pioneer_day_good_friday_and_juneteenth(self):
        self.assertIn(D(2027, 7, 23), state_holidays("UT", 2027))   # Sat Jul 24 -> Fri
        self.assertIn(D(2027, 3, 26), state_holidays("UT", 2027))   # Good Friday
        self.assertNotIn(D(2026, 4, 3), state_holidays("UT", 2026))  # before S.B. 193 took effect
        self.assertIn(D(2026, 6, 15), state_holidays("UT", 2026))   # Fri Jun 19 -> preceding Monday

    def test_utah_juneteenth_rule_changes_in_2027(self):
        # Through 2026 a Tuesday-Friday June 19 moves back to the preceding Monday.
        self.assertIn(D(2026, 6, 15), state_holidays("UT", 2026))
        # From 2027 (H.B. 309) Juneteenth follows the Saturday-Friday / Sunday-Monday rule.
        self.assertIn(D(2027, 6, 18), state_holiday_names("UT", 2027))   # Sat Jun 19 -> Fri
        self.assertNotIn(D(2030, 6, 17), state_holidays("UT", 2030))     # Wed Jun 19: no Monday shift
        self.assertIn(D(2030, 6, 19), state_holidays("UT", 2030))
        self.assertIn(D(2033, 6, 20), state_holidays("UT", 2033))        # Sun Jun 19 -> Mon

    def test_nebraska_arbor_day(self):
        self.assertIn(D(2026, 4, 24), state_holidays("NE", 2026))
        self.assertIn(D(2027, 4, 30), state_holidays("NE", 2027))

    def test_states_without_a_list_get_federal_only(self):
        self.assertEqual(state_holidays("TX", 2026), federal_holidays(2026))
        self.assertEqual(state_holidays(None, 2026), federal_holidays(2026))

    def test_observed_date_across_new_year(self):
        # Jan 1, 2028 is a Saturday: Alabama observes it Friday Dec 31, 2027.
        self.assertIn(D(2027, 12, 31), state_holiday_names("AL", 2027))


class Checker(unittest.TestCase):
    def test_louisiana_mardi_gras_and_local_switch(self):
        tz = "America/Chicago"
        r = can_call(at(tz, 2027, 2, 9, 12, 0), state="LA")
        self.assertFalse(r.allowed)
        self.assertTrue(any("Mardi Gras" in x for x in r.reasons))
        self.assertTrue(ok(at(tz, 2027, 2, 9, 12, 0), state="LA", local_holidays=False))

    def test_utah_pioneer_day(self):
        self.assertFalse(ok(at("America/Denver", 2026, 7, 24, 12, 0), state="UT"))
        self.assertTrue(ok(at("America/Denver", 2026, 7, 23, 12, 0), state="UT"))

    def test_pennsylvania_flag_day_next_allowed(self):
        tz = "America/New_York"
        r = can_call(at(tz, 2027, 6, 14, 12, 0), state="PA")
        self.assertFalse(r.allowed)
        self.assertEqual(r.next_allowed, at(tz, 2027, 6, 15, 9, 0).astimezone(dt.timezone.utc))

    def test_nebraska_arbor_day_gets_holiday_window(self):
        tz = "America/Chicago"
        self.assertFalse(ok(at(tz, 2026, 4, 24, 10, 0), zip_code="68102"))
        self.assertTrue(ok(at(tz, 2026, 4, 24, 13, 0), zip_code="68102"))

    def test_state_holidays_do_not_leak_to_other_states(self):
        # Pioneer Day is a Utah holiday, not a Texas one.
        self.assertTrue(ok(at("America/Chicago", 2026, 7, 24, 12, 0), state="TX"))
        # A Utah area code with a Texas ZIP must satisfy both.
        self.assertFalse(ok(at("America/Chicago", 2026, 7, 24, 12, 0), state="TX", phone="801-555-0100"))


if __name__ == "__main__":
    unittest.main()
