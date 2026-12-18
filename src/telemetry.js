/**
 * In-memory request telemetry for the Rerouter dashboard.
 *
 * Only request metadata is kept here: session id (from the x-opencode-session
 * header), model name, timing, status, attempts and key ids. Prompts, request
 * bodies, authorization headers and API keys are never stored.
 */
const MAX_STRING = 180;

function clean(value, max = MAX_STRING) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function copyRecord(record) {
  return {
    ...record,
    keyIds: [...record.keyIds],
  };
}

export class Telemetry {
  constructor({ maxRecent = 80, maxActive = 500 } = {}) {
    this.maxRecent = maxRecent;
    this.maxActive = maxActive;
    this.active = new Map();
    this.recent = [];
    this.seq = 0;
    this.totals = { finished: 0, completed: 0, failed: 0, aborted: 0 };
  }

  start(info = {}) {
    const now = Number.isFinite(info.startedAt) ? info.startedAt : Date.now();
    const id = `req_${now.toString(36)}_${(++this.seq).toString(36)}`;
    const record = {
      id,
      startedAt: now,
      endedAt: null,
      durationMs: null,
      status: null,
      outcome: null,
      phase: 'queued',
      endpoint: '/v1/chat/completions',
      sessionId: clean(info.sessionId, 120),
      model: clean(info.model, 120),
      stream: info.stream === true,
      userAgent: clean(info.userAgent, 160),
      keyId: null,
      keyIds: [],
      attempts: 0,
      retries: 0,
    };

    this.active.set(id, record);
    // Keep memory bounded even if callers forget to finish a record.
    if (this.active.size > this.maxActive) {
      const oldest = this.active.keys().next().value;
      this.active.delete(oldest);
    }
    return id;
  }

  update(id, patch = {}) {
    const record = this.active.get(id);
    if (!record) return null;
    for (const field of ['phase', 'model', 'stream', 'status', 'outcome']) {
      if (field in patch) record[field] = patch[field];
    }
    return record;
  }

  attempt(id, keyId) {
    const record = this.active.get(id);
    if (!record) return;
    record.attempts++;
    record.retries = Math.max(0, record.attempts - 1);
    record.phase = 'connecting';
    const cleanedKey = clean(keyId, 80);
    if (cleanedKey) {
      record.keyId = cleanedKey;
      if (!record.keyIds.includes(cleanedKey)) record.keyIds.push(cleanedKey);
    }
  }

  phase(id, phase) {
    this.update(id, { phase });
  }

  finish(id, patch = {}) {
    const record = this.active.get(id);
    if (!record) return null;
    this.active.delete(id);

    for (const field of ['status', 'outcome']) {
      if (field in patch) record[field] = patch[field];
    }
    const endedAt = Number.isFinite(patch.endedAt) ? patch.endedAt : Date.now();
    record.endedAt = endedAt;
    record.durationMs = Math.max(0, endedAt - record.startedAt);
    if (!record.outcome) {
      record.outcome =
        record.status >= 200 && record.status < 300 ? 'completed' : 'failed';
    }
    record.phase = null;

    this.totals.finished++;
    if (record.outcome === 'completed') this.totals.completed++;
    else if (record.outcome === 'aborted') this.totals.aborted++;
    else this.totals.failed++;

    this.recent.unshift(copyRecord(record));
    if (this.recent.length > this.maxRecent) this.recent.length = this.maxRecent;
    return record;
  }

  snapshot({ limit = 40 } = {}) {
    const safeLimit = Math.max(0, Math.min(Number(limit) || 0, this.maxRecent));
    return {
      counts: {
        active: this.active.size,
        ...this.totals,
      },
      active: [...this.active.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .map(copyRecord),
      recent: this.recent.slice(0, safeLimit).map(copyRecord),
    };
  }
}
