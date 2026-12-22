import { Queue } from 'bullmq';
import { PUBLISH_QUEUE_NAME, publishJobId, publishJobOptions } from '@studio/shared';
import { redis } from '../db/redis.js';
import type { PublishJobData } from '../processors/publish.js';

export { PUBLISH_QUEUE_NAME };

// Jobs only wake the worker. Scheduled work lives in the slots table,
// so nothing is lost if Redis is flushed.
export const publishQueue = new Queue<PublishJobData>(PUBLISH_QUEUE_NAME, {
  connection: redis,
});

/** Idempotent: BullMQ ignores a second add with the same job id. */
export async function enqueuePublish(slot: {
  id: string;
  attemptCount: number;
  runAt: Date;
}): Promise<void> {
  await publishQueue.add(
    'publish',
    { slotId: slot.id, attemptCount: slot.attemptCount },
    {
      jobId: publishJobId(slot.id, slot.attemptCount),
      delay: Math.max(0, slot.runAt.getTime() - Date.now()),
      ...publishJobOptions,
    },
  );
}
