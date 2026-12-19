import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { KeyPool } from '../src/key-pool.js';
import { createProxyServer, parseRetryAfterMs } from '../src/proxy-server.js';
import { HistoryStore } from '../src/history.js';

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
], configOverrides = {}, history = null }) {
  const config = { ...BASE_CONFIG, upstreamBaseUrl: upstreamUrl, ...configOverrides };
  const pool = new KeyPool(keys);
  const proxy = createProxyServer({ config, pool, history });
  const port = await listen(proxy.server);
  return { ...proxy, port, baseUrl: `http://127.0.0.1:${port}` };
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
    assert.equal(health.service, 'Rerouter');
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

test('proxy retries another key when upstream returns a 200 SSE stream without generation data', async () => {
  const attempts = [];
  const emptyStream = [
    'data: {"id":"empty","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":0,"total_tokens":12}}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');

  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer sk-test-a') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'empty-1' });
      res.end(emptyStream);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'good-2' });
    res.write('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"po"}}]}\n\n');
    res.end([
      'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ng"},"finish_reason":"stop"}]}',
      '',
      'data: {"id":"ok","choices":[],"usage":{"prompt_tokens":20,"completion_tokens":2,"total_tokens":22}}',
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n'));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-request-id'), 'good-2');
    const text = await res.text();
    assert.match(text, /po/);
    assert.match(text, /ng/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.equal(text.includes('"id":"empty"'), false);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.requests, 1);
    assert.equal(stats.completed, 1);
    assert.equal(stats.failed, 0);
    assert.equal(stats.retries, 1);
    assert.equal(stats.upstreamErrors, 1);
    assert.equal(stats.keyPool.keys[0].serverErrors, 1);
    assert.equal(stats.keyPool.keys[1].successes, 1);
    assert.equal(stats.keyPool.totalInFlight, 0);
    assert.equal(stats.tokens.prompt, 20);
    assert.equal(stats.tokens.completion, 2);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy retries when SSE choices carry no role, content or finish_reason', async () => {
  const attempts = [];
  const emptyChoicesStream = [
    'data: {"id":"empty-choice","choices":[{"index":0,"delta":{}}]}',
    '',
    'data: {"id":"empty-choice","choices":[{"index":0,"delta":{"content":""}}]}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');

  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer sk-test-a') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(emptyChoicesStream);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /pong/);
    assert.equal(text.includes('empty-choice'), false);
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.retries, 1);
    assert.equal(stats.upstreamErrors, 1);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy returns 502 when all upstream SSE streams are empty', async () => {
  let calls = 0;
  const emptyStream = [
    'data: {"id":"empty","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":0,"total_tokens":5}}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');
  const upstream = await startUpstream((req, res) => {
    calls++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(emptyStream);
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url, configOverrides: { maxAttempts: 2 } });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.type, 'upstream_error');
    assert.equal(body.error.code, 'empty_stream');
    assert.equal(calls, 2);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 0);
    assert.equal(stats.failed, 1);
    assert.equal(stats.retries, 1);
    assert.equal(stats.upstreamErrors, 2);
    assert.equal(stats.keyPool.totalInFlight, 0);
    assert.equal(stats.keyPool.keys[0].serverErrors, 1);
    assert.equal(stats.keyPool.keys[1].serverErrors, 1);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('aborting a client during empty SSE preamble cancels upstream and releases the key', async () => {
  let upstreamClosed = false;
  let upstreamStartedResolve;
  let upstreamClosedResolve;
  const upstreamStarted = new Promise((resolve) => {
    upstreamStartedResolve = resolve;
  });
  const upstreamClosedPromise = new Promise((resolve, reject) => {
    upstreamClosedResolve = resolve;
    setTimeout(() => reject(new Error('upstream was not cancelled')), 2000);
  });

  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":0,"total_tokens":8}}\n\n');
    res.on('close', () => {
      upstreamClosed = true;
      upstreamClosedResolve();
    });
    upstreamStartedResolve();
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const ctrl = new AbortController();
    const pending = fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test/model', stream: true, messages: [] }),
      signal: ctrl.signal,
    }).then(async (res) => {
      await res.text();
      return res;
    }).catch((err) => err);

    await upstreamStarted;
    await new Promise((resolve) => setTimeout(resolve, 100));
    ctrl.abort();
    await pending;
    await upstreamClosedPromise;
    assert.equal(upstreamClosed, true);

    for (let i = 0; i < 20; i++) {
      const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
      if (stats.keyPool.totalInFlight === 0 && stats.active === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.keyPool.totalInFlight, 0);
    assert.equal(stats.active, 0);
    assert.equal(stats.completed, 0);
    assert.equal(stats.aborted, 1);
    assert.equal(stats.retries, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy retries another key when a role-only SSE stream ends without usable content', async () => {
  const attempts = [];
  const roleOnlyStream = [
    'data: {"id":"role-only","model":"test/model","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
    '',
    'data: {"id":"role-only","model":"test/model","choices":[],"usage":{"prompt_tokens":9,"completion_tokens":0,"total_tokens":9}}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');

  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'role-1' });
    if (req.headers.authorization === 'Bearer sk-test-a') {
      res.end(roleOnlyStream);
      return;
    }
    res.end('data: {"id":"good","choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /pong/);
    assert.equal(text.includes('role-only'), false);
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.retries, 1);
    assert.equal(stats.upstreamErrors, 1);
    assert.equal(stats.repairedStreams, 0);
    assert.equal(stats.keyPool.keys[0].serverErrors, 1);
    assert.equal(stats.keyPool.keys[1].successes, 1);
    assert.equal(stats.keyPool.totalInFlight, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy retries another key after a reasoning-only SSE stream dies before answer', async () => {
  const attempts = [];
  const reasoningOnlyStream = [
    'data: {"id":"reasoning-only","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
    '',
    'data: {"id":"reasoning-only","choices":[{"index":0,"delta":{"reasoning_content":"thinking..."}}]}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');

  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (req.headers.authorization === 'Bearer sk-test-a') {
      res.end(reasoningOnlyStream);
      return;
    }
    res.end('data: {"id":"good","choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /answer/);
    assert.equal(text.includes('reasoning-only'), false);
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.retries, 1);
    assert.equal(stats.upstreamErrors, 1);
    assert.equal(stats.repairedStreams, 0);
    assert.equal(stats.keyPool.totalInFlight, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy injects finish_reason and [DONE] when upstream SSE ends without them', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"id":"partial","model":"test/model","created":123,"choices":[{"index":0,"delta":{"content":"hel"}}]}\n\n');
    res.end('data: {"id":"partial","model":"test/model","created":123,"choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n');
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /hel/);
    assert.match(text, /lo/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /\ndata: \[DONE\]/);
    assert.ok(text.indexOf('"finish_reason":"stop"') < text.indexOf('data: [DONE]'));
    assert.match(text, /"model":"test\/model"/);
    assert.match(text, /"id":"partial"/);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.repairedStreams, 1);
    assert.equal(stats.keyPool.totalInFlight, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy inserts finish_reason before an upstream [DONE] that lacks it', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"id":"nodone","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
    res.end('data: [DONE]\n\n');
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"content":"hi"/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /data: \[DONE\]/);
    assert.equal(text.match(/"finish_reason"/g)?.length, 1);
    assert.equal(text.match(/data: \[DONE\]/g)?.length, 1);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.repairedStreams, 1);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy leaves a complete SSE stream with finish_reason unchanged and does not count a repair', async () => {
  const complete = [
    'data: {"id":"full","choices":[{"index":0,"delta":{"content":"ok"}}]}',
    '',
    'data: {"id":"full","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(complete);
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text, complete);
    assert.equal(text.match(/"finish_reason"/g)?.length, 1);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.repairedStreams, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy hedges a silent upstream attempt onto an idle key and cancels the loser', async () => {
  const attempts = [];
  let loserClosed = false;
  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer sk-test-a') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'slow-1' });
      res.on('close', () => { loserClosed = true; });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'hedge-win' });
    res.end('data: {"choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const proxy = await startProxy({
    upstreamUrl: upstream.url,
    configOverrides: { hedgeDelayMs: 80, maxConcurrentAttempts: 2, headersTimeoutMs: 2000 },
  });

  try {
    const started = Date.now();
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-request-id'), 'hedge-win');
    const text = await res.text();
    assert.match(text, /pong/);
    assert.ok(Date.now() - started < 1500);
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b']);

    for (let i = 0; i < 20 && !loserClosed; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(loserClosed, true);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.failed, 0);
    assert.equal(stats.aborted, 0);
    assert.equal(stats.retries, 1);
    assert.equal(stats.hedgedAttempts, 1);
    assert.equal(stats.upstreamErrors, 0);
    assert.equal(stats.keyPool.keys[0].successes, 0);
    assert.equal(stats.keyPool.keys[0].serverErrors, 0);
    assert.equal(stats.keyPool.keys[0].networkErrors, 0);
    assert.equal(stats.keyPool.keys[1].successes, 1);
    assert.equal(stats.keyPool.totalInFlight, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy does not hedge while upstream is actively streaming reasoning', async () => {
  const attempts = [];
  let timer = null;
  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n');
    let count = 0;
    timer = setInterval(() => {
      count++;
      res.write(`data: {"choices":[{"index":0,"delta":{"reasoning_content":"step ${count} "}}]}\n\n`);
      if (count >= 6) {
        clearInterval(timer);
        timer = null;
        res.write('data: {"choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\n');
        res.end('data: [DONE]\n\n');
      }
    }, 30);
  });
  const proxy = await startProxy({
    upstreamUrl: upstream.url,
    configOverrides: { hedgeDelayMs: 120, maxConcurrentAttempts: 2, headersTimeoutMs: 2000 },
  });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /step 6/);
    assert.match(text, /pong/);
    assert.deepEqual(attempts, ['Bearer sk-test-a']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.hedgedAttempts, 0);
    assert.equal(stats.keyPool.keys[1].attempts, 0);
    assert.equal(stats.keyPool.totalInFlight, 0);
  } finally {
    if (timer) clearInterval(timer);
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy keeps the primary attempt when it answers before its hedge', async () => {
  const attempts = [];
  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (req.headers.authorization === 'Bearer sk-test-a') {
      setTimeout(() => {
        res.write('data: {"choices":[{"index":0,"delta":{"content":"primary"},"finish_reason":"stop"}]}\n\n');
        res.end('data: [DONE]\n\n');
      }, 140);
    }
  });
  const proxy = await startProxy({
    upstreamUrl: upstream.url,
    configOverrides: { hedgeDelayMs: 50, maxConcurrentAttempts: 2, headersTimeoutMs: 2000 },
  });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /primary/);
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-b']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.completed, 1);
    assert.equal(stats.hedgedAttempts, 1);
    assert.equal(stats.keyPool.keys[0].successes, 1);
    assert.equal(stats.keyPool.keys[1].successes, 0);
    assert.equal(stats.keyPool.totalInFlight, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy does not hedge when no idle key is available', async () => {
  const attempts = [];
  let responder = null;
  const upstream = await startUpstream((req, res) => {
    attempts.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    responder = () => {
      res.write('data: {"choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\n');
      res.end('data: [DONE]\n\n');
    };
  });
  const proxy = await startProxy({
    upstreamUrl: upstream.url,
    configOverrides: { hedgeDelayMs: 40, maxConcurrentAttempts: 2, headersTimeoutMs: 2000 },
  });

  try {
    proxy.pool.acquire(proxy.pool.keys[1]);
    const pending = chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.deepEqual(attempts, ['Bearer sk-test-a']);
    responder();
    const res = await pending;
    assert.equal(res.status, 200);
    assert.match(await res.text(), /pong/);
    assert.deepEqual(attempts, ['Bearer sk-test-a']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.hedgedAttempts, 0);
    assert.equal(stats.keyPool.keys[1].successes, 0);
    assert.equal(stats.keyPool.totalInFlight, 1);
  } finally {
    proxy.pool.release(proxy.pool.keys[1]);
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy sends SSE keepalive comments while buffering a silent preamble', async () => {
  let timer = null;
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'keepalive-1' });
    res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
    timer = setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"late"},"finish_reason":"stop"}]}\n\n');
      res.end('data: [DONE]\n\n');
    }, 180);
  });
  const proxy = await startProxy({
    upstreamUrl: upstream.url,
    keys: [{ id: 'a', apiKey: 'sk-test-a' }],
    configOverrides: { sseKeepaliveMs: 40, hedgeDelayMs: 0, headersTimeoutMs: 2000 },
  });

  try {
    const res = await chatRequest(proxy.baseUrl, { model: 'test/model', stream: true, messages: [] });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-request-id'), 'keepalive-1');
    const text = await res.text();
    assert.match(text, /: keepalive\n\n/);
    assert.match(text, /late/);
    assert.match(text, /\[DONE\]/);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.ok(stats.sseKeepalives >= 1);
    assert.equal(stats.completed, 1);
    assert.equal(stats.failed, 0);
  } finally {
    if (timer) clearTimeout(timer);
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('proxy records safe history and serves the history API without secrets', async (t) => {
  const history = new HistoryStore(':memory:');
  t.after(() => history.close());
  const upstream = await startUpstream((req, res, { json }) => {
    if (req.headers.authorization === 'Bearer sk-test-a') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0.2' });
      res.end(JSON.stringify({ error: { type: 'rate_limit_exceeded', message: 'slow down' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'ok',
      model: json?.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
    }));
  });
  const proxy = await startProxy({ upstreamUrl: upstream.url, history });

  try {
    const res = await chatRequest(proxy.baseUrl, {
      model: 'secret/model',
      stream: false,
      messages: [{ role: 'user', content: 'top secret prompt' }],
    }, { headers: { 'x-opencode-session': 'ses_history' } });
    assert.equal(res.status, 200);
    await res.text();

    const list = await (await fetch(`${proxy.baseUrl}/history/requests?sessionId=ses_history`)).json();
    assert.equal(list.total, 1);
    const item = list.requests[0];
    assert.equal(item.outcome, 'completed');
    assert.equal(item.sessionId, 'ses_history');
    assert.equal(item.model, 'secret/model');
    assert.equal(item.attempts, 2);
    assert.equal(item.retries, 1);
    assert.equal(item.keyId, 'b');
    assert.equal(item.usage.completionTokens, 6);

    const detailRes = await fetch(`${proxy.baseUrl}/history/requests/${item.id}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.attempts.length, 2);
    assert.equal(detail.attempts[0].keyId, 'a');
    assert.equal(detail.attempts[0].failureKind, 'rate_limit');
    assert.equal(detail.attempts[0].winner, false);
    assert.equal(detail.attempts[1].keyId, 'b');
    assert.equal(detail.attempts[1].winner, true);
    assert.ok(detail.events.some((event) => event.type === 'retry'));
    assert.ok(detail.events.some((event) => event.type === 'attempt_failure'));

    const summary = await (await fetch(`${proxy.baseUrl}/history/stats?windowMs=3600000`)).json();
    assert.equal(summary.requests.total, 1);
    assert.equal(summary.requests.completed, 1);
    assert.equal(summary.attempts.total, 2);
    assert.equal(summary.retries.total, 1);
    assert.equal(summary.failures.total, 0);
    assert.equal(summary.keys.find((key) => key.id === 'a').failures, 1);
    assert.equal(summary.keys.find((key) => key.id === 'b').wins, 1);

    const serialized = JSON.stringify({ list, detail, summary });
    assert.equal(serialized.includes('top secret prompt'), false);
    assert.equal(serialized.includes('sk-test'), false);

    const missing = await fetch(`${proxy.baseUrl}/history/requests/missing`);
    assert.equal(missing.status, 404);
    const filtered = await (await fetch(`${proxy.baseUrl}/history/requests?outcome=failed`)).json();
    assert.equal(filtered.total, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('global hedge budget suppresses concurrent hedges and records diagnostics', async () => {
  const attempts = [];
  const upstream = await startUpstream((req, res) => {
    const auth = req.headers.authorization;
    attempts.push(auth);
    if (auth === 'Bearer sk-test-c') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'hedge', choices: [{ message: { content: 'from-hedge' } }] }));
      }, 20);
      return;
    }
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: auth, choices: [{ message: { content: 'slow' } }] }));
    }, 350);
  });
  const history = new HistoryStore(':memory:');
  const proxy = await startProxy({
    upstreamUrl: upstream.url,
    keys: [
      { id: 'a', apiKey: 'sk-test-a' },
      { id: 'b', apiKey: 'sk-test-b' },
      { id: 'c', apiKey: 'sk-test-c' },
    ],
    history,
    configOverrides: {
      hedgeDelayMs: 50,
      maxConcurrentAttempts: 2,
      maxConcurrentHedges: 1,
      maxHedgesPerMinute: 10,
      headersTimeoutMs: 2000,
    },
  });

  try {
    const [first, second] = await Promise.all([
      chatRequest(proxy.baseUrl),
      chatRequest(proxy.baseUrl),
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    await Promise.all([first.text(), second.text()]);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.hedgedAttempts, 1);
    assert.equal(stats.hedgeWins, 1);
    assert.ok(stats.hedgeSuppressedConcurrent >= 1);
    assert.equal(stats.hedgeSuppressedRate, 0);
    assert.equal(stats.hedgeBudget.active, 0);
    assert.equal(stats.hedgeBudget.suppressedConcurrent, stats.hedgeSuppressedConcurrent);
    assert.equal(attempts.filter((auth) => auth === 'Bearer sk-test-c').length, 1);
    assert.equal(stats.completed, 2);
    assert.equal(stats.failed, 0);

    const summary = history.summary({ windowMs: 60_000 });
    assert.equal(summary.hedges.launches, 1);
    assert.equal(summary.hedges.wins, 1);
    assert.ok(summary.hedges.suppressedConcurrent >= 1);
  } finally {
    history.close();
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});

test('hedge candidate selection prefers the fastest idle key', async () => {
  const attempts = [];
  const upstream = await startUpstream((req, res) => {
    const auth = req.headers.authorization;
    attempts.push(auth);
    if (auth === 'Bearer sk-test-a') return; // slow primary stays silent
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: auth, choices: [{ message: { content: 'from-c' } }] }));
  });
  const proxy = await startProxy({
    upstreamUrl: upstream.url,
    keys: [
      { id: 'a', apiKey: 'sk-test-a' },
      { id: 'b', apiKey: 'sk-test-b' },
      { id: 'c', apiKey: 'sk-test-c' },
    ],
    configOverrides: { hedgeDelayMs: 60, maxConcurrentAttempts: 2, headersTimeoutMs: 2000 },
  });

  try {
    proxy.pool.observeLatency(proxy.pool.keys[0], 10);
    proxy.pool.observeLatency(proxy.pool.keys[1], 500);
    proxy.pool.observeLatency(proxy.pool.keys[2], 100);
    const res = await chatRequest(proxy.baseUrl);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /from-c/);
    assert.deepEqual(attempts, ['Bearer sk-test-a', 'Bearer sk-test-c']);

    const stats = await (await fetch(`${proxy.baseUrl}/stats`)).json();
    assert.equal(stats.hedgeWins, 1);
    assert.equal(stats.keyPool.keys[1].successes, 0);
    assert.equal(stats.keyPool.keys[2].successes, 1);
    assert.equal(stats.keyPool.totalInFlight, 0);
  } finally {
    await closeServer(proxy.server);
    await closeServer(upstream.server);
  }
});
