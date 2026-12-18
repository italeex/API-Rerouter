import { loadConfig } from './config.js';
import { KeyPool } from './key-pool.js';
import { createProxyServer } from './proxy-server.js';

async function main() {
  const config = await loadConfig();
  const pool = new KeyPool(config.keys);
  const { server } = createProxyServer({ config, pool });

  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : config.port;
    console.log(`TokenRouter key pool proxy listening on http://${config.host}:${port}`);
    console.log(`Keys loaded: ${config.keys.length} (${config.keys.map((key) => key.id).join(', ')})`);
    console.log(`Upstream: ${config.upstreamBaseUrl}`);
    console.log(`Health: http://${config.host}:${port}/health`);
    console.log(`Stats:  http://${config.host}:${port}/stats`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`Failed to start proxy: ${err.message}`);
  process.exit(1);
});
