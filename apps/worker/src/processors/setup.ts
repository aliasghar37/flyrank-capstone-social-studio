import { createPublisherRegistry } from '../adapters/registry.js';
import { env } from '../config/env.js';
import { pool } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { workerId } from '../lib/worker-id.js';
import { createPublishingRepository } from '../repositories/publishing.js';
import { createPublishProcessor, type CrashPoint } from './publish.js';

// Kills the process at a named point. Only active with ENABLE_CRASH_HOOKS=true (crash demo).
function crashHook(point: CrashPoint): void {
  if (env.ENABLE_CRASH_HOOKS && env.CRASH_AT === point) {
    logger.warn({ point }, 'crash hook: killing worker');
    process.kill(process.pid, 'SIGKILL');
  }
}

export const publishing = createPublishingRepository(pool);
export const resolvePublisher = createPublisherRegistry({
  db: pool,
  env: process.env,
  publicApiUrl: env.PUBLIC_API_URL,
});

export const processor = createPublishProcessor({
  repo: publishing,
  resolvePublisher,
  logger,
  workerId,
  maxAttempts: env.MAX_PUBLISH_ATTEMPTS,
  forceAdapter: env.FORCE_ADAPTER,
  secrets: [env.TELEGRAM_BOT_TOKEN ?? '', env.DISCORD_WEBHOOK_URL ?? ''],
  crash: env.ENABLE_CRASH_HOOKS ? crashHook : undefined,
});
