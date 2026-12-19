/**
 * Graceful shutdown helper: reject new proxy requests with 503 while draining
 * in-flight requests up to timeoutMs, then stop listening, force-close
 * remaining connections and release the history database.
 */
export async function gracefulShutdown({
  server,
  proxy = null,
  keysWatcher = null,
  configWatcher = null,
  history = null,
  timeoutMs = 15_000,
  logger = console,
}) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 15_000;
  const deadline = Date.now() + timeout;

  try {
    proxy?.beginDrain?.();
  } catch {
    // Continue closing resources.
  }
  try {
    keysWatcher?.close?.();
  } catch {
    // Continue closing resources.
  }
  try {
    configWatcher?.close?.();
  } catch {
    // Continue closing resources.
  }

  let idle = true;
  if (proxy && typeof proxy.waitForIdle === 'function') {
    // Keep the listener open while draining so /v1/* requests receive an
    // explicit 503 draining response instead of a bare connection refusal.
    idle = await proxy.waitForIdle(Math.max(0, deadline - Date.now()));
  }

  let serverClosed = Promise.resolve();
  if (server && server.listening) {
    serverClosed = new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    const remaining = Math.max(0, Math.min(1000, deadline - Date.now()));
    const result = await Promise.race([
      serverClosed.then(() => 'closed'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), remaining)),
    ]);
    if (result === 'timeout') {
      server.closeAllConnections?.();
      await Promise.race([
        serverClosed,
        new Promise((resolve) => setTimeout(resolve, 250)),
      ]);
    }
  }

  if (!idle) {
    logger?.warn?.('Shutdown timeout reached; closing remaining connections');
  }

  try {
    history?.close?.();
  } catch {
    // Ignore history close errors during shutdown.
  }

  return { idle, closedAt: Date.now() };
}
