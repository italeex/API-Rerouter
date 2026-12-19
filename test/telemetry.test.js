import test from 'node:test';
import assert from 'node:assert/strict';
import { Telemetry } from '../src/telemetry.js';

test('aggregate TPS reflects parallel use of multiple keys', () => {
  const telemetry = new Telemetry();
  const now = 1_000_000;
  const generationMs = 4000;
  const keys = ['account-1', 'account-2', 'account-3'];

  for (const keyId of keys) {
    const startedAt = now - generationMs - 100;
    const id = telemetry.start({ startedAt, model: 'm', stream: true });
    telemetry.attempt(id, keyId);
    telemetry.setUsage(id, {
      usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
      ttftMs: 200,
      generationMs,
    });
    telemetry.finish(id, { status: 200, outcome: 'completed', endedAt: now });
  }

  const tps = telemetry.snapshot({ now }).tps;
  // Each stream generates 100 tokens over 4 s -> 25 t/s per stream.
  assert.equal(tps.sampleCount, 3);
  assert.equal(tps.avg, 25);
  assert.equal(tps.last, 25);
  // All three ran concurrently for 4 s -> 300 tokens over 4 s = 75 t/s in wall time.
  assert.equal(tps.aggregate, 75);
  assert.equal(tps.concurrency, 3);
  assert.equal(tps.activeKeys, 3);
  assert.equal(tps.speedup, 3);
  assert.equal(tps.keys.length, 3);
  assert.deepEqual(tps.keys.map((entry) => entry.id).sort(), ['account-1', 'account-2', 'account-3']);
  for (const entry of tps.keys) {
    assert.equal(entry.tps, 25);
    assert.equal(entry.tokens, 100);
    assert.equal(entry.requests, 1);
  }

  // After the 60 s rolling window expires the aggregate drops to null.
  const later = telemetry.snapshot({ now: now + 61_000 }).tps;
  assert.equal(later.aggregate, null);
  assert.equal(later.activeKeys, 0);
});

test('setKey records the winning key without changing attempt counts', () => {
  const telemetry = new Telemetry();
  const id = telemetry.start({ model: 'm', stream: true });
  telemetry.attempt(id, 'account-1');
  telemetry.attempt(id, 'account-2');
  telemetry.setKey(id, 'account-1');
  const active = telemetry.snapshot({ limit: 0 }).active[0];
  assert.equal(active.keyId, 'account-1');
  assert.deepEqual(active.keyIds, ['account-1', 'account-2']);
  assert.equal(active.attempts, 2);
  assert.equal(active.retries, 1);
});
