import type { Pool } from 'pg';

/**
 * Cancels the slots a test file left scheduled or waiting to retry. Tests share the
 * local database with the worker, whose reconciler would otherwise publish them,
 * some through a real adapter.
 */
export async function cancelPendingSlots(pool: Pool, titlePrefix: string): Promise<void> {
  await pool.query(
    `UPDATE slots s SET status = 'cancelled', cancel_reason = 'test cleanup'
     FROM variants v JOIN posts p ON p.id = v.post_id
     WHERE v.id = s.variant_id AND p.title LIKE $1 AND s.status IN ('scheduled', 'retry_wait')`,
    [`${titlePrefix}%`],
  );
}
