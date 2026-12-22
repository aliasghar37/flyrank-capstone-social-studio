import { DelayedError, Worker } from 'bullmq';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { redis } from './db/redis.js';
import { logger } from './lib/logger.js';
import type { PublishJobData } from './processors/publish.js';
import { processor, publishing, resolvePublisher } from './processors/setup.js';
import { enqueuePublish, PUBLISH_QUEUE_NAME, publishQueue } from './queues/publish.js';
import { startReconciler } from './reconciler/index.js';
import { createReconciler } from './reconciler/reconcile.js';
import { createReconcilerRepository } from './repositories/reconciler.js';

const reconcilerRepo = createReconcilerRepository(pool);

const worker = new Worker<PublishJobData>(
  PUBLISH_QUEUE_NAME,
  async (job, token) => {
    // A job can wake a few ms before the slot's time; claiming then would find
    // nothing and the job id would be used up. Put it back until the slot is due.
    const slot = await reconcilerRepo.findSlot(job.data.slotId);
    if (slot && slot.runAt.getTime() > Date.now()) {
      await job.moveToDelayed(slot.runAt.getTime() + 250, token);
      throw new DelayedError();
    }

    const outcome = await processor.publishSlot(job.data.slotId);
    if (outcome === 'retry_wait') {
      const next = await reconcilerRepo.findSlot(job.data.slotId);
      if (next) await enqueuePublish(next);
    }
    return outcome;
  },
  { connection: redis, concurrency: 5 },
);

worker.on('completed', (job, outcome) => {
  logger.info({ jobId: job.id, outcome }, 'publish job completed');
});

worker.on('failed', (job, error) => {
  logger.error({ jobId: job?.id, error }, 'publish job failed');
});

const reconciler = createReconciler({
  repo: reconcilerRepo,
  publishing,
  resolvePublisher,
  enqueue: enqueuePublish,
  logger,
  leaseSeconds: env.PUBLISH_LEASE_SECONDS,
  horizonSeconds: env.RECONCILE_INTERVAL_SECONDS * 2,
});
const stopReconciler = startReconciler(reconciler, env.RECONCILE_INTERVAL_SECONDS, logger);

logger.info(
  {
    queue: PUBLISH_QUEUE_NAME,
    leaseSeconds: env.PUBLISH_LEASE_SECONDS,
    maxAttempts: env.MAX_PUBLISH_ATTEMPTS,
    reconcileSeconds: env.RECONCILE_INTERVAL_SECONDS,
  },
  'worker listening',
);

let shuttingDown = false;

// SIGTERM: stop taking jobs, let the current ones finish, then exit.
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down worker');

  await stopReconciler();
  await worker.close();
  await publishQueue.close();
  await pool.end();
  redis.disconnect();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
