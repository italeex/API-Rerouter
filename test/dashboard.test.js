import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { KeyPool } from '../src/key-pool.js';
import { Telemetry } from '../src/telemetry.js';
import { createDashboard } from '../src/dashboard.js';
import { createProxyServer, createProxyStats } from '../src/proxy-server.js';

const CONFIG = {
  host: '127.0.0.1',
  port: 8787,
  upstreamBaseUrl: 'http://127.0.0.1:1/v1',
  maxAttempts: 4,
  maxQueueWaitMs: 1000,
  headersTimeoutMs: 3000,
  defaultRateLimitCooldownMs: 200,
  maxCooldownMs: 2000,
  serverErrorCooldownMs: 50,
  quarantineMs: 5000,
  maxBodyBytes: 1024 * 1024,
};

function listen(server, port = 0) {
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

function createOpenCodeDb(file, now) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, agent TEXT, model TEXT,
      time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER,
      time_archived INTEGER, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
      tokens_cache_read INTEGER, tokens_cache_write INTEGER, cost REAL
    );
  `);
  const insert = db.prepare(`
    INSERT INTO session_v2 (
      id, parent_id, title, directory, agent, model, time_created, time_updated,
      time_busy, time_idle, time_archived, tokens_input, tokens_output, tokens_reasoning,
      tokens_cache_read, tokens_cache_write, cost
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    'ses_pool_main',
    null,
    'Сессия через Rerouter',
    'Z:/projects/demo',
    'build',
    JSON.stringify({ id: 'deepseek/deepseek-v4.1-flash-1214-free', providerID: 'tokenrouter-pool', variant: 'high' }),
    now - 60_000,
    now - 1000,
    now - 1500,
    now - 5000,
    null,
    1200,
    340,
    120,
    400,
    80,
    0,
  );
  insert.run(
    'ses_pool_sub',
    'ses_pool_main',
    'Субагент пула',
    'Z:/projects/demo',
    'build',
    JSON.stringify({ id: 'deepseek/deepseek-v4.1-flash-1214-free', providerID: 'tokenrouter-pool' }),
    now - 5000,
    now - 2000,
    null,
    null,
    null,
    300,
    50,
    10,
    0,
    0,
    0,
  );
  insert.run(
    'ses_builtin',
    null,
    'Встроенная сессия',
    'Z:/projects/other',
    'build',
    JSON.stringify({ id: 'deepseek-v4.1-flash-free', providerID: 'opencode' }),
    now - 10_000,
    now - 8000,
    null,
    null,
    null,
    50,
    10,
    0,
    0,
    0,
    0,
  );
  db.close();
}

