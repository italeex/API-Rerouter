/**
 * In-memory request telemetry for the Rerouter dashboard.
 *
 * Only request metadata is kept here: session id (from the x-opencode-session-id
 * header, the real session id including subagent sessions), parent session id
 * (from x-opencode-parent-session-id), model name, timing, status, attempts,
 * token usage and key ids. Prompts, request bodies, authorization headers and
 * API keys are never stored.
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

function copyAttempt(detail) {
  return { ...detail };
}

function copyRecord(record) {
  return {
    ...record,
    keyIds: [...record.keyIds],
    usage: record.usage ? { ...record.usage } : null,
    failure: record.failure ? { ...record.failure } : null,
    attemptDetails: (record.attemptDetails || []).map(copyAttempt),
  };
}

function cleanNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function percentile(values, p) {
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

function cleanFailure(failure) {
  if (!failure || typeof failure !== 'object') return null;
  return {
    kind: clean(failure.kind, 64),
    code: clean(failure.code, 64),
    status: cleanNumber(failure.status),
  };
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
  constructor({ maxRecent = 200, maxActive = 500 } = {}) {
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
      parentSessionId: clean(info.parentSessionId, 120),
      model: clean(info.model, 120),
      stream: info.stream === true,
      userAgent: clean(info.userAgent, 160),
      keyId: null,
      keyIds: [],
      attempts: 0,
      retries: 0,
      hedgedAttempts: 0,
      attemptDetails: [],
      failure: null,
      usage: null,
      tps: null,
      ttftMs: null,
      generationMs: null,
      streamMs: null,
      streamTps: null,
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

  attempt(id, keyId, details = {}) {
    const record = this.active.get(id);
    if (!record) return null;
    record.attempts++;
    record.retries = Math.max(0, record.attempts - 1);
    record.phase = 'connecting';
    const cleanedKey = clean(keyId, 80);
    if (cleanedKey) {
      record.keyId = cleanedKey;
      if (!record.keyIds.includes(cleanedKey)) record.keyIds.push(cleanedKey);
    }
    const detail = {
      index: record.attempts,
      keyId: cleanedKey,
      hedged: details.hedged === true,
      startedAt: Number.isFinite(details.startedAt) ? details.startedAt : Date.now(),
      endedAt: null,
      durationMs: null,
      outcome: null,
      resultKind: null,
      status: null,
      failureKind: null,
      failureCode: null,
      ttftMs: null,
      generationMs: null,
      streamMs: null,
      completionTokens: null,
      winner: false,
      hedgeIdleMs: Number.isFinite(details.hedgeIdleMs) ? Math.max(0, Math.round(details.hedgeIdleMs)) : null,
    };
    if (detail.hedged) record.hedgedAttempts++;
    record.attemptDetails.push(detail);
    return detail;
  }

  updateAttempt(id, attemptIndex, patch = {}) {
    const record = this.active.get(id);
    if (!record) return null;
    const detail = record.attemptDetails.find((item) => item.index === attemptIndex);
    if (!detail) return null;
    for (const field of [
      'endedAt', 'durationMs', 'outcome', 'resultKind', 'status',
      'failureKind', 'failureCode', 'ttftMs', 'generationMs', 'streamMs',
      'completionTokens', 'hedgeIdleMs',
    ]) {
      if (field in patch) {
        const value = patch[field];
        detail[field] = typeof value === 'number' && field !== 'endedAt'
          ? Math.max(0, Math.round(value))
          : value;
      }
    }
    if (patch.winner === true) detail.winner = true;
    if (detail.keyId && !record.keyIds.includes(detail.keyId)) record.keyIds.push(detail.keyId);
    return detail;
  }

  setFailure(id, failure) {
    const record = this.active.get(id);
    if (!record) return null;
    record.failure = cleanFailure(failure);
    return record;
  }

  setKey(id, keyId) {
    const record = this.active.get(id);
    if (!record) return;
    const cleanedKey = clean(keyId, 80);
    if (!cleanedKey) return;
    record.keyId = cleanedKey;
    if (!record.keyIds.includes(cleanedKey)) record.keyIds.push(cleanedKey);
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
    if (Number.isFinite(patch.streamMs) && patch.streamMs > 0) {
      record.streamMs = Math.max(1, Math.round(patch.streamMs));
    }
    const completion = record.usage?.completionTokens || 0;
    if (completion > 0 && record.generationMs > 0) {
      record.tps = Math.round((completion / (record.generationMs / 1000)) * 10) / 10;
    } else if (Number.isFinite(patch.tps)) {
      record.tps = Math.round(patch.tps * 10) / 10;
    }
    if (completion > 0 && record.streamMs > 0) {
      record.streamTps = Math.round((completion / (record.streamMs / 1000)) * 10) / 10;
    } else if (Number.isFinite(patch.streamTps)) {
      record.streamTps = Math.round(patch.streamTps * 10) / 10;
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
    if (patch.failure) record.failure = cleanFailure(patch.failure);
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
    return copyRecord(record);
  }

  snapshot({ limit = 40, now = Date.now() } = {}) {
    const safeLimit = Math.max(0, Math.min(Number(limit) || 0, this.maxRecent));
    const windowMs = 60_000;
    const windowStart = now - windowMs;
    const round = (value) => Math.round(value * 10) / 10;
    let sampleCount = 0;
    let completionTokens = 0;
    let generationMs = 0;
    let tokensInWindow = 0;
    let overlapTotalMs = 0;
    let earliestStart = Infinity;

    let streamSampleCount = 0;
    let streamCompletionTokens = 0;
    let streamGenerationMs = 0;
    let streamTokensInWindow = 0;
    let streamOverlapTotalMs = 0;
    let streamEarliestStart = Infinity;

    const byKey = new Map();
    const ttftValues = [];
    const ttftByKey = new Map();

    const ensureKey = (id) => {
      if (!byKey.has(id)) {
        byKey.set(id, {
          tokens: 0,
          overlapMs: 0,
          requests: 0,
          streamTokens: 0,
          streamOverlapMs: 0,
          streamRequests: 0,
          ttftValues: [],
        });
      }
      return byKey.get(id);
    };

    for (const record of this.recent) {
      const endedAt = record.endedAt || 0;
      if (endedAt < windowStart) continue;

      if (typeof record.ttftMs === 'number' && Number.isFinite(record.ttftMs)) {
        ttftValues.push(record.ttftMs);
        if (record.keyId) {
          if (!ttftByKey.has(record.keyId)) ttftByKey.set(record.keyId, []);
          ttftByKey.get(record.keyId).push(record.ttftMs);
        }
      }

      if (!record.usage || !record.generationMs || record.generationMs <= 0) continue;
      const tokens = record.usage.completionTokens || 0;
      sampleCount++;
      completionTokens += tokens;
      generationMs += record.generationMs;

      const genStart = endedAt - record.generationMs;
      const overlapStart = Math.max(genStart, windowStart);
      const overlapEnd = Math.min(endedAt, now);
      const overlapMs = Math.max(0, overlapEnd - overlapStart);

      if (overlapMs > 0) {
        earliestStart = Math.min(earliestStart, overlapStart);
        overlapTotalMs += overlapMs;
        const weightedTokens = tokens * (overlapMs / record.generationMs);
        tokensInWindow += weightedTokens;
        if (record.keyId) {
          const entry = ensureKey(record.keyId);
          entry.tokens += weightedTokens;
          entry.overlapMs += overlapMs;
          entry.requests++;
        }
      }

      if (record.streamMs > 0 && typeof record.streamTps === 'number') {
        streamSampleCount++;
        streamCompletionTokens += tokens;
        streamGenerationMs += record.streamMs;
        const streamStart = endedAt - record.streamMs;
        const streamOverlapStart = Math.max(streamStart, windowStart);
        const streamOverlapEnd = Math.min(endedAt, now);
        const streamOverlapMs = Math.max(0, streamOverlapEnd - streamOverlapStart);
        if (streamOverlapMs > 0) {
          streamEarliestStart = Math.min(streamEarliestStart, streamOverlapStart);
          streamOverlapTotalMs += streamOverlapMs;
          const weightedStreamTokens = tokens * (streamOverlapMs / record.streamMs);
          streamTokensInWindow += weightedStreamTokens;
          if (record.keyId) {
            const entry = ensureKey(record.keyId);
            entry.streamTokens += weightedStreamTokens;
            entry.streamOverlapMs += streamOverlapMs;
            entry.streamRequests++;
          }
        }
      }
    }

    // Attach TTFT samples to every key, including keys without usage data.
    for (const [keyId, values] of ttftByKey.entries()) {
      const entry = ensureKey(keyId);
      entry.ttftValues = values;
    }

    const observedMs = earliestStart === Infinity
      ? 0
      : Math.min(windowMs, Math.max(1000, now - earliestStart));
    const observedSec = observedMs / 1000;
    const avg = completionTokens > 0 && generationMs > 0
      ? round(completionTokens / (generationMs / 1000))
      : null;
    const aggregate = observedSec > 0 && tokensInWindow > 0
      ? round(tokensInWindow / observedSec)
      : null;
    const concurrency = observedSec > 0 && overlapTotalMs > 0
      ? round(overlapTotalMs / observedMs)
      : null;

    const streamObservedMs = streamEarliestStart === Infinity
      ? 0
      : Math.min(windowMs, Math.max(1000, now - streamEarliestStart));
    const streamObservedSec = streamObservedMs / 1000;
    const streamAvg = streamCompletionTokens > 0 && streamGenerationMs > 0
      ? round(streamCompletionTokens / (streamGenerationMs / 1000))
      : null;
    const streamAggregate = streamObservedSec > 0 && streamTokensInWindow > 0
      ? round(streamTokensInWindow / streamObservedSec)
      : null;
    const streamConcurrency = streamObservedMs > 0 && streamOverlapTotalMs > 0
      ? round(streamOverlapTotalMs / streamObservedMs)
      : null;
    const lastStreamTps = this.recent.find((record) => typeof record.streamTps === 'number')?.streamTps ?? null;

    const keys = [...byKey.entries()]
      .map(([id, entry]) => {
        const ttftP50 = percentile(entry.ttftValues, 50);
        const ttftP95 = percentile(entry.ttftValues, 95);
        return {
          id,
          tps: observedSec > 0 ? round(entry.tokens / observedSec) : null,
          tokens: Math.round(entry.tokens),
          streams: observedSec > 0 ? round(entry.overlapMs / observedMs) : null,
          requests: entry.requests,
          streamTps: streamObservedSec > 0 && entry.streamTokens > 0
            ? round(entry.streamTokens / streamObservedSec)
            : null,
          streamTokens: Math.round(entry.streamTokens),
          streamRequests: entry.streamRequests,
          ttftP50Ms: ttftP50,
          ttftP95Ms: ttftP95,
          ttftSamples: entry.ttftValues.length,
          ttft: {
            count: entry.ttftValues.length,
            p50Ms: ttftP50,
            p95Ms: ttftP95,
          },
        };
      })
      .filter((entry) => entry.tokens > 0 || (entry.tps || 0) > 0 || entry.ttftSamples > 0)
      .sort((a, b) => (b.tps || 0) - (a.tps || 0) || a.id.localeCompare(b.id));

    const lastTps = this.recent.find((record) => typeof record.tps === 'number')?.tps ?? null;
    const ttft = {
      windowMs,
      count: ttftValues.length,
      p50Ms: percentile(ttftValues, 50),
      p95Ms: percentile(ttftValues, 95),
      keys: [...ttftByKey.entries()]
        .map(([id, values]) => ({
          id,
          count: values.length,
          p50Ms: percentile(values, 50),
          p95Ms: percentile(values, 95),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    };
    const tps = {
      windowMs,
      observedMs: Math.round(observedMs),
      sampleCount,
      completionTokens,
      avg,
      last: lastTps,
      aggregate,
      concurrency,
      activeKeys: keys.length,
      speedup: aggregate != null && avg != null && avg > 0 ? round(aggregate / avg) : null,
      endToEnd: {
        avg,
        last: lastTps,
        aggregate,
        concurrency,
        sampleCount,
        completionTokens,
        observedMs: Math.round(observedMs),
      },
      streamAvg,
      streamLast: lastStreamTps,
      streamAggregate,
      streamConcurrency,
      streamSampleCount,
      streamCompletionTokens,
      stream: {
        avg: streamAvg,
        last: lastStreamTps,
        aggregate: streamAggregate,
        concurrency: streamConcurrency,
        sampleCount: streamSampleCount,
        completionTokens: streamCompletionTokens,
        observedMs: Math.round(streamObservedMs),
      },
      ttft,
      keys,
    };
    return {
      counts: {
        active: this.active.size,
        ...this.totals,
      },
      tps,
      ttft,
      active: [...this.active.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .map(copyRecord),
      recent: this.recent.slice(0, safeLimit).map(copyRecord),
    };
  }
}
