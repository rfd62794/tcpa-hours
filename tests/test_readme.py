"""Keep the README's opening example true."""
import datetime as dt
import unittest

from tcpa_hours import can_call


class ReadmeExample(unittest.TestCase):
    def test_example(self):
        r = can_call(dt.datetime(2026, 11, 4, 13, 30, tzinfo=dt.timezone.utc), phone="850-555-0100")
        self.assertFalse(r.allowed)
        self.assertTrue(r.reasons[0].startswith("Wed 07:30 local time in FL (America/Chicago, from area_code)"))
        self.assertEqual(r.next_allowed, dt.datetime(2026, 11, 4, 14, 0, tzinfo=dt.timezone.utc))
        self.assertTrue(any(n.startswith("Florida also caps call frequency") for n in r.notes))


if __name__ == "__main__":
    unittest.main()
