/**
 * Key pool with least-in-flight selection, round-robin tie-breaking,
 * cooldown handling (HTTP 429) and quarantine (auth/quota errors).
 *
 * All timestamps are epoch milliseconds. The pool never logs or returns apiKey
 * from snapshot(), so stats endpoints are safe to expose locally.
 */
function createKey(entry) {
  return {
    id: entry.id,
    apiKey: entry.apiKey,
    enabled: entry.enabled !== false,
    inFlight: 0,
    cooldownUntil: 0,
    quarantinedUntil: 0,
    quarantineReason: null,
    stats: {
      attempts: 0,
      successes: 0,
      rateLimits: 0,
      serverErrors: 0,
      networkErrors: 0,
      clientErrors: 0,
      quarantines: 0,
      lastStatus: null,
      lastLatencyMs: null,
      ewmaLatencyMs: null,
      latencySamples: 0,
      ewmaTtftMs: null,
      ttftSamples: 0,
      lastAttemptAt: 0,
      lastUsedAt: 0,
    },
  };
}

function updateEwma(current, sample, alpha = 0.3) {
  if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0) return current;
  if (typeof current !== 'number' || !Number.isFinite(current)) return Math.round(sample);
  return Math.round(current * (1 - alpha) + sample * alpha);
}

export class KeyPool {
  constructor(keys, { now = Date.now() } = {}) {
    this.keys = keys.map(createKey);
    this.rr = 0;
    this.now = now;
    this.lastReload = null;
  }

  /**
   * Hot-reload the key list without restarting the server. Existing keys with
   * the same id and apiKey keep their runtime stats, cooldown, quarantine and
   * in-flight state; new keys start fresh, removed keys disappear from the pool.
   */
  reload(entries, now = Date.now()) {
    const previous = new Map(this.keys.map((key) => [key.id, key]));
    const nextIds = new Set();
    let added = 0;
    let updated = 0;
    let kept = 0;

    const next = entries.map((entry) => {
      nextIds.add(entry.id);
      const existing = previous.get(entry.id);
      if (existing && existing.apiKey === entry.apiKey) {
        existing.enabled = entry.enabled !== false;
        kept++;
        return existing;
      }
      if (existing) updated++;
      else added++;
      return createKey(entry);
    });

    let removed = 0;
    for (const id of previous.keys()) {
      if (!nextIds.has(id)) removed++;
    }

    this.keys = next;
    this.rr = next.length ? this.rr % next.length : 0;
    this.lastReload = {
      at: now,
      added,
      removed,
      updated,
      kept,
      total: next.length,
    };
    return this.lastReload;
  }

  isAvailable(key, now = Date.now()) {
    return (
      key.enabled &&
      key.quarantinedUntil <= now &&
      key.cooldownUntil <= now
    );
  }

  latencyFallback() {
    let sum = 0;
    let count = 0;
    for (const key of this.keys) {
      if (typeof key.stats.ewmaLatencyMs === 'number' && Number.isFinite(key.stats.ewmaLatencyMs)) {
        sum += key.stats.ewmaLatencyMs;
        count++;
      }
    }
    return count > 0 ? sum / count : null;
  }

  isBetterCandidate(candidate, best, fallback) {
    if (!best) return true;
    if (candidate.inFlight !== best.inFlight) return candidate.inFlight < best.inFlight;
    const candidateScore = candidate.stats.ewmaLatencyMs ?? fallback;
    const bestScore = best.stats.ewmaLatencyMs ?? fallback;
    if (candidateScore != null && bestScore != null && candidateScore !== bestScore) {
      return candidateScore < bestScore;
    }
    return false;
  }

  /**
   * Pick the available key with the fewest active requests, breaking ties by
   * the lower EWMA latency and then round-robin. Does not increment inFlight;
   * call acquire() after picking.
   */
  pick(now = Date.now()) {
    const count = this.keys.length;
    if (count === 0) return null;

    const fallback = this.latencyFallback();
    let best = null;
    let bestIndex = -1;

    for (let offset = 0; offset < count; offset++) {
      const index = (this.rr + offset) % count;
      const key = this.keys[index];
      if (!this.isAvailable(key, now)) continue;

      if (this.isBetterCandidate(key, best, fallback)) {
        best = key;
        bestIndex = index;
        if (key.inFlight === 0 && (key.stats.ewmaLatencyMs ?? fallback) == null) break;
      }
    }

    if (best) this.rr = (bestIndex + 1) % count;
    return best;
  }

  /**
   * Pick an idle (inFlight === 0), available key that is not in excludedIds.
   * Used for hedging: never takes a busy key and never reuses an already
   * attempted key. Latency-aware tie-breaking matches pick().
   */
  pickIdle(excludedIds = [], now = Date.now()) {
    const count = this.keys.length;
    if (count === 0) return null;
    const excluded = excludedIds instanceof Set ? excludedIds : new Set(excludedIds || []);
    const fallback = this.latencyFallback();
    let best = null;
    let bestIndex = -1;

    for (let offset = 0; offset < count; offset++) {
      const index = (this.rr + offset) % count;
      const key = this.keys[index];
      if (excluded.has(key.id)) continue;
      if (key.inFlight !== 0) continue;
      if (!this.isAvailable(key, now)) continue;
      if (this.isBetterCandidate(key, best, fallback)) {
        best = key;
        bestIndex = index;
      }
    }

    if (best) this.rr = (bestIndex + 1) % count;
    return best;
  }

