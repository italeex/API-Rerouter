import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

const ASSETS = {
  index: { file: 'dashboard.html', contentType: 'text/html; charset=utf-8' },
  app: { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
  style: { file: 'dashboard.css', contentType: 'text/css; charset=utf-8' },
  util: { file: 'util.js', contentType: 'text/javascript; charset=utf-8' },
  graph: { file: 'graph.js', contentType: 'text/javascript; charset=utf-8' },
  panel: { file: 'panel.js', contentType: 'text/javascript; charset=utf-8' },
};

const BUILTIN_PROVIDER_NAMES = {
  opencode: 'OpenCode',
  'opencode-go': 'OpenCode Go',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  google: 'Google',
  deepseek: 'DeepSeek',
  ollama: 'Ollama',
  tokenrouter: 'TokenRouter',
  'tokenrouter-pool': 'Rerouter',
  unknown: 'Неизвестный провайдер',
};

const V2_SESSION_SQL = `
  SELECT
    id, parent_id, title, directory, agent, model,
    time_created, time_updated, time_busy, time_idle, time_archived,
    tokens_input, tokens_output, tokens_reasoning,
    tokens_cache_read, tokens_cache_write, cost
  FROM session_v2
  ORDER BY COALESCE(time_updated, time_created, 0) DESC
  LIMIT ?
`;

const V1_SESSION_SQL = `
  SELECT
    id, parent_id, title, directory, agent, model,
    time_created, time_updated,
    tokens_input, tokens_output, tokens_reasoning, cost
  FROM session
  ORDER BY COALESCE(time_updated, time_created, 0) DESC
  LIMIT ?
`;

function cleanString(value, max = 180) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') value = String(value);
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function firstString(...values) {
  for (const value of values) {
    const cleaned = cleanString(value);
    if (cleaned) return cleaned;
  }
  return null;
}

function finiteNumber(value, fallback = 0) {
  const number = typeof value === 'bigint' ? Number(value) : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function positiveTimestamp(value) {
  const number = finiteNumber(value, 0);
  return number > 0 ? number : null;
}

function stripJsonCommentsAndTrailingCommas(input) {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    const next = input[i + 1];

    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }

    if (char === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i++;
      i--;
      continue;
    }

    if (char === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i++;
      continue;
    }

    if (char === ',') {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (input[j] === '}' || input[j] === ']') continue;
    }

    out += char;
  }

  return out;
}

function parseJsonc(text) {
  const stripped = stripJsonCommentsAndTrailingCommas(String(text).replace(/^\uFEFF/, ''));
  return JSON.parse(stripped);
}

function defaultOpenCodeConfigPath() {
  return path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
}

function defaultOpenCodeDbPath() {
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

function friendlyProviderName(id) {
  if (BUILTIN_PROVIDER_NAMES[id]) return BUILTIN_PROVIDER_NAMES[id];
  if (!id) return 'Неизвестный провайдер';
  return id
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function sanitizeBaseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { baseURL: null, host: null, hostname: null, port: null };
  }
  try {
    const url = new URL(raw.trim());
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return {
      baseURL: `${url.origin}${url.pathname}`.replace(/\/$/, ''),
      host: url.host,
      hostname,
      port,
    };
  } catch {
    return { baseURL: null, host: null, hostname: null, port: null };
  }
}

function isRerouterProvider(id, rawBaseUrl, config = {}) {
  if (id === 'tokenrouter-pool' || id === 'rerouter') return true;
  if (typeof rawBaseUrl !== 'string' || !rawBaseUrl.trim()) return false;
  try {
    const url = new URL(rawBaseUrl.trim());
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const localHost = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
    const expectedPort = Number(config.port);
    return localHost && Number.isFinite(expectedPort) && port === expectedPort;
  } catch {
    return false;
  }
}

function extractProviders(doc) {
  const merged = {};
  if (doc?.provider && typeof doc.provider === 'object') {
    Object.assign(merged, doc.provider);
  }
  if (doc?.providers && typeof doc.providers === 'object') {
    Object.assign(merged, doc.providers);
  }
  return merged;
}

