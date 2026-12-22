import type { Pool } from 'pg';

export interface SlotRecord {
  id: string;
  variantId: string;
  ownerId: string;
  adapterKey: string;
  scheduledAt: Date;
  status: string;
  idempotencyKey: string;
  attemptCount: number;
  externalId: string | null;
  externalUrl: string | null;
  lastError: string | null;
  publishedAt: Date | null;
  cancelReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface SlotRow {
  id: string;
  variant_id: string;
  owner_id: string;
  adapter_key: string;
  scheduled_at: Date;
  status: string;
  idempotency_key: string;
  attempt_count: number;
  external_id: string | null;
  external_url: string | null;
  last_error: string | null;
  published_at: Date | null;
  cancel_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

const SLOT_COLUMNS = `id, variant_id, owner_id, adapter_key, scheduled_at, status, idempotency_key,
  attempt_count, external_id, external_url, last_error, published_at, cancel_reason, created_at, updated_at`;

function toSlot(row: SlotRow): SlotRecord {
  return {
    id: row.id,
    variantId: row.variant_id,
    ownerId: row.owner_id,
    adapterKey: row.adapter_key,
    scheduledAt: row.scheduled_at,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    attemptCount: row.attempt_count,
    externalId: row.external_id,
    externalUrl: row.external_url,
    lastError: row.last_error,
    publishedAt: row.published_at,
    cancelReason: row.cancel_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type CreateSlotOutcome =
  | { kind: 'ok'; slot: SlotRecord }
  | { kind: 'not_approved'; status: string }
  | { kind: 'already_scheduled' };

export interface CalendarSlot extends SlotRecord {
  platform: string;
  postId: string;
  postTitle: string | null;
  variantStatus: string;
  nextAttemptAt: Date | null;
}

export type SlotChangeOutcome =
  | { kind: 'ok'; slot: SlotRecord }
  | { kind: 'not_found' }
  | { kind: 'wrong_status'; status: string };

export function createSlotsRepository(db: Pool) {
  /** Explains why a guarded update touched 0 rows. */
  async function why(ownerId: string, id: string): Promise<SlotChangeOutcome> {
    const result = await db.query<{ status: string }>(
      'SELECT status FROM slots WHERE owner_id = $1 AND id = $2',
      [ownerId, id],
    );
    const row = result.rows[0];
    return row ? { kind: 'wrong_status', status: row.status } : { kind: 'not_found' };
  }

  return {
    /**
     * Inserts a slot for an approved variant. The slot insert trigger re-checks the
     * variant status under a row lock, and the partial unique index allows only one
     * active slot per variant, so concurrent requests cannot create two.
     */
    async create(input: {
      ownerId: string;
      variantId: string;
      adapterKey: string;
      scheduledAt: Date;
    }): Promise<CreateSlotOutcome> {
      try {
        const result = await db.query<SlotRow>(
          `INSERT INTO slots (variant_id, owner_id, adapter_key, scheduled_at)
           VALUES ($1, $2, $3, $4)
           RETURNING ${SLOT_COLUMNS}`,
          [input.variantId, input.ownerId, input.adapterKey, input.scheduledAt],
        );
        return { kind: 'ok', slot: toSlot(result.rows[0]!) };
      } catch (error) {
        const pgError = error as { code?: string; constraint?: string; message?: string };
        if (pgError.code === '23505' && pgError.constraint === 'slots_one_active_per_variant_uq') {
          return { kind: 'already_scheduled' };
        }
        if (pgError.code === 'SS003') {
          const status = /status: (\w+)/.exec(pgError.message ?? '')?.[1] ?? 'unknown';
          return { kind: 'not_approved', status };
        }
        throw error;
      }
    },

    async findById(ownerId: string, id: string): Promise<SlotRecord | null> {
      const result = await db.query<SlotRow>(
        `SELECT ${SLOT_COLUMNS} FROM slots WHERE owner_id = $1 AND id = $2`,
        [ownerId, id],
      );
      return result.rows[0] ? toSlot(result.rows[0]) : null;
    },

    /** Calendar: slots with their variant and post, filtered by time range and status. */
    async listCalendar(
      ownerId: string,
      filters: { from?: Date; to?: Date; status?: string; limit: number },
    ): Promise<CalendarSlot[]> {
      const columns = SLOT_COLUMNS.split(',')
        .map((column) => `s.${column.trim()}`)
        .join(', ');
      const result = await db.query<
        SlotRow & {
          platform: string;
          post_id: string;
          post_title: string | null;
          variant_status: string;
          next_attempt_at: Date | null;
        }
      >(
        `SELECT ${columns}, s.next_attempt_at, v.platform, v.status AS variant_status,
                p.id AS post_id, p.title AS post_title
         FROM slots s
         JOIN variants v ON v.id = s.variant_id
         JOIN posts p ON p.id = v.post_id
         WHERE s.owner_id = $1
           AND ($2::timestamptz IS NULL OR s.scheduled_at >= $2)
           AND ($3::timestamptz IS NULL OR s.scheduled_at < $3)
           AND ($4::text IS NULL OR s.status = $4)
         ORDER BY s.scheduled_at, s.id
         LIMIT $5`,
        [ownerId, filters.from ?? null, filters.to ?? null, filters.status ?? null, filters.limit],
      );
      return result.rows.map((row) => ({
        ...toSlot(row),
        platform: row.platform,
        postId: row.post_id,
        postTitle: row.post_title,
        variantStatus: row.variant_status,
        nextAttemptAt: row.next_attempt_at,
      }));
    },

    /** Only a slot that is not being published right now can be cancelled. */
    async cancel(ownerId: string, id: string): Promise<SlotChangeOutcome> {
      const result = await db.query<SlotRow>(
        `UPDATE slots SET status = 'cancelled', cancel_reason = 'cancelled_by_user'
         WHERE owner_id = $1 AND id = $2 AND status IN ('scheduled', 'retry_wait')
         RETURNING ${SLOT_COLUMNS}`,
        [ownerId, id],
      );
      return result.rows[0] ? { kind: 'ok', slot: toSlot(result.rows[0]) } : why(ownerId, id);
    },

    /** A person checked the platform and saw the post: settle the uncertain slot as published. */
    async resolvePublished(
      ownerId: string,
      id: string,
      externalUrl: string | null,
    ): Promise<SlotChangeOutcome> {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query<SlotRow>(
          `UPDATE slots SET status = 'published', published_at = now(),
                  external_url = coalesce($3, external_url), last_error = NULL,
                  resolved_by = $1, resolved_at = now()
           WHERE owner_id = $1 AND id = $2 AND status = 'uncertain'
           RETURNING ${SLOT_COLUMNS}`,
          [ownerId, id, externalUrl],
        );
        const row = result.rows[0];
        if (!row) {
          await client.query('ROLLBACK');
          return why(ownerId, id);
        }
        await client.query(
          `UPDATE publish_attempts
           SET status = 'succeeded', external_url = coalesce($3, external_url),
               resolved_by = $2, finished_at = now()
           WHERE slot_id = $1 AND status = 'uncertain'`,
          [id, ownerId, externalUrl],
        );
        await client.query(
          `UPDATE variants SET status = 'published' WHERE id = $1 AND status = 'approved'`,
          [row.variant_id],
        );
        await client.query('COMMIT');
        return { kind: 'ok', slot: toSlot(row) };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    /** A person checked the platform and the post is not there: publish again. */
    async resolveRetry(ownerId: string, id: string): Promise<SlotChangeOutcome> {
      const result = await db.query<SlotRow>(
        `UPDATE slots SET status = 'retry_wait', next_attempt_at = now(),
                resolved_by = $1, resolved_at = now()
         WHERE owner_id = $1 AND id = $2 AND status = 'uncertain'
         RETURNING ${SLOT_COLUMNS}`,
        [ownerId, id],
      );
      return result.rows[0] ? { kind: 'ok', slot: toSlot(result.rows[0]) } : why(ownerId, id);
    },

    async listByVariant(ownerId: string, variantId: string): Promise<SlotRecord[]> {
      const result = await db.query<SlotRow>(
        `SELECT ${SLOT_COLUMNS} FROM slots
         WHERE owner_id = $1 AND variant_id = $2
         ORDER BY created_at DESC, id`,
        [ownerId, variantId],
      );
      return result.rows.map(toSlot);
    },
  };
}

export type SlotsRepository = ReturnType<typeof createSlotsRepository>;
