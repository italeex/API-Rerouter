import http from 'node:http';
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
    res.destroy();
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
    rateLimitedAttempts: 0,
    queueWaits: 0,
    tokens: {
      prompt: 0,
      completion: 0,
      reasoning: 0,
      cached: 0,
      total: 0,
    },
  };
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

export function createProxyServer({
  config,
  pool,
  fetchImpl = globalThis.fetch,
  telemetry = new Telemetry(),
  dashboard = null,
  stats = createProxyStats(),
}) {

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
    const telemetryId = telemetry.start({
      sessionId: sessionIdHeader,
      parentSessionId: parentSessionIdHeader,
      model: requestMeta.model,
      stream: requestMeta.stream,
      userAgent: req.headers['user-agent'] || null,
    });

    const onClose = () => {
      if (!res.writableFinished) {
        clientGone = true;
        abortCtrl.abort();
      }
    };
    res.on('close', onClose);

    const queueDeadline = Date.now() + config.maxQueueWaitMs;
    let attempts = 0;
    let lastFailure = null;

    try {
      while (true) {
        if (clientGone || abortCtrl.signal.aborted) return;

        if (attempts >= config.maxAttempts) {
          stats.failed++;
          respondWithFailure(res, lastFailure || {
            status: 502,
            message: 'Too many upstream attempts',
            type: 'upstream_error',
          }, pool);
          return;
        }

        const key = pool.pick();
        if (!key) {
          const nextAt = pool.nextAvailableAt();
          const now = Date.now();
          if (!Number.isFinite(nextAt)) {
            stats.failed++;
            respondWithFailure(res, lastFailure || {
              status: 503,
              message: 'No enabled keys available',
              type: 'no_keys',
            }, pool);
            return;
          }

          const waitMs = Math.max(0, nextAt - now);
          if (now + waitMs > queueDeadline) {
            stats.failed++;
            respondWithFailure(res, lastFailure || {
              status: 503,
              message: 'All keys are cooling down or quarantined',
              type: 'no_keys',
            }, pool);
            return;
          }

          stats.queueWaits++;
          telemetry.phase(telemetryId, 'queued');
          await sleep(waitMs + 15, abortCtrl.signal);
          continue;
        }

        attempts++;
        if (attempts > 1) stats.retries++;
        telemetry.attempt(telemetryId, key.id);

        pool.acquire(key);
        const attemptStarted = Date.now();
        const attemptCtrl = new AbortController();
        const onParentAbort = () => attemptCtrl.abort();
        abortCtrl.signal.addEventListener('abort', onParentAbort, { once: true });

        let timedOut = false;
        let timer = setTimeout(() => {
          timedOut = true;
          attemptCtrl.abort();
        }, config.headersTimeoutMs);

        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          clearTimeout(timer);
          abortCtrl.signal.removeEventListener('abort', onParentAbort);
          pool.release(key);
        };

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
          clearTimeout(timer);
          const latencyMs = Date.now() - attemptStarted;

          if (abortCtrl.signal.aborted || clientGone) {
            release();
            return;
          }

          pool.markNetworkError(key, config.serverErrorCooldownMs, latencyMs);
          release();
          stats.upstreamErrors++;
          if (timedOut) {
            lastFailure = {
              kind: 'timeout',
              status: 504,
              message: 'Upstream headers timeout',
              type: 'upstream_timeout',
              code: 'timeout',
            };
          } else {
            lastFailure = {
              kind: 'network',
              status: 502,
              message: `Upstream request failed: ${err?.message || err}`,
              type: 'upstream_error',
              code: 'network_error',
            };
          }
          continue;
        }

        clearTimeout(timer);
        const latencyMs = Date.now() - attemptStarted;

        if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
          pool.markSuccess(key, latencyMs);
          stats.completed++;
          telemetry.phase(telemetryId, 'streaming');

          const headers = pickResponseHeaders(upstreamRes.headers);
          if (!headers['content-type']) headers['content-type'] = 'application/json';
          res.writeHead(upstreamRes.status, headers);
          res.flushHeaders?.();

          if (!upstreamRes.body) {
            release();
            res.end();
            completedOk = true;
            return;
          }

          const contentType = upstreamRes.headers.get('content-type') || '';
          const isEventStream = contentType.includes('text/event-stream');
          const tap = createUsageTap(isEventStream);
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
            if (summary.usage || summary.firstChunkAt) {
              telemetry.setUsage(telemetryId, {
                usage: summary.usage,
                ttftMs: summary.firstChunkAt != null ? Math.max(0, summary.firstChunkAt - attemptStarted) : null,
                generationMs,
              });
            }
            release();
          }
          return;
        }

        let errorBody = null;
        try {
          errorBody = Buffer.from(await upstreamRes.arrayBuffer());
        } catch {
          // Ignore body read failures on an already failed upstream response.
        }
        const errorHeaders = pickResponseHeaders(upstreamRes.headers);

        if (abortCtrl.signal.aborted || clientGone) {
          release();
          return;
        }

        const status = upstreamRes.status;

        if (status === 429) {
          const headerRetry = parseRetryAfterMs(upstreamRes.headers.get('retry-after'));
          const bodyRetry = extractRetryAfterFromBody(errorBody);
          const rawCooldown = headerRetry ?? bodyRetry ?? config.defaultRateLimitCooldownMs;
          const cooldownMs = Math.min(Math.max(rawCooldown, 200), config.maxCooldownMs);

          pool.markRateLimited(key, cooldownMs, latencyMs);
          release();
          stats.rateLimitedAttempts++;
          lastFailure = {
            kind: 'rate_limit',
            status: 429,
            body: errorBody,
            headers: errorHeaders,
            retryAfterMs: cooldownMs,
            message: 'Rate limit exceeded for all keys',
            type: 'rate_limit_exceeded',
            code: 'rate_limit_exceeded',
          };
          continue;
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
          lastFailure = {
            kind: 'quarantine',
            status,
            body: errorBody,
            headers: errorHeaders,
            message: `All keys rejected by upstream (last HTTP ${status})`,
            type: 'upstream_auth_error',
            code: `http_${status}`,
          };
          continue;
        }

        if (status === 408 || status >= 500) {
          pool.markServerError(key, status, config.serverErrorCooldownMs, latencyMs);
          release();
          stats.upstreamErrors++;
          lastFailure = {
            kind: 'server',
            status,
            body: errorBody,
            headers: errorHeaders,
            message: `Upstream error HTTP ${status}`,
            type: 'upstream_error',
            code: `http_${status}`,
          };
          continue;
        }

        // Other 4xx responses are client-specific; pass them through without retrying.
        pool.markClientError(key, status, latencyMs);
        release();
        stats.failed++;
        sendRawResponse(res, status, errorBody, errorHeaders);
        return;
      }
    } finally {
      res.off('close', onClose);
      stats.active--;
      const aborted = clientGone && !completedOk;
      if (aborted) stats.aborted++;
      const finished = telemetry.finish(telemetryId, {
        status: res.headersSent ? res.statusCode : null,
        outcome: aborted ? 'aborted' : completedOk ? 'completed' : 'failed',
      });
      if (finished?.usage) {
        stats.tokens.prompt += finished.usage.promptTokens || 0;
        stats.tokens.completion += finished.usage.completionTokens || 0;
        stats.tokens.reasoning += finished.usage.reasoningTokens || 0;
        stats.tokens.cached += finished.usage.cachedTokens || 0;
        stats.tokens.total += finished.usage.totalTokens || 0;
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

    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'Rerouter',
        keys: pool.keys.length,
        enabledKeys: pool.keys.filter((key) => key.enabled).length,
      });
      return;
    }

    if (url.pathname === '/stats' && req.method === 'GET') {
      const tps = telemetry.snapshot({ limit: 0 }).tps;
      sendJson(res, 200, {
        uptimeMs: Date.now() - stats.startedAt,
        ...stats,
        tps,
        keyPool: pool.snapshot(),
      });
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

  return { server, stats, pool, telemetry };
}