function buildConfiguredProviders(doc, config) {
  const rawProviders = extractProviders(doc);
  const providers = [];
  const seen = new Set();

  for (const [id, raw] of Object.entries(rawProviders)) {
    if (!raw || typeof raw !== 'object') continue;
    const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
    const options = raw.options && typeof raw.options === 'object' ? raw.options : {};
    const rawBaseUrl = firstString(settings.baseURL, settings.baseUrl, options.baseURL, options.baseUrl, raw.baseURL);
    const url = sanitizeBaseUrl(rawBaseUrl);
    const models = raw.models && typeof raw.models === 'object' ? Object.keys(raw.models) : [];
    const rerouter = isRerouterProvider(id, rawBaseUrl, config);
    providers.push({
      id,
      name: firstString(raw.name) || friendlyProviderName(id),
      type: rerouter ? 'rerouter' : 'configured',
      baseURL: url.baseURL,
      host: url.host,
      hostname: url.hostname,
      port: url.port,
      modelCount: models.length,
      isConfigured: true,
    });
    seen.add(id);
  }

  const defaultModel = cleanString(doc?.model, 160);
  let defaultProviderId = null;
  if (defaultModel) {
    const slash = defaultModel.indexOf('/');
    if (slash > 0) defaultProviderId = defaultModel.slice(0, slash);
  }

  return { providers, seen, defaultProviderId, defaultModel };
}

function parseModelField(raw) {
  if (raw && typeof raw === 'object') {
    return {
      modelId: firstString(raw.id, raw.modelID, raw.model, raw.name),
      providerId: firstString(raw.providerID, raw.providerId, raw.provider),
      variant: firstString(raw.variant),
    };
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return { modelId: null, providerId: null, variant: null };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        modelId: firstString(parsed.id, parsed.modelID, parsed.model, parsed.name),
        providerId: firstString(parsed.providerID, parsed.providerId, parsed.provider),
        variant: firstString(parsed.variant),
      };
    }
  } catch {
    // Older rows store a plain model string.
  }
  return { modelId: cleanString(raw, 120), providerId: null, variant: null };
}

function normalizeSessionRow(row) {
  const id = cleanString(row.id, 120);
  if (!id) return null;
  const parsed = parseModelField(row.model);
  const providerId = parsed.providerId || 'unknown';
  const createdAt = positiveTimestamp(row.time_created);
  const updatedAt = positiveTimestamp(row.time_updated) || createdAt;
  const busyAt = positiveTimestamp(row.time_busy);
  const idleAt = positiveTimestamp(row.time_idle);
  const archivedAt = positiveTimestamp(row.time_archived);
  const input = finiteNumber(row.tokens_input);
  const output = finiteNumber(row.tokens_output);
  const reasoning = finiteNumber(row.tokens_reasoning);
  const cacheRead = finiteNumber(row.tokens_cache_read);
  const cacheWrite = finiteNumber(row.tokens_cache_write);
  const directory = cleanString(row.directory, 260);

  return {
    id,
    shortId: id.length > 12 ? `${id.slice(0, 12)}…` : id,
    title: firstString(row.title, directory ? path.basename(directory) : null, id),
    providerId,
    providerName: null,
    modelId: parsed.modelId || 'модель не указана',
    variant: parsed.variant,
    agent: firstString(row.agent),
    directory,
    projectName: directory ? path.basename(directory.replace(/[\\/]+$/, '')) : null,
    parentId: cleanString(row.parent_id, 120),
    isSubagent: Boolean(row.parent_id),
    createdAt,
    updatedAt,
    busyAt,
    idleAt,
    archivedAt,
    tokens: {
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      total: input + output,
    },
    cost: finiteNumber(row.cost),
  };
}

function readSessions(dbPath, limit) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return {
      sessions: [],
      source: 'missing',
      warning: 'База данных сессий OpenCode пока не найдена.',
    };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 300;');
    const rows = db.prepare(V2_SESSION_SQL).all(limit);
    return { sessions: rows.map(normalizeSessionRow).filter(Boolean), source: 'ok', warning: null };
  } catch (v2Error) {
    try {
      if (!db) throw v2Error;
      const rows = db.prepare(V1_SESSION_SQL).all(limit);
      return {
        sessions: rows.map(normalizeSessionRow).filter(Boolean),
        source: 'ok_legacy',
        warning: null,
      };
    } catch {
      const code = v2Error?.code || v2Error?.errcode;
      return {
        sessions: [],
        source: 'error',
        warning: code
          ? `Не удалось прочитать сессии OpenCode (${code}).`
          : 'Не удалось прочитать сессии OpenCode (база занята или недоступна).',
      };
    }
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on a read-only handle.
    }
  }
}

