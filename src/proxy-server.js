import http from 'node:http';
import { appendFileSync } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { pipeline } from 'node:stream/promises';
import { Telemetry, normalizeUsage } from './telemetry.js';

const RESPONSE_HEADER_ALLOWLIST = new Set([
  'content-type',
  'cache-control',
  'x-request-id',
  'request-id',
  'openai-version',
  'openai-processing-ms',
  'retry-after',
]);

export function parseRetryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;

  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.max(0, Math.round(Number.parseFloat(text) * 1000));
  }

  const dateMs = Date.parse(text);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - now);
  return null;
}

function extractRetryAfterFromBody(body) {
  if (!body || body.length === 0) return null;
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    const value = parsed?.error?.retry_after ?? parsed?.retry_after;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.max(0, Math.round(value * 1000));
    }
  } catch {
    // Non-JSON error body is fine; fall back to the default cooldown.
  }
  return null;
}

function pickResponseHeaders(upstreamHeaders) {
  const picked = {};
  if (!upstreamHeaders) return picked;
  for (const [name, value] of upstreamHeaders) {
    const lower = name.toLowerCase();
    if (
      RESPONSE_HEADER_ALLOWLIST.has(lower) ||
      lower.startsWith('x-ratelimit-') ||
      lower.startsWith('ratelimit-')
    ) {
      picked[lower] = value;
    }
  }
  return picked;
}

function openaiError(status, message, type = 'proxy_error', code = null) {
  return {
    error: {
      message,
      type,
      code,
      param: null,
      http_status: status,
    },
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    ...extraHeaders,
  });
  res.end(body);
}

function sendRawResponse(res, status, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const outHeaders = { ...headers };
  if (!outHeaders['content-type']) outHeaders['content-type'] = 'application/json; charset=utf-8';
  outHeaders['content-length'] = body ? body.length : 0;
  res.writeHead(status, outHeaders);
  res.end(body || undefined);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        fail(err);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, size));
    });
    req.on('error', fail);
    req.on('aborted', () => fail(Object.assign(new Error('Client aborted request'), { code: 'ECONNRESET' })));
  });
}

function respondWithFailure(res, failure, pool) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    const contentType = String(res.getHeader?.('content-type') || '');
    if (contentType.includes('text/event-stream')) {
      const payload = openaiError(
        failure?.status ?? 502,
        failure?.message || 'Upstream request failed',
        failure?.type || 'upstream_error',
        failure?.code ?? null,
      );
      try {
        res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
        res.end('data: [DONE]\n\n');
      } catch {
        res.destroy();
      }
    } else {
      res.destroy();
    }
    return;
  }

  const status = failure?.status ?? 502;
  const headers = { ...(failure?.headers ?? {}) };
  let body = failure?.body || null;

  if (status === 429) {
    const nextAt = pool.nextAvailableAt();
    const retryMs = Math.max(
      failure?.retryAfterMs ?? 0,
      Number.isFinite(nextAt) ? nextAt - Date.now() : 0,
      1000,
    );
    headers['retry-after'] = String(Math.max(1, Math.ceil(retryMs / 1000)));
  }

  if (!body || body.length === 0) {
    const payload = openaiError(
      status,
      failure?.message || 'Upstream request failed',
      failure?.type || 'upstream_error',
      failure?.code ?? null,
    );
    body = Buffer.from(JSON.stringify(payload));
  }

  sendRawResponse(res, status, body, headers);
}

export function createProxyStats() {
  return {
    startedAt: Date.now(),
    requests: 0,
    active: 0,
    completed: 0,
    failed: 0,
    aborted: 0,
    retries: 0,
    upstreamErrors: 0,
    repairedStreams: 0,
    hedgedAttempts: 0,
    hedgeWins: 0,
    hedgeLosses: 0,
    hedgeSuppressed: 0,
    hedgeSuppressedConcurrent: 0,
    hedgeSuppressedRate: 0,
    rateLimitedAttempts: 0,
    queueWaits: 0,
    emptyStreams: 0,
    timeouts: 0,
    networkErrors: 0,
    sseKeepalives: 0,
    tokens: {
      prompt: 0,
      completion: 0,
      reasoning: 0,
      cached: 0,
      total: 0,
    },
  };
}

const EMPTY_SSE_BUFFER_LIMIT_BYTES = 1024 * 1024;

function hasNonEmptyValue(value) {
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

function isMeaningfulSsePayload(payload) {
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return false;
  }
  const choices = Array.isArray(parsed?.choices) ? parsed.choices : [];
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object') continue;
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) return true;
    const part = choice.delta ?? choice.message;
    if (!part || typeof part !== 'object') continue;
    // Role and reasoning-only chunks arrive long before the answer. Buffer
    // them until real content/tool calls/finish_reason show up so a stream
    // that dies after reasoning can still fail over to another key silently.
    for (const key of ['content', 'refusal', 'tool_calls', 'function_call', 'audio']) {
      if (hasNonEmptyValue(part[key])) return true;
    }
  }
  return false;
}

/**
 * Observes SSE bytes while preserving them unchanged. Used before committing
 * an upstream streaming response to detect streams that end without producing
 * any content, reasoning, tool call or finish_reason (usage-only empties).
 */
