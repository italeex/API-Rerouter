import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 8787,
  upstreamBaseUrl: 'https://api.tokenrouter.com/v1',
  maxAttempts: 12,
  hedgeDelayMs: 8_000,
  maxConcurrentAttempts: 2,
  maxConcurrentHedges: 2,
  maxHedgesPerMinute: 30,
  sseKeepaliveMs: 15_000,
  maxQueueWaitMs: 120_000,
  headersTimeoutMs: 600_000,
  defaultRateLimitCooldownMs: 10_000,
  maxCooldownMs: 300_000,
  serverErrorCooldownMs: 1_000,
  quarantineMs: 3_600_000,
  maxBodyBytes: 52_428_800,
  historyEnabled: true,
  historyDbPath: 'data/history.sqlite',
  historyRetentionDays: 30,
  shutdownTimeoutMs: 15_000,
};

const RESTART_ONLY_FIELDS = new Set([
  'host',
  'port',
  'keysFile',
  'keysPath',
  'configPath',
  'historyEnabled',
  'historyDbPath',
  'historyRetentionDays',
  'shutdownTimeoutMs',
]);

const MUTABLE_FIELDS = Object.keys(DEFAULT_CONFIG).filter((field) => !RESTART_ONLY_FIELDS.has(field));

function assertNonNegativeInt(value, name, { min = 0 } = {}) {
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`Invalid config: ${name} must be an integer >= ${min}`);
  }
}

function assertBoolean(value, name) {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid config: ${name} must be a boolean`);
  }
}

export function parseKeysText(text, source = 'keys file') {
  let parsedKeys;
  try {
    parsedKeys = JSON.parse(text);
  } catch (err) {
    throw new Error(`Failed to parse keys file ${source}: ${err.message}`);
  }

  const entries = Array.isArray(parsedKeys) ? parsedKeys : parsedKeys?.keys;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`Keys file ${source} must contain a non-empty "keys" array`);
  }

  const seenIds = new Set();
  const keys = entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Invalid key entry at index ${index}: expected an object with "id" and "apiKey"`);
    }
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `key-${index + 1}`;
    const apiKey = typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
    if (!apiKey) throw new Error(`Key entry ${JSON.stringify(id)} has an empty apiKey`);
    if (seenIds.has(id)) throw new Error(`Duplicate key id: ${JSON.stringify(id)}`);
    seenIds.add(id);
    return { id, apiKey, enabled: entry.enabled !== false };
  });

  if (!keys.some((entry) => entry.enabled)) {
    throw new Error('Keys file contains no enabled keys');
  }

  return keys;
}

export async function loadKeysFile(keysPath) {
  let keysRaw;
  try {
    keysRaw = await readFile(keysPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`Keys file not found: ${keysPath}. Copy keys.example.json to keys.json and fill it in.`);
    }
    throw new Error(`Failed to read keys file ${keysPath}: ${err.message}`);
  }
  return parseKeysText(keysRaw, keysPath);
}

