import type { Pool } from 'pg';
import type {
  MockAdapterKey,
  PublishRequest,
  PublishResult,
  SocialPublisher,
} from '@studio/shared';

interface MockPostRow {
  id: string;
}

/**
 * Records what would be posted in mock_posts. The unique idempotency_key makes a
 * repeated call return the first row instead of adding a second one. No length
 * rules here: validation belongs to the variant validator (spec 14.2).
 */
export class MockPublisher implements SocialPublisher {
  readonly supportsIdempotentLookup = true;

  constructor(
    readonly key: MockAdapterKey,
    private readonly db: Pool,
    private readonly publicApiUrl: string,
  ) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    const result = await this.db.query<MockPostRow>(
      `INSERT INTO mock_posts (adapter_key, idempotency_key, owner_id, body)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
       RETURNING id`,
      [this.key, req.idempotencyKey, req.ownerId, req.text],
    );
    return this.toResult(result.rows[0]!);
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<PublishResult | null> {
    const result = await this.db.query<MockPostRow>(
      'SELECT id FROM mock_posts WHERE idempotency_key = $1',
      [idempotencyKey],
    );
    return result.rows[0] ? this.toResult(result.rows[0]) : null;
  }

  private toResult(row: MockPostRow): PublishResult {
    const base = this.publicApiUrl.replace(/\/$/, '');
    return { externalId: row.id, externalUrl: `${base}/preview/${this.key}/${row.id}` };
  }
}
