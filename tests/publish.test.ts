import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelPendingSlots } from './cleanup.js';
import type { PublishResult, SocialPublisher } from '@studio/shared';
import { PublishError } from '@studio/shared';
import type { PublishProcessorDeps } from '../apps/worker/src/processors/publish.js';

// Needs a migrated database: TEST_DATABASE_URL=postgresql://... pnpm test
const databaseUrl = process.env.TEST_DATABASE_URL;

const WEBHOOK = 'https://discord.test/api/webhooks/1/secret-token';

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response>;

describe.skipIf(!databaseUrl)('publish processor', () => {
  let app: Express;
  let pool: Pool;
  let makeProcessor: (overrides?: Partial<PublishProcessorDeps>) => {
    publishSlot: (slotId: string) => Promise<string>;
  };
  let fetchHandler: FetchHandler;
  let discordCalls = 0;
  const unique = randomUUID();
  const sourceUrl = `https://example.com/blog/${unique}`;
  const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

  // Stands in for Discord. Counts POSTs so a test can prove only one message was sent.
  const fakeFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') discordCalls += 1;
    return fetchHandler(url, init);
  }) as typeof fetch;

  const json = (status: number, body: unknown) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

  const discordOk: FetchHandler = (_url, init) =>
    init?.method === 'POST'
      ? json(200, { id: `${Date.now()}${discordCalls}`, channel_id: '222' })
      : json(200, { guild_id: '111' });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.LOG_LEVEL = 'silent';
    const { pool: dbPool } = await import('../apps/api/src/db/pool.js');
    const { requireOwner } = await import('../apps/api/src/middleware/auth.js');
    const { errorHandler } = await import('../apps/api/src/middleware/error-handler.js');
    const { createHistoryRepository } = await import('../apps/api/src/repositories/history.js');
    const { createPostsRepository } = await import('../apps/api/src/repositories/posts.js');
    const { createSlotsRepository } = await import('../apps/api/src/repositories/slots.js');
    const { createVariantsRepository } = await import('../apps/api/src/repositories/variants.js');
    const { createHistoryRouter } = await import('../apps/api/src/routes/history.js');
    const { createPostsRouter } = await import('../apps/api/src/routes/posts.js');
    const { createPreviewRouter } = await import('../apps/api/src/routes/preview.js');
    const { createReviewRouter } = await import('../apps/api/src/routes/review.js');
    const { createVariantsRouter } = await import('../apps/api/src/routes/variants.js');
    const { createGenerationService } =
      await import('../apps/api/src/services/generation-service.js');
    const { createHistoryService } = await import('../apps/api/src/services/history-service.js');
    const { createIngestService } = await import('../apps/api/src/services/ingest-service.js');
    const { createReviewService } = await import('../apps/api/src/services/review-service.js');
    const { createPublisherRegistry } = await import('../apps/worker/src/adapters/registry.js');
    const { createPublishingRepository } =
      await import('../apps/worker/src/repositories/publishing.js');
    const { createPublishProcessor } = await import('../apps/worker/src/processors/publish.js');
    const { logger } = await import('../apps/worker/src/lib/logger.js');

    pool = dbPool;
    const posts = createPostsRepository(pool);
    const variants = createVariantsRepository(pool);
    const slots = createSlotsRepository(pool);
    const history = createHistoryService({ history: createHistoryRepository(pool), slots });
    const review = createReviewService({
      posts,
      variants,
      slots,
      adapters: {
        telegram: 'telegram',
        discord: 'discord',
        x: 'mock_x',
        linkedin: 'mock_linkedin',
      },
      adapterEnv: { DISCORD_WEBHOOK_URL: WEBHOOK },
    });
    app = express();
    app.use(express.json());
    app.use('/api', requireOwner, createPostsRouter({ ingest: createIngestService(posts) }));
    app.use(
      '/api',
      requireOwner,
      createVariantsRouter({
        generation: createGenerationService({ posts, variants, enabledPlatforms: ['x'] }),
      }),
    );
    app.use('/api', requireOwner, createReviewRouter({ review }));
    app.use('/api', requireOwner, createHistoryRouter({ history }));
    app.use(createPreviewRouter({ history }));
    app.use(errorHandler);

    makeProcessor = (overrides = {}) =>
      createPublishProcessor({
        repo: createPublishingRepository(pool),
        resolvePublisher: createPublisherRegistry({
          db: pool,
          env: { DISCORD_WEBHOOK_URL: WEBHOOK },
          publicApiUrl: 'http://localhost:4000',
          fetchImpl: fakeFetch,
        }),
        logger,
        workerId: 'test-worker',
        maxAttempts: 3,
        secrets: [WEBHOOK],
        ...overrides,
      });
  });

  afterAll(async () => {
    if (pool) await cancelPendingSlots(pool, `Publish ${unique}`);
    await pool?.end();
  });

  let counter = 0;
  async function approvedVariant(): Promise<string> {
    counter += 1;
    const post = await request(app)
      .post('/api/posts')
      .send({ markdown: `# Publish ${unique} ${counter}\n\nSome text.`, canonicalUrl: sourceUrl });
    expect(post.status).toBe(201);
    const variant = await request(app)
      .post(`/api/posts/${post.body.post.id}/variants`)
      .send({
        platform: 'x',
        body: `Publish once, never twice (${counter}). ${sourceUrl} #backend`,
      });
    expect(variant.status).toBe(201);
    const id: string = variant.body.variant.id;
    expect((await request(app).post(`/api/variants/${id}/approve`).send()).status).toBe(200);
    return id;
  }

  async function scheduledSlot(adapter?: string): Promise<{ slotId: string; variantId: string }> {
    const variantId = await approvedVariant();
    const res = await request(app)
      .post(`/api/variants/${variantId}/schedule`)
      .send({ scheduledAt: inOneHour(), ...(adapter ? { adapter } : {}) });
    expect(res.status).toBe(201);
    return { slotId: res.body.slot.id, variantId };
  }

  const slotDetail = async (slotId: string) =>
    (await request(app).get(`/api/slots/${slotId}`)).body as {
      slot: { status: string; externalUrl: string | null; lastError: string | null };
      attempts: { status: string; adapterKey: string; errorCode: string | null }[];
    };

  it('publishes once when called 10 times at the same moment (mock adapter)', async () => {
    const { slotId, variantId } = await scheduledSlot();
    const processor = makeProcessor();

    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () => processor.publishSlot(slotId)),
    );
    expect(outcomes.filter((o) => o === 'published')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'skipped')).toHaveLength(9);

    const detail = await slotDetail(slotId);
    expect(detail.slot.status).toBe('published');
    expect(detail.attempts).toHaveLength(1);
    expect(detail.attempts[0]).toMatchObject({ status: 'succeeded', adapterKey: 'mock_x' });

    const mockPosts = await pool.query(
      `SELECT count(*)::int AS n FROM mock_posts WHERE idempotency_key LIKE $1`,
      [`variant:${variantId}:%`],
    );
    expect(mockPosts.rows[0].n).toBe(1);

    const variant = await request(app).get(`/api/variants/${variantId}`);
    expect(variant.body.variant.status).toBe('published');
  });

  it('a repeat call after success does nothing', async () => {
    const { slotId } = await scheduledSlot();
    const processor = makeProcessor();
    expect(await processor.publishSlot(slotId)).toBe('published');
    expect(await processor.publishSlot(slotId)).toBe('skipped');
    expect((await slotDetail(slotId)).attempts).toHaveLength(1);
  });

  it('sends exactly one Discord message when called 5 times at once', async () => {
    fetchHandler = discordOk;
    discordCalls = 0;
    const { slotId } = await scheduledSlot('discord');

    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => makeProcessor().publishSlot(slotId)),
    );
    expect(outcomes.filter((o) => o === 'published')).toHaveLength(1);
    expect(discordCalls).toBe(1);

    const detail = await slotDetail(slotId);
    expect(detail.slot.status).toBe('published');
    expect(detail.slot.externalUrl).toMatch(/^https:\/\/discord\.com\/channels\/111\/222\/\d+$/);
  });

  it('cancels instead of publishing when the variant is no longer approved', async () => {
    const { slotId, variantId } = await scheduledSlot();
    // Simulate a change that bypassed the API: approved -> draft.
    await pool.query(
      `UPDATE variants SET status = 'draft', reviewed_at = NULL, reviewed_by = NULL WHERE id = $1`,
      [variantId],
    );

    expect(await makeProcessor().publishSlot(slotId)).toBe('cancelled');
    const slot = await pool.query('SELECT status, cancel_reason FROM slots WHERE id = $1', [
      slotId,
    ]);
    expect(slot.rows[0]).toEqual({
      status: 'cancelled',
      cancel_reason: 'variant_no_longer_approved',
    });
    expect((await slotDetail(slotId)).attempts).toHaveLength(0);
  });

  it('FORCE_ADAPTER sends a Discord slot through mock_x without touching Discord', async () => {
    discordCalls = 0;
    const { slotId } = await scheduledSlot('discord');

    expect(await makeProcessor({ forceAdapter: 'mock_x' }).publishSlot(slotId)).toBe('published');
    expect(discordCalls).toBe(0);
    const detail = await slotDetail(slotId);
    expect(detail.attempts[0]!.adapterKey).toBe('mock_x');
    expect(detail.slot.externalUrl).toMatch(/\/preview\/mock_x\//);
  });

  it('a 429 moves the slot to retry_wait using the platform delay', async () => {
    fetchHandler = (_url, init) =>
      init?.method === 'POST'
        ? json(429, { message: 'You are being rate limited.', retry_after: 30 })
        : json(200, { guild_id: '111' });
    const { slotId } = await scheduledSlot('discord');

    expect(await makeProcessor().publishSlot(slotId)).toBe('retry_wait');
    const row = await pool.query(
      `SELECT status, next_attempt_at > now() + interval '25 seconds' AS waits FROM slots WHERE id = $1`,
      [slotId],
    );
    expect(row.rows[0]).toEqual({ status: 'retry_wait', waits: true });
    const detail = await slotDetail(slotId);
    expect(detail.attempts[0]).toMatchObject({ status: 'failed_retryable' });
  });

  it('a 400 fails the slot without a retry', async () => {
    fetchHandler = () => json(400, { message: 'Cannot send an empty message' });
    const { slotId } = await scheduledSlot('discord');

    expect(await makeProcessor().publishSlot(slotId)).toBe('failed');
    const detail = await slotDetail(slotId);
    expect(detail.slot.status).toBe('failed');
    expect(detail.attempts[0]).toMatchObject({
      status: 'failed_permanent',
      errorCode: 'PERMANENT_ERROR',
    });
  });

  it('a timeout after sending marks the slot uncertain and never retries it', async () => {
    fetchHandler = () =>
      Promise.reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
    discordCalls = 0;
    const { slotId } = await scheduledSlot('discord');

    expect(await makeProcessor().publishSlot(slotId)).toBe('uncertain');
    expect(await makeProcessor().publishSlot(slotId)).toBe('skipped');
    expect(discordCalls).toBe(1);
    const detail = await slotDetail(slotId);
    expect(detail.slot.status).toBe('uncertain');
    expect(detail.attempts[0]).toMatchObject({ status: 'uncertain', errorCode: 'OUTCOME_UNKNOWN' });
  });

  it('a mock adapter resolves an unclear result by looking up the idempotency key', async () => {
    const { slotId } = await scheduledSlot();
    const { MockPublisher } = await import('../apps/worker/src/adapters/mock.js');
    const real = new MockPublisher('mock_x', pool, 'http://localhost:4000');
    // Saves the post, then loses the response.
    const flaky: SocialPublisher = {
      key: 'mock_x',
      supportsIdempotentLookup: true,
      async publish(req): Promise<PublishResult> {
        await real.publish(req);
        throw new PublishError('connection reset', 'ambiguous');
      },
      findByIdempotencyKey: (key) => real.findByIdempotencyKey(key),
    };

    expect(await makeProcessor({ resolvePublisher: () => flaky }).publishSlot(slotId)).toBe(
      'published',
    );
    expect((await slotDetail(slotId)).slot.status).toBe('published');
  });

  it('fails with ADAPTER_NOT_CONFIGURED when the adapter has no credentials', async () => {
    const { slotId } = await scheduledSlot();
    expect(await makeProcessor({ forceAdapter: 'telegram' }).publishSlot(slotId)).toBe('failed');
    expect((await slotDetail(slotId)).attempts[0]).toMatchObject({
      status: 'failed_permanent',
      errorCode: 'ADAPTER_NOT_CONFIGURED',
    });
  });

  it('never stores the webhook URL in history', async () => {
    fetchHandler = () => Promise.reject(new Error(`request to ${WEBHOOK} failed`));
    const { slotId } = await scheduledSlot('discord');
    await makeProcessor().publishSlot(slotId);
    const detail = await slotDetail(slotId);
    expect(JSON.stringify(detail)).not.toContain('secret-token');
  });

  it('refuses to schedule to an unconfigured real adapter with 422', async () => {
    const variantId = await approvedVariant();
    const res = await request(app)
      .post(`/api/variants/${variantId}/schedule`)
      .send({ scheduledAt: inOneHour(), adapter: 'telegram' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('ADAPTER_NOT_CONFIGURED');
    expect(res.body.error.details[0].missing).toEqual(['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']);
  });

  it('shows the mock post as an HTML preview and lists it in history', async () => {
    const { slotId, variantId } = await scheduledSlot();
    await makeProcessor().publishSlot(slotId);
    const { slot } = await slotDetail(slotId);

    const path = new URL(slot.externalUrl!).pathname;
    const preview = await request(app).get(path);
    expect(preview.status).toBe(200);
    expect(preview.type).toBe('text/html');
    expect(preview.text).toContain('Publish once, never twice');

    const history = await request(app).get(`/api/history?variantId=${variantId}`);
    expect(history.status).toBe(200);
    expect(history.body.attempts).toHaveLength(1);
    expect(history.body.attempts[0]).toMatchObject({ slotId, status: 'succeeded' });

    expect((await request(app).get(`/preview/mock_x/${randomUUID()}`)).status).toBe(404);
  });
});
