#!/usr/bin/env node
/**
 * Parallel SSE TPS benchmark for Rerouter.
 *
 * Sends N concurrent streaming chat completions through the proxy and reports:
 * - wall-clock aggregate TPS (all completion tokens / wall time),
 * - per-stream streaming TPS (completion tokens / interval between first and
 *   last SSE chunk),
 * - per-stream end-to-end TPS (completion tokens / total request time),
 * - proxy /stats and /dashboard/api/state TPS snapshots after the run.
 *
 * Configuration (CLI args override env, env overrides defaults):
 *   node scripts/bench-tps.mjs [preset|prompt] [N] [maxTokens] [reasoning]
 *   BASE_URL=http://127.0.0.1:8787
 *   MODEL=deepseek/deepseek-v4.1-flash-1214-free
 *   N=6 MAX_TOKENS=1500 PRESET=numbers REASONING=none
 */

const base = (process.env.BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const presets = {
  numbers: 'Write the numbers from 1 to 600 separated by single spaces. Output only the numbers, no explanations.',
  essay: 'Write a detailed 800-word essay explaining how Server-Sent Events streaming works, including 10 edge cases. Do not use tools. Reply in English.',
  repeat: 'Repeat the single word hello (lowercase, no punctuation) 1200 times, separated by single spaces. Output only the repeated words.',
  essay3000: 'Write a 3000-word technical essay about SSE, HTTP streaming, proxies, TCP backpressure, timeouts and retries. Include detailed sections, examples and edge cases. Output only the essay.',
};

const presetArg = process.argv[2] || process.env.PRESET || 'numbers';
const prompt = presets[presetArg] || presetArg;
const count = Math.max(1, Number(process.argv[3] || process.env.N || 6));
const maxTokens = Math.max(1, Number(process.argv[4] || process.env.MAX_TOKENS || 1500));
const reasoning = process.argv[5] || process.env.REASONING || 'none';
const model = process.env.MODEL || 'deepseek/deepseek-v4.1-flash-1214-free';
const timeoutMs = Number(process.env.TIMEOUT_MS || 240_000);
const sessionId = process.env.SESSION_ID || 'ses_tps_bench_1';

function round1(value) {
  return Math.round(value * 10) / 10;
}

function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return Math.round(sorted[0]);
  const rank = (Math.max(0, Math.min(100, p)) / 100) * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const value = sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
  return Math.round(value);
}

async function fetchJson(path) {
  const res = await fetch(`${base}${path}`);
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
  return res.json();
}

async function runOne(index) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const result = {
    index,
    status: null,
    headersMs: null,
    firstChunkMs: null,
    lastChunkMs: null,
    contentChars: 0,
    reasoningChars: 0,
    usage: null,
    finishReasons: [],
    done: false,
    error: null,
  };
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer local-pool',
        'x-opencode-session-id': sessionId,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        ...(reasoning === 'none' ? {} : { reasoning_effort: reasoning }),
        max_completion_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    result.status = res.status;
    result.headersMs = Date.now() - started;
    if (!res.ok || !res.body) {
      result.error = `HTTP ${res.status}`;
      await res.text().catch(() => {});
      return result;
    }
    const decoder = new TextDecoder();
    let pending = '';
    for await (const chunk of res.body) {
      result.firstChunkMs ??= Date.now() - started;
      result.lastChunkMs = Date.now() - started;
      pending += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx).replace(/\r$/, '');
        pending = pending.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          result.done = true;
          continue;
        }
        if (!payload) continue;
        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }
        if (parsed.usage) result.usage = parsed.usage;
        for (const choice of parsed.choices || []) {
          if (choice.finish_reason != null) result.finishReasons.push(choice.finish_reason);
          const delta = choice.delta || choice.message || {};
          if (typeof delta.content === 'string') result.contentChars += delta.content.length;
          if (typeof delta.reasoning_content === 'string') result.reasoningChars += delta.reasoning_content.length;
          if (typeof delta.reasoning === 'string') result.reasoningChars += delta.reasoning.length;
        }
      }
    }
  } catch (err) {
    result.error = err?.name === 'AbortError' ? 'TIMEOUT' : (err?.message || String(err));
  } finally {
    clearTimeout(timer);
    result.totalMs = Date.now() - started;
    result.completionTokens = result.usage?.completion_tokens ?? null;
    result.reasoningTokens = result.usage?.completion_tokens_details?.reasoning_tokens ?? null;
    result.promptTokens = result.usage?.prompt_tokens ?? null;
    result.tpsFull = result.completionTokens > 0
      ? round1(result.completionTokens / (result.totalMs / 1000))
      : null;
    if (result.completionTokens > 0 && result.firstChunkMs != null && result.lastChunkMs != null) {
      const streamMs = Math.max(1, result.lastChunkMs - result.firstChunkMs);
      result.streamMs = streamMs;
      result.tpsStream = round1(result.completionTokens / (streamMs / 1000));
    } else {
      result.streamMs = null;
      result.tpsStream = null;
    }
  }
  return result;
}

