import { loadConfig } from './config.js';
import { KeyPool } from './key-pool.js';
import { watchKeysFile } from './keys-watcher.js';
import { createProxyServer, createProxyStats } from './proxy-server.js';
import { Telemetry } from './telemetry.js';
import { createDashboard } from './dashboard.js';

async function main() {
  const config = await loadConfig();
  const pool = new KeyPool(config.keys);
  const keysWatcher = watchKeysFile({ keysPath: config.keysPath, pool });
  const stats = createProxyStats();
  const telemetry = new Telemetry();
  const dashboard = createDashboard({ config, pool, telemetry, stats });
  const { server } = createProxyServer({ config, pool, telemetry, stats, dashboard });

  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : config.port;
    const baseUrl = `http://${config.host}:${port}`;
    console.log(`Rerouter listening on ${baseUrl}`);
    console.log(`Keys loaded: ${config.keys.length} (${config.keys.map((key) => key.id).join(', ')}) — hot reload: ${config.keysPath}`);
    console.log(`Upstream: ${config.upstreamBaseUrl}`);
    console.log(`Health:    ${baseUrl}/health`);
    console.log(`Stats:     ${baseUrl}/stats`);
    console.log(`Dashboard: ${baseUrl}/dashboard`);
  });

  const shutdown = () => {
    keysWatcher.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`Failed to start Rerouter: ${err.message}`);
  process.exit(1);
});
