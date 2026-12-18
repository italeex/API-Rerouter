import { watchFile, unwatchFile } from 'node:fs';
import { loadKeysFile } from './config.js';

/**
 * Watch keys.json and hot-reload the pool in place. Invalid or partially
 * written files are ignored and the previous keys stay active; the next valid
 * write is picked up automatically.
 */
export function watchKeysFile({
  keysPath,
  pool,
  intervalMs = 1000,
  logger = console,
  onReload = null,
  onError = null,
}) {
  let closed = false;
  let chain = Promise.resolve();

  async function reloadNow(reason = 'watch') {
    if (closed) return null;
    const keys = await loadKeysFile(keysPath);
    if (closed) return null;
    const summary = pool.reload(keys);
    const detail = [
      `${summary.total} total`,
      `+${summary.added}`,
      summary.updated ? `~${summary.updated}` : null,
      summary.removed ? `-${summary.removed}` : null,
    ].filter(Boolean).join(' ');
    logger.log?.(`Keys hot-reloaded (${reason}): ${detail}`);
    onReload?.(summary);
    return summary;
  }

  function schedule(reason) {
    if (closed) return chain;
    chain = chain.then(async () => {
      if (closed) return null;
      try {
        return await reloadNow(reason);
      } catch (err) {
        if (!closed) {
          logger.warn?.(`Keys hot-reload failed, keeping current keys: ${err.message}`);
          onError?.(err);
        }
        return null;
      }
    });
    return chain;
  }

  const listener = () => schedule('file change');
  watchFile(keysPath, { interval: intervalMs, persistent: false }, listener);

  return {
    reloadNow: () => schedule('manual'),
    close() {
      closed = true;
      unwatchFile(keysPath, listener);
    },
  };
}
