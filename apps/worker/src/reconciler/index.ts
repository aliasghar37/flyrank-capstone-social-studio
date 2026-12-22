import type { Logger } from 'pino';
import type { Reconciler } from './reconcile.js';

/**
 * Runs a reconciler pass now (worker boot) and then every intervalSeconds.
 * Passes never overlap: a slow pass delays the next one instead of racing it.
 */
export function startReconciler(
  reconciler: Reconciler,
  intervalSeconds: number,
  logger: Logger,
): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();

  const tick = () => {
    running = reconciler
      .runOnce()
      .catch((error: unknown) => logger.error({ error }, 'reconciler pass failed'))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, intervalSeconds * 1000);
      });
  };
  tick();

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