  /**
   * For endpoints like /v1/models where we just need any usable credential.
   * Prefers a fully available key, then a non-quarantined key in cooldown,
   * then any non-quarantined key.
   */
  bestEffortPick(now = Date.now()) {
    const available = this.pick(now);
    if (available) return available;

    let cooling = null;
    let anyHealthy = null;
    for (const key of this.keys) {
      if (!key.enabled || key.quarantinedUntil > now) continue;
      if (!anyHealthy) anyHealthy = key;
      if (key.cooldownUntil > now && (!cooling || key.cooldownUntil < cooling.cooldownUntil)) {
        cooling = key;
      }
    }
    return cooling || anyHealthy;
  }

  acquire(key, now = Date.now()) {
    key.inFlight++;
    key.stats.attempts++;
    key.stats.lastAttemptAt = now;
  }

  release(key) {
    key.inFlight = Math.max(0, key.inFlight - 1);
  }

  /**
   * Earliest timestamp when at least one enabled key could become available
   * again. Returns Infinity when no enabled keys exist.
   */
  nextAvailableAt(now = Date.now()) {
    let earliest = Infinity;
    for (const key of this.keys) {
      if (!key.enabled) continue;
      if (key.quarantinedUntil > now) {
        earliest = Math.min(earliest, key.quarantinedUntil);
      } else if (key.cooldownUntil > now) {
        earliest = Math.min(earliest, key.cooldownUntil);
      } else {
        return now;
      }
    }
    return earliest;
  }

  hasEnabledKeys() {
    return this.keys.some((key) => key.enabled);
  }

  observeLatency(key, latencyMs) {
    const value = Number(latencyMs);
    if (!Number.isFinite(value) || value < 0) return;
    key.stats.ewmaLatencyMs = updateEwma(key.stats.ewmaLatencyMs, value);
    key.stats.latencySamples++;
  }

  observeTtft(key, ttftMs) {
    const value = Number(ttftMs);
    if (!Number.isFinite(value) || value < 0) return;
    key.stats.ewmaTtftMs = updateEwma(key.stats.ewmaTtftMs, value);
    key.stats.ttftSamples++;
  }

  markSuccess(key, latencyMs, now = Date.now()) {
    key.stats.successes++;
    key.stats.lastStatus = 200;
    key.stats.lastLatencyMs = latencyMs;
    key.stats.lastUsedAt = now;
    this.observeLatency(key, latencyMs);
  }

  markClientError(key, status, latencyMs, now = Date.now()) {
    key.stats.clientErrors++;
    key.stats.lastStatus = status;
    key.stats.lastLatencyMs = latencyMs;
    key.stats.lastUsedAt = now;
  }

  markRateLimited(key, cooldownMs, latencyMs = null, now = Date.now()) {
    const safeCooldown = Math.max(0, cooldownMs);
    key.stats.rateLimits++;
    key.stats.lastStatus = 429;
    if (latencyMs !== null) key.stats.lastLatencyMs = latencyMs;
    key.stats.lastUsedAt = now;
    key.cooldownUntil = Math.max(key.cooldownUntil, now + safeCooldown);
  }

  markServerError(key, status, cooldownMs, latencyMs = null, now = Date.now()) {
    key.stats.serverErrors++;
    key.stats.lastStatus = status;
    if (latencyMs !== null) key.stats.lastLatencyMs = latencyMs;
    key.stats.lastUsedAt = now;
    key.cooldownUntil = Math.max(key.cooldownUntil, now + Math.max(0, cooldownMs));
  }

  markNetworkError(key, cooldownMs, latencyMs = null, now = Date.now()) {
    key.stats.networkErrors++;
    key.stats.lastStatus = null;
    if (latencyMs !== null) key.stats.lastLatencyMs = latencyMs;
    key.stats.lastUsedAt = now;
    key.cooldownUntil = Math.max(key.cooldownUntil, now + Math.max(0, cooldownMs));
  }

  markQuarantined(key, status, durationMs, reason, latencyMs = null, now = Date.now()) {
    key.stats.quarantines++;
    key.stats.lastStatus = status;
    if (latencyMs !== null) key.stats.lastLatencyMs = latencyMs;
    key.stats.lastUsedAt = now;
    key.quarantinedUntil = Math.max(key.quarantinedUntil, now + Math.max(0, durationMs));
    key.quarantineReason = reason || `HTTP ${status}`;
    key.cooldownUntil = 0;
  }

  snapshot(now = Date.now()) {
    let totalInFlight = 0;
    const keys = this.keys.map((key) => {
      totalInFlight += key.inFlight;
      return {
        id: key.id,
        enabled: key.enabled,
        inFlight: key.inFlight,
        cooldownRemainingMs: Math.max(0, key.cooldownUntil - now),
        quarantined: key.quarantinedUntil > now,
        quarantinedRemainingMs: Math.max(0, key.quarantinedUntil - now),
        quarantineReason: key.quarantinedUntil > now ? key.quarantineReason : null,
        ...key.stats,
      };
    });
    return { totalInFlight, lastReload: this.lastReload, keys };
  }
}
