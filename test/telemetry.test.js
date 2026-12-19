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

test('streaming TPS and per-key TTFT percentiles are reported separately from end-to-end TPS', () => {
  const telemetry = new Telemetry();
  const now = 1_000_000;
  const samples = [
    { keyId: 'account-a', completionTokens: 80, ttftMs: 100, generationMs: 1000, streamMs: 800 },
    { keyId: 'account-b', completionTokens: 100, ttftMs: 300, generationMs: 2000, streamMs: 1000 },
    { keyId: 'account-a', completionTokens: 50, ttftMs: 200, generationMs: 1000, streamMs: 1000 },
  ];
  samples.forEach((sample, index) => {
    const startedAt = now - sample.generationMs - 10 - index;
    const id = telemetry.start({ startedAt, model: 'm', stream: true });
    telemetry.attempt(id, sample.keyId);
    telemetry.setUsage(id, {
      usage: { prompt_tokens: 10, completion_tokens: sample.completionTokens, total_tokens: sample.completionTokens + 10 },
      ttftMs: sample.ttftMs,
      generationMs: sample.generationMs,
      streamMs: sample.streamMs,
    });
    telemetry.finish(id, { status: 200, outcome: 'completed', endedAt: now });
  });

  const snapshot = telemetry.snapshot({ now, limit: 10 });
  const tps = snapshot.tps;
  assert.equal(tps.sampleCount, 3);
  assert.equal(tps.avg, 57.5); // (80+100+50) tokens / (1+2+1) s
  assert.equal(tps.streamAvg, 82.1);
  assert.equal(tps.streamLast, 50);
  assert.equal(tps.streamSampleCount, 3);
  assert.equal(tps.streamCompletionTokens, 230);
  assert.equal(tps.stream.avg, 82.1);
  assert.equal(tps.endToEnd.avg, tps.avg);

  assert.equal(snapshot.ttft.count, 3);
  assert.equal(snapshot.ttft.p50Ms, 200);
  assert.equal(snapshot.ttft.p95Ms, 290);

  const keyA = tps.keys.find((entry) => entry.id === 'account-a');
  const keyB = tps.keys.find((entry) => entry.id === 'account-b');
  assert.equal(keyA.ttftP50Ms, 150);
  assert.equal(keyA.ttftP95Ms, 195);
  assert.equal(keyA.streamTps, 130);
  assert.equal(keyB.ttftP50Ms, 300);
  assert.equal(keyB.ttftP95Ms, 300);
  assert.equal(keyB.streamTps, 100);
});
