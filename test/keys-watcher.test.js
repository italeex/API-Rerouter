import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KeyPool } from '../src/key-pool.js';
import { watchKeysFile } from '../src/keys-watcher.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(25);
  }
  return false;
}

test('keys watcher hot-reloads added/removed keys and keeps old keys on invalid JSON', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rerouter-keys-watch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const keysPath = path.join(tmp, 'keys.json');
  fs.writeFileSync(keysPath, JSON.stringify({ keys: [{ id: 'k1', apiKey: 'sk-test-1' }] }));

  const pool = new KeyPool([{ id: 'k1', apiKey: 'sk-test-1' }]);
  const logs = [];
  const errors = [];
  const watcher = watchKeysFile({
    keysPath,
    pool,
    intervalMs: 40,
    logger: { log: (line) => logs.push(line), warn: (line) => errors.push(line) },
  });
  t.after(() => watcher.close());

  fs.writeFileSync(keysPath, JSON.stringify({
    keys: [
      { id: 'k1', apiKey: 'sk-test-1' },
      { id: 'k2', apiKey: 'sk-test-2' },
    ],
  }));
  assert.ok(await waitFor(() => pool.keys.length === 2), 'new key should be picked up without restart');
  assert.deepEqual(pool.keys.map((key) => key.id), ['k1', 'k2']);
  assert.equal(pool.snapshot().lastReload.added, 1);
  assert.ok(logs.some((line) => /Keys hot-reloaded/.test(line) && line.includes('2 total')));

  // Partially written / invalid file must not drop the current keys.
  fs.writeFileSync(keysPath, '{"keys":[{"id":"k3"');
  assert.ok(await waitFor(() => errors.length > 0), 'invalid file should be reported');
  assert.deepEqual(pool.keys.map((key) => key.id), ['k1', 'k2']);
  assert.match(errors[0], /Keys hot-reload failed, keeping current keys/);
  assert.ok(!errors[0].includes('sk-test'));

  // Removed keys disappear; updated keys keep working.
  fs.writeFileSync(keysPath, JSON.stringify({
    keys: [
      { id: 'k2', apiKey: 'sk-test-2' },
      { id: 'k3', apiKey: 'sk-test-3' },
    ],
  }));
  assert.ok(await waitFor(() => pool.keys.length === 2 && pool.keys.some((key) => key.id === 'k3')));
  assert.deepEqual(pool.keys.map((key) => key.id), ['k2', 'k3']);
  assert.equal(pool.snapshot().lastReload.removed, 1);
  assert.equal(pool.pick(Date.now())?.id !== undefined, true);

  const serialized = JSON.stringify(pool.snapshot());
  assert.ok(!serialized.includes('sk-test'));
  assert.ok(!logs.join('\n').includes('sk-test'));
});
