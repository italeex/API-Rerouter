import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyPool } from '../src/key-pool.js';
import { parseKeysText } from '../src/config.js';

const KEYS = [
  { id: 'a', apiKey: 'sk-a' },
  { id: 'b', apiKey: 'sk-b' },
  { id: 'c', apiKey: 'sk-c' },
];

test('reload keeps runtime state for unchanged keys and adds/removes/updates others', () => {
  const pool = new KeyPool(KEYS);
  const keyA = pool.keys[0];
  pool.acquire(keyA, 1000);
  pool.markSuccess(keyA, 42, 1000);
  pool.markRateLimited(keyA, 5000, null, 1000);

  const summary = pool.reload([
    { id: 'a', apiKey: 'sk-a' },
    { id: 'b', apiKey: 'sk-b-rotated' },
    { id: 'd', apiKey: 'sk-d' },
  ], 2000);

  assert.deepEqual(summary, { at: 2000, added: 1, removed: 1, updated: 1, kept: 1, total: 3 });
  assert.deepEqual(pool.keys.map((key) => key.id), ['a', 'b', 'd']);

  const keptA = pool.keys[0];
  assert.equal(keptA, keyA);
  assert.equal(keptA.inFlight, 1);
  assert.equal(keptA.stats.attempts, 1);
  assert.equal(keptA.stats.successes, 1);
  assert.equal(keptA.cooldownUntil, 6000);

  const rotatedB = pool.keys[1];
  assert.equal(rotatedB.apiKey, 'sk-b-rotated');
  assert.equal(rotatedB.stats.attempts, 0);
  assert.equal(pool.keys[2].id, 'd');

  // a is still cooling until 6000, new keys b/d are available immediately.
  assert.notEqual(pool.pick(2000)?.id, 'a');
  assert.notEqual(pool.pick(6000)?.id, undefined);

  const snapshot = pool.snapshot(2500);
  assert.equal(snapshot.totalInFlight, 1);
  assert.equal(snapshot.lastReload.at, 2000);
  assert.ok(!JSON.stringify(snapshot).includes('sk-'));

  // Disabling a key via reload preserves it but removes it from selection.
  pool.reload([
    { id: 'a', apiKey: 'sk-a', enabled: false },
    { id: 'd', apiKey: 'sk-d' },
  ], 7000);
  assert.equal(pool.keys[0].enabled, false);
  assert.equal(pool.pick(7000)?.id, 'd');
});

test('parseKeysText validates hot-reloaded keys without leaking secrets', () => {
  assert.throws(() => parseKeysText('{bad json', 'keys.json'), /Failed to parse keys file/);
  assert.throws(() => parseKeysText('{"keys":[]}', 'keys.json'), /non-empty/);
  assert.throws(
    () => parseKeysText(JSON.stringify([{ id: 'x', apiKey: '' }]), 'keys.json'),
    /empty apiKey/,
  );
  assert.throws(
    () => parseKeysText(JSON.stringify([{ id: 'x', apiKey: 'sk-secret-1' }, { id: 'x', apiKey: 'sk-secret-2' }]), 'keys.json'),
    /Duplicate key id: "x"/,
  );
  const parsed = parseKeysText(JSON.stringify({ keys: [{ id: 'x', apiKey: 'sk-secret-value' }] }), 'keys.json');
  assert.deepEqual(parsed, [{ id: 'x', apiKey: 'sk-secret-value', enabled: true }]);
});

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

test('pick breaks in-flight ties by latency health and pickIdle only takes unattempted idle keys', () => {
  const pool = new KeyPool(KEYS);
  pool.observeLatency(pool.keys[0], 500);
  pool.observeLatency(pool.keys[1], 100);
  pool.observeLatency(pool.keys[2], 300);

  // All idle: the key with the lowest EWMA latency wins.
  assert.equal(pool.pick(1000)?.id, 'b');
  pool.acquire(pool.keys[1], 1000);
  // Busy key is least-in-flight skipped; among idle available keys "c" is faster than "a".
  assert.equal(pool.pick(1000)?.id, 'c');

  // Hedging never reuses busy keys or already attempted keys.
  assert.equal(pool.pickIdle(new Set(), 1000)?.id, 'c');
  assert.equal(pool.pickIdle(new Set(['c']), 1000)?.id, 'a');
  assert.equal(pool.pickIdle(new Set(['c', 'a']), 1000), null);

  // Unavailable keys are skipped by pickIdle too.
  pool.markRateLimited(pool.keys[0], 5000, null, 1000);
  assert.equal(pool.pickIdle(new Set(['c']), 1000), null);
});

test('latency and TTFT EWMA track successful responses without exposing keys', () => {
  const pool = new KeyPool([{ id: 'a', apiKey: 'sk-secret-a' }]);
  const key = pool.keys[0];
  pool.observeTtft(key, 100);
  pool.observeTtft(key, 200);
  assert.equal(key.stats.ewmaTtftMs, 130);
  assert.equal(key.stats.ttftSamples, 2);

  pool.markSuccess(key, 100, 1000);
  assert.equal(key.stats.ewmaLatencyMs, 100);
  pool.markSuccess(key, 200, 2000);
  assert.equal(key.stats.ewmaLatencyMs, 130);
  assert.equal(key.stats.latencySamples, 2);
  assert.equal(key.stats.lastLatencyMs, 200);

  const snapshot = pool.snapshot(3000);
  assert.equal(snapshot.keys[0].ewmaLatencyMs, 130);
  assert.equal(snapshot.keys[0].ewmaTtftMs, 130);
  assert.equal(JSON.stringify(snapshot).includes('sk-secret'), false);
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