function createSseInspector() {
  const decoder = new StringDecoder('utf8');
  let lineTail = '';
  let meaningful = false;

  function observeLine(line) {
    if (meaningful || !line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    if (isMeaningfulSsePayload(payload)) meaningful = true;
  }

  return {
    push(chunk) {
      if (meaningful) return true;
      lineTail += decoder.write(chunk);
      let index;
      while ((index = lineTail.indexOf('\n')) >= 0) {
        observeLine(lineTail.slice(0, index).replace(/\r$/, ''));
        lineTail = lineTail.slice(index + 1);
        if (meaningful) return true;
      }
      if (lineTail.length > 1024 * 1024) lineTail = lineTail.slice(-2048);
      return meaningful;
    },
    finish() {
      if (!meaningful) {
        lineTail += decoder.end();
        if (lineTail.trim()) observeLine(lineTail.trim().replace(/\r$/, ''));
      }
      return meaningful;
    },
  };
}

async function closeStreamIterator(iterator) {
  if (!iterator?.return) return;
  try {
    await iterator.return();
  } catch {
    // Upstream body is already closed or aborted.
  }
}

/**
 * Ensures a forwarded SSE response always ends with an OpenAI-compatible
 * terminal event: a choice with a non-null finish_reason followed by [DONE].
 * OpenCode's OpenAI Chat provider fails an entire turn with
 * "OpenAI Chat stream ended without finish_reason" when an upstream closes a
 * 200 SSE stream without that terminal chunk. Normal streams pass through
 * unchanged; only the missing terminal event(s) are synthesized.
 */
function createSseGuard({ model = null } = {}) {
  const decoder = new StringDecoder('utf8');
  let lineTail = '';
  let sawFinishReason = false;
  let sawDone = false;
  let injected = 0;
  const meta = { id: null, model: model || null, created: null };

  function syntheticFinishLine() {
    const payload = {
      id: meta.id || 'chatcmpl-rerouter',
      object: 'chat.completion.chunk',
      created: meta.created || Math.floor(Date.now() / 1000),
      model: meta.model || 'unknown',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    };
    return `data: ${JSON.stringify(payload)}\n\n`;
  }

  function processLine(line) {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
    let out = `${line}\n`;
    if (!clean.startsWith('data:')) return out;
    const payload = clean.slice(5).trim();
    if (!payload) return out;
    if (payload === '[DONE]') {
      if (!sawFinishReason) {
        out = syntheticFinishLine() + out;
        sawFinishReason = true;
        injected++;
      }
      sawDone = true;
      return out;
    }
    try {
      const parsed = JSON.parse(payload);
      if (typeof parsed?.id === 'string') meta.id = parsed.id;
      if (typeof parsed?.model === 'string') meta.model = parsed.model;
      if (typeof parsed?.created === 'number') meta.created = parsed.created;
      const choices = Array.isArray(parsed?.choices) ? parsed.choices : [];
      if (choices.some((choice) => choice && choice.finish_reason !== undefined && choice.finish_reason !== null)) {
        sawFinishReason = true;
      }
    } catch {
      // Non-JSON SSE payloads pass through untouched.
    }
    return out;
  }

  function processText(text) {
    let out = '';
    lineTail += text;
    let index;
    while ((index = lineTail.indexOf('\n')) >= 0) {
      const line = lineTail.slice(0, index);
      lineTail = lineTail.slice(index + 1);
      out += processLine(line);
    }
    return out;
  }

  const guard = new Transform({
    transform(chunk, encoding, callback) {
      const out = processText(decoder.write(chunk));
      if (out) this.push(Buffer.from(out, 'utf8'));
      callback();
    },
    flush(callback) {
      lineTail += decoder.end();
      let out = '';
      if (lineTail.length > 0) {
        const line = lineTail;
        lineTail = '';
        out += processLine(line);
      }
      if (!sawFinishReason) {
        out += syntheticFinishLine();
        sawFinishReason = true;
        injected++;
      }
      if (!sawDone) {
        out += 'data: [DONE]\n\n';
        sawDone = true;
      }
      if (out) this.push(Buffer.from(out, 'utf8'));
      callback();
    },
  });
  guard.summary = () => ({ injected, sawFinishReason, sawDone });
  return guard;
}

/**
 * Pass-through stream tap that observes the usage block in OpenAI-compatible
 * responses (JSON body or the final SSE chunk) without buffering or altering
 * the response bytes. Only usage counters are read; content is ignored.
 */
function createUsageTap(isEventStream) {
  const decoder = new StringDecoder('utf8');
  const maxRawChars = 2 * 1024 * 1024;
  let lineTail = '';
  let raw = '';
  let usage = null;
  let firstChunkAt = null;
  let lastChunkAt = null;

  function observeLine(line) {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]' || !payload.includes('usage')) return;
    try {
      const parsed = JSON.parse(payload);
      const next = normalizeUsage(parsed?.usage ?? parsed?.choices?.[0]?.usage);
      if (next) usage = next;
    } catch {
      // Ignore malformed partial lines.
    }
  }

  const tap = new Transform({
    transform(chunk, encoding, callback) {
      const at = Date.now();
      if (firstChunkAt === null) firstChunkAt = at;
      lastChunkAt = at;
      const text = decoder.write(chunk);
      if (isEventStream) {
        lineTail += text;
        let index;
        while ((index = lineTail.indexOf('\n')) >= 0) {
          observeLine(lineTail.slice(0, index).replace(/\r$/, ''));
          lineTail = lineTail.slice(index + 1);
        }
        if (lineTail.length > 1024 * 1024) lineTail = lineTail.slice(-2048);
      } else if (raw.length < maxRawChars) {
        raw += text.length > maxRawChars ? text.slice(0, maxRawChars - raw.length) : text;
      }
      callback(null, chunk);
    },
    flush(callback) {
      const at = Date.now();
      if (firstChunkAt === null) firstChunkAt = at;
      if (lastChunkAt === null) lastChunkAt = at;
      const rest = decoder.end();
      if (isEventStream) {
        lineTail += rest;
        if (lineTail.trim()) observeLine(lineTail.trim().replace(/\r$/, ''));
      } else if (!usage && raw) {
        try {
          const parsed = JSON.parse(raw + rest);
          usage = normalizeUsage(parsed?.usage);
        } catch {
          // Non-JSON responses simply carry no usage.
        }
      }
      callback();
    },
  });
  tap.summary = () => ({ usage, firstChunkAt, lastChunkAt });
  return tap;
}

function safeFailure(failure) {
  if (!failure || typeof failure !== 'object') return null;
  return {
    kind: typeof failure.kind === 'string' ? failure.kind : null,
    code: typeof failure.code === 'string' ? failure.code : null,
    status: Number.isFinite(failure.status) ? failure.status : null,
  };
}