test('dashboard discovers providers and sessions, serves assets, and omits secrets', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rerouter-dashboard-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const now = Date.now();
  const dbPath = path.join(tmp, 'opencode.db');
  createOpenCodeDb(dbPath, now);

  const configPath = path.join(tmp, 'opencode.json');
  const configDoc = {
    model: 'tokenrouter/deepseek/deepseek-v4.1-flash-1214-free',
    providers: {
      tokenrouter: {
        name: 'TokenRouter',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'https://api.tokenrouter.com/v1', apiKey: 'sk-secret-provider-key' },
        models: { 'deepseek/deepseek-v4.1-flash-1214-free': {} },
      },
      'tokenrouter-pool': {
        name: 'Rerouter',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:8787/v1', apiKey: 'sk-secret-local-key' },
        models: { 'deepseek/deepseek-v4.1-flash-1214-free': {} },
      },
    },
  };
  fs.writeFileSync(configPath, `// opencode config\n${JSON.stringify(configDoc, null, 2)}\n`, 'utf8');

  const pool = new KeyPool([{ id: 'account-2', apiKey: 'sk-pool-secret-key' }]);
  const stats = createProxyStats();
  const telemetry = new Telemetry();
  const dashboard = createDashboard({
    config: CONFIG,
    pool,
    telemetry,
    stats,
    opencodeConfigPath: configPath,
    opencodeDbPath: dbPath,
  });
  const { server } = createProxyServer({ config: CONFIG, pool, stats, telemetry, dashboard });
  const port = await listen(server);
  t.after(() => close(server));
  const base = `http://127.0.0.1:${port}`;

  const htmlRes = await fetch(`${base}/dashboard`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type'), /text\/html/);
  assert.match(await htmlRes.text(), /\/dashboard\/app\.js/);

  const appRes = await fetch(`${base}/dashboard/app.js`);
  assert.equal(appRes.status, 200);
  assert.match(appRes.headers.get('content-type'), /text\/javascript/);
  assert.match(await appRes.text(), /POLL_MS/);

  const stateRes = await fetch(`${base}/dashboard/api/state`);
  assert.equal(stateRes.status, 200);
  assert.match(stateRes.headers.get('cache-control'), /no-store/);
  const stateText = await stateRes.text();
  assert.ok(!stateText.includes('sk-'));
  assert.ok(!stateText.includes('apiKey'));
  const state = JSON.parse(stateText);

  assert.equal(state.ok, true);
  assert.equal(state.rerouterProviderId, 'tokenrouter-pool');
  assert.equal(state.defaultProviderId, 'tokenrouter');
  const providerIds = state.providers.map((provider) => provider.id);
  assert.ok(providerIds.includes('tokenrouter'));
  assert.ok(providerIds.includes('tokenrouter-pool'));
  assert.ok(providerIds.includes('opencode'));
  const rerouter = state.providers.find((provider) => provider.id === 'tokenrouter-pool');
  assert.equal(rerouter.type, 'rerouter');
  assert.equal(rerouter.sessionCount, 2);
  assert.equal(rerouter.busySessions, 1);
  const builtin = state.providers.find((provider) => provider.id === 'opencode');
  assert.equal(builtin.type, 'builtin');

  const main = state.sessions.find((session) => session.id === 'ses_pool_main');
  assert.equal(main.title, 'Сессия через Rerouter');
  assert.equal(main.busy, true);
  assert.equal(main.live, true);
  assert.equal(main.tokens.total, 1540);
  const sub = state.sessions.find((session) => session.id === 'ses_pool_sub');
  assert.equal(sub.isSubagent, true);
  assert.equal(sub.parentId, 'ses_pool_main');
  assert.equal(sub.live, false);
  const builtinSession = state.sessions.find((session) => session.id === 'ses_builtin');
  assert.equal(builtinSession.live, false);
  // Only providers with live sessions/active requests are marked live.
  assert.equal(rerouter.live, true);
  assert.equal(rerouter.liveSessionCount, 1);
  const tokenrouter = state.providers.find((provider) => provider.id === 'tokenrouter');
  assert.equal(tokenrouter.live, false);
  assert.equal(builtin.live, false);
  assert.equal(state.totals.liveSessions, 1);
  assert.equal(state.totals.liveProviders, 1);
  assert.ok(state.tps);
  assert.equal(state.tps.avg, null);

  const missing = await fetch(`${base}/dashboard/missing`);
  assert.equal(missing.status, 404);
  const wrongMethod = await fetch(`${base}/dashboard`, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
});

test('telemetry captures active and completed requests with session details only', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rerouter-telemetry-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const now = Date.now();
  const dbPath = path.join(tmp, 'opencode.db');
  createOpenCodeDb(dbPath, now);
  const configPath = path.join(tmp, 'opencode.json');
  fs.writeFileSync(configPath, JSON.stringify({
    providers: {
      'tokenrouter-pool': {
        name: 'Rerouter',
        settings: { baseURL: 'http://127.0.0.1:8787/v1', apiKey: 'sk-secret-local-key' },
        models: { 'deepseek/deepseek-v4.1-flash-1214-free': {} },
      },
    },
  }));

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'ok',
          choices: [],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 20,
            total_tokens: 32,
            completion_tokens_details: { reasoning_tokens: 5 },
          },
        }));
      }, 180);
    });
  });
  const upstreamPort = await listen(upstream);
  t.after(() => close(upstream));

  const config = { ...CONFIG, upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1` };
  const pool = new KeyPool([{ id: 'account-2', apiKey: 'sk-pool-secret-key' }]);
  const stats = createProxyStats();
  const telemetry = new Telemetry();
  const dashboard = createDashboard({
    config,
    pool,
    telemetry,
    stats,
    opencodeConfigPath: configPath,
    opencodeDbPath: dbPath,
    refreshMs: 0,
  });
  const { server } = createProxyServer({ config, pool, stats, telemetry, dashboard });
  const port = await listen(server);
  t.after(() => close(server));
  const base = `http://127.0.0.1:${port}`;

  const chatPromise = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-opencode-session': 'ses_pool_main',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1214-free',
      messages: [{ role: 'user', content: 'secret prompt should not appear' }],
      max_tokens: 16,
    }),
  });

  let activeState;
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 15));
    activeState = await (await fetch(`${base}/dashboard/api/state`)).json();
    if (activeState.requests.active.length > 0) break;
  }
  assert.equal(activeState.requests.active.length, 1);
  const active = activeState.requests.active[0];
  assert.equal(active.sessionId, 'ses_pool_main');
  assert.equal(active.sessionTitle, 'Сессия через Rerouter');
  assert.equal(active.providerId, 'tokenrouter-pool');
  assert.equal(active.keyId, 'account-2');
  assert.equal(active.model, 'deepseek/deepseek-v4.1-flash-1214-free');
  assert.ok(!JSON.stringify(activeState).includes('secret prompt'));
  assert.ok(!JSON.stringify(activeState).includes('sk-'));

  const chatRes = await chatPromise;
  assert.equal(chatRes.status, 200);
  await chatRes.text();

  const afterState = await (await fetch(`${base}/dashboard/api/state`)).json();
  assert.equal(afterState.requests.active.length, 0);
  assert.equal(afterState.requests.recent.length, 1);
  const finished = afterState.requests.recent[0];
  assert.equal(finished.outcome, 'completed');
  assert.equal(finished.status, 200);
  assert.ok(finished.durationMs >= 150);
  assert.equal(finished.endedAt - finished.startedAt, finished.durationMs);
  assert.equal(finished.keyId, 'account-2');
  assert.equal(finished.attempts, 1);
  assert.deepEqual(finished.usage, {
    promptTokens: 12,
    completionTokens: 20,
    totalTokens: 32,
    reasoningTokens: 5,
    cachedTokens: 0,
  });
  assert.ok(finished.tps > 0);
  assert.ok(finished.ttftMs != null);
  assert.ok(finished.generationMs >= 150);
  assert.equal(afterState.tps.last, finished.tps);
  assert.equal(afterState.tps.sampleCount, 1);
  assert.ok(afterState.tps.avg > 0);
  assert.equal(afterState.proxy.stats.tokens.prompt, 12);
  assert.equal(afterState.proxy.stats.tokens.completion, 20);
  assert.equal(afterState.proxy.stats.tokens.reasoning, 5);
  assert.equal(afterState.proxy.stats.tokens.total, 32);

  const statsRes = await (await fetch(`${base}/stats`)).json();
  assert.equal(statsRes.tokens.completion, 20);
  assert.equal(statsRes.tps.last, finished.tps);
  assert.ok(!JSON.stringify(statsRes).includes('sk-'));
});

