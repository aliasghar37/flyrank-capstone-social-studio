import type { Violation } from '@studio/shared';
import type { Pool, PoolClient } from 'pg';

export interface VariantRecord {
  id: string;
  postId: string;
  ownerId: string;
  platform: string;
  body: string;
  hashtags: string[];
  status: string;
  origin: string;
  validationReport: unknown;
  rejectionReason: string | null;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface GenerationRunRecord {
  id: string;
  postId: string;
  platform: string;
  engine: string;
  outcome: 'stored' | 'blocked';
  variantId: string | null;
  model: string | null;
  attempts: number;
  promptTokens: number | null;
  completionTokens: number | null;
  violations: Violation[];
  latencyMs: number;
  createdAt: Date;
}

export interface NewVariant {
  postId: string;
  ownerId: string;
  platform: string;
  body: string;
  hashtags: string[];
  origin: 'template' | 'manual' | 'ai';
  validationReport: object;
}

export interface NewGenerationRun {
  postId: string;
  ownerId: string;
  platform: string;
  engine: string;
  latencyMs: number;
  /** AI runs only. */
  model?: string;
  attempts?: number;
  promptTokens?: number;
  completionTokens?: number;
}

const VARIANT_COLUMNS = `id, post_id, owner_id, platform, body, hashtags, status, origin,
  validation_report, rejection_reason, reviewed_by, reviewed_at, version, created_at, updated_at`;

interface VariantRow {
  id: string;
  post_id: string;
  owner_id: string;
  platform: string;
  body: string;
  hashtags: string[];
  status: string;
  origin: string;
  validation_report: unknown;
  rejection_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

function toVariant(row: VariantRow): VariantRecord {
  return {
    id: row.id,
    postId: row.post_id,
    ownerId: row.owner_id,
    platform: row.platform,
    body: row.body,
    hashtags: row.hashtags,
    status: row.status,
    origin: row.origin,
    validationReport: row.validation_report,
    rejectionReason: row.rejection_reason,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type EditOutcome =
  | { kind: 'ok'; variant: VariantRecord; cancelledSlots: number }
  | { kind: 'not_found' | 'published' | 'publishing' };

/** Thrown when the post already has a live (non-rejected) variant for the platform. */
export class LiveVariantExistsError extends Error {
  constructor(readonly platform: string) {
    super(`A live variant already exists for ${platform}`);
  }
}

async function insertVariant(client: PoolClient, variant: NewVariant): Promise<VariantRecord> {
  try {
    const result = await client.query<VariantRow>(
      `INSERT INTO variants (post_id, owner_id, platform, body, hashtags, origin, validation_report)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${VARIANT_COLUMNS}`,
      [
        variant.postId,
        variant.ownerId,
        variant.platform,
        variant.body,
        variant.hashtags,
        variant.origin,
        variant.validationReport,
      ],
    );
    return toVariant(result.rows[0]!);
  } catch (error) {
    if (isUniqueViolation(error, 'variants_live_platform_uq')) {
      throw new LiveVariantExistsError(variant.platform);
    }
    throw error;
  }
}

function runValues(run: NewGenerationRun) {
  return [
    run.postId,
    run.ownerId,
    run.platform,
    run.engine,
    run.latencyMs,
    run.model ?? null,
    run.attempts ?? 1,
    run.promptTokens ?? null,
    run.completionTokens ?? null,
  ];
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  const pgError = error as { code?: string; constraint?: string };
  return pgError.code === '23505' && pgError.constraint === constraint;
}

export function createVariantsRepository(db: Pool) {
  async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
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

  return {
    storeGenerated(variant: NewVariant, run: NewGenerationRun): Promise<VariantRecord> {
      return inTransaction(async (client) => {
        const stored = await insertVariant(client, variant);
        await client.query(
          `INSERT INTO generation_runs (post_id, owner_id, platform, engine, latency_ms, model, attempts,
             prompt_tokens, completion_tokens, outcome, variant_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'stored', $10)`,
          [...runValues(run), stored.id],
        );
        return stored;
      });
    },

    async logBlocked(run: NewGenerationRun, violations: Violation[]): Promise<void> {
      await db.query(
        `INSERT INTO generation_runs (post_id, owner_id, platform, engine, latency_ms, model, attempts,
           prompt_tokens, completion_tokens, outcome, violations)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'blocked', $10)`,
        [...runValues(run), JSON.stringify(violations)],
      );
    },

    storeManual(variant: NewVariant): Promise<VariantRecord> {
      return inTransaction((client) => insertVariant(client, variant));
    },

    async listByPost(ownerId: string, postId: string): Promise<VariantRecord[]> {
      const result = await db.query<VariantRow>(
        `SELECT ${VARIANT_COLUMNS} FROM variants
         WHERE owner_id = $1 AND post_id = $2
         ORDER BY created_at, platform`,
        [ownerId, postId],
      );
      return result.rows.map(toVariant);
    },

    async findById(ownerId: string, id: string): Promise<VariantRecord | null> {
      const result = await db.query<VariantRow>(
        `SELECT ${VARIANT_COLUMNS} FROM variants WHERE owner_id = $1 AND id = $2`,
        [ownerId, id],
      );
      return result.rows[0] ? toVariant(result.rows[0]) : null;
    },

    async review(
      ownerId: string,
      id: string,
      decision: { status: 'approved' | 'rejected'; reviewer: string; reason?: string | null },
    ): Promise<VariantRecord | null> {
      const result = await db.query<VariantRow>(
        `UPDATE variants
         SET status = $3, reviewed_by = $4, reviewed_at = now(), rejection_reason = $5
         WHERE owner_id = $1 AND id = $2 AND status = 'draft'
         RETURNING ${VARIANT_COLUMNS}`,
        [ownerId, id, decision.status, decision.reviewer, decision.reason ?? null],
      );
      return result.rows[0] ? toVariant(result.rows[0]) : null;
    },

    /**
     * Replaces the body and returns the variant to draft. Any slot that has not started
     * publishing is cancelled in the same transaction, so an edited text never goes out
     * under an old approval.
     */
    edit(
      ownerId: string,
      id: string,
      update: { body: string; hashtags: string[]; validationReport: object },
    ): Promise<EditOutcome> {
      return inTransaction(async (client) => {
        const locked = await client.query<{ status: string; platform: string }>(
          `SELECT status, platform FROM variants WHERE owner_id = $1 AND id = $2 FOR UPDATE`,
          [ownerId, id],
        );
        const status = locked.rows[0]?.status;
        if (!status) return { kind: 'not_found' };
        if (status === 'published') return { kind: 'published' };

        const busy = await client.query(
          `SELECT 1 FROM slots WHERE variant_id = $1 AND status IN ('publishing', 'uncertain')`,
          [id],
        );
        if (busy.rowCount) return { kind: 'publishing' };

        const cancelled = await client.query(
          `UPDATE slots SET status = 'cancelled', cancel_reason = 'variant edited after scheduling'
           WHERE variant_id = $1 AND status IN ('scheduled', 'retry_wait')`,
          [id],
        );

        try {
          const result = await client.query<VariantRow>(
            `UPDATE variants
             SET body = $3, hashtags = $4, validation_report = $5, status = 'draft',
                 reviewed_by = NULL, reviewed_at = NULL, rejection_reason = NULL
             WHERE owner_id = $1 AND id = $2
             RETURNING ${VARIANT_COLUMNS}`,
            [ownerId, id, update.body, update.hashtags, update.validationReport],
          );
          return {
            kind: 'ok',
            variant: toVariant(result.rows[0]!),
            cancelledSlots: cancelled.rowCount ?? 0,
          };
        } catch (error) {
          // Reopening a rejected variant while another live one exists for the platform.
          if (isUniqueViolation(error, 'variants_live_platform_uq')) {
            throw new LiveVariantExistsError(locked.rows[0]!.platform);
          }
          throw error;
        }
      });
    },

    async listRuns(ownerId: string, postId: string): Promise<GenerationRunRecord[]> {
      const result = await db.query<{
        id: string;
        post_id: string;
        platform: string;
        engine: string;
        outcome: 'stored' | 'blocked';
        variant_id: string | null;
        model: string | null;
        attempts: number;
        prompt_tokens: number | null;
        completion_tokens: number | null;
        violations: Violation[];
        latency_ms: number;
        created_at: Date;
      }>(
        `SELECT id, post_id, platform, engine, outcome, variant_id, model, attempts, prompt_tokens,
                completion_tokens, violations, latency_ms, created_at
         FROM generation_runs
         WHERE owner_id = $1 AND post_id = $2
         ORDER BY created_at DESC, id`,
        [ownerId, postId],
      );
      return result.rows.map((row) => ({
        id: row.id,
        postId: row.post_id,
        platform: row.platform,
        engine: row.engine,
        outcome: row.outcome,
        variantId: row.variant_id,
        model: row.model,
        attempts: row.attempts,
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
        violations: row.violations,
        latencyMs: row.latency_ms,
        createdAt: row.created_at,
      }));
    },
  };
}

export type VariantsRepository = ReturnType<typeof createVariantsRepository>;
