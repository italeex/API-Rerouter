import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyPool } from '../src/key-pool.js';

const KEYS = [
  { id: 'a', apiKey: 'sk-a' },
  { id: 'b', apiKey: 'sk-b' },
  { id: 'c', apiKey: 'sk-c' },
];

test('pick balances in-flight requests by least-in-flight then round-robin', () => {
  const pool = new KeyPool(KEYS);

  const first = pool.pick(1000);
  pool.acquire(first, 1000);
  const second = pool.pick(1000);
  pool.acquire(second, 1000);
  const third = pool.pick(1000);
  pool.acquire(third, 1000);

  assert.deepEqual([first.id, second.id, third.id], ['a', 'b', 'c']);

  // Give "b" a second in-flight request; a and c are lighter.
  pool.acquire(pool.keys[1], 1000);
  const fourth = pool.pick(1000);
  assert.equal(fourth.id, 'a');
  pool.acquire(fourth, 1000);

  // Now b=2, a=2, c=1 -> c must be chosen.
  const fifth = pool.pick(1000);
  assert.equal(fifth.id, 'c');
});

test('pick skips keys in cooldown and quarantine', () => {
  const pool = new KeyPool(KEYS);
  pool.markRateLimited(pool.keys[0], 10_000, null, 1000); // "a" cooling until 11_000
  pool.markQuarantined(pool.keys[1], 401, 60_000, 'HTTP 401', null, 1000); // "b" quarantined until 61_000

  assert.equal(pool.pick(1000)?.id, 'c');
  assert.equal(pool.nextAvailableAt(1000), 1000);
  assert.equal(pool.pick(10_999)?.id, 'c');

  pool.markRateLimited(pool.keys[2], 10_000, null, 1000); // "c" cooling until 11_000 too
  assert.equal(pool.pick(1000), null);
  assert.equal(pool.nextAvailableAt(1000), 11_000);
  assert.equal(pool.pick(10_999), null);
  assert.equal(pool.pick(11_000)?.id, 'a');

  // At 20_000 a and c are available, b is still quarantined until 61_000.
  assert.equal(pool.nextAvailableAt(20_000), 20_000);
  pool.markRateLimited(pool.keys[0], 100_000, null, 20_000); // "a" cooling until 120_000
  pool.markRateLimited(pool.keys[2], 100_000, null, 20_000); // "c" cooling until 120_000
  assert.equal(pool.pick(20_000), null);
  assert.equal(pool.nextAvailableAt(20_000), 61_000);
  assert.equal(pool.pick(60_999), null);
  assert.equal(pool.pick(61_000)?.id, 'b');
  assert.equal(pool.nextAvailableAt(61_000), 61_000);
});

test('nextAvailableAt returns Infinity when no enabled keys exist', () => {
  const pool = new KeyPool([{ id: 'off', apiKey: 'x', enabled: false }]);
  assert.equal(pool.pick(1000), null);
  assert.equal(pool.nextAvailableAt(1000), Infinity);
  assert.equal(pool.bestEffortPick(1000), null);
});

test('bestEffortPick prefers available then cooling non-quarantined keys', () => {
  const pool = new KeyPool(KEYS);
  pool.markQuarantined(pool.keys[0], 401, 60_000, 'HTTP 401');
  pool.markRateLimited(pool.keys[1], 5_000, 10);

  assert.equal(pool.bestEffortPick(1000)?.id, 'c');

  // Make c report a rate limit too; b has the earlier cooldown.
  pool.markRateLimited(pool.keys[2], 20_000, 10);
  assert.equal(pool.bestEffortPick(1000)?.id, 'b');
});

test('snapshot omits API keys and reports cooldown/quarantine state', () => {
  const pool = new KeyPool(KEYS);
  pool.acquire(pool.keys[0], 1000);
  pool.markRateLimited(pool.keys[0], 5000, 100, 1000);
  pool.markQuarantined(pool.keys[1], 403, 60_000, 'HTTP 403', 100, 1000);
  const snap = pool.snapshot(2000);

  assert.equal(snap.totalInFlight, 1);
  assert.equal(snap.keys.length, 3);
  assert.equal('apiKey' in snap.keys[0], false);
  assert.equal(JSON.stringify(snap).includes('sk-'), false);
  assert.equal(snap.keys[0].rateLimits, 1);
  assert.equal(snap.keys[0].cooldownRemainingMs, 4000);
  assert.equal(snap.keys[1].quarantined, true);
  assert.equal(snap.keys[1].quarantineReason, 'HTTP 403');
  assert.equal(snap.keys[2].cooldownRemainingMs, 0);
});
