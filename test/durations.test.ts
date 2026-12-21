// How long the work took reads the way a person says it (web/src/core/when.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { duration, took } from '../web/src/core/when.ts';

test('durations round the way a person says them', () => {
  const s = 1000;
  assert.equal(duration(400), '', 'under a second is events landing together');
  assert.equal(duration(NaN), '');
  assert.equal(duration(1000), '1s');
  assert.equal(duration(8.4 * s), '8s');
  assert.equal(duration(59.4 * s), '59s');
  assert.equal(duration(59.6 * s), '1m', 'rounds up into the next minute');
  assert.equal(duration(72 * s), '1m 12s');
  assert.equal(duration(9 * 60 * s + 59.6 * s), '10m');
  assert.equal(duration(14 * 60 * s + 20 * s), '14m', 'seconds go past ten minutes');
  assert.equal(duration(59 * 60 * s + 40 * s), '1h');
  assert.equal(duration(65 * 60 * s), '1h 5m');
  assert.equal(took(null, 5000), '');
  assert.equal(took(1000, 9000), '8s');
});