export function validateConfig(config) {
  assertNonNegativeInt(config.port, 'port');
  if (config.port > 65535) throw new Error('Invalid config: port must be <= 65535');
  assertNonNegativeInt(config.maxAttempts, 'maxAttempts', { min: 1 });
  assertNonNegativeInt(config.hedgeDelayMs, 'hedgeDelayMs');
  assertNonNegativeInt(config.maxConcurrentAttempts, 'maxConcurrentAttempts', { min: 1 });
  assertNonNegativeInt(config.maxConcurrentHedges, 'maxConcurrentHedges');
  assertNonNegativeInt(config.maxHedgesPerMinute, 'maxHedgesPerMinute');
  assertNonNegativeInt(config.sseKeepaliveMs, 'sseKeepaliveMs');
  assertNonNegativeInt(config.maxQueueWaitMs, 'maxQueueWaitMs');
  assertNonNegativeInt(config.headersTimeoutMs, 'headersTimeoutMs', { min: 1 });
  assertNonNegativeInt(config.defaultRateLimitCooldownMs, 'defaultRateLimitCooldownMs');
  assertNonNegativeInt(config.maxCooldownMs, 'maxCooldownMs');
  assertNonNegativeInt(config.serverErrorCooldownMs, 'serverErrorCooldownMs');
  assertNonNegativeInt(config.quarantineMs, 'quarantineMs');
  assertNonNegativeInt(config.maxBodyBytes, 'maxBodyBytes', { min: 1 });
  assertNonNegativeInt(config.historyRetentionDays, 'historyRetentionDays');
  assertNonNegativeInt(config.shutdownTimeoutMs, 'shutdownTimeoutMs');
  assertBoolean(config.historyEnabled, 'historyEnabled');
  if (typeof config.historyDbPath !== 'string' || !config.historyDbPath.trim()) {
    throw new Error('Invalid config: historyDbPath must be a non-empty string');
  }
  if (typeof config.host !== 'string' || !config.host.trim()) {
    throw new Error('Invalid config: host must be a non-empty string');
  }
  if (typeof config.upstreamBaseUrl !== 'string' || !/^https?:\/\//.test(config.upstreamBaseUrl)) {
    throw new Error('Invalid config: upstreamBaseUrl must be an http(s) URL');
  }
}

/**
 * Reads and validates config.json + environment overrides without loading
 * keys.json. Used both at startup and by the config hot-reload watcher.
 */
export async function loadConfigFile({
  cwd = process.cwd(),
  env = process.env,
  configPath = path.resolve(cwd, env.CONFIG_FILE || 'config.json'),
} = {}) {
  let fileConfig = {};

  try {
    fileConfig = JSON.parse(await readFile(configPath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`Failed to read config file ${configPath}: ${err.message}`);
    }
  }

  const config = { ...DEFAULT_CONFIG, ...fileConfig };

  if (env.HOST) config.host = env.HOST;
  if (env.PORT) config.port = Number(env.PORT);
  if (env.HISTORY_DB_FILE) config.historyDbPath = env.HISTORY_DB_FILE;

  validateConfig(config);
  config.upstreamBaseUrl = config.upstreamBaseUrl.replace(/\/+$/, '');
  config.historyDbPath = path.resolve(cwd, config.historyDbPath);

  const keysPath = path.resolve(cwd, env.KEYS_FILE || config.keysFile || 'keys.json');
  return { ...config, configPath, keysPath };
}

export async function loadConfig({ cwd = process.cwd(), env = process.env } = {}) {
  const fileConfig = await loadConfigFile({ cwd, env });
  const keys = await loadKeysFile(fileConfig.keysPath);
  return { ...fileConfig, keys };
}

export function applyConfigReload(targetConfig, nextConfig) {
  const changed = [];
  const ignored = [];

  for (const field of MUTABLE_FIELDS) {
    if (Object.hasOwn(nextConfig, field) && nextConfig[field] !== targetConfig[field]) {
      targetConfig[field] = nextConfig[field];
      changed.push(field);
    }
  }

  for (const field of RESTART_ONLY_FIELDS) {
    const current = field === 'keysFile'
      ? targetConfig.keysPath
      : field === 'historyDbPath'
        ? targetConfig.historyDbPath
        : targetConfig[field];
    const next = field === 'keysFile'
      ? nextConfig.keysPath
      : field === 'historyDbPath'
        ? nextConfig.historyDbPath
        : nextConfig[field];
    if (next !== undefined && next !== current) ignored.push(field === 'keysPath' ? 'keysFile' : field);
  }

  return { changed, ignored: [...new Set(ignored)] };
}

export function publicConfigSnapshot(config) {
  const snapshot = {};
  for (const field of Object.keys(DEFAULT_CONFIG)) {
    snapshot[field] = config[field] ?? DEFAULT_CONFIG[field];
  }
  return snapshot;
}
