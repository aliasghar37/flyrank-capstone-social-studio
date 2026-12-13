import type { Pool } from 'pg';

export interface AttemptRecord {
  id: string;
  slotId: string;
  variantId: string;
  postId: string;
  platform: string;
  attemptNo: number;
  adapterKey: string;
  status: string;
  slotStatus: string;
  scheduledAt: Date;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  retryAfterMs: number | null;
  externalId: string | null;
  externalUrl: string | null;
  workerId: string;
  startedAt: Date;
  requestSentAt: Date | null;
  finishedAt: Date | null;
}

interface AttemptRow {
  id: string;
  slot_id: string;
  variant_id: string;
  post_id: string;
  platform: string;
  attempt_no: number;
  adapter_key: string;
  status: string;
  slot_status: string;
  scheduled_at: Date;
  http_status: number | null;
  error_code: string | null;
  error_message: string | null;
  retry_after_ms: number | null;
  external_id: string | null;
  external_url: string | null;
  worker_id: string;
  started_at: Date;
  request_sent_at: Date | null;
  finished_at: Date | null;
}

function toAttempt(row: AttemptRow): AttemptRecord {
  return {
    id: row.id,
    slotId: row.slot_id,
    variantId: row.variant_id,
    postId: row.post_id,
    platform: row.platform,
    attemptNo: row.attempt_no,
    adapterKey: row.adapter_key,
    status: row.status,
    slotStatus: row.slot_status,
    scheduledAt: row.scheduled_at,
    httpStatus: row.http_status,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    retryAfterMs: row.retry_after_ms,
    externalId: row.external_id,
    externalUrl: row.external_url,
    workerId: row.worker_id,
    startedAt: row.started_at,
    requestSentAt: row.request_sent_at,
    finishedAt: row.finished_at,
  };
}

export interface MockPostRecord {
  id: string;
  adapterKey: string;
  body: string;
  createdAt: Date;
}

export function createHistoryRepository(db: Pool) {
  return {
    /** Reads the publish_history view. Filters are optional and combined with AND. */
    async listAttempts(
      ownerId: string,
      filters: { slotId?: string; variantId?: string; status?: string; limit: number },
    ): Promise<AttemptRecord[]> {
      const result = await db.query<AttemptRow>(
        `SELECT * FROM publish_history
         WHERE owner_id = $1
           AND ($2::uuid IS NULL OR slot_id = $2)
           AND ($3::uuid IS NULL OR variant_id = $3)
           AND ($4::text IS NULL OR status = $4)
         ORDER BY started_at DESC, attempt_no DESC
         LIMIT $5`,
        [
          ownerId,
          filters.slotId ?? null,
          filters.variantId ?? null,
          filters.status ?? null,
          filters.limit,
        ],
      );
      return result.rows.map(toAttempt);
    },

    async findMockPost(adapterKey: string, id: string): Promise<MockPostRecord | null> {
      const result = await db.query<{
        id: string;
        adapter_key: string;
        body: string;
        created_at: Date;
      }>(
        'SELECT id, adapter_key, body, created_at FROM mock_posts WHERE id = $1 AND adapter_key = $2',
        [id, adapterKey],
      );
      const row = result.rows[0];
      return row
        ? { id: row.id, adapterKey: row.adapter_key, body: row.body, createdAt: row.created_at }
        : null;
    },
  };
}

export type HistoryRepository = ReturnType<typeof createHistoryRepository>;
