// Overlay area codes must be checked in every zone of the code they overlay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidatesFor } from '../engine/location.js';

test('overlay area codes carry the zones of the codes they overlay', () => {
  const zones = (npa) => candidatesFor({ phone: `${npa}5550100` }).map((c) => c.timezone).sort();
  for (const [overlay, base] of [['364', '270'], ['448', '850'], ['458', '541'], ['689', '407'], ['930', '812']]) {
    assert.deepEqual(zones(overlay), zones(base), overlay);
  }
});
