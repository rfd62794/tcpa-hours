# Third-party data

This project bundles data derived from two open-source projects. Their licenses
are in `licenses/`. Rebuild the derived files with `scripts/build_location_data.py`.

| Bundled file | Derived from | License | Version used |
|---|---|---|---|
| `src/tcpa_hours/data/phone_prefixes.csv` | Google libphonenumber: `resources/timezones/map_data.txt` and `resources/geocoding/en/1.txt` | Apache License 2.0 | master at commit c9b437b1, fetched 2026-11-04 |
| `src/tcpa_hours/data/zips.csv.gz` | `zipcodes` Python package, `zipcodes/zips.json.bz2` | MIT | 1.2.0 (its data was last updated 2021-10-03) |

Changes made: kept only country code 1 prefixes; added a two-letter state per area
code from the geocoding text; reduced the ZIP data to ZIP, state and time zone, and
blanked a few time zone values that were not IANA zone names.