const statsBefore = await fetchJson('/stats');
console.log('benchmark', JSON.stringify({
  base,
  model,
  count,
  maxTokens,
  preset: presets[presetArg] ? presetArg : 'custom',
  reasoning,
  statsBefore: { requests: statsBefore.requests, completed: statsBefore.completed, tokens: statsBefore.tokens },
}));

const wallStart = Date.now();
const results = await Promise.all(Array.from({ length: count }, (_, i) => runOne(i + 1)));
const wallMs = Date.now() - wallStart;
await new Promise((resolve) => setTimeout(resolve, 300));

for (const result of results) console.log('req', JSON.stringify(result));
const ok = results.filter((result) => !result.error && result.finishReasons.length > 0 && result.completionTokens != null);
const totalCompletion = ok.reduce((sum, result) => sum + result.completionTokens, 0);
const totalReasoning = ok.reduce((sum, result) => sum + (result.reasoningTokens || 0), 0);
const ttfts = ok.map((result) => result.firstChunkMs).filter(Number.isFinite);
const streamTpsList = ok.map((result) => result.tpsStream).filter(Number.isFinite);
const fullTpsList = ok.map((result) => result.tpsFull).filter(Number.isFinite);

const rawSummary = {
  requested: count,
  ok: ok.length,
  failed: results.length - ok.length,
  wallMs,
  totalCompletionTokens: totalCompletion,
  totalReasoningTokens: totalReasoning,
  aggregateTpsWall: wallMs > 0 ? round1(totalCompletion / (wallMs / 1000)) : null,
  avgPerStreamTpsStream: streamTpsList.length
    ? round1(streamTpsList.reduce((sum, value) => sum + value, 0) / streamTpsList.length)
    : null,
  avgPerStreamTpsFull: fullTpsList.length
    ? round1(fullTpsList.reduce((sum, value) => sum + value, 0) / fullTpsList.length)
    : null,
  ttftP50Ms: percentile(ttfts, 50),
  ttftP95Ms: percentile(ttfts, 95),
  errors: results.filter((result) => result.error).map((result) => ({ index: result.index, error: result.error })),
};
console.log('summary', JSON.stringify(rawSummary));

const dashboard = await fetchJson('/dashboard/api/state');
const summary = dashboard.tps;
console.log('dashboard-tps', JSON.stringify({
  aggregate: summary.aggregate,
  avg: summary.avg,
  streamAvg: summary.streamAvg,
  streamAggregate: summary.streamAggregate,
  concurrency: summary.concurrency,
  ttft: summary.ttft,
  keys: summary.keys,
}));

const statsAfter = await fetchJson('/stats');
console.log('stats-after', JSON.stringify({
  requests: statsAfter.requests,
  completed: statsAfter.completed,
  failed: statsAfter.failed,
  retries: statsAfter.retries,
  hedgedAttempts: statsAfter.hedgedAttempts,
  hedgeWins: statsAfter.hedgeWins,
  hedgeLosses: statsAfter.hedgeLosses,
  hedgeSuppressed: statsAfter.hedgeSuppressed,
  hedgeBudget: statsAfter.hedgeBudget,
  upstreamErrors: statsAfter.upstreamErrors,
  repairedStreams: statsAfter.repairedStreams,
  tokens: statsAfter.tokens,
  tps: statsAfter.tps,
  keyAttempts: statsAfter.keyPool.keys.map((key) => ({
    id: key.id,
    attempts: key.attempts,
    successes: key.successes,
    rateLimits: key.rateLimits,
    serverErrors: key.serverErrors,
    networkErrors: key.networkErrors,
    ewmaLatencyMs: key.ewmaLatencyMs,
    ewmaTtftMs: key.ewmaTtftMs,
  })),
}));

if (ok.length !== results.length) {
  console.error(`Benchmark failed: ${results.length - ok.length}/${results.length} requests incomplete`);
  process.exitCode = 1;
}
