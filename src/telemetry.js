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
    usage: record.usage ? { ...record.usage } : null,
  };
}

function cleanNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = cleanNumber(raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokens);
  const completion = cleanNumber(raw.completion_tokens ?? raw.output_tokens ?? raw.completionTokens);
  const total = cleanNumber(raw.total_tokens ?? raw.totalTokens) ?? (
    prompt != null || completion != null ? (prompt ?? 0) + (completion ?? 0) : null
  );
  if (prompt == null && completion == null && total == null) return null;
  const reasoning = cleanNumber(
    raw.completion_tokens_details?.reasoning_tokens ??
    raw.reasoning_tokens ??
    raw.output_tokens_details?.reasoning_tokens ??
    raw.reasoningTokens,
  ) ?? 0;
  const cached = cleanNumber(
    raw.prompt_tokens_details?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    raw.input_tokens_details?.cached_tokens ??
    raw.cachedTokens,
  ) ?? 0;
  return {
    promptTokens: prompt ?? 0,
    completionTokens: completion ?? 0,
    totalTokens: total ?? 0,
    reasoningTokens: reasoning,
    cachedTokens: cached,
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
      usage: null,
      tps: null,
      ttftMs: null,
      generationMs: null,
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

  setUsage(id, patch = {}) {
    const record = this.active.get(id);
    if (!record) return null;
    const usage = normalizeUsage(patch.usage);
    if (usage) record.usage = usage;
    if (Number.isFinite(patch.ttftMs)) record.ttftMs = Math.max(0, Math.round(patch.ttftMs));
    if (Number.isFinite(patch.generationMs)) record.generationMs = Math.max(1, Math.round(patch.generationMs));
    const completion = record.usage?.completionTokens || 0;
    if (completion > 0 && record.generationMs > 0) {
      record.tps = Math.round((completion / (record.generationMs / 1000)) * 10) / 10;
    } else if (Number.isFinite(patch.tps)) {
      record.tps = Math.round(patch.tps * 10) / 10;
    }
    return record;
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

  snapshot({ limit = 40, now = Date.now() } = {}) {
    const safeLimit = Math.max(0, Math.min(Number(limit) || 0, this.maxRecent));
    const windowMs = 60_000;
    let sampleCount = 0;
    let completionTokens = 0;
    let generationMs = 0;
    for (const record of this.recent) {
      if (!record.usage || !record.generationMs || record.generationMs <= 0) continue;
      if ((record.endedAt || 0) < now - windowMs) continue;
      sampleCount++;
      completionTokens += record.usage.completionTokens || 0;
      generationMs += record.generationMs;
    }
    const lastTps = this.recent.find((record) => typeof record.tps === 'number')?.tps ?? null;
    const tps = {
      windowMs,
      sampleCount,
      completionTokens,
      avg: completionTokens > 0 && generationMs > 0
        ? Math.round((completionTokens / (generationMs / 1000)) * 10) / 10
        : null,
      last: lastTps,
    };
    return {
      counts: {
        active: this.active.size,
        ...this.totals,
      },
      tps,
      active: [...this.active.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .map(copyRecord),
      recent: this.recent.slice(0, safeLimit).map(copyRecord),
    };
  }
}