test('proxy attributes subagent requests to real session id and parent session', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rerouter-subagent-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const now = Date.now();
  const dbPath = path.join(tmp, 'opencode.db');
  createOpenCodeDb(dbPath, now);
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE session_v2 SET time_busy = ?, time_idle = NULL, time_updated = ? WHERE id = ?')
    .run(now - 1000, now - 500, 'ses_pool_sub');
  db.close();

  const configPath = path.join(tmp, 'opencode.json');
  fs.writeFileSync(configPath, JSON.stringify({
    providers: {
      'tokenrouter-pool': {
        name: 'Rerouter',
        settings: { baseURL: 'http://127.0.0.1:8787/v1' },
        models: { 'deepseek/deepseek-v4.1-flash-1214-free': {} },
      },
    },
  }));

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'ok',
          choices: [],
          usage: { prompt_tokens: 8, completion_tokens: 14, total_tokens: 22 },
        }));
      }, 150);
    });
  });
  const upstreamPort = await listen(upstream);
  t.after(() => close(upstream));

  const config = { ...CONFIG, upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1` };
  const pool = new KeyPool([{ id: 'account-2', apiKey: 'sk-pool-secret-key' }]);
  const stats = createProxyStats();
  const telemetry = new Telemetry();
  const dashboard = createDashboard({
    config,
    pool,
    telemetry,
    stats,
    opencodeConfigPath: configPath,
    opencodeDbPath: dbPath,
    refreshMs: 0,
  });
  const { server } = createProxyServer({ config, pool, stats, telemetry, dashboard });
  const port = await listen(server);
  t.after(() => close(server));
  const base = `http://127.0.0.1:${port}`;

  const chatPromise = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // Real OpenCode sends the true session id separately from the affinity header.
      'x-opencode-session': 'ses_pool_main',
      'x-session-id': 'ses_affinity_hash',
      'x-opencode-session-id': 'ses_pool_sub',
      'x-opencode-parent-session-id': 'ses_pool_main',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1214-free',
      stream: false,
      messages: [{ role: 'user', content: 'subagent secret prompt' }],
    }),
  });

  let activeState = null;
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const snapshot = await (await fetch(`${base}/dashboard/api/state`)).json();
    if (snapshot.requests.active.length === 1) {
      activeState = snapshot;
      break;
    }
  }
  assert.ok(activeState, 'request should be visible as active');
  const activeRequest = activeState.requests.active[0];
  assert.equal(activeRequest.sessionId, 'ses_pool_sub');
  assert.equal(activeRequest.parentSessionId, 'ses_pool_main');
  assert.equal(activeRequest.sessionTitle, 'Субагент пула');
  assert.equal(activeRequest.sessionIsSubagent, true);
  const activeSub = activeState.sessions.find((session) => session.id === 'ses_pool_sub');
  const activeMain = activeState.sessions.find((session) => session.id === 'ses_pool_main');
  assert.equal(activeSub.live, true);
  assert.equal(activeSub.activeRequestCount, 1);
  assert.equal(activeMain.activeRequestCount, 0);
  assert.equal(activeState.providers.find((p) => p.id === 'tokenrouter-pool').liveSessionCount, 2);

  const res = await chatPromise;
  assert.equal(res.status, 200);
  await res.text();

  const finalState = await (await fetch(`${base}/dashboard/api/state`)).json();
  assert.equal(finalState.requests.active.length, 0);
  assert.equal(finalState.requests.recent.length, 1);
  const finished = finalState.requests.recent[0];
  assert.equal(finished.sessionId, 'ses_pool_sub');
  assert.equal(finished.parentSessionId, 'ses_pool_main');
  assert.equal(finished.sessionTitle, 'Субагент пула');
  assert.equal(finished.sessionIsSubagent, true);
  assert.equal(finished.usage.completionTokens, 14);
  assert.ok(finished.tps > 0);

  // Legacy clients that only send x-opencode-session still fall back to it.
  const legacyRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-opencode-session': 'ses_pool_main',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1214-free',
      stream: false,
      messages: [{ role: 'user', content: 'legacy' }],
    }),
  });
  assert.equal(legacyRes.status, 200);
  await legacyRes.text();
  const legacyState = await (await fetch(`${base}/dashboard/api/state`)).json();
  const legacyRequest = legacyState.requests.recent[0];
  assert.equal(legacyRequest.sessionId, 'ses_pool_main');
  assert.equal(legacyRequest.parentSessionId, null);
  assert.equal(legacyRequest.sessionIsSubagent, false);
  assert.ok(!JSON.stringify(legacyState).includes('subagent secret prompt'));
});