function buildProvidersAndSessions({ configured, sessions, now, config, telemetrySnapshot }) {
  const rerouterBase = sanitizeBaseUrl(
    config?.host ? `http://${config.host}:${config.port}/v1` : null,
  );
  const providerMap = new Map();
  const providerOrder = [];

  function addProvider(provider) {
    if (!providerMap.has(provider.id)) providerOrder.push(provider.id);
    providerMap.set(provider.id, provider);
  }

  // Config order is preserved, with Rerouter moved to the front later.
  for (const provider of configured.providers) {
    addProvider({
      ...provider,
      activeRequests: 0,
      sessionCount: 0,
      busySessions: 0,
      liveSessionCount: 0,
      live: false,
      subagentSessions: 0,
      tokens: { input: 0, output: 0, total: 0 },
      latestActivityAt: null,
      observedModelCount: 0,
      isDefaultProvider: provider.id === configured.defaultProviderId,
    });
  }

  // Discover providers used by sessions but not present in the config file.
  const observedModels = new Map();
  for (const session of sessions) {
    if (!providerMap.has(session.providerId)) {
      const isBuiltin = session.providerId === 'opencode' || session.providerId.startsWith('opencode-');
      addProvider({
        id: session.providerId,
        name: friendlyProviderName(session.providerId),
        type: isBuiltin ? 'builtin' : 'discovered',
        baseURL: null,
        host: null,
        hostname: null,
        port: null,
        modelCount: 0,
        isConfigured: false,
        activeRequests: 0,
        sessionCount: 0,
        busySessions: 0,
        liveSessionCount: 0,
        live: false,
        subagentSessions: 0,
        tokens: { input: 0, output: 0, total: 0 },
        latestActivityAt: null,
        observedModelCount: 0,
        isDefaultProvider: session.providerId === configured.defaultProviderId,
      });
    }
    if (!observedModels.has(session.providerId)) observedModels.set(session.providerId, new Set());
    if (session.modelId) observedModels.get(session.providerId).add(session.modelId);
  }

  let rerouterProvider = [...providerMap.values()].find((provider) => provider.type === 'rerouter');
  if (!rerouterProvider) {
    rerouterProvider = {
      id: 'tokenrouter-pool',
      name: 'Rerouter',
      type: 'rerouter',
      baseURL: rerouterBase.baseURL,
      host: rerouterBase.host,
      hostname: rerouterBase.hostname,
      port: rerouterBase.port,
      modelCount: 0,
      isConfigured: false,
      activeRequests: 0,
      sessionCount: 0,
      busySessions: 0,
      liveSessionCount: 0,
      live: false,
      subagentSessions: 0,
      tokens: { input: 0, output: 0, total: 0 },
      latestActivityAt: null,
      observedModelCount: 0,
      isDefaultProvider: false,
    };
    addProvider(rerouterProvider);
  }

  const activeRequests = telemetrySnapshot.active || [];
  const activeBySession = new Map();
  const activeByProvider = new Map();
  for (const request of activeRequests) {
    if (request.sessionId) {
      activeBySession.set(request.sessionId, (activeBySession.get(request.sessionId) || 0) + 1);
    }
    activeByProvider.set(rerouterProvider.id, (activeByProvider.get(rerouterProvider.id) || 0) + 1);
  }

  const normalizedSessions = sessions
    .filter((session) => !session.archivedAt)
    .map((session) => {
      const provider = providerMap.get(session.providerId);
      const recent = Boolean(session.updatedAt) && now - session.updatedAt <= 120_000;
      const busy = Boolean(session.busyAt) &&
        (!session.idleAt || session.busyAt > session.idleAt) &&
        Boolean(session.updatedAt) &&
        now - session.updatedAt <= 15 * 60 * 1000;
      const activeRequestCount = activeBySession.get(session.id) || 0;
      const live = busy || activeRequestCount > 0;
      const state = busy ? 'busy' : recent ? 'recent' : 'idle';
      return {
        ...session,
        providerName: provider?.name || friendlyProviderName(session.providerId),
        state,
        busy,
        live,
        recent,
        updatedAgoMs: session.updatedAt ? Math.max(0, now - session.updatedAt) : null,
        activeRequestCount,
      };
    })
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  for (const session of normalizedSessions) {
    const provider = providerMap.get(session.providerId);
    if (!provider) continue;
    provider.sessionCount++;
    if (session.busy) provider.busySessions++;
    if (session.live) provider.liveSessionCount++;
    if (session.isSubagent) provider.subagentSessions++;
    provider.tokens.input += session.tokens.input;
    provider.tokens.output += session.tokens.output;
    provider.tokens.total += session.tokens.total;
    if (!provider.latestActivityAt || (session.updatedAt || 0) > provider.latestActivityAt) {
      provider.latestActivityAt = session.updatedAt;
    }
    const observed = observedModels.get(session.providerId);
    provider.observedModelCount = observed ? observed.size : provider.observedModelCount;
  }

  for (const provider of providerMap.values()) {
    provider.activeRequests = activeByProvider.get(provider.id) || 0;
    provider.live = provider.liveSessionCount > 0 || provider.activeRequests > 0;
  }

  // Stable order: Rerouter first, then configured/discovered by first appearance.
  const rerouterId = rerouterProvider.id;
  const providers = [...providerMap.values()].sort((a, b) => {
    if (a.id === rerouterId) return -1;
    if (b.id === rerouterId) return 1;
    return 0;
  });

  return { providers, sessions: normalizedSessions, rerouterId };
}

