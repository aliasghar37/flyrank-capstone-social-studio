import type { Pool, PoolClient } from 'pg';

// SQL for the publish path. Matches db/queries/publishing.sql.
// Every write after the claim is fenced on claim_token: 0 rows means the lease was lost.

export interface ClaimedSlot {
  id: string;
  variantId: string;
  ownerId: string;
  adapterKey: string;
  idempotencyKey: string;
  attemptCount: number;
  claimToken: string;
}

export interface VariantForPublish {
  id: string;
  status: string;
  body: string;
  platform: string;
  sourceUrl: string | null;
}

export interface FailureInput {
  slotId: string;
  claimToken: string;
  attemptId: string;
  message: string;
  httpStatus?: number;
  errorCode?: string;
  retryAfterMs?: number;
}

async function inTransaction<T>(db: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Thrown inside a transaction to roll it back when a fenced update hits 0 rows. */
class LeaseLost extends Error {}

export function createPublishingRepository(db: Pool) {
  return {
    /** Atomic claim (L3). Returns null when the slot is not claimable: done, cancelled or owned by another worker. */
    async claim(slotId: string, claimToken: string, workerId: string): Promise<ClaimedSlot | null> {
      const result = await db.query<{
        id: string;
        variant_id: string;
        owner_id: string;
        adapter_key: string;
        idempotency_key: string;
        attempt_count: number;
      }>(
        `UPDATE slots
         SET status = 'publishing', claim_token = $2, claimed_by = $3, claimed_at = now(),
             attempt_count = attempt_count + 1, next_attempt_at = NULL
         WHERE id = $1
           AND (status = 'scheduled' OR (status = 'retry_wait' AND next_attempt_at <= now()))
         RETURNING id, variant_id, owner_id, adapter_key, idempotency_key, attempt_count`,
        [slotId, claimToken, workerId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        variantId: row.variant_id,
        ownerId: row.owner_id,
        adapterKey: row.adapter_key,
        idempotencyKey: row.idempotency_key,
        attemptCount: row.attempt_count,
        claimToken,
      };
    },

    async getVariant(variantId: string): Promise<VariantForPublish | null> {
      const result = await db.query<{
        id: string;
        status: string;
        body: string;
        platform: string;
        source_url: string | null;
      }>(
        `SELECT v.id, v.status, v.body, v.platform, p.source_url
         FROM variants v JOIN posts p ON p.id = v.post_id
         WHERE v.id = $1`,
        [variantId],
      );
      const row = result.rows[0];
      return row
        ? {
            id: row.id,
            status: row.status,
            body: row.body,
            platform: row.platform,
            sourceUrl: row.source_url,
          }
        : null;
    },

    async cancelNotApproved(slotId: string, claimToken: string): Promise<void> {
      await db.query(
        `UPDATE slots SET status = 'cancelled', claim_token = NULL,
                cancel_reason = 'variant_no_longer_approved'
         WHERE id = $1 AND status = 'publishing' AND claim_token = $2`,
        [slotId, claimToken],
      );
    },

    async startAttempt(slot: ClaimedSlot, adapterKey: string, workerId: string): Promise<string> {
      const result = await db.query<{ id: string }>(
        `INSERT INTO publish_attempts
           (slot_id, owner_id, idempotency_key, attempt_no, adapter_key, claim_token, worker_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          slot.id,
          slot.ownerId,
          slot.idempotencyKey,
          slot.attemptCount,
          adapterKey,
          slot.claimToken,
          workerId,
        ],
      );
      return result.rows[0]!.id;
    },

    /** Write-ahead mark, immediately before the network call. False = lease lost; do not send. */
    async markRequestSent(attemptId: string, claimToken: string): Promise<boolean> {
      const result = await db.query(
        `UPDATE publish_attempts a
         SET status = 'request_sent', request_sent_at = now()
         FROM slots s
         WHERE a.id = $1 AND a.status = 'started'
           AND s.id = a.slot_id AND s.status = 'publishing' AND s.claim_token = $2`,
        [attemptId, claimToken],
      );
      return result.rowCount === 1;
    },

    /**
     * Records the success in one transaction: attempt, slot and variant. The partial
     * unique index on publish_attempts (L4) refuses a second success for the same slot.
     * Returns false if the lease was lost.
     */
    async recordSuccess(input: {
      slotId: string;
      claimToken: string;
      attemptId: string;
      variantId: string;
      externalId: string;
      externalUrl: string;
    }): Promise<boolean> {
      try {
        return await inTransaction(db, async (client) => {
          const slot = await client.query(
            `UPDATE slots
             SET status = 'published', external_id = $3, external_url = $4, published_at = now(),
                 claim_token = NULL, last_error = NULL
             WHERE id = $1 AND ((status = 'publishing' AND claim_token = $2) OR status = 'uncertain')`,
            [input.slotId, input.claimToken, input.externalId, input.externalUrl],
          );
          if (slot.rowCount !== 1) throw new LeaseLost();
          await client.query(
            `UPDATE publish_attempts
             SET status = 'succeeded', external_id = $2, external_url = $3, finished_at = now()
             WHERE id = $1 AND status IN ('request_sent', 'uncertain')`,
            [input.attemptId, input.externalId, input.externalUrl],
          );
          await client.query(
            `UPDATE variants SET status = 'published' WHERE id = $1 AND status = 'approved'`,
            [input.variantId],
          );
          return true;
        });
      } catch (error) {
        if (error instanceof LeaseLost) return false;
        throw error;
      }
    },

    async recordRetryableFailure(input: FailureInput & { delaySeconds: number }): Promise<void> {
      await inTransaction(db, async (client) => {
        const slot = await client.query(
          `UPDATE slots
           SET status = 'retry_wait', next_attempt_at = now() + make_interval(secs => $3),
               claim_token = NULL, last_error = $4
           WHERE id = $1 AND status = 'publishing' AND claim_token = $2`,
          [input.slotId, input.claimToken, input.delaySeconds, input.message],
        );
        if (slot.rowCount !== 1) throw new LeaseLost();
        await client.query(
          `UPDATE publish_attempts
           SET status = 'failed_retryable', http_status = $3, error_code = $4, error_message = $2,
               retry_after_ms = $5, finished_at = now()
           WHERE id = $1 AND status IN ('started', 'request_sent')`,
          [
            input.attemptId,
            input.message,
            input.httpStatus ?? null,
            input.errorCode ?? null,
            input.retryAfterMs ?? null,
          ],
        );
      }).catch(ignoreLeaseLost);
    },

    async recordPermanentFailure(input: FailureInput): Promise<void> {
      await inTransaction(db, async (client) => {
        const slot = await client.query(
          `UPDATE slots SET status = 'failed', claim_token = NULL, last_error = $3
           WHERE id = $1 AND status = 'publishing' AND claim_token = $2`,
          [input.slotId, input.claimToken, input.message],
        );
        if (slot.rowCount !== 1) throw new LeaseLost();
        await client.query(
          `UPDATE publish_attempts
           SET status = 'failed_permanent', http_status = $3, error_code = $4, error_message = $2,
               finished_at = now()
           WHERE id = $1 AND status IN ('started', 'request_sent')`,
          [input.attemptId, input.message, input.httpStatus ?? null, input.errorCode ?? null],
        );
      }).catch(ignoreLeaseLost);
    },

    /** The request may have reached the platform and we cannot check. Never retried automatically. */
    async markUncertain(input: FailureInput): Promise<void> {
      await inTransaction(db, async (client) => {
        const slot = await client.query(
          `UPDATE slots SET status = 'uncertain', claim_token = NULL, last_error = $3
           WHERE id = $1 AND status = 'publishing' AND claim_token = $2`,
          [input.slotId, input.claimToken, input.message],
        );
        if (slot.rowCount !== 1) throw new LeaseLost();
        await client.query(
          `UPDATE publish_attempts
           SET status = 'uncertain', http_status = $3, error_code = $4, error_message = $2
           WHERE id = $1 AND status = 'request_sent'`,
          [input.attemptId, input.message, input.httpStatus ?? null, input.errorCode ?? null],
        );
      }).catch(ignoreLeaseLost);
    },
  };
}

function ignoreLeaseLost(error: unknown): void {
  if (!(error instanceof LeaseLost)) throw error;
}

export type PublishingRepository = ReturnType<typeof createPublishingRepository>;