export function createProxyServer({
  config,
  pool,
  fetchImpl = globalThis.fetch,
  telemetry = new Telemetry(),
  dashboard = null,
  history = null,
  stats = createProxyStats(),
}) {
  let draining = false;
  const hedgeBudget = {
    active: new Set(),
    launches: [],
    suppressedConcurrent: 0,
    suppressedRate: 0,
  };

  function pruneHedgeLaunches(now = Date.now()) {
    const cutoff = now - 60_000;
    while (hedgeBudget.launches.length > 0 && hedgeBudget.launches[0] < cutoff) {
      hedgeBudget.launches.shift();
    }
  }

  function checkHedgeBudget(now = Date.now()) {
    pruneHedgeLaunches(now);
    const maxConcurrentHedges = Number.isFinite(config.maxConcurrentHedges)
      ? Math.max(0, Math.floor(config.maxConcurrentHedges))
      : 2;
    const maxHedgesPerMinute = Number.isFinite(config.maxHedgesPerMinute)
      ? Math.max(0, Math.floor(config.maxHedgesPerMinute))
      : 30;
    if (maxConcurrentHedges === 0 || maxHedgesPerMinute === 0) {
      return { allowed: false, reason: 'disabled' };
    }
    if (hedgeBudget.active.size >= maxConcurrentHedges) {
      return { allowed: false, reason: 'concurrent' };
    }
    if (hedgeBudget.launches.length >= maxHedgesPerMinute) {
      return { allowed: false, reason: 'rate' };
    }
    return { allowed: true, reason: null };
  }

  function hedgeBudgetSnapshot(now = Date.now()) {
    pruneHedgeLaunches(now);
    return {
      active: hedgeBudget.active.size,
      launchesLastMinute: hedgeBudget.launches.length,
      maxConcurrentHedges: Number.isFinite(config.maxConcurrentHedges) ? config.maxConcurrentHedges : 2,
      maxHedgesPerMinute: Number.isFinite(config.maxHedgesPerMinute) ? config.maxHedgesPerMinute : 30,
      suppressedConcurrent: hedgeBudget.suppressedConcurrent,
      suppressedRate: hedgeBudget.suppressedRate,
    };
  }

  function beginDrain() {
    draining = true;
  }

  async function waitForIdle(timeoutMs = 15_000) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (stats.active > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return stats.active === 0;
  }

  function parseHistoryBounds(url, now = Date.now()) {
    const sinceRaw = url.searchParams.get('since');
    const untilRaw = url.searchParams.get('until');
    const windowRaw = url.searchParams.get('windowMs');
    const since = sinceRaw !== null && sinceRaw !== '' && Number.isFinite(Number(sinceRaw))
      ? Number(sinceRaw)
      : null;
    const until = untilRaw !== null && untilRaw !== '' && Number.isFinite(Number(untilRaw))
      ? Number(untilRaw)
      : now;
    const windowMs = windowRaw !== null && windowRaw !== '' && Number.isFinite(Number(windowRaw))
      ? Math.max(0, Number(windowRaw))
      : null;
    return { since, until, windowMs };
  }

  async function handleModels(req, res) {
    const key = pool.bestEffortPick();
    if (!key) {
      sendJson(res, 503, openaiError(503, 'No enabled keys available', 'no_keys'));
      return;
    }

    const attemptCtrl = new AbortController();
    let timedOut = false;
    const onClose = () => {
      if (!res.writableFinished) attemptCtrl.abort();
    };
    res.on('close', onClose);
    const timer = setTimeout(() => {
      timedOut = true;
      attemptCtrl.abort();
    }, config.headersTimeoutMs);

    try {
      const upstreamRes = await fetchImpl(`${config.upstreamBaseUrl}/models`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${key.apiKey}`,
          accept: req.headers.accept || 'application/json',
        },
        signal: attemptCtrl.signal,
      });
      clearTimeout(timer);
      const body = Buffer.from(await upstreamRes.arrayBuffer());
      sendRawResponse(res, upstreamRes.status, body, pickResponseHeaders(upstreamRes.headers));
    } catch (err) {
      clearTimeout(timer);
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      if (timedOut) {
        sendJson(res, 504, openaiError(504, 'Upstream /models headers timeout', 'upstream_timeout', 'timeout'));
      } else if (!attemptCtrl.signal.aborted) {
        sendJson(res, 502, openaiError(502, `Upstream /models failed: ${err?.message || err}`, 'upstream_error'));
      }
    } finally {
      clearTimeout(timer);
      res.off('close', onClose);
    }
  }

  async function handleChat(req, res, body) {
    stats.requests++;
    stats.active++;

    const abortCtrl = new AbortController();
    let clientGone = false;
    let completedOk = false;

    let requestMeta = {};
    try {
      const parsed = JSON.parse(body.toString('utf8'));
      if (parsed && typeof parsed === 'object') {
        requestMeta = {
          model: typeof parsed.model === 'string' ? parsed.model : null,
          stream: parsed.stream === true,
        };
        if (process.env.REROUTER_META_LOG) {
          try {
            appendFileSync(process.env.REROUTER_META_LOG, JSON.stringify({
              at: new Date().toISOString(),
              model: requestMeta.model,
              stream: parsed.stream,
              max_tokens: parsed.max_tokens ?? null,
              max_completion_tokens: parsed.max_completion_tokens ?? null,
              stream_options: parsed.stream_options ?? null,
              temperature: parsed.temperature ?? null,
              reasoning_effort: parsed.reasoning_effort ?? null,
              thinking: parsed.thinking ?? null,
              messageCount: Array.isArray(parsed.messages) ? parsed.messages.length : null,
              toolCount: Array.isArray(parsed.tools) ? parsed.tools.length : null,
            }) + '\n');
          } catch {
            // Diagnostics only.
          }
        }
      }
    } catch {
      // Non-JSON bodies are forwarded as-is; telemetry simply records no model.
    }
    const sessionIdHeader = req.headers['x-opencode-session-id'] ??
      req.headers['x-opencode-session'] ??
      req.headers['x-session-id'] ??
      null;
    const parentSessionIdHeader = req.headers['x-opencode-parent-session-id'] ??
      req.headers['x-parent-session-id'] ??
      null;
    const requestStartedAt = Date.now();
    const telemetryId = telemetry.start({
      startedAt: requestStartedAt,
      sessionId: sessionIdHeader,
      parentSessionId: parentSessionIdHeader,
      model: requestMeta.model,
      stream: requestMeta.stream,
      userAgent: req.headers['user-agent'] || null,
    });

    const recordEvent = (type, { keyId = null, attemptIndex = null, data = null } = {}) => {
      if (!history) return;
      try {
        history.recordEvent({
          requestId: telemetryId,
          at: Date.now(),
          type,
          keyId,
          attemptIndex,
          data,
        });
      } catch {
        // Diagnostics must never break request handling.
      }
    };

    const writeAttempt = (attempt, patch = {}) => {
      const previous = attempt.history || {};
      const next = { ...previous, ...patch };
      if (next.endedAt != null && patch.durationMs === undefined) {
        next.durationMs = Math.max(0, next.endedAt - attempt.attemptStarted);
      }
      if (attempt.headersMs != null && next.headersMs === undefined) {
        next.headersMs = attempt.headersMs;
      }
      attempt.history = next;
      telemetry.updateAttempt(telemetryId, attempt.index, {
        endedAt: next.endedAt,
        durationMs: next.durationMs,
        outcome: next.outcome,
        resultKind: next.resultKind,
        status: next.status,
        failureKind: next.failureKind,
        failureCode: next.failureCode,
        ttftMs: next.ttftMs,
        generationMs: next.generationMs,
        streamMs: next.streamMs,
        completionTokens: next.completionTokens,
        winner: next.winner === true,
      });
      if (history) {
        try {
          history.recordAttempt({
            requestId: telemetryId,
            attemptIndex: attempt.index,
            keyId: attempt.key.id,
            hedged: attempt.hedged,
            hedgeIdleMs: attempt.hedgeIdleMs,
            startedAt: attempt.attemptStarted,
            ...next,
          });
        } catch {
          // Diagnostics must never break request handling.
        }
      }
    };

    if (history) {
      try {
        history.startRequest({
          id: telemetryId,
          startedAt: requestStartedAt,
          endpoint: '/v1/chat/completions',
          sessionId: sessionIdHeader,
          parentSessionId: parentSessionIdHeader,
          model: requestMeta.model,
          stream: requestMeta.stream,
          userAgent: req.headers['user-agent'] || null,
          keyIds: [],
          attempts: 0,
          retries: 0,
          hedgedAttempts: 0,
        });
      } catch {
        // Diagnostics must never break request handling.
      }
    }

    const onClose = () => {
      if (!res.writableFinished) {
        clientGone = true;
        abortCtrl.abort();
      }
    };
    res.on('close', onClose);

    let sseSoftCommitted = false;
    const softCommitSse = (upstreamRes) => {
      if (res.writableEnded || res.destroyed) return false;
      if (!res.headersSent) {
        if (sseSoftCommitted) return false;
        const headers = pickResponseHeaders(upstreamRes.headers);
        if (!headers['content-type']) headers['content-type'] = 'text/event-stream; charset=utf-8';
        res.writeHead(upstreamRes.status || 200, headers);
        res.flushHeaders?.();
        sseSoftCommitted = true;
      }
      return true;
    };

    const queueDeadline = Date.now() + config.maxQueueWaitMs;
    const hedgeDelayMs = Number.isFinite(config.hedgeDelayMs) ? Math.max(0, config.hedgeDelayMs) : 8_000;
    const maxConcurrentAttempts = Math.max(
      1,
      Number.isFinite(config.maxConcurrentAttempts) ? config.maxConcurrentAttempts : 2,
    );
    let attempts = 0;
    let lastFailure = null;
    const attemptedKeyIds = new Set();

    const pickHedgeKey = () => pool.pickIdle(attemptedKeyIds, Date.now());

    const finalizeAttempt = (attempt, result = { kind: 'cancelled' }) => {
      if (attempt.historyFinalized) return;
      attempt.historyFinalized = true;
      const endedAt = Date.now();
      if (result.kind === 'cancelled') {
        writeAttempt(attempt, { endedAt, outcome: 'cancelled', resultKind: 'cancelled' });
        return;
      }
      if (result.kind === 'retryable') {
        const failure = safeFailure(result.failure) || {};
        writeAttempt(attempt, {
          endedAt,
          outcome: 'failed',
          resultKind: 'retryable',
          status: failure.status,
          failureKind: failure.kind,
          failureCode: failure.code,
        });
        recordEvent('attempt_failure', {
          keyId: attempt.key.id,
          attemptIndex: attempt.index,
          data: { ...failure, hedged: attempt.hedged },
        });
        return;
      }
      if (result.kind === 'client_error') {
        const status = Number.isFinite(result.status) ? result.status : null;
        writeAttempt(attempt, {
          endedAt,
          outcome: 'client_error',
          resultKind: 'client_error',
          status,
          failureKind: 'client_error',
          failureCode: status != null ? `http_${status}` : null,
        });
        recordEvent('client_error', {
          keyId: attempt.key.id,
          attemptIndex: attempt.index,
          data: { status },
        });
        return;
      }
      writeAttempt(attempt, { endedAt, outcome: 'completed', resultKind: result.kind });
    };

    const startAttempt = (key, { hedged = false, hedgeIdleMs = null } = {}) => {
      attempts++;
      attemptedKeyIds.add(key.id);
      if (attempts > 1) stats.retries++;
      if (hedged) stats.hedgedAttempts++;
      const attemptStarted = Date.now();
      const telemetryDetail = telemetry.attempt(telemetryId, key.id, {
        hedged,
        startedAt: attemptStarted,
        hedgeIdleMs,
      });
      const attemptIndex = telemetryDetail?.index ?? attempts;
      pool.acquire(key);
      if (hedged) {
        recordEvent('hedge_launch', {
          keyId: key.id,
          attemptIndex,
          data: {
            hedgeIdleMs: Number.isFinite(hedgeIdleMs) ? Math.round(hedgeIdleMs) : null,
            hedgeDelayMs,
            attempts,
          },
        });
      } else if (attempts > 1) {
        recordEvent('retry', {
          keyId: key.id,
          attemptIndex,
          data: { previousFailure: safeFailure(lastFailure) },
        });
      }

      const attemptCtrl = new AbortController();
      let cancelled = false;
      let released = false;
      let timer = null;
      let timedOut = false;
      const onParentAbort = () => attemptCtrl.abort();
      abortCtrl.signal.addEventListener('abort', onParentAbort, { once: true });

      const release = () => {
        if (released) return;
        released = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        abortCtrl.signal.removeEventListener('abort', onParentAbort);
        pool.release(key);
      };

      const isAborted = () => cancelled || abortCtrl.signal.aborted || clientGone;

      const attempt = {
        key,
        index: attemptIndex,
        hedged,
        hedgeIdleMs,
        attemptStarted,
        lastActivityAt: attemptStarted,
        headersMs: null,
        settled: false,
        result: null,
        history: {
          startedAt: attemptStarted,
          outcome: null,
          resultKind: null,
          status: null,
          winner: false,
        },
        cancel() {
          if (cancelled) return;
          cancelled = true;
          attemptCtrl.abort();
        },
        release,
        promise: null,
      };
      writeAttempt(attempt, {});
      if (hedged) {
        hedgeBudget.active.add(attempt);
        hedgeBudget.launches.push(attemptStarted);
        pruneHedgeLaunches(attemptStarted);
      }

      const rawPromise = (async () => {
        timer = setTimeout(() => {
          timedOut = true;
          attemptCtrl.abort();
        }, config.headersTimeoutMs);

        let upstreamRes;
        try {
          upstreamRes = await fetchImpl(`${config.upstreamBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${key.apiKey}`,
              'content-type': req.headers['content-type'] || 'application/json',
              accept: req.headers.accept || '*/*',
            },
            body,
            signal: attemptCtrl.signal,
          });
        } catch (err) {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          const latencyMs = Date.now() - attemptStarted;
          if (isAborted()) {
            release();
            return { kind: 'cancelled' };
          }
          pool.markNetworkError(key, config.serverErrorCooldownMs, latencyMs);
          release();
          stats.upstreamErrors++;
          return {
            kind: 'retryable',
            failure: timedOut ? {
              kind: 'timeout',
              status: 504,
              message: 'Upstream headers timeout',
              type: 'upstream_timeout',
              code: 'timeout',
            } : {
              kind: 'network',
              status: 502,
              message: `Upstream request failed: ${err?.message || err}`,
              type: 'upstream_error',
              code: 'network_error',
            },
          };
        }

        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        const latencyMs = Date.now() - attemptStarted;
        attempt.headersMs = latencyMs;
        attempt.lastActivityAt = Date.now();

        if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
          const contentType = upstreamRes.headers.get('content-type') || '';
          const isEventStream = contentType.includes('text/event-stream');

          if (isEventStream) {
            // Buffer role/reasoning/usage-only preamble until real content,
            // tool calls or finish_reason arrive. A broken preamble can then
            // fail over to another key before any bytes reach the client.
            const iterator = upstreamRes.body?.[Symbol.asyncIterator]?.() ?? null;
            const inspector = createSseInspector();
            const buffered = [];
            let bufferedBytes = 0;
            let usable = false;
            timer = setTimeout(() => {
              timedOut = true;
              attemptCtrl.abort();
            }, config.headersTimeoutMs);

            const keepaliveMs = Number.isFinite(config.sseKeepaliveMs)
              ? Math.max(0, config.sseKeepaliveMs)
              : 15_000;
            let keepaliveTimer = null;
            let keepaliveLogged = false;
            const stopKeepalive = () => {
              if (keepaliveTimer) {
                clearInterval(keepaliveTimer);
                keepaliveTimer = null;
              }
            };
            if (keepaliveMs > 0) {
              keepaliveTimer = setInterval(() => {
                if (res.writableEnded || res.destroyed || isAborted()) return;
                if (!softCommitSse(upstreamRes)) return;
                try {
                  res.write(': keepalive\n\n');
                  stats.sseKeepalives++;
                  if (!keepaliveLogged) {
                    keepaliveLogged = true;
                    recordEvent('sse_keepalive', {
                      keyId: key.id,
                      attemptIndex: attempt.index,
                      data: { intervalMs: keepaliveMs },
                    });
                  }
                } catch {
                  // Client went away; abort handling cleans up the attempt.
                }
              }, keepaliveMs);
              keepaliveTimer.unref?.();
            }

            try {
              try {
                while (!usable && iterator) {
                  const { value, done } = await iterator.next();
                  if (done) break;
                  const chunk = Buffer.from(value);
                  attempt.lastActivityAt = Date.now();
                  buffered.push(chunk);
                  bufferedBytes += chunk.length;
                  if (inspector.push(chunk)) {
                    usable = true;
                  } else if (bufferedBytes >= EMPTY_SSE_BUFFER_LIMIT_BYTES) {
                    // Safety valve: do not buffer an unbounded preamble forever.
                    usable = true;
                  }
                }
                if (!usable) usable = inspector.finish();
              } catch (err) {
                if (timer) {
                  clearTimeout(timer);
                  timer = null;
                }
                await closeStreamIterator(iterator);
                if (isAborted()) {
                  release();
                  return { kind: 'cancelled' };
                }
                pool.markNetworkError(key, config.serverErrorCooldownMs, Date.now() - attemptStarted);
                release();
                stats.upstreamErrors++;
                stats.networkErrors++;
                if (timedOut) stats.timeouts++;
                return {
                  kind: 'retryable',
                  failure: timedOut ? {
                    kind: 'timeout',
                    status: 504,
                    message: 'Upstream stream timeout',
                    type: 'upstream_timeout',
                    code: 'timeout',
                  } : {
                    kind: 'network',
                    status: 502,
                    message: `Upstream stream failed: ${err?.message || err}`,
                    type: 'upstream_error',
                    code: 'network_error',
                  },
                };
              }

              if (timer) {
                clearTimeout(timer);
                timer = null;
              }

              if (isAborted()) {
                await closeStreamIterator(iterator);
                release();
                return { kind: 'cancelled' };
              }

              if (!usable) {
                await closeStreamIterator(iterator);
                const emptyLatencyMs = Date.now() - attemptStarted;
                pool.markServerError(key, 502, config.serverErrorCooldownMs, emptyLatencyMs);
                release();
                stats.upstreamErrors++;
                stats.emptyStreams++;
                return {
                  kind: 'retryable',
                  failure: {
                    kind: 'empty_stream',
                    status: 502,
                    message: 'Upstream returned an SSE stream without usable content',
                    type: 'upstream_error',
                    code: 'empty_stream',
                  },
                };
              }

              return {
                kind: 'committed-sse',
                key,
                upstreamRes,
                iterator,
                buffered,
                attemptStarted,
                release,
                latencyMs,
              };
            } finally {
              stopKeepalive();
            }
          }

          return {
            kind: 'committed-json',
            key,
            upstreamRes,
            attemptStarted,
            release,
            latencyMs,
          };
        }

        let errorBody = null;
        try {
          errorBody = Buffer.from(await upstreamRes.arrayBuffer());
        } catch {
          // Ignore body read failures on an already failed upstream response.
        }
        if (isAborted()) {
          release();
          return { kind: 'cancelled' };
        }
        const errorHeaders = pickResponseHeaders(upstreamRes.headers);
        const status = upstreamRes.status;

        if (status === 429) {
          const headerRetry = parseRetryAfterMs(upstreamRes.headers.get('retry-after'));
          const bodyRetry = extractRetryAfterFromBody(errorBody);
          const rawCooldown = headerRetry ?? bodyRetry ?? config.defaultRateLimitCooldownMs;
          const cooldownMs = Math.min(Math.max(rawCooldown, 200), config.maxCooldownMs);

          pool.markRateLimited(key, cooldownMs, latencyMs);
          release();
          stats.rateLimitedAttempts++;
          return {
            kind: 'retryable',
            failure: {
              kind: 'rate_limit',
              status: 429,
              body: errorBody,
              headers: errorHeaders,
              retryAfterMs: cooldownMs,
              message: 'Rate limit exceeded for all keys',
              type: 'rate_limit_exceeded',
              code: 'rate_limit_exceeded',
            },
          };
        }

        if (status === 401 || status === 402 || status === 403) {
          pool.markQuarantined(
            key,
            status,
            config.quarantineMs,
            `HTTP ${status}`,
            latencyMs,
          );
          release();
          return {
            kind: 'retryable',
            failure: {
              kind: 'quarantine',
              status,
              body: errorBody,
              headers: errorHeaders,
              message: `All keys rejected by upstream (last HTTP ${status})`,
              type: 'upstream_auth_error',
              code: `http_${status}`,
            },
          };
        }

        if (status === 408 || status >= 500) {
          pool.markServerError(key, status, config.serverErrorCooldownMs, latencyMs);
          release();
          stats.upstreamErrors++;
          return {
            kind: 'retryable',
            failure: {
              kind: 'server',
              status,
              body: errorBody,
              headers: errorHeaders,
              message: `Upstream error HTTP ${status}`,
              type: 'upstream_error',
              code: `http_${status}`,
            },
          };
        }

        // Other 4xx responses are client-specific; pass them through without retrying.
        pool.markClientError(key, status, latencyMs);
        release();
        return { kind: 'client_error', status, body: errorBody, headers: errorHeaders };
      })().catch((err) => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (isAborted()) {
          release();
          return { kind: 'cancelled' };
        }
        pool.markNetworkError(key, config.serverErrorCooldownMs, Date.now() - attemptStarted);
        release();
        stats.upstreamErrors++;
        return {
          kind: 'retryable',
          failure: {
            kind: 'network',
            status: 502,
            message: `Upstream attempt failed: ${err?.message || err}`,
            type: 'upstream_error',
            code: 'network_error',
          },
        };
      });

      attempt.promise = rawPromise.then((result) => {
        if (hedged) hedgeBudget.active.delete(attempt);
        if (result?.kind !== 'committed-sse' && result?.kind !== 'committed-json') {
          finalizeAttempt(attempt, result);
        }
        return result;
      });

      return attempt;
    };

    try {
      while (true) {
        if (clientGone || abortCtrl.signal.aborted) return;

        if (attempts >= config.maxAttempts) {
          stats.failed++;
          const failure = lastFailure || {
            kind: 'max_attempts',
            code: 'max_attempts',
            status: 502,
            message: 'Too many upstream attempts',
            type: 'upstream_error',
          };
          lastFailure = failure;
          respondWithFailure(res, failure, pool);
          return;
        }

        const key = pool.pick();
        if (!key) {
          const nextAt = pool.nextAvailableAt();
          const now = Date.now();
          if (!Number.isFinite(nextAt)) {
            stats.failed++;
            const failure = lastFailure || {
              kind: 'no_keys',
              code: 'no_keys',
              status: 503,
              message: 'No enabled keys available',
              type: 'no_keys',
            };
            lastFailure = failure;
            respondWithFailure(res, failure, pool);
            return;
          }

          const waitMs = Math.max(0, nextAt - now);
          if (now + waitMs > queueDeadline) {
            stats.failed++;
            const failure = lastFailure || {
              kind: 'no_keys',
              code: 'no_keys',
              status: 503,
              message: 'All keys are cooling down or quarantined',
              type: 'no_keys',
            };
            lastFailure = failure;
            respondWithFailure(res, failure, pool);
            return;
          }

          stats.queueWaits++;
          telemetry.phase(telemetryId, 'queued');
          await sleep(waitMs + 15, abortCtrl.signal);
          continue;
        }

        const active = new Set();
        const events = [];
        const hedgeSuppressedReasons = new Set();
        let wake = null;

        const pushEvent = (event) => {
          if (wake) {
            const resolve = wake;
            wake = null;
            resolve(event);
          } else {
            events.push(event);
          }
        };

        const waitEvent = (timeoutMs) => new Promise((resolve) => {
          let done = false;
          let timeoutId = null;
          const finish = (event) => {
            if (done) return;
            done = true;
            if (timeoutId) clearTimeout(timeoutId);
            if (wake === finish) wake = null;
            resolve(event);
          };
          if (events.length > 0) {
            finish(events.shift());
            return;
          }
          wake = finish;
          if (Number.isFinite(timeoutMs)) {
            timeoutId = setTimeout(() => finish({ type: 'hedge-check' }), Math.max(0, timeoutMs));
          }
        });

        const launch = (attemptKey, hedged, hedgeIdleMs = null) => {
          const attempt = startAttempt(attemptKey, { hedged, hedgeIdleMs });
          active.add(attempt);
          attempt.promise.then((result) => {
            if (!active.has(attempt)) return;
            attempt.settled = true;
            attempt.result = result;
            pushEvent({ type: 'settled', attempt, result });
          });
          return attempt;
        };

        const discardOtherAttempts = async () => {
          const others = [...active];
          active.clear();
          for (const other of others) {
            if (other.hedged) {
              stats.hedgeLosses++;
              recordEvent('hedge_loss', {
                keyId: other.key.id,
                attemptIndex: other.index,
                data: {
                  reason: other.settled
                    ? (other.result?.failure?.kind || other.result?.kind || 'failed')
                    : 'cancelled',
                },
              });
            }
            if (!other.settled) other.cancel();
            else if (other.result?.kind === 'committed-sse' || other.result?.kind === 'committed-json') {
              other.cancel();
            }
          }
          const settledResults = await Promise.allSettled(others.map((other) => other.promise));
          for (let index = 0; index < others.length; index++) {
            const other = others[index];
            const otherResult = other.settled ? other.result : settledResults[index]?.value;
            if (otherResult?.kind === 'committed-sse') {
              await closeStreamIterator(otherResult.iterator);
              otherResult.release();
              if (!other.historyFinalized) {
                other.historyFinalized = true;
                writeAttempt(other, {
                  endedAt: Date.now(),
                  outcome: 'cancelled',
                  resultKind: 'cancelled',
                  status: otherResult.upstreamRes?.status ?? null,
                  winner: false,
                });
              }
            } else if (otherResult?.kind === 'committed-json') {
              otherResult.release();
              if (!other.historyFinalized) {
                other.historyFinalized = true;
                writeAttempt(other, {
                  endedAt: Date.now(),
                  outcome: 'cancelled',
                  resultKind: 'cancelled',
                  status: otherResult.upstreamRes?.status ?? null,
                  winner: false,
                });
              }
            }
          }
        };

        launch(key, false);

        while (active.size > 0) {
          if (clientGone || abortCtrl.signal.aborted) {
            await discardOtherAttempts();
            return;
          }

          let timeoutMs = null;
          if (
            events.length === 0 &&
            hedgeDelayMs > 0 &&
            maxConcurrentAttempts > 1 &&
            active.size < maxConcurrentAttempts &&
            attempts < config.maxAttempts
          ) {
            let latestActivity = 0;
            for (const attempt of active) {
              latestActivity = Math.max(latestActivity, attempt.lastActivityAt);
            }
            const idleForMs = Date.now() - latestActivity;
            if (idleForMs >= hedgeDelayMs) {
              const budget = checkHedgeBudget();
              if (!budget.allowed) {
                if (!hedgeSuppressedReasons.has(budget.reason)) {
                  hedgeSuppressedReasons.add(budget.reason);
                  stats.hedgeSuppressed++;
                  if (budget.reason === 'concurrent') {
                    stats.hedgeSuppressedConcurrent++;
                    hedgeBudget.suppressedConcurrent++;
                  } else if (budget.reason === 'rate') {
                    stats.hedgeSuppressedRate++;
                    hedgeBudget.suppressedRate++;
                  }
                  recordEvent('hedge_suppressed', {
                    data: {
                      reason: budget.reason,
                      idleForMs: Math.round(idleForMs),
                      hedgeDelayMs,
                    },
                  });
                }
                timeoutMs = 1000;
              } else {
                const candidate = pickHedgeKey();
                if (candidate) {
                  launch(candidate, true, idleForMs);
                  hedgeSuppressedReasons.clear();
                  continue;
                }
                // All keys are busy; re-check shortly or wait for an attempt event.
                timeoutMs = 1000;
              }
            } else {
              timeoutMs = hedgeDelayMs - idleForMs;
            }
          }

          const event = await waitEvent(timeoutMs);
          if (event.type === 'hedge-check') continue;

          const { attempt, result } = event;
          active.delete(attempt);
          if (result.kind === 'cancelled') continue;

          if (result.kind === 'retryable') {
            if (attempt.hedged) {
              stats.hedgeLosses++;
              recordEvent('hedge_loss', {
                keyId: attempt.key.id,
                attemptIndex: attempt.index,
                data: { reason: result.failure?.kind || 'retryable' },
              });
            }
            lastFailure = result.failure;
            continue;
          }

          if (result.kind === 'client_error') {
            await discardOtherAttempts();
            lastFailure = {
              kind: 'client_error',
              status: result.status,
              code: result.status != null ? `http_${result.status}` : null,
              message: 'Upstream rejected the request as invalid',
            };
            stats.failed++;
            sendRawResponse(res, result.status, result.body, result.headers);
            return;
          }

          if (result.kind === 'committed-sse' || result.kind === 'committed-json') {
            if (attempt.hedged) {
              stats.hedgeWins++;
              recordEvent('hedge_win', {
                keyId: attempt.key.id,
                attemptIndex: attempt.index,
                data: { stream: result.kind === 'committed-sse' },
              });
            }
            await discardOtherAttempts();

            const winningAttempt = attempt;
            const winner = result;
            const { key: winnerKey, upstreamRes, attemptStarted, release } = winner;
            telemetry.setKey(telemetryId, winnerKey.id);

            if (result.kind === 'committed-json') {
              pool.markSuccess(winnerKey, winner.latencyMs);
            } else {
              pool.markSuccess(winnerKey, Date.now() - attemptStarted);
            }
            stats.completed++;
            telemetry.phase(telemetryId, 'streaming');

            const headers = pickResponseHeaders(upstreamRes.headers);
            if (!headers['content-type']) headers['content-type'] = 'application/json';
            if (!res.headersSent) {
              res.writeHead(upstreamRes.status, headers);
              res.flushHeaders?.();
            }

            if (result.kind === 'committed-json') {
              if (!upstreamRes.body) {
                release();
                res.end();
                completedOk = true;
                winningAttempt.historyFinalized = true;
                writeAttempt(winningAttempt, {
                  endedAt: Date.now(),
                  outcome: 'completed',
                  resultKind: result.kind,
                  status: upstreamRes.status,
                  winner: true,
                });
                return;
              }
              const tap = createUsageTap(false);
              try {
                await pipeline(Readable.fromWeb(upstreamRes.body), tap, res);
                completedOk = true;
              } catch (err) {
                if (!res.destroyed) res.destroy(err);
              } finally {
                const summary = tap.summary();
                const endedAt = summary.lastChunkAt || Date.now();
                // Reasoning tokens are generated before the first visible chunk, so
                // per-request TPS divides all completion tokens by the full upstream
                // response time (TTFT is reported separately).
                const generationMs = Math.max(1, endedAt - attemptStarted);
                const ttftMs = summary.firstChunkAt != null ? Math.max(0, summary.firstChunkAt - attemptStarted) : null;
                if (summary.usage || summary.firstChunkAt) {
                  telemetry.setUsage(telemetryId, {
                    usage: summary.usage,
                    ttftMs,
                    generationMs,
                  });
                }
                if (ttftMs != null) pool.observeTtft(winnerKey, ttftMs);
                winningAttempt.historyFinalized = true;
                writeAttempt(winningAttempt, {
                  endedAt,
                  outcome: completedOk ? 'completed' : (clientGone ? 'cancelled' : 'failed'),
                  resultKind: result.kind,
                  status: upstreamRes.status,
                  ttftMs,
                  generationMs,
                  completionTokens: summary.usage?.completionTokens ?? null,
                  winner: completedOk,
                });
                release();
              }
              return;
            }

            const { iterator, buffered } = winner;
            const tap = createUsageTap(true);
            const guard = createSseGuard({ model: requestMeta.model });
            const source = Readable.from((async function* () {
              try {
                for (const chunk of buffered) yield chunk;
                while (true) {
                  const { value, done } = await iterator.next();
                  if (done) break;
                  yield Buffer.from(value);
                }
              } finally {
                await closeStreamIterator(iterator);
              }
            })(), { objectMode: false });

            try {
              await pipeline(source, guard, tap, res);
              completedOk = true;
            } catch (err) {
              if (!res.destroyed) res.destroy(err);
            } finally {
              const guardSummary = guard.summary();
              if (guardSummary.injected > 0) {
                stats.repairedStreams++;
                recordEvent('stream_repaired', {
                  keyId: winnerKey.id,
                  attemptIndex: winningAttempt.index,
                  data: { injected: guardSummary.injected },
                });
              }
              const summary = tap.summary();
              const endedAt = summary.lastChunkAt || Date.now();
              // Reasoning tokens are generated before the first visible chunk, so
              // per-request TPS divides all completion tokens by the full upstream
              // response time (TTFT is reported separately).
              const generationMs = Math.max(1, endedAt - attemptStarted);
              const ttftMs = summary.firstChunkAt != null ? Math.max(0, summary.firstChunkAt - attemptStarted) : null;
              const streamMs = summary.firstChunkAt != null &&
                summary.lastChunkAt != null &&
                summary.lastChunkAt > summary.firstChunkAt
                ? Math.max(1, summary.lastChunkAt - summary.firstChunkAt)
                : null;
              if (summary.usage || summary.firstChunkAt) {
                telemetry.setUsage(telemetryId, {
                  usage: summary.usage,
                  ttftMs,
                  generationMs,
                  streamMs,
                });
              }
              if (ttftMs != null) pool.observeTtft(winnerKey, ttftMs);
              winningAttempt.historyFinalized = true;
              writeAttempt(winningAttempt, {
                endedAt,
                outcome: completedOk ? 'completed' : (clientGone ? 'cancelled' : 'failed'),
                resultKind: result.kind,
                status: upstreamRes.status,
                ttftMs,
                generationMs,
                streamMs,
                completionTokens: summary.usage?.completionTokens ?? null,
                winner: completedOk,
              });
              release();
            }
            return;
          }
        }
      }
    } finally {
      res.off('close', onClose);
      stats.active--;
      const aborted = clientGone && !completedOk;
      if (aborted) stats.aborted++;
      const outcome = aborted ? 'aborted' : completedOk ? 'completed' : 'failed';
      const status = res.headersSent ? res.statusCode : null;
      const failure = outcome === 'failed'
        ? (safeFailure(lastFailure) || {
          kind: 'upstream_error',
          code: lastFailure?.code ?? null,
          status: status ?? (lastFailure?.status ?? 502),
        })
        : null;
      const finished = telemetry.finish(telemetryId, {
        status,
        outcome,
        failure,
      });
      if (finished?.usage) {
        stats.tokens.prompt += finished.usage.promptTokens || 0;
        stats.tokens.completion += finished.usage.completionTokens || 0;
        stats.tokens.reasoning += finished.usage.reasoningTokens || 0;
        stats.tokens.cached += finished.usage.cachedTokens || 0;
        stats.tokens.total += finished.usage.totalTokens || 0;
      }
      if (history && finished) {
        try {
          history.finishRequest({
            ...finished,
            endpoint: finished.endpoint || '/v1/chat/completions',
            failure: finished.failure || failure,
          });
          if (outcome === 'failed') {
            recordEvent('request_failed', {
              keyId: finished.keyId,
              data: { outcome, status, failure: finished.failure || failure },
            });
          } else if (outcome === 'aborted') {
            recordEvent('request_aborted', {
              keyId: finished.keyId,
              data: { outcome, status },
            });
          }
        } catch {
          // History persistence must never break proxy responses.
        }
      }
    }
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'authorization,content-type,accept',
      });
      res.end();
      return;
    }

    if (draining && (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/models')) {
      sendJson(
        res,
        503,
        openaiError(503, 'Rerouter is shutting down', 'proxy_draining', 'draining'),
        { 'retry-after': '1' },
      );
      return;
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'Rerouter',
        draining,
        activeRequests: stats.active,
        keys: pool.keys.length,
        enabledKeys: pool.keys.filter((key) => key.enabled).length,
        hedgeBudget: hedgeBudgetSnapshot(),
      });
      return;
    }

    if (url.pathname === '/stats' && req.method === 'GET') {
      const tps = telemetry.snapshot({ limit: 0 }).tps;
      sendJson(res, 200, {
        uptimeMs: Date.now() - stats.startedAt,
        draining,
        ...stats,
        tps,
        hedgeBudget: hedgeBudgetSnapshot(),
        keyPool: pool.snapshot(),
      });
      return;
    }

    if (history && url.pathname === '/history/requests' && req.method === 'GET') {
      try {
        const { since, until } = parseHistoryBounds(url);
        const streamRaw = url.searchParams.get('stream');
        const result = history.queryRequests({
          limit: url.searchParams.get('limit') ?? 50,
          offset: url.searchParams.get('offset') ?? 0,
          since,
          until: url.searchParams.has('until') ? until : null,
          outcome: url.searchParams.get('outcome') || null,
          keyId: url.searchParams.get('keyId') || null,
          sessionId: url.searchParams.get('sessionId') || null,
          model: url.searchParams.get('model') || null,
          stream: streamRaw === 'true' ? true : streamRaw === 'false' ? false : null,
        });
        sendJson(res, 200, result, {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
      } catch {
        sendJson(res, 500, { ok: false, error: 'History query failed' }, {
          'cache-control': 'no-store',
        });
      }
      return;
    }

    if (history && url.pathname === '/history/stats' && req.method === 'GET') {
      try {
        const { since, until, windowMs } = parseHistoryBounds(url);
        const summary = history.summary({
          windowMs: windowMs ?? (since == null ? 24 * 60 * 60 * 1000 : 0),
          since,
          until,
        });
        sendJson(res, 200, summary, {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
      } catch {
        sendJson(res, 500, { ok: false, error: 'History stats failed' }, {
          'cache-control': 'no-store',
        });
      }
      return;
    }

    if (history && url.pathname.startsWith('/history/requests/') && req.method === 'GET') {
      let id;
      try {
        id = decodeURIComponent(url.pathname.slice('/history/requests/'.length));
      } catch {
        sendJson(res, 400, openaiError(400, 'Invalid request id', 'invalid_request_error', 'invalid_id'));
        return;
      }
      if (!id || id.includes('/')) {
        sendJson(res, 404, openaiError(404, `Not found: ${req.method} ${url.pathname}`, 'invalid_request_error', 'not_found'));
        return;
      }
      try {
        const detail = history.getRequest(id);
        if (!detail) {
          sendJson(res, 404, openaiError(404, 'Request not found', 'invalid_request_error', 'not_found'));
          return;
        }
        sendJson(res, 200, detail, {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
      } catch {
        sendJson(res, 500, { ok: false, error: 'History lookup failed' }, {
          'cache-control': 'no-store',
        });
      }
      return;
    }

    if (dashboard) {
      if ((url.pathname === '/dashboard' || url.pathname === '/dashboard/') && req.method === 'GET') {
        const asset = dashboard.getAsset('index');
        if (!asset) {
          sendJson(res, 500, openaiError(500, 'Dashboard asset is missing', 'proxy_error'));
          return;
        }
        res.writeHead(200, {
          'content-type': asset.contentType,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        });
        res.end(asset.body);
        return;
      }

      const assetByPath = {
        '/dashboard/app.js': 'app',
        '/dashboard/style.css': 'style',
        '/dashboard/util.js': 'util',
        '/dashboard/graph.js': 'graph',
        '/dashboard/panel.js': 'panel',
      };
      if (assetByPath[url.pathname] && req.method === 'GET') {
        const asset = dashboard.getAsset(assetByPath[url.pathname]);
        if (!asset) {
          sendJson(res, 404, openaiError(404, `Dashboard asset not found: ${url.pathname}`, 'invalid_request_error', 'not_found'));
          return;
        }
        res.writeHead(200, {
          'content-type': asset.contentType,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        });
        res.end(asset.body);
        return;
      }

      if (url.pathname === '/dashboard/api/state' && req.method === 'GET') {
        try {
          const state = await dashboard.getState();
          sendJson(res, 200, state, {
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
        } catch {
          sendJson(res, 503, { ok: false, error: 'Dashboard state is temporarily unavailable' }, {
            'cache-control': 'no-store',
          });
        }
        return;
      }

      if (url.pathname === '/dashboard' || url.pathname === '/dashboard/' || url.pathname.startsWith('/dashboard/')) {
        if (req.method !== 'GET') {
          sendJson(res, 405, openaiError(405, 'Method not allowed', 'invalid_request_error', 'method_not_allowed'));
          return;
        }
        sendJson(res, 404, openaiError(404, `Not found: ${req.method} ${url.pathname}`, 'invalid_request_error', 'not_found'));
        return;
      }
    }

    if (url.pathname === '/v1/models' && req.method === 'GET') {
      await handleModels(req, res);
      return;
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      let body;
      try {
        body = await readRequestBody(req, config.maxBodyBytes);
      } catch (err) {
        if (res.writableEnded || res.destroyed) return;
        if (err.statusCode === 413) {
          sendJson(res, 413, openaiError(413, 'Request body too large', 'invalid_request_error', 'body_too_large'));
        } else {
          sendJson(res, 400, openaiError(400, `Failed to read request body: ${err.message}`, 'invalid_request_error'));
        }
        return;
      }
      await handleChat(req, res, body);
      return;
    }

    if (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/models') {
      sendJson(res, 405, openaiError(405, 'Method not allowed', 'invalid_request_error', 'method_not_allowed'));
      return;
    }

    sendJson(res, 404, openaiError(404, `Not found: ${req.method} ${url.pathname}`, 'invalid_request_error', 'not_found'));
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy(err);
      } else {
        sendJson(res, 500, openaiError(500, `Proxy error: ${err?.message || err}`, 'proxy_error'));
      }
    });
  });

  server.on('connection', (socket) => {
    socket.setNoDelay(true);
  });

  return {
    server,
    stats,
    pool,
    telemetry,
    beginDrain,
    isDraining: () => draining,
    waitForIdle,
    hedgeBudgetSnapshot,
  };
}
