import { loadConfig } from './config.js';
import { watchConfigFile } from './config-watcher.js';
import { KeyPool } from './key-pool.js';
import { watchKeysFile } from './keys-watcher.js';
import { createProxyServer, createProxyStats } from './proxy-server.js';
import { Telemetry } from './telemetry.js';
import { createDashboard } from './dashboard.js';
import { HistoryStore } from './history.js';
import { gracefulShutdown } from './shutdown.js';

async function main() {
  const config = await loadConfig();
  const pool = new KeyPool(config.keys);
  const keysWatcher = watchKeysFile({ keysPath: config.keysPath, pool });
  const configWatcher = watchConfigFile({ configPath: config.configPath, config });

  let history = null;
  if (config.historyEnabled) {
    try {
      history = new HistoryStore(config.historyDbPath);
      const pruned = history.prune(config.historyRetentionDays);
      if (pruned > 0) console.log(`History pruned: ${pruned} requests older than ${config.historyRetentionDays} days`);
    } catch (err) {
      console.warn(`History disabled (${config.historyDbPath}): ${err.message}`);
      history = null;
    }
  }

  const stats = createProxyStats();
  const telemetry = new Telemetry();
  const dashboard = createDashboard({ config, pool, telemetry, stats, history });
  const proxy = createProxyServer({ config, pool, telemetry, stats, dashboard, history });
  const { server } = proxy;

  let pruneTimer = null;
  if (history && config.historyRetentionDays > 0) {
    pruneTimer = setInterval(() => {
      try {
        history?.prune(config.historyRetentionDays);
      } catch {
        // Retention pruning is best-effort.
      }
    }, 6 * 60 * 60 * 1000);
    pruneTimer.unref?.();
  }

  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : config.port;
    const baseUrl = `http://${config.host}:${port}`;
    console.log(`Rerouter listening on ${baseUrl}`);
    console.log(`Keys loaded: ${config.keys.length} (${config.keys.map((key) => key.id).join(', ')}) — hot reload: ${config.keysPath}`);
    console.log(`Config hot reload: ${config.configPath}`);
    console.log(`History: ${history ? `${config.historyDbPath} (retention ${config.historyRetentionDays || 'forever'} days)` : 'disabled'}`);
    console.log(`Upstream: ${config.upstreamBaseUrl}`);
    console.log(`Hedge: delay=${config.hedgeDelayMs}ms maxAttempts=${config.maxConcurrentAttempts} maxConcurrentHedges=${config.maxConcurrentHedges} maxHedgesPerMinute=${config.maxHedgesPerMinute}`);
    console.log(`Health:    ${baseUrl}/health`);
    console.log(`Stats:     ${baseUrl}/stats`);
    console.log(`History:   ${baseUrl}/history/stats`);
    console.log(`Dashboard: ${baseUrl}/dashboard`);
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (pruneTimer) clearInterval(pruneTimer);
    console.log(`Shutting down (${signal})…`);
    gracefulShutdown({
      server,
      proxy,
      keysWatcher,
      configWatcher,
      history,
      timeoutMs: config.shutdownTimeoutMs,
    }).then(({ idle }) => {
      if (!idle) console.warn('Shutdown deadline reached with active requests remaining');
      process.exit(0);
    }).catch((err) => {
      console.error(`Shutdown failed: ${err.message}`);
      process.exit(1);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`Failed to start Rerouter: ${err.message}`);
  process.exit(1);
});
