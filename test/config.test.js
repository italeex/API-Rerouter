import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  applyConfigReload,
  loadConfigFile,
  publicConfigSnapshot,
  validateConfig,
} from '../src/config.js';
import { watchConfigFile } from '../src/config-watcher.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(25);
  }
  return false;
}

test('config defaults, validation and env overrides', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rerouter-config-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const defaults = await loadConfigFile({ cwd: tmp, env: {} });
  assert.equal(defaults.port, DEFAULT_CONFIG.port);
  assert.equal(defaults.hedgeDelayMs, 8000);
  assert.equal(defaults.sseKeepaliveMs, 15000);
  assert.equal(defaults.maxConcurrentHedges, 2);
  assert.equal(defaults.maxHedgesPerMinute, 30);
  assert.equal(defaults.historyEnabled, true);
  assert.equal(defaults.historyRetentionDays, 30);
  assert.equal(defaults.historyDbPath, path.join(tmp, 'data', 'history.sqlite'));
  assert.equal(defaults.keysPath, path.join(tmp, 'keys.json'));

  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    port: 9999,
    hedgeDelayMs: 1200,
    sseKeepaliveMs: 0,
    maxConcurrentHedges: 1,
    historyRetentionDays: 7,
  }));
  const loaded = await loadConfigFile({ cwd: tmp, env: { PORT: '8123', HISTORY_DB_FILE: 'custom.sqlite' } });
  assert.equal(loaded.port, 8123);
  assert.equal(loaded.hedgeDelayMs, 1200);
  assert.equal(loaded.sseKeepaliveMs, 0);
  assert.equal(loaded.maxConcurrentHedges, 1);
  assert.equal(loaded.historyRetentionDays, 7);
  assert.equal(loaded.historyDbPath, path.join(tmp, 'custom.sqlite'));

  assert.throws(
    () => validateConfig({ ...DEFAULT_CONFIG, hedgeDelayMs: -1 }),
    /hedgeDelayMs must be an integer >= 0/,
  );
  assert.throws(
    () => validateConfig({ ...DEFAULT_CONFIG, maxConcurrentHedges: 1.5 }),
    /maxConcurrentHedges must be an integer/,
  );
  assert.throws(
    () => validateConfig({ ...DEFAULT_CONFIG, historyEnabled: 'yes' }),
    /historyEnabled must be a boolean/,
  );
  assert.throws(
    () => validateConfig({ ...DEFAULT_CONFIG, upstreamBaseUrl: 'ftp://example.com' }),
    /upstreamBaseUrl must be an http/,
  );

  const snapshot = publicConfigSnapshot(loaded);
  assert.equal(snapshot.port, 8123);
  assert.equal('keys' in snapshot, false);
  assert.equal('apiKey' in snapshot, false);
});

test('applyConfigReload updates mutable fields and reports restart-only fields', () => {
  const target = {
    ...DEFAULT_CONFIG,
    port: 8787,
    host: '127.0.0.1',
    upstreamBaseUrl: 'https://api.tokenrouter.com/v1',
    hedgeDelayMs: 8000,
    historyDbPath: path.resolve('data/history.sqlite'),
    keysPath: path.resolve('keys.json'),
    configPath: path.resolve('config.json'),
  };
  const next = {
    ...target,
    port: 9999,
    hedgeDelayMs: 2500,
    maxHedgesPerMinute: 12,
    sseKeepaliveMs: 0,
    historyDbPath: path.resolve('other.sqlite'),
  };
  const result = applyConfigReload(target, next);
  assert.deepEqual(result.changed.sort(), ['hedgeDelayMs', 'maxHedgesPerMinute', 'sseKeepaliveMs']);
  assert.ok(result.ignored.includes('port'));
  assert.ok(result.ignored.includes('historyDbPath'));
  assert.equal(target.hedgeDelayMs, 2500);
  assert.equal(target.maxHedgesPerMinute, 12);
  assert.equal(target.sseKeepaliveMs, 0);
  assert.equal(target.port, 8787);
});

test('config watcher hot-reloads mutable fields and keeps the old config on invalid JSON', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rerouter-config-watch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    hedgeDelayMs: 5000,
    sseKeepaliveMs: 1000,
    port: 8787,
  }));

  const config = await loadConfigFile({ cwd: tmp, env: {}, configPath });
  const logs = [];
  const warnings = [];
  const errors = [];
  const reloads = [];
  const watcher = watchConfigFile({
    configPath,
    config,
    cwd: tmp,
    env: {},
    intervalMs: 40,
    logger: {
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
    },
    onReload: (summary) => reloads.push(summary),
    onError: (err) => errors.push(err),
  });
  t.after(() => watcher.close());

  fs.writeFileSync(configPath, JSON.stringify({
    hedgeDelayMs: 300,
    sseKeepaliveMs: 2000,
    port: 9999,
    historyRetentionDays: 5,
  }));
  assert.ok(await waitFor(() => config.hedgeDelayMs === 300), 'mutable config should hot-reload');
  assert.equal(config.sseKeepaliveMs, 2000);
  assert.equal(config.port, 8787);
  assert.equal(config.historyRetentionDays, 30);
  assert.ok(logs.some((line) => /Config hot-reloaded/.test(line) && line.includes('hedgeDelayMs')));
  assert.ok(warnings.some((line) => /ignored restart-only fields/.test(line) && line.includes('port')));
  assert.equal(config.lastReload.changed.includes('hedgeDelayMs'), true);
  assert.ok(reloads.length > 0);

  // Invalid/partially written JSON must not break the server or change config.
  const warningsBefore = warnings.length;
  fs.writeFileSync(configPath, '{"hedgeDelayMs":');
  assert.ok(await waitFor(() => warnings.length > warningsBefore && errors.length > 0), 'invalid config should be reported');
  assert.match(warnings[warnings.length - 1], /Config hot-reload failed, keeping current config/);
  assert.equal(config.hedgeDelayMs, 300);
  assert.ok(!warnings.join('\n').includes('sk-'));

  // Manual reload also applies valid changes.
  fs.writeFileSync(configPath, JSON.stringify({
    hedgeDelayMs: 450,
    sseKeepaliveMs: 2000,
    port: 8787,
    historyRetentionDays: 30,
  }));
  const summary = await watcher.reloadNow();
  assert.equal(summary.changed.includes('hedgeDelayMs'), true);
  assert.equal(config.hedgeDelayMs, 450);
});
