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

export function createSlotsRepository(db: Pool) {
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
