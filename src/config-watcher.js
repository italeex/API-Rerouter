import { watchFile, unwatchFile } from 'node:fs';
import { loadConfigFile, applyConfigReload } from './config.js';

/**
 * Watch config.json and hot-reload mutable proxy settings in place.
 * Restart-only fields (host, port, keys file, history DB settings) are
 * ignored with a warning. Invalid or partially written files keep the
 * previous configuration active.
 */
export function watchConfigFile({
  configPath,
  config,
  cwd = process.cwd(),
  env = process.env,
  intervalMs = 1000,
  logger = console,
  onReload = null,
  onError = null,
}) {
  let closed = false;
  let chain = Promise.resolve();

  async function reloadNow(reason = 'watch') {
    if (closed) return null;
    const next = await loadConfigFile({ cwd, env, configPath });
    if (closed) return null;
    const { changed, ignored } = applyConfigReload(config, next);
    const summary = { at: Date.now(), changed, ignored, reason };
    config.lastReload = { at: summary.at, changed, ignored };

    if (changed.length) {
      logger.log?.(`Config hot-reloaded (${reason}): ${changed.join(', ')}`);
    }
    if (ignored.length) {
      logger.warn?.(`Config hot-reload ignored restart-only fields: ${ignored.join(', ')}`);
    }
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
          logger.warn?.(`Config hot-reload failed, keeping current config: ${err.message}`);
          onError?.(err);
        }
        return null;
      }
    });
    return chain;
  }

  const listener = () => schedule('file change');
  watchFile(configPath, { interval: intervalMs, persistent: false }, listener);

  return {
    reloadNow: () => schedule('manual'),
    close() {
      closed = true;
      unwatchFile(configPath, listener);
    },
  };
}
