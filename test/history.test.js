import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HistoryStore } from '../src/history.js';

test('history persists requests, attempts and events across reopen without secrets', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rerouter-history-'));
  const dbPath = path.join(tmp, 'nested', 'history.sqlite');
  const now = Date.now();

  let history = new HistoryStore(dbPath);
  t.after(() => {
    try { history.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  history.startRequest({
    id: 'req-1',
    startedAt: now - 1500,
    endpoint: '/v1/chat/completions',
    sessionId: 'ses_1',
    parentSessionId: 'ses_parent',
    model: 'provider/model',
    stream: true,
    userAgent: 'test-agent',
    apiKey: 'sk-secret-should-not-persist',
    prompt: 'secret prompt should not persist',
  });
  history.recordAttempt({
    requestId: 'req-1',
    attemptIndex: 1,
    keyId: 'key-a',
    hedged: false,
    startedAt: now - 1400,
    endedAt: now - 1300,
    outcome: 'failed',
    resultKind: 'retryable',
    status: 429,
    failureKind: 'rate_limit',
    failureCode: 'rate_limit_exceeded',
  });
  history.recordAttempt({
    requestId: 'req-1',
    attemptIndex: 2,
    keyId: 'key-b',
    hedged: true,
    hedgeIdleMs: 250,
    startedAt: now - 1200,
    endedAt: now - 200,
    durationMs: 1000,
    headersMs: 80,
    outcome: 'completed',
    resultKind: 'committed-sse',
    status: 200,
    ttftMs: 100,
    generationMs: 1000,
    streamMs: 900,
    completionTokens: 30,
    winner: true,
  });
  history.recordEvent({
    requestId: 'req-1',
    at: now - 1000,
    type: 'hedge_launch',
    keyId: 'key-b',
    attemptIndex: 2,
    data: { hedgeIdleMs: 250, apiKey: 'sk-secret-should-not-persist' },
  });
  history.recordEvent({ requestId: 'req-1', at: now - 900, type: 'hedge_win', keyId: 'key-b' });
  history.finishRequest({
    id: 'req-1',
    startedAt: now - 1500,
    endedAt: now - 100,
    durationMs: 1400,
    status: 200,
    outcome: 'completed',
    endpoint: '/v1/chat/completions',
    sessionId: 'ses_1',
    parentSessionId: 'ses_parent',
    model: 'provider/model',
    stream: true,
    userAgent: 'test-agent',
    keyId: 'key-b',
    keyIds: ['key-a', 'key-b'],
    attempts: 2,
    retries: 1,
    hedgedAttempts: 1,
    usage: { promptTokens: 10, completionTokens: 30, totalTokens: 40, reasoningTokens: 5, cachedTokens: 2 },
    ttftMs: 100,
    generationMs: 1000,
    streamMs: 900,
    tps: 30,
    streamTps: 33.3,
    apiKey: 'sk-secret-should-not-persist',
    messages: ['secret prompt should not persist'],
  });
  history.close();

  history = new HistoryStore(dbPath);

  const detail = history.getRequest('req-1');
  assert.equal(detail.request.id, 'req-1');
  assert.equal(detail.request.sessionId, 'ses_1');
  assert.equal(detail.request.parentSessionId, 'ses_parent');
  assert.equal(detail.request.outcome, 'completed');
  assert.equal(detail.request.keyId, 'key-b');
  assert.deepEqual(detail.request.keyIds, ['key-a', 'key-b']);
  assert.equal(detail.request.attempts, 2);
  assert.equal(detail.request.retries, 1);
  assert.equal(detail.request.hedgedAttempts, 1);
  assert.deepEqual(detail.request.usage, {
    promptTokens: 10,
    completionTokens: 30,
    totalTokens: 40,
    reasoningTokens: 5,
    cachedTokens: 2,
  });
  assert.equal(detail.request.ttftMs, 100);
  assert.equal(detail.request.tps, 30);
  assert.equal(detail.request.streamTps, 33.3);
  assert.equal(detail.attempts.length, 2);
  assert.equal(detail.attempts[0].failureKind, 'rate_limit');
  assert.equal(detail.attempts[1].hedged, true);
  assert.equal(detail.attempts[1].winner, true);
  assert.equal(detail.attempts[1].hedgeIdleMs, 250);
  assert.equal(detail.events.length, 2);
  assert.equal(detail.events[0].type, 'hedge_launch');
  assert.equal(detail.events[0].data.hedgeIdleMs, 250);

  const serialized = JSON.stringify(detail);
  assert.equal(serialized.includes('sk-secret'), false);
  assert.equal(serialized.includes('secret prompt'), false);

  const list = history.queryRequests({ limit: 10 });
  assert.equal(list.total, 1);
  assert.equal(list.requests[0].id, 'req-1');
  assert.equal(list.requests[0].sessionId, 'ses_1');
  assert.equal(JSON.stringify(list).includes('sk-secret'), false);
  assert.equal(history.queryRequests({ keyId: 'key-a' }).total, 1);
  assert.equal(history.queryRequests({ keyId: 'key-z' }).total, 0);
  assert.equal(history.queryRequests({ outcome: 'failed' }).total, 0);
  assert.equal(history.queryRequests({ stream: true }).total, 1);
  assert.equal(history.queryRequests({ stream: false }).total, 0);
});

test('history summary computes percentiles, hedge diagnostics and failure breakdowns', (t) => {
  const history = new HistoryStore(':memory:');
  const now = 2_000_000;
  t.after(() => history.close());

  const requests = [
    { id: 'r1', startedAt: now - 1000, ttftMs: 100, streamTps: 40, tps: 20, tokens: 20 },
    { id: 'r2', startedAt: now - 900, ttftMs: 200, streamTps: 30, tps: 10, tokens: 10 },
    { id: 'r3', startedAt: now - 800, ttftMs: 300, streamTps: 20, tps: 15, tokens: 15 },
  ];
  for (const request of requests) {
    history.startRequest({ id: request.id, startedAt: request.startedAt, model: 'm' });
    history.recordAttempt({
      requestId: request.id,
      attemptIndex: 1,
      keyId: 'key-a',
      startedAt: request.startedAt,
      endedAt: request.startedAt + 50,
      outcome: 'completed',
      winner: true,
      completionTokens: request.tokens,
    });
    history.finishRequest({
      id: request.id,
      startedAt: request.startedAt,
      endedAt: request.startedAt + 500,
      status: 200,
      outcome: 'completed',
      keyId: 'key-a',
      keyIds: ['key-a'],
      attempts: 1,
      usage: { completionTokens: request.tokens, promptTokens: 5, totalTokens: request.tokens + 5 },
      ttftMs: request.ttftMs,
      generationMs: 500,
      streamMs: 400,
      tps: request.tps,
      streamTps: request.streamTps,
    });
  }

  history.startRequest({ id: 'r4', startedAt: now - 700, model: 'm' });
  history.recordAttempt({
    requestId: 'r4',
    attemptIndex: 1,
    keyId: 'key-b',
    hedged: true,
    hedgeIdleMs: 100,
    outcome: 'cancelled',
    failureKind: null,
  });
  history.recordAttempt({
    requestId: 'r4',
    attemptIndex: 2,
    keyId: 'key-c',
    hedged: false,
    outcome: 'completed',
    winner: true,
  });
  history.recordEvent({ requestId: 'r4', at: now - 600, type: 'hedge_launch', keyId: 'key-b' });
  history.recordEvent({
    requestId: 'r4',
    at: now - 500,
    type: 'hedge_suppressed',
    data: { reason: 'concurrent' },
  });
  history.recordEvent({
    requestId: 'r4',
    at: now - 400,
    type: 'hedge_suppressed',
    data: { reason: 'rate' },
  });
  history.finishRequest({
    id: 'r4',
    startedAt: now - 700,
    endedAt: now - 300,
    status: 200,
    outcome: 'completed',
    keyId: 'key-c',
    keyIds: ['key-b', 'key-c'],
    attempts: 2,
    retries: 1,
    hedgedAttempts: 1,
    usage: { completionTokens: 5, promptTokens: 1, totalTokens: 6 },
    ttftMs: 50,
    generationMs: 400,
    streamMs: 300,
  });

  history.startRequest({ id: 'r5', startedAt: now - 600, model: 'm' });
  history.recordAttempt({
    requestId: 'r5',
    attemptIndex: 1,
    keyId: 'key-d',
    failed: true,
    outcome: 'failed',
    failureKind: 'rate_limit',
    failureCode: 'rate_limit_exceeded',
    status: 429,
  });
  history.finishRequest({
    id: 'r5',
    startedAt: now - 600,
    endedAt: now - 550,
    status: 429,
    outcome: 'failed',
    keyId: 'key-d',
    keyIds: ['key-d'],
    attempts: 1,
    failure: { kind: 'rate_limit', code: 'rate_limit_exceeded', status: 429 },
  });

  const summary = history.summary({ windowMs: 10_000, until: now });
  assert.equal(summary.requests.total, 5);
  assert.equal(summary.requests.completed, 4);
  assert.equal(summary.requests.failed, 1);
  assert.equal(summary.requests.successRate, 80);
  assert.equal(summary.attempts.total, 6);
  assert.equal(summary.attempts.hedged, 1);
  assert.equal(summary.retries.total, 1);
  assert.equal(summary.retries.byKind.rate_limit, 1);
  assert.equal(summary.hedges.launches, 1);
  assert.equal(summary.hedges.losses, 1);
  assert.equal(summary.hedges.suppressedConcurrent, 1);
  assert.equal(summary.hedges.suppressedRate, 1);
  assert.equal(summary.hedges.idleMs.p50Ms, 100);
  assert.equal(summary.failures.total, 1);
  assert.equal(summary.failures.byKind.rate_limit, 1);
  assert.equal(summary.failures.byCode.rate_limit_exceeded, 1);
  assert.equal(summary.failures.byStatus['429'], 1);
  assert.equal(summary.ttft.count, 4);
  assert.equal(summary.ttft.p50Ms, 150);
  assert.equal(summary.ttft.p95Ms, 285);
  assert.equal(summary.tps.streamAvg, 30);
  const keyA = summary.keys.find((entry) => entry.id === 'key-a');
  assert.equal(keyA.attempts, 3);
  assert.equal(keyA.ttftP50Ms, 200);
  assert.equal(keyA.ttftP95Ms, 290);
});

test('history retention pruning removes old requests, attempts and events', (t) => {
  const history = new HistoryStore(':memory:');
  t.after(() => history.close());
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;

  history.startRequest({ id: 'old', startedAt: now - 40 * day });
  history.recordAttempt({ requestId: 'old', attemptIndex: 1, keyId: 'k' });
  history.recordEvent({ requestId: 'old', at: now - 40 * day, type: 'retry' });
  history.finishRequest({ id: 'old', startedAt: now - 40 * day, outcome: 'completed' });
  history.startRequest({ id: 'new', startedAt: now - day });
  history.finishRequest({ id: 'new', startedAt: now - day, outcome: 'completed' });

  assert.equal(history.prune(30, now), 1);
  assert.equal(history.getRequest('old'), null);
  assert.ok(history.getRequest('new'));
  assert.equal(history.summary({ since: 0, until: now }).attempts.total, 0);
  assert.equal(history.prune(0, now), 0);
});
