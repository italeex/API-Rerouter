import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Persistent request/attempt/diagnostic history backed by Node's built-in
 * node:sqlite. Only safe metadata is stored: no prompts, request/response
 * bodies, authorization headers or API keys.
 */

function cleanString(value, max = 240) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function cleanInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value);
}

function cleanNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 1000) / 1000;
}

function cleanBool(value) {
  return value === true ? 1 : 0;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

export function percentile(values, p) {
  const sorted = values
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return Math.round(sorted[0]);
  const rank = (Math.max(0, Math.min(100, p)) / 100) * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return Math.round(sorted[lower]);
  const weight = rank - lower;
  return Math.round(sorted[lower] + (sorted[upper] - sorted[lower]) * weight);
}

function percentileSummary(values) {
  const numbers = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (numbers.length === 0) {
    return { count: 0, p50Ms: null, p95Ms: null, minMs: null, maxMs: null, avgMs: null };
  }
  const sum = numbers.reduce((acc, value) => acc + value, 0);
  return {
    count: numbers.length,
    p50Ms: percentile(numbers, 50),
    p95Ms: percentile(numbers, 95),
    minMs: Math.round(Math.min(...numbers)),
    maxMs: Math.round(Math.max(...numbers)),
    avgMs: Math.round(sum / numbers.length),
  };
}

const SENSITIVE_EVENT_KEYS = /^(apikey|api_key|authorization|auth|prompt|prompts|message|messages|body|headers|content|token|secret|password)$/i;

function sanitizeEventData(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.length > 240 ? `${value.slice(0, 239)}…` : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (depth >= 4) return null;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeEventData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_EVENT_KEYS.test(key)) continue;
      out[key] = sanitizeEventData(item, depth + 1);
    }
    return out;
  }
  return null;
}

function normalizeRequestRow(row) {
  if (!row) return null;
  let keyIds = [];
  try {
    const parsed = JSON.parse(row.key_ids || '[]');
    if (Array.isArray(parsed)) keyIds = parsed;
  } catch {
    keyIds = [];
  }
  const hasUsage = row.prompt_tokens != null || row.completion_tokens != null || row.total_tokens != null;
  return {
    id: row.id,
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    durationMs: row.duration_ms ?? null,
    status: row.status ?? null,
    outcome: row.outcome ?? null,
    endpoint: row.endpoint ?? null,
    sessionId: row.session_id ?? null,
    parentSessionId: row.parent_session_id ?? null,
    model: row.model ?? null,
    stream: Boolean(row.stream),
    userAgent: row.user_agent ?? null,
    keyId: row.key_id ?? null,
    keyIds,
    attempts: row.attempts ?? 0,
    retries: row.retries ?? 0,
    hedgedAttempts: row.hedged_attempts ?? 0,
    usage: hasUsage ? {
      promptTokens: row.prompt_tokens ?? 0,
      completionTokens: row.completion_tokens ?? 0,
      totalTokens: row.total_tokens ?? 0,
      reasoningTokens: row.reasoning_tokens ?? 0,
      cachedTokens: row.cached_tokens ?? 0,
    } : null,
    ttftMs: row.ttft_ms ?? null,
    generationMs: row.generation_ms ?? null,
    streamMs: row.stream_ms ?? null,
    tps: row.tps ?? null,
    streamTps: row.stream_tps ?? null,
    failure: row.failure_kind || row.failure_code || row.failure_status != null ? {
      kind: row.failure_kind ?? null,
      code: row.failure_code ?? null,
      status: row.failure_status ?? null,
    } : null,
  };
}

function normalizeAttemptRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    requestId: row.request_id,
    attemptIndex: row.attempt_index,
    keyId: row.key_id ?? null,
    hedged: Boolean(row.hedged),
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    durationMs: row.duration_ms ?? null,
    headersMs: row.headers_ms ?? null,
    outcome: row.outcome ?? null,
    resultKind: row.result_kind ?? null,
    status: row.status ?? null,
    failureKind: row.failure_kind ?? null,
    failureCode: row.failure_code ?? null,
    ttftMs: row.ttft_ms ?? null,
    generationMs: row.generation_ms ?? null,
    streamMs: row.stream_ms ?? null,
    completionTokens: row.completion_tokens ?? null,
    winner: Boolean(row.winner),
    hedgeIdleMs: row.hedge_idle_ms ?? null,
  };
}

