import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { KeyPool } from '../src/key-pool.js';
import { createProxyServer } from '../src/proxy-server.js';
import { HistoryStore } from '../src/history.js';
import { gracefulShutdown } from '../src/shutdown.js';

const BASE_CONFIG = {
  host: '127.0.0.1',
  port: 0,
  upstreamBaseUrl: 'http://127.0.0.1:1/v1',
  maxAttempts: 4,
  hedgeDelayMs: 5000,
  maxConcurrentAttempts: 2,
  maxConcurrentHedges: 2,
  maxHedgesPerMinute: 10,
  sseKeepaliveMs: 0,
  maxQueueWaitMs: 1000,
  headersTimeoutMs: 5000,
  defaultRateLimitCooldownMs: 200,
  maxCooldownMs: 5000,
  serverErrorCooldownMs: 50,
  quarantineMs: 5000,
  maxBodyBytes: 1024 * 1024,
};

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

test('graceful shutdown drains in-flight requests, rejects new proxy requests, and closes history', async () => {
  let releaseUpstream;
  const upstreamDone = new Promise((resolve) => { releaseUpstream = resolve; });
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      await upstreamDone;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'ok',
        choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      }));
    });
  });
  const upstreamPort = await listen(upstream);

  const config = { ...BASE_CONFIG, upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1` };
  const pool = new KeyPool([{ id: 'a', apiKey: 'sk-test-a' }]);
  const history = new HistoryStore(':memory:');
  const proxy = createProxyServer({ config, pool, history });
  const port = await listen(proxy.server);
  const baseUrl = `http://127.0.0.1:${port}`;

  const sendChat = () => fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });

  try {
    const inFlight = sendChat();
    // Wait until the proxy has registered the active request.
    const activeDeadline = Date.now() + 2000;
    while (proxy.stats.active < 1 && Date.now() < activeDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(proxy.stats.active, 1);

    let shutdownResolved = false;
    const shutdownPromise = gracefulShutdown({
      server: proxy.server,
      proxy,
      history,
      timeoutMs: 3000,
      logger: { warn() {} },
    }).then((result) => {
      shutdownResolved = true;
      return result;
    });

    // Give the shutdown handler a moment to start draining.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(proxy.isDraining(), true);
    assert.equal(shutdownResolved, false);

    const rejected = await sendChat();
    assert.equal(rejected.status, 503);
    const body = await rejected.json();
    assert.equal(body.error?.code, 'draining');
    assert.equal(rejected.headers.get('retry-after'), '1');

    const health = await (await fetch(`${baseUrl}/health`)).json();
    assert.equal(health.draining, true);
    assert.equal(health.activeRequests, 1);

    releaseUpstream();
    const first = await inFlight;
    assert.equal(first.status, 200);
    const payload = await first.json();
    assert.equal(payload.choices[0].message.content, 'done');

    const result = await shutdownPromise;
    assert.equal(result.idle, true);
    assert.equal(history.closed, true);
    assert.equal(shutdownResolved, true);
  } finally {
    releaseUpstream();
    history.close();
    await closeServer(proxy.server).catch(() => {});
    await closeServer(upstream).catch(() => {});
  }
});

test('graceful shutdown force-closes connections after the drain timeout', async () => {
  let releaseUpstream;
  const upstreamDone = new Promise((resolve) => { releaseUpstream = resolve; });
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      await upstreamDone;
      if (!res.destroyed) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'late', choices: [{ message: { content: 'late' } }] }));
      }
    });
  });
  const upstreamPort = await listen(upstream);
  const config = { ...BASE_CONFIG, upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1` };
  const pool = new KeyPool([{ id: 'a', apiKey: 'sk-test-a' }]);
  const proxy = createProxyServer({ config, pool });
  const port = await listen(proxy.server);
  const baseUrl = `http://127.0.0.1:${port}`;
  const warnings = [];

  try {
    const inFlight = fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [] }),
    }).catch(() => null);
    const deadline = Date.now() + 2000;
    while (proxy.stats.active < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const started = Date.now();
    const result = await gracefulShutdown({
      server: proxy.server,
      proxy,
      timeoutMs: 120,
      logger: { warn: (line) => warnings.push(line) },
    });
    assert.equal(result.idle, false);
    assert.ok(Date.now() - started < 2000, 'shutdown should not hang past its timeout');
    assert.ok(warnings.some((line) => /Shutdown timeout/.test(line)));
    await inFlight;
  } finally {
    releaseUpstream();
    await closeServer(proxy.server).catch(() => {});
    await closeServer(upstream).catch(() => {});
  }
});
