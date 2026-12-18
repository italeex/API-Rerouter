import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { KeyPool } from '../src/key-pool.js';
import { createProxyServer, parseRetryAfterMs } from '../src/proxy-server.js';

const BASE_CONFIG = {
  host: '127.0.0.1',
  port: 0,
  upstreamBaseUrl: 'http://127.0.0.1:1/v1',
  maxAttempts: 8,
  maxQueueWaitMs: 3000,
  headersTimeoutMs: 5000,
  defaultRateLimitCooldownMs: 200,
  maxCooldownMs: 60_000,
  serverErrorCooldownMs: 50,
  quarantineMs: 60_000,
  maxBodyBytes: 1024 * 1024,
};

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return port;
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

async function startUpstream(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = body ? JSON.parse(body) : null;
      } catch {
        json = null;
      }
      handler(req, res, { body, json });
    });
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}/v1` };
}

async function startProxy({ upstreamUrl, keys = [
  { id: 'a', apiKey: 'sk-test-a' },
  { id: 'b', apiKey: 'sk-test-b' },
], configOverrides = {} }) {
  const config = { ...BASE_CONFIG, upstreamBaseUrl: upstreamUrl, ...configOverrides };
  const pool = new KeyPool(keys);
  const { server, stats } = createProxyServer({ config, pool });
  const port = await listen(server);
  return { server, port, baseUrl: `http://127.0.0.1:${port}`, stats, pool };
}

function chatRequest(baseUrl, body = { model: 'test/model', messages: [{ role: 'user', content: 'hi' }] }, init = {}) {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer client-side-dummy', ...(init.headers || {}) },
    body: JSON.stringify(body),
    ...init,
  });
}

test('parseRetryAfterMs handles seconds, decimals and HTTP dates', () => {
  assert.equal(parseRetryAfterMs('2', 0), 2000);
  assert.equal(parseRetryAfterMs('0.5', 0), 500);
  assert.equal(parseRetryAfterMs(new Date(5000).toUTCString(), 1000), 4000);
  assert.equal(parseRetryAfterMs('not-a-date', 1000), null);
  assert.equal(parseRetryAfterMs(null, 1000), null);
});

