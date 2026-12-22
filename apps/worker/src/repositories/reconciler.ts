import type { Pool } from 'pg';

// SQL for the reconciler. Matches the Reconciler section of db/queries/publishing.sql.

export interface DueSlot {
  id: string;
  attemptCount: number;
  /** When the slot should run. Used to compute the BullMQ delay. */
  runAt: Date;
}

export interface StaleSentSlot {
  id: string;
  claimToken: string;
  variantId: string;
  idempotencyKey: string;
  attemptId: string;
  attemptAdapterKey: string;
}

interface DueRow {
  id: string;
  attempt_count: number;
  run_at: Date;
}

const toDue = (row: DueRow): DueSlot => ({
  id: row.id,
  attemptCount: row.attempt_count,
  runAt: row.run_at,
});

export function createReconcilerRepository(db: Pool) {
  return {
    /** Scheduled slots due within the horizon, overdue ones included. */
    async findDueSlots(horizonSeconds: number): Promise<DueSlot[]> {
      const result = await db.query<DueRow>(
        `SELECT id, attempt_count, scheduled_at AS run_at FROM slots
         WHERE status = 'scheduled' AND scheduled_at <= now() + make_interval(secs => $1)
         ORDER BY scheduled_at LIMIT 500`,
        [horizonSeconds],
      );
      return result.rows.map(toDue);
    },

    async findRetryDueSlots(horizonSeconds: number): Promise<DueSlot[]> {
      const result = await db.query<DueRow>(
        `SELECT id, attempt_count, next_attempt_at AS run_at FROM slots
         WHERE status = 'retry_wait' AND next_attempt_at <= now() + make_interval(secs => $1)
         ORDER BY next_attempt_at LIMIT 500`,
        [horizonSeconds],
      );
      return result.rows.map(toDue);
    },

    async findSlot(id: string): Promise<DueSlot | null> {
      const result = await db.query<DueRow>(
        `SELECT id, attempt_count, coalesce(next_attempt_at, scheduled_at) AS run_at FROM slots
         WHERE id = $1 AND status IN ('scheduled', 'retry_wait')`,
        [id],
      );
      return result.rows[0] ? toDue(result.rows[0]) : null;
    },

    /** Crash before the request was sent: nothing went out, so the slot is safe to retry. */
    async recoverStaleLeasesNothingSent(leaseSeconds: number): Promise<string[]> {
      const result = await db.query<{ id: string }>(
        `WITH stale AS (
           SELECT s.id FROM slots s
           WHERE s.status = 'publishing' AND s.claimed_at < now() - make_interval(secs => $1)
             AND NOT EXISTS (
               SELECT 1 FROM publish_attempts a WHERE a.slot_id = s.id AND a.status = 'request_sent')
           FOR UPDATE OF s SKIP LOCKED
         ), closed AS (
           UPDATE publish_attempts a
           SET status = 'failed_retryable', error_code = 'LEASE_EXPIRED',
               error_message = 'worker lease expired before the request was sent', finished_at = now()
           FROM stale WHERE a.slot_id = stale.id AND a.status = 'started'
         )
         UPDATE slots s
         SET status = 'retry_wait', next_attempt_at = now(), claim_token = NULL,
             last_error = 'worker lease expired before the request was sent'
         FROM stale WHERE s.id = stale.id
         RETURNING s.id`,
        [leaseSeconds],
      );
      return result.rows.map((row) => row.id);
    },

    /** Crash after the write-ahead mark: the request may have gone out. */
    async findStaleLeasesRequestSent(leaseSeconds: number): Promise<StaleSentSlot[]> {
      const result = await db.query<{
        id: string;
        claim_token: string;
        variant_id: string;
        idempotency_key: string;
        attempt_id: string;
        attempt_adapter_key: string;
      }>(
        `SELECT s.id, s.claim_token, s.variant_id, s.idempotency_key,
                a.id AS attempt_id, a.adapter_key AS attempt_adapter_key
         FROM slots s
         JOIN publish_attempts a ON a.slot_id = s.id AND a.status = 'request_sent'
         WHERE s.status = 'publishing' AND s.claimed_at < now() - make_interval(secs => $1)
         LIMIT 100`,
        [leaseSeconds],
      );
      return result.rows.map((row) => ({
        id: row.id,
        claimToken: row.claim_token,
        variantId: row.variant_id,
        idempotencyKey: row.idempotency_key,
        attemptId: row.attempt_id,
        attemptAdapterKey: row.attempt_adapter_key,
      }));
    },

    /** Lookup proved nothing was posted: close the attempt and retry the slot. */
    async retryAfterLookupMiss(slot: StaleSentSlot): Promise<boolean> {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const updated = await client.query(
          `UPDATE slots SET status = 'retry_wait', next_attempt_at = now(), claim_token = NULL,
                  last_error = 'worker stopped after marking the request; lookup found no post'
           WHERE id = $1 AND status = 'publishing' AND claim_token = $2`,
          [slot.id, slot.claimToken],
        );
        if (updated.rowCount !== 1) {
          await client.query('ROLLBACK');
          return false;
        }
        await client.query(
          `UPDATE publish_attempts
           SET status = 'failed_retryable', error_code = 'LEASE_EXPIRED',
               error_message = 'worker stopped after marking the request; lookup found no post',
               finished_at = now()
           WHERE id = $1 AND status = 'request_sent'`,
          [slot.attemptId],
        );
        await client.query('COMMIT');
        return true;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async cancelSlotsForUnapprovedVariants(): Promise<string[]> {
      const result = await db.query<{ id: string }>(
        `UPDATE slots s SET status = 'cancelled', cancel_reason = 'variant_no_longer_approved',
                next_attempt_at = NULL
         FROM variants v
         WHERE v.id = s.variant_id AND v.status <> 'approved'
           AND s.status IN ('scheduled', 'retry_wait')
         RETURNING s.id`,
      );
      return result.rows.map((row) => row.id);
    },
  };
}

export type ReconcilerRepository = ReturnType<typeof createReconcilerRepository>;