function normalizeEventRow(row) {
  if (!row) return null;
  let data = null;
  if (row.data) {
    try {
      data = JSON.parse(row.data);
    } catch {
      data = null;
    }
  }
  return {
    id: row.id,
    requestId: row.request_id ?? null,
    at: row.at,
    type: row.type,
    keyId: row.key_id ?? null,
    attemptIndex: row.attempt_index ?? null,
    data,
  };
}

export class HistoryStore {
  constructor(dbPath = 'data/history.sqlite') {
    this.dbPath = dbPath;
    this.closed = false;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 2000;

      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        duration_ms INTEGER,
        status INTEGER,
        outcome TEXT,
        endpoint TEXT,
        session_id TEXT,
        parent_session_id TEXT,
        model TEXT,
        stream INTEGER NOT NULL DEFAULT 0,
        user_agent TEXT,
        key_id TEXT,
        key_ids TEXT NOT NULL DEFAULT '[]',
        attempts INTEGER NOT NULL DEFAULT 0,
        retries INTEGER NOT NULL DEFAULT 0,
        hedged_attempts INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        reasoning_tokens INTEGER,
        cached_tokens INTEGER,
        ttft_ms INTEGER,
        generation_ms INTEGER,
        stream_ms INTEGER,
        tps REAL,
        stream_tps REAL,
        failure_kind TEXT,
        failure_code TEXT,
        failure_status INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_requests_started_at ON requests(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_requests_outcome ON requests(outcome);
      CREATE INDEX IF NOT EXISTS idx_requests_key_id ON requests(key_id);

      CREATE TABLE IF NOT EXISTS attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        key_id TEXT,
        hedged INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        ended_at INTEGER,
        duration_ms INTEGER,
        headers_ms INTEGER,
        outcome TEXT,
        result_kind TEXT,
        status INTEGER,
        failure_kind TEXT,
        failure_code TEXT,
        ttft_ms INTEGER,
        generation_ms INTEGER,
        stream_ms INTEGER,
        completion_tokens INTEGER,
        winner INTEGER NOT NULL DEFAULT 0,
        hedge_idle_ms INTEGER,
        UNIQUE(request_id, attempt_index)
      );
      CREATE INDEX IF NOT EXISTS idx_attempts_request_id ON attempts(request_id);
      CREATE INDEX IF NOT EXISTS idx_attempts_key_id ON attempts(key_id);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT,
        at INTEGER NOT NULL,
        type TEXT NOT NULL,
        key_id TEXT,
        attempt_index INTEGER,
        data TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_at ON events(at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_request_id ON events(request_id);
      CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
    `);
  }

  startRequest(record) {
    if (this.closed) return;
    const keyIds = Array.isArray(record.keyIds)
      ? record.keyIds.map((id) => cleanString(id, 80)).filter(Boolean)
      : [];
    this.db.prepare(`
      INSERT INTO requests (
        id, started_at, endpoint, session_id, parent_session_id, model, stream,
        user_agent, key_ids, attempts, retries, hedged_attempts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        started_at = excluded.started_at,
        endpoint = excluded.endpoint,
        session_id = excluded.session_id,
        parent_session_id = excluded.parent_session_id,
        model = excluded.model,
        stream = excluded.stream,
        user_agent = excluded.user_agent,
        key_ids = excluded.key_ids,
        attempts = excluded.attempts,
        retries = excluded.retries,
        hedged_attempts = excluded.hedged_attempts
    `).run(
      cleanString(record.id, 80),
      cleanInt(record.startedAt) ?? Date.now(),
      cleanString(record.endpoint, 120) ?? '/v1/chat/completions',
      cleanString(record.sessionId, 120),
      cleanString(record.parentSessionId, 120),
      cleanString(record.model, 120),
      cleanBool(record.stream),
      cleanString(record.userAgent, 160),
      JSON.stringify(keyIds),
      cleanInt(record.attempts) ?? 0,
      cleanInt(record.retries) ?? 0,
      cleanInt(record.hedgedAttempts) ?? 0,
    );
  }

  finishRequest(record) {
    if (this.closed) return;
    const usage = record.usage || {};
    const failure = record.failure || {};
    const keyIds = Array.isArray(record.keyIds)
      ? record.keyIds.map((id) => cleanString(id, 80)).filter(Boolean)
      : [];
    this.db.prepare(`
      INSERT INTO requests (
        id, started_at, ended_at, duration_ms, status, outcome, endpoint,
        session_id, parent_session_id, model, stream, user_agent,
        key_id, key_ids, attempts, retries, hedged_attempts,
        prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, cached_tokens,
        ttft_ms, generation_ms, stream_ms, tps, stream_tps,
        failure_kind, failure_code, failure_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        duration_ms = excluded.duration_ms,
        status = excluded.status,
        outcome = excluded.outcome,
        endpoint = excluded.endpoint,
        session_id = excluded.session_id,
        parent_session_id = excluded.parent_session_id,
        model = excluded.model,
        stream = excluded.stream,
        user_agent = excluded.user_agent,
        key_id = excluded.key_id,
        key_ids = excluded.key_ids,
        attempts = excluded.attempts,
        retries = excluded.retries,
        hedged_attempts = excluded.hedged_attempts,
        prompt_tokens = excluded.prompt_tokens,
        completion_tokens = excluded.completion_tokens,
        total_tokens = excluded.total_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        cached_tokens = excluded.cached_tokens,
        ttft_ms = excluded.ttft_ms,
        generation_ms = excluded.generation_ms,
        stream_ms = excluded.stream_ms,
        tps = excluded.tps,
        stream_tps = excluded.stream_tps,
        failure_kind = excluded.failure_kind,
        failure_code = excluded.failure_code,
        failure_status = excluded.failure_status
    `).run(
      cleanString(record.id, 80),
      cleanInt(record.startedAt) ?? Date.now(),
      cleanInt(record.endedAt),
      cleanInt(record.durationMs),
      cleanInt(record.status),
      cleanString(record.outcome, 32),
      cleanString(record.endpoint, 120) ?? '/v1/chat/completions',
      cleanString(record.sessionId, 120),
      cleanString(record.parentSessionId, 120),
      cleanString(record.model, 120),
      cleanBool(record.stream),
      cleanString(record.userAgent, 160),
      cleanString(record.keyId, 80),
      JSON.stringify(keyIds),
      cleanInt(record.attempts) ?? 0,
      cleanInt(record.retries) ?? 0,
      cleanInt(record.hedgedAttempts) ?? 0,
      cleanInt(usage.promptTokens),
      cleanInt(usage.completionTokens),
      cleanInt(usage.totalTokens),
      cleanInt(usage.reasoningTokens),
      cleanInt(usage.cachedTokens),
      cleanInt(record.ttftMs),
      cleanInt(record.generationMs),
      cleanInt(record.streamMs),
      cleanNumber(record.tps),
      cleanNumber(record.streamTps),
      cleanString(failure.kind, 64),
      cleanString(failure.code, 64),
      cleanInt(failure.status),
    );
  }

  recordAttempt(record) {
    if (this.closed) return;
    const requestId = cleanString(record.requestId, 80);
    const attemptIndex = cleanInt(record.attemptIndex);
    if (!requestId || attemptIndex == null) return;
    this.db.prepare(`
      INSERT INTO attempts (
        request_id, attempt_index, key_id, hedged, started_at, ended_at,
        duration_ms, headers_ms, outcome, result_kind, status,
        failure_kind, failure_code, ttft_ms, generation_ms, stream_ms,
        completion_tokens, winner, hedge_idle_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id, attempt_index) DO UPDATE SET
        key_id = excluded.key_id,
        hedged = excluded.hedged,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        duration_ms = excluded.duration_ms,
        headers_ms = excluded.headers_ms,
        outcome = excluded.outcome,
        result_kind = excluded.result_kind,
        status = excluded.status,
        failure_kind = excluded.failure_kind,
        failure_code = excluded.failure_code,
        ttft_ms = excluded.ttft_ms,
        generation_ms = excluded.generation_ms,
        stream_ms = excluded.stream_ms,
        completion_tokens = excluded.completion_tokens,
        winner = excluded.winner,
        hedge_idle_ms = excluded.hedge_idle_ms
    `).run(
      requestId,
      attemptIndex,
      cleanString(record.keyId, 80),
      cleanBool(record.hedged),
      cleanInt(record.startedAt),
      cleanInt(record.endedAt),
      cleanInt(record.durationMs),
      cleanInt(record.headersMs),
      cleanString(record.outcome, 32),
      cleanString(record.resultKind, 48),
      cleanInt(record.status),
      cleanString(record.failureKind, 64),
      cleanString(record.failureCode, 64),
      cleanInt(record.ttftMs),
      cleanInt(record.generationMs),
      cleanInt(record.streamMs),
      cleanInt(record.completionTokens),
      cleanBool(record.winner),
      cleanInt(record.hedgeIdleMs),
    );
  }

  recordEvent(event) {
    if (this.closed) return;
    const type = cleanString(event.type, 64);
    if (!type) return;
    let data = null;
    if (event.data !== undefined && event.data !== null) {
      try {
        const serialized = JSON.stringify(sanitizeEventData(event.data));
        data = serialized.length > 4000 ? serialized.slice(0, 4000) : serialized;
      } catch {
        data = null;
      }
    }
    this.db.prepare(`
      INSERT INTO events (request_id, at, type, key_id, attempt_index, data)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      cleanString(event.requestId, 80),
      cleanInt(event.at) ?? Date.now(),
      type,
      cleanString(event.keyId, 80),
      cleanInt(event.attemptIndex),
      data,
    );
  }

  queryRequests({
    limit = 50,
    offset = 0,
    since = null,
    until = null,
    outcome = null,
    keyId = null,
    sessionId = null,
    model = null,
    stream = null,
  } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const where = [];
    const params = [];
    if (Number.isFinite(since)) {
      where.push('r.started_at >= ?');
      params.push(since);
    }
    if (Number.isFinite(until)) {
      where.push('r.started_at <= ?');
      params.push(until);
    }
    if (outcome) {
      where.push('r.outcome = ?');
      params.push(String(outcome));
    }
    if (keyId) {
      where.push('(r.key_id = ? OR EXISTS (SELECT 1 FROM attempts a WHERE a.request_id = r.id AND a.key_id = ?))');
      params.push(String(keyId), String(keyId));
    }
    if (sessionId) {
      where.push('r.session_id = ?');
      params.push(String(sessionId));
    }
    if (model) {
      where.push('r.model = ?');
      params.push(String(model));
    }
    if (stream === true || stream === false) {
      where.push('r.stream = ?');
      params.push(stream ? 1 : 0);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = this.db.prepare(`SELECT COUNT(*) AS count FROM requests r ${whereSql}`).get(...params)?.count ?? 0;
    const rows = this.db.prepare(`
      SELECT r.* FROM requests r
      ${whereSql}
      ORDER BY r.started_at DESC, r.id DESC
      LIMIT ? OFFSET ?
    `).all(...params, safeLimit, safeOffset);
    return {
      total: Number(total),
      limit: safeLimit,
      offset: safeOffset,
      requests: rows.map(normalizeRequestRow),
    };
  }

  getRequest(id) {
    const requestRow = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(String(id));
    if (!requestRow) return null;
    const attempts = this.db.prepare(
      'SELECT * FROM attempts WHERE request_id = ? ORDER BY attempt_index ASC',
    ).all(String(id)).map(normalizeAttemptRow);
    const events = this.db.prepare(
      'SELECT * FROM events WHERE request_id = ? ORDER BY at ASC, id ASC',
    ).all(String(id)).map(normalizeEventRow);
    return {
      request: normalizeRequestRow(requestRow),
      attempts,
      events,
    };
  }

  summary({ windowMs = 24 * 60 * 60 * 1000, since = null, until = null } = {}) {
    const endAt = Number.isFinite(until) ? until : Date.now();
    const startAt = Number.isFinite(since)
      ? since
      : Number.isFinite(windowMs) && windowMs > 0
        ? endAt - windowMs
        : 0;

    const requests = this.db.prepare(`
      SELECT id, started_at, outcome, key_id, attempts, retries, hedged_attempts,
             prompt_tokens, completion_tokens, ttft_ms, generation_ms, stream_ms,
             tps, stream_tps, failure_kind, failure_code, failure_status
      FROM requests
      WHERE started_at >= ? AND started_at <= ?
    `).all(startAt, endAt);

    const attempts = this.db.prepare(`
      SELECT a.* FROM attempts a
      JOIN requests r ON r.id = a.request_id
      WHERE r.started_at >= ? AND r.started_at <= ?
    `).all(startAt, endAt);

    const events = this.db.prepare(`
      SELECT type, data FROM events
      WHERE at >= ? AND at <= ?
    `).all(startAt, endAt);

    const completed = requests.filter((row) => row.outcome === 'completed').length;
    const failed = requests.filter((row) => row.outcome === 'failed').length;
    const aborted = requests.filter((row) => row.outcome === 'aborted').length;
    const failureKinds = {};
    const failureCodes = {};
    const failureStatuses = {};
    for (const row of requests) {
      if (row.outcome !== 'failed') continue;
      const kind = row.failure_kind || 'unknown';
      failureKinds[kind] = (failureKinds[kind] || 0) + 1;
      if (row.failure_code) failureCodes[row.failure_code] = (failureCodes[row.failure_code] || 0) + 1;
      if (row.failure_status != null) {
        const key = String(row.failure_status);
        failureStatuses[key] = (failureStatuses[key] || 0) + 1;
      }
    }

    const retryableAttempts = attempts.filter((row) => !row.hedged && row.failure_kind);
    const retryKinds = {};
    for (const row of retryableAttempts) {
      retryKinds[row.failure_kind] = (retryKinds[row.failure_kind] || 0) + 1;
    }

    const hedgedAttempts = attempts.filter((row) => row.hedged);
    const hedgedWins = hedgedAttempts.filter((row) => row.winner).length;
    const hedgeLosses = hedgedAttempts.filter((row) => row.outcome === 'cancelled').length;
    const hedgeIdleValues = hedgedAttempts
      .map((row) => row.hedge_idle_ms)
      .filter((value) => typeof value === 'number' && Number.isFinite(value));

    const eventCounts = {};
    const suppressed = { concurrent: 0, rate: 0 };
    for (const row of events) {
      eventCounts[row.type] = (eventCounts[row.type] || 0) + 1;
      if (row.type === 'hedge_suppressed' && row.data) {
        try {
          const data = JSON.parse(row.data);
          if (data.reason === 'concurrent') suppressed.concurrent++;
          if (data.reason === 'rate') suppressed.rate++;
        } catch {
          // Ignore malformed diagnostic payloads.
        }
      }
    }

    const ttftValues = requests
      .map((row) => row.ttft_ms)
      .filter((value) => typeof value === 'number' && Number.isFinite(value));
    const tpsValues = requests
      .map((row) => row.tps)
      .filter((value) => typeof value === 'number' && Number.isFinite(value));
    const streamTpsValues = requests
      .map((row) => row.stream_tps)
      .filter((value) => typeof value === 'number' && Number.isFinite(value));

    const keyMap = new Map();
    const ensureKey = (id) => {
      const key = id || 'unknown';
      if (!keyMap.has(key)) {
        keyMap.set(key, {
          id: key,
          attempts: 0,
          wins: 0,
          failures: 0,
          cancellations: 0,
          tokens: 0,
          tpsValues: [],
          streamTpsValues: [],
          ttftValues: [],
        });
      }
      return keyMap.get(key);
    };
    for (const row of attempts) {
      const entry = ensureKey(row.key_id);
      entry.attempts++;
      if (row.winner) entry.wins++;
      if (row.failure_kind) entry.failures++;
      if (row.outcome === 'cancelled') entry.cancellations++;
      if (typeof row.completion_tokens === 'number') entry.tokens += row.completion_tokens;
    }
    for (const row of requests) {
      if (!row.key_id) continue;
      const entry = ensureKey(row.key_id);
      if (typeof row.ttft_ms === 'number') entry.ttftValues.push(row.ttft_ms);
      if (typeof row.tps === 'number') entry.tpsValues.push(row.tps);
      if (typeof row.stream_tps === 'number') entry.streamTpsValues.push(row.stream_tps);
    }
    const keys = [...keyMap.values()].map((entry) => {
      const ttft = percentileSummary(entry.ttftValues);
      const avgTps = entry.tpsValues.length
        ? round1(entry.tpsValues.reduce((acc, value) => acc + value, 0) / entry.tpsValues.length)
        : null;
      const avgStreamTps = entry.streamTpsValues.length
        ? round1(entry.streamTpsValues.reduce((acc, value) => acc + value, 0) / entry.streamTpsValues.length)
        : null;
      return {
        id: entry.id,
        attempts: entry.attempts,
        wins: entry.wins,
        failures: entry.failures,
        cancellations: entry.cancellations,
        tokens: entry.tokens,
        ttftCount: ttft.count,
        ttftP50Ms: ttft.p50Ms,
        ttftP95Ms: ttft.p95Ms,
        avgTps,
        avgStreamTps,
      };
    }).sort((a, b) => b.attempts - a.attempts || a.id.localeCompare(b.id));

    return {
      windowMs: Number.isFinite(windowMs) ? windowMs : null,
      since: startAt,
      until: endAt,
      requests: {
        total: requests.length,
        completed,
        failed,
        aborted,
        successRate: requests.length ? round1((completed / requests.length) * 100) : null,
      },
      attempts: {
        total: attempts.length,
        hedged: hedgedAttempts.length,
        successes: attempts.filter((row) => row.winner).length,
        retryableFailures: retryableAttempts.length,
        cancelled: attempts.filter((row) => row.outcome === 'cancelled').length,
      },
      retries: {
        total: eventCounts.retry || retryableAttempts.length,
        byKind: retryKinds,
      },
      hedges: {
        launches: hedgedAttempts.length,
        wins: hedgedWins,
        losses: hedgeLosses,
        winRate: hedgedAttempts.length ? round1((hedgedWins / hedgedAttempts.length) * 100) : null,
        suppressedConcurrent: suppressed.concurrent,
        suppressedRate: suppressed.rate,
        idleMs: percentileSummary(hedgeIdleValues),
      },
      failures: {
        total: failed,
        byKind: failureKinds,
        byCode: failureCodes,
        byStatus: failureStatuses,
      },
      ttft: percentileSummary(ttftValues),
      tps: {
        avg: tpsValues.length
          ? round1(tpsValues.reduce((acc, value) => acc + value, 0) / tpsValues.length)
          : null,
        streamAvg: streamTpsValues.length
          ? round1(streamTpsValues.reduce((acc, value) => acc + value, 0) / streamTpsValues.length)
          : null,
        completionTokens: requests.reduce((acc, row) => acc + (row.completion_tokens || 0), 0),
      },
      keys,
      events: eventCounts,
    };
  }

  prune(retentionDays, now = Date.now()) {
    if (this.closed || !Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
    const countRow = this.db.prepare('SELECT COUNT(*) AS count FROM requests WHERE started_at < ?').get(cutoff);
    const count = Number(countRow?.count || 0);
    if (count === 0) return 0;
    this.db.exec('BEGIN');
    try {
      this.db.prepare(
        'DELETE FROM events WHERE request_id IN (SELECT id FROM requests WHERE started_at < ?)',
      ).run(cutoff);
      this.db.prepare(
        'DELETE FROM attempts WHERE request_id IN (SELECT id FROM requests WHERE started_at < ?)',
      ).run(cutoff);
      this.db.prepare('DELETE FROM requests WHERE started_at < ?').run(cutoff);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return count;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore double-close / shutdown races.
    }
  }
}