test('proxy forwards chat completion with pooled key and balances sequential requests', async () => {
  const seenAuth = [];
  const upstream = await startUpstream((req, res, { json }) => {
    seenAuth.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req-123' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model: json?.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
    }));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const first = await chatRequest(proxy.baseUrl);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-request-id'), 'req-123');
    assert.equal((await first.json()).choices[0].message.content, 'pong');

    const second = await chatRequest(proxy.baseUrl);
    assert.equal(second.status, 200);
    await second.text();

    assert.deepEqual(seenAuth, ['Bearer sk-test-a', 'Bearer sk-test-b']);

    const statsRes = await fetch(`${proxy.baseUrl}/stats`);
    const stats = await statsRes.json();
    assert.equal(stats.requests, 2);
    assert.equal(stats.completed, 2);
    assert.equal(stats.failed, 0);
    assert.equal(stats.keyPool.totalInFlight, 0);
    assert.equal(stats.keyPool.keys[0].successes, 1);
    assert.equal(stats.keyPool.keys[1].successes, 1);
    assert.equal(JSON.stringify(stats).includes('sk-test'), false);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy streams SSE chunks through without buffering and preserves content type', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n');
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n\n');
      res.end('data: [DONE]\n\n');
    }, 100);
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    const firstText = decoder.decode(first.value, { stream: true });
    assert.match(firstText, /hel/);

    let rest = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
    }
    assert.match(rest, /lo/);
    assert.match(rest, /\[DONE\]/);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.failed, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy fails over on 429, honors Retry-After, and skips cooling key afterwards', async () => {
  const attempts = [];
  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer sk-test-a') {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '1',
        'x-ratelimit-remaining-requests': '0',
      });
      res.end(JSON.stringify({ error: { type: 'rate_limit_exceeded', message: 'slow down', retry_after: 1 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', choices: [{ message: { content: 'pong' } }] }));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const first = await chatRequest(proxy.baseUrl);
    assert.equal(first.status, 200);
    await first.text();
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.retries, 1);
    assert.equal(stats.rateLimitedAttempts, 1);
    assert.equal(stats.keyPool.keys[0].rateLimits, 1);
    assert.ok(stats.keyPool.keys[0].cooldownRemainingMs > 0);
    assert.equal(stats.keyPool.keys[1].successes, 1);

    // Key "a" is still cooling, so the next request must go straight to "b".
    const second = await chatRequest(proxy.baseUrl);
    assert.equal(second.status, 200);
    await second.text();
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b', 'Bearer sk-test-b']);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy quarantines 401 keys and fails over', async () => {
  const attempts = [];
  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer sk-test-a') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'bad key' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', choices: [{ message: { content: 'pong' } }] }));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const first = await chatRequest(proxy.baseUrl);
    assert.equal(first.status, 200);
    await first.text();

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.keyPool.keys[0].quarantined, true);
    assert.equal(stats.keyPool.keys[0].lastStatus, 401);

    const second = await chatRequest(proxy.baseUrl);
    assert.equal(second.status, 200);
    await second.text();
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b', 'Bearer sk-test-b']);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy passes through 400 without retrying another key', async () => {
  const attempts = [];
  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad request' } }));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.message, 'bad request');
    assert.deepEqual(attempts, ['Bearer sk-test-a']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.failed, 1);
    assert.equal(stats.retries, 0);
    assert.equal(stats.keyPool.keys[0].clientErrors, 1);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy waits for cooldown expiry when all keys are rate limited', async () => {
  let calls = 0;
  const attempts = [];
  const upstream = await startUpstream((req, res) => {
    calls++;
    attempts.push(`${req.headers.authorization}#${calls}`);
    if (calls <= 2) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0.2' });
      res.end(JSON.stringify({ error: { type: 'rate_limit_exceeded', message: 'wait', retry_after: 0.2 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', choices: [{ message: { content: 'pong' } }] }));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const started = Date.now();
    const res = await chatRequest(proxy.baseUrl);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    await res.text();
    assert.ok(elapsed >= 190, `expected cooldown wait, got ${elapsed}ms`);
    assert.equal(attempts.length, 3);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.queueWaits, 1);
    assert.equal(stats.retries, 2);
    assert.equal(stats.completed, 1);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy returns 429 when required cooldown exceeds queue budget', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
    res.end(JSON.stringify({ error: { type: 'rate_limit_exceeded', message: 'wait', retry_after: 60 } }));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url, configOverrides: { maxQueueWaitMs: 200, maxCooldownMs: 120_000 } });

  try {
    const started = Date.now();
    const res = await chatRequest(proxy.baseUrl);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) >= 59);
    assert.ok(elapsed < 2000);
    const body = await res.json();
    assert.equal(body.error.type, 'rate_limit_exceeded');
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('health, stats, models and 404/405 endpoints behave sensibly', async () => {
  const upstream = await startUpstream((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'test/model' }], auth: req.headers.authorization }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'nope' }));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const health = await (await fetch(`${proxy.baseUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'tokenrouter-key-pool');
    assert.equal(health.keys, 2);

    const models = await (await fetch(`${proxy.baseUrl}/v1/models`, { headers: { authorization: 'Bearer dummy' } })).json();
    assert.equal(models.data[0].id, 'test/model');
    assert.equal(models.auth, 'Bearer sk-test-a');

    const notFound = await fetch(`${proxy.baseUrl}/v1/unknown`);
    assert.equal(notFound.status, 404);

    const wrongMethod = await fetch(`${proxy.baseUrl}/v1/chat/completions`, { method: 'GET' });
    assert.equal(wrongMethod.status, 405);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy returns 413 when request body exceeds maxBodyBytes', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url, configOverrides: { maxBodyBytes: 10 } });

  try {
    const res = await chatRequest(proxy.baseUrl);
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error.code, 'body_too_large');
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('aborting a streaming client cancels upstream and releases the key', async () => {
  let upstreamClosed = false;
  let upstreamAbortedResolve;
  const upstreamAborted = new Promise((resolve) => {
    upstreamAbortedResolve = resolve;
  });

  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
    res.on('close', () => {
      upstreamClosed = true;
      upstreamAbortedResolve();
    });
    // Keep the upstream response open until the client aborts.
  });

  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const ctrl = new AbortController();
    const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test/model', stream: true, messages: [] }),
      signal: ctrl.signal,
    });
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /first/);
    ctrl.abort();

    await Promise.race([
      upstreamAborted,
      new Promise((_, reject) => setTimeout(() => reject(new Error('upstream was not cancelled')), 2000)),
    ]);
    assert.equal(upstreamClosed, true);

    // Wait briefly for cleanup to finish in the proxy.
    for (let i = 0; i < 20; i++) {
      const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
      if (stats.keyPool.totalInFlight === 0 && stats.active === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.keyPool.totalInFlight, 0);
    assert.equal(stats.active, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});
