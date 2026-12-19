# Rerouter reliability, observability and history

Date: 2026-12-19
Status: completed (2026-12-19)

## Goal

Implement all approved improvements without breaking the existing 38 tests or exposing API keys:

1. Benchmark script in the repository + `npm run bench:tps`.
2. Both end-to-end and streaming TPS, plus per-key TTFT p50/p95 in `/stats` and the dashboard.
3. Persistent history of requests, attempts, retries, hedges and failures (`node:sqlite`) for tuning `hedgeDelayMs`.
4. SSE keepalive comments while the role/reasoning preamble is being buffered.
5. Latency-aware key selection, a global hedge budget, while keeping idle-only hedging and no hedging during active streams.
6. Hot reload of `config.json` and graceful drain/shutdown.
7. CI workflow and a dependency-free syntax/secret check.
8. Documentation covering configuration, metrics, history API/SQL and benchmarking.

## Architecture

### History (`src/history.js`)

- Uses Node's built-in `node:sqlite` (`DatabaseSync`), no new dependencies.
- Default DB path `data/history.sqlite` (ignored by git); configurable via `historyDbPath` or `HISTORY_DB_FILE`.
- Tables:
  - `requests` — one row per chat request (safe metadata only; no prompts/bodies/keys).
  - `attempts` — one row per upstream attempt, including hedged flag and timing/TTFT.
  - `events` — structured diagnostics: retries, hedge launches/wins/losses, failures, keepalives, repairs.
- API:
  - `startRequest(record)`, `finishRequest(record)`
  - `recordAttempt(attempt)`
  - `recordEvent(event)`
  - `queryRequests(filters)`, `getRequest(id)`, `summary({ windowMs, since, until })`
  - `close()`
- History never accepts or stores API keys, authorization headers, request/response bodies, or prompts.
- Retention pruning configurable via `historyRetentionDays` (default 30, `0` keeps forever).

### Telemetry (`src/telemetry.js`)

- Preserve existing end-to-end TPS semantics (`tps.avg`, `tps.aggregate`, `tps.last`, per-key `tps`).
- Add streaming TPS (`tps.streamAvg`, `tps.streamAggregate`, per-key `streamTps`) based on the interval between the first and last streamed chunk.
- Add `ttft` p50/p95 overall and per key; include `ttftP50Ms`/`ttftP95Ms` on per-key TPS entries.
- Record per-request attempt details, hedge count, failure kind/code, stream TPS and stream duration for diagnostics.

### Proxy (`src/proxy-server.js`)

- SSE keepalive: while a 200 SSE preamble is buffered, send `: keepalive\n\n` comments on an interval (`sseKeepaliveMs`, default 15000, `0` disables). Headers are soft-committed only when the first keepalive is needed so fast failover/empty-stream behavior stays unchanged.
- Adaptive hedging:
  - Hedge picks use latency-aware idle-key selection (`pool.pickIdle(excluded, now)`).
  - Global budget: `maxConcurrentHedges` and `maxHedgesPerMinute`.
  - Preserve: only idle keys (`inFlight === 0`), never hedge a committed stream, never hedge while upstream is actively sending chunks.
- Diagnostics: attempt records written to history, events for hedge/retry/failure, stats counters for hedge wins/losses/suppressions.
- History endpoints: `/history/requests`, `/history/requests/:id`, `/history/stats`; optional history summary in `/stats`.
- Graceful drain hook: `beginDrain()` rejects new chat requests with 503 and reports draining in `/health`.

### Key pool (`src/key-pool.js`)

- EWMA latency and TTFT per key (updated on success/finish).
- `pick()` still prefers least in-flight, then latency health score, then round-robin.
- `pickIdle(excludedIds, now)` picks an idle available key using the same latency-aware tie-break.

### Config (`src/config.js`, `src/config-watcher.js`)

- New tunables: `sseKeepaliveMs`, `maxConcurrentHedges`, `maxHedgesPerMinute`, `historyEnabled`, `historyDbPath`, `historyRetentionDays`, `shutdownTimeoutMs`.
- `loadConfigFile()` for validated file+env loading; `watchConfigFile()` polls like keys watcher, ignores invalid/partial JSON, applies mutable fields in place, logs ignored restart-only fields (`host`, `port`, `keysFile`, history DB path).
- `src/shutdown.js` drains HTTP server (stops new requests, lets in-flight finish up to timeout, then force-closes) and closes history after drain.

### Dashboard/UI

- Show end-to-end and streaming TPS and TTFT p50/p95.
- Show per-key TTFT in key cards.
- Show retry/hedge/failure diagnostics summary (history summary from `/dashboard/api/state`).

### CLI/CI

- `scripts/bench-tps.mjs` + `npm run bench:tps`.
- `scripts/check.mjs` + `npm run check`: `node --check` on all JS/MJS files and secret/tracked-file checks.
- `.github/workflows/ci.yml` runs `npm test` and `npm run check` on Node 24.

## Tests to add

- `test/history.test.js`: schema/persistence across reopen, request/attempt/event round-trip, summary percentiles and hedge stats, retention prune, no secrets.
- `test/telemetry.test.js`: streaming TPS and TTFT p50/p95 per key.
- `test/key-pool.test.js`: latency-aware tie-break, `pickIdle` excludes busy/tried keys, TTFT EWMA.
- `test/config.test.js`: new validation/defaults, config watcher valid/invalid reload, restart-only fields ignored.
- `test/proxy-server.test.js`: SSE keepalive comments, history recorded + API, global hedge budget suppression, latency-aware hedge candidate, graceful drain behavior.
- `test/shutdown.test.js`: drain waits for active request and rejects new ones.

## Verification

- `npm test` — 53/53 pass.
- `npm run check` — ok (24 JS/MJS files checked).
- Live restart on port 8787 and smoke-test `/health`, `/stats`, `/history/stats`, `/history/requests`, `/dashboard/api/state`, `/dashboard`.
- `npm run bench:tps` smoke run succeeded (1 request, `numbers`, 24 tokens).