export function createDashboard({
  config = {},
  pool,
  telemetry,
  stats,
  history = null,
  opencodeConfigPath = process.env.OPENCODE_CONFIG_FILE || defaultOpenCodeConfigPath(),
  opencodeDbPath = process.env.OPENCODE_DB_FILE || defaultOpenCodeDbPath(),
  refreshMs = 1500,
  historyRefreshMs = 5000,
  historyWindowMs = 24 * 60 * 60 * 1000,
  sessionLimit = 300,
} = {}) {
  if (!pool) throw new Error('createDashboard requires pool');
  if (!telemetry) throw new Error('createDashboard requires telemetry');
  if (!stats) throw new Error('createDashboard requires stats');
  let cachedHistory = { data: null, loadedAt: 0 };

  function readHistorySummary(now) {
    if (!history) return null;
    if (cachedHistory.data && now - cachedHistory.loadedAt < historyRefreshMs) {
      return cachedHistory.data;
    }
    try {
      cachedHistory = {
        data: history.summary({ windowMs: historyWindowMs }),
        loadedAt: now,
      };
    } catch {
      // Keep the last good summary if SQLite is temporarily unavailable.
    }
    return cachedHistory.data;
  }

  let cachedConfig = {
    sig: null,
    result: {
      providers: [],
      defaultProviderId: null,
      defaultModel: null,
      loaded: false,
      error: null,
    },
  };
  let cachedSessions = {
    data: null,
    loadedAt: 0,
    source: 'uninitialized',
    warning: null,
  };
  let lastGoodSessions = [];

  function readConfig() {
    if (!opencodeConfigPath) {
      return { ...cachedConfig.result, loaded: false, error: 'missing' };
    }
    let stat;
    try {
      stat = fs.statSync(opencodeConfigPath);
    } catch (err) {
      const error = err?.code === 'ENOENT' ? 'missing' : 'unreadable';
      cachedConfig = {
        sig: null,
        result: { ...cachedConfig.result, loaded: false, error },
      };
      return cachedConfig.result;
    }

    const sig = `${stat.mtimeMs}:${stat.size}`;
    if (sig === cachedConfig.sig) return cachedConfig.result;

    try {
      const doc = parseJsonc(fs.readFileSync(opencodeConfigPath, 'utf8'));
      const parsed = buildConfiguredProviders(doc, config);
      cachedConfig = {
        sig,
        result: {
          providers: parsed.providers,
          defaultProviderId: parsed.defaultProviderId,
          defaultModel: parsed.defaultModel,
          loaded: true,
          error: null,
        },
      };
    } catch {
      cachedConfig = {
        sig,
        result: { ...cachedConfig.result, loaded: false, error: 'parse' },
      };
    }
    return cachedConfig.result;
  }

  function readSessionsCached(now) {
    if (cachedSessions.data && now - cachedSessions.loadedAt < refreshMs) {
      return cachedSessions;
    }
    const result = readSessions(opencodeDbPath, sessionLimit);
    if (result.source === 'ok' || result.source === 'ok_legacy') {
      lastGoodSessions = result.sessions;
    }
    cachedSessions = {
      data: result.source === 'ok' || result.source === 'ok_legacy' ? result.sessions : lastGoodSessions,
      loadedAt: now,
      source: result.source,
      warning: result.warning || null,
    };
    return cachedSessions;
  }

  function getState() {
    const now = Date.now();
    const configSnapshot = readConfig();
    const sessionSnapshot = readSessionsCached(now);
    const telemetrySnapshot = telemetry.snapshot({ limit: 60 });
    const poolSnapshot = pool.snapshot(now);

    const { providers, sessions, rerouterId } = buildProvidersAndSessions({
      configured: configSnapshot,
      sessions: sessionSnapshot.data || [],
      now,
      config,
      telemetrySnapshot,
    });

    const sessionById = new Map(sessions.map((session) => [session.id, session]));
    const rerouterProvider = providers.find((provider) => provider.id === rerouterId);
    const rerouterProviderName = rerouterProvider?.name || 'Rerouter';

    function enrichRequest(request) {
      const session = request.sessionId ? sessionById.get(request.sessionId) : null;
      return {
        ...request,
        providerId: rerouterId,
        providerName: rerouterProviderName,
        sessionTitle: session?.title || null,
        sessionModel: session?.modelId || null,
        sessionExists: Boolean(session),
        sessionIsSubagent: Boolean(session?.isSubagent || request.parentSessionId),
        parentSessionId: request.parentSessionId || session?.parentId || null,
      };
    }

    const active = telemetrySnapshot.active.map(enrichRequest);
    const recent = telemetrySnapshot.recent.map(enrichRequest);

    const warnings = [];
    if (configSnapshot.error === 'parse') {
      warnings.push('Не удалось разобрать конфиг OpenCode — показаны последние известные провайдеры.');
    } else if (configSnapshot.error === 'missing') {
      warnings.push('Конфиг OpenCode не найден — провайдеры определены по сессиям.');
    } else if (configSnapshot.error) {
      warnings.push('Конфиг OpenCode недоступен для чтения.');
    }
    if (sessionSnapshot.warning) warnings.push(sessionSnapshot.warning);

    const totals = {
      sessions: sessions.length,
      liveSessions: sessions.filter((session) => session.live).length,
      busySessions: sessions.filter((session) => session.busy).length,
      subagentSessions: sessions.filter((session) => session.isSubagent).length,
      providers: providers.length,
      liveProviders: providers.filter((provider) => provider.live).length,
      tokens: sessions.reduce(
        (acc, session) => {
          acc.input += session.tokens.input;
          acc.output += session.tokens.output;
          acc.total += session.tokens.total;
          return acc;
        },
        { input: 0, output: 0, total: 0 },
      ),
      requests: stats.requests,
      activeRequests: active.length,
    };

    return {
      ok: true,
      service: 'Rerouter',
      generatedAt: now,
      sources: {
        configLoaded: configSnapshot.loaded,
        configError: configSnapshot.error,
        database: sessionSnapshot.source,
        sessionsLoaded: (sessionSnapshot.data || []).length,
      },
      warnings,
      rerouterProviderId: rerouterId,
      defaultProviderId: configSnapshot.defaultProviderId || null,
      defaultModel: configSnapshot.defaultModel || null,
      tps: telemetrySnapshot.tps,
      ttft: telemetrySnapshot.ttft,
      history: readHistorySummary(now),
      totals,
      providers,
      sessions,
      proxy: {
        stats: {
          ...stats,
          uptimeMs: Math.max(0, now - (stats.startedAt || now)),
        },
        pool: poolSnapshot,
      },
      requests: { active, recent },
    };
  }

  function getAsset(name) {
    const asset = ASSETS[name];
    if (!asset) return null;
    try {
      return {
        body: fs.readFileSync(path.join(PUBLIC_DIR, asset.file)),
        contentType: asset.contentType,
      };
    } catch {
      return null;
    }
  }

  return { getState, getAsset };
}