test('streaming responses buffer preamble until usable content, then tap SSE usage and report TPS', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rerouter-sse-usage-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const now = Date.now();
  const dbPath = path.join(tmp, 'opencode.db');
  createOpenCodeDb(dbPath, now);
  const configPath = path.join(tmp, 'opencode.json');
  fs.writeFileSync(configPath, JSON.stringify({
    providers: {
      'tokenrouter-pool': {
        name: 'Rerouter',
        settings: { baseURL: 'http://127.0.0.1:8787/v1' },
        models: { 'deepseek/deepseek-v4.1-flash-1214-free': {} },
      },
    },
  }));

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
        setTimeout(() => {
          res.write('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":25,"total_tokens":35,"completion_tokens_details":{"reasoning_tokens":7},"prompt_cache_hit_tokens":4}}\n\n');
          res.end('data: [DONE]\n\n');
        }, 220);
      }, 50);
    });
  });
  const upstreamPort = await listen(upstream);
  t.after(() => close(upstream));

  const config = { ...CONFIG, upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1` };
  const pool = new KeyPool([{ id: 'account-2', apiKey: 'sk-pool-secret-key' }]);
  const stats = createProxyStats();
  const telemetry = new Telemetry();
  const dashboard = createDashboard({
    config,
    pool,
    telemetry,
    stats,
    opencodeConfigPath: configPath,
    opencodeDbPath: dbPath,
    refreshMs: 0,
  });
  const { server } = createProxyServer({ config, pool, stats, telemetry, dashboard });
  const port = await listen(server);
  t.after(() => close(server));
  const base = `http://127.0.0.1:${port}`;

  const started = Date.now();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-opencode-session': 'ses_pool_main' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1214-free',
      stream: true,
      messages: [{ role: 'user', content: 'stream test prompt' }],
    }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  const firstText = decoder.decode(first.value, { stream: true });
  // Role/reasoning preamble is buffered until usable content (50 ms), then
  // streamed through without waiting for the delayed usage tail (220 ms more).
  assert.ok(Date.now() - started < 200);
  assert.match(firstText, /role/);
  let rest = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += decoder.decode(value, { stream: true });
  }
  assert.match(rest, /\[DONE\]/);
  assert.match(firstText + rest, /hello/);

  const afterState = await (await fetch(`${base}/dashboard/api/state`)).json();
  assert.equal(afterState.requests.recent.length, 1);
  const finished = afterState.requests.recent[0];
  assert.equal(finished.stream, true);
  assert.equal(finished.outcome, 'completed');
  assert.deepEqual(finished.usage, {
    promptTokens: 10,
    completionTokens: 25,
    totalTokens: 35,
    reasoningTokens: 7,
    cachedTokens: 4,
  });
  assert.ok(finished.generationMs >= 200);
  assert.ok(finished.tps > 0);
  assert.equal(afterState.tps.last, finished.tps);
  assert.ok(!JSON.stringify(afterState).includes('stream test prompt'));
});
