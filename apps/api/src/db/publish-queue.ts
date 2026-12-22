import { Queue } from 'bullmq';
import { PUBLISH_QUEUE_NAME, publishJobId, publishJobOptions } from '@studio/shared';
import { logger } from '../lib/logger.js';
import type { WakeSlot } from '../services/wake.js';
import { redis } from './redis.js';

const queue = new Queue(PUBLISH_QUEUE_NAME, { connection: redis });

export const wakeSlot: WakeSlot = async (slot) => {
  try {
    await queue.add(
      'publish',
      { slotId: slot.id, attemptCount: slot.attemptCount },
      {
        jobId: publishJobId(slot.id, slot.attemptCount),
        delay: Math.max(0, slot.runAt.getTime() - Date.now()),
        ...publishJobOptions,
      },
    );
  } catch (error) {
    logger.warn({ slotId: slot.id, error }, 'could not enqueue; the reconciler will pick it up');
  }
};
