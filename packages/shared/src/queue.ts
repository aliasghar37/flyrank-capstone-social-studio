// Shared by the API (enqueue on schedule) and the worker (reconciler, retries),
// so both produce the same job id for the same slot and attempt.

export const PUBLISH_QUEUE_NAME = 'publish';

/** One job per slot per attempt. A colon is not allowed in custom BullMQ ids. */
export function publishJobId(slotId: string, attemptCount: number): string {
  return `${slotId}_${attemptCount}`;
}

export const publishJobOptions = {
  attempts: 1, // retries are ours, recorded in publish_attempts
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 1000 },
};
