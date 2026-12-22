import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelPendingSlots } from './cleanup.js';
import type { CrashPoint, PublishProcessorDeps } from '../apps/worker/src/processors/publish.js';
import type { Reconciler } from '../apps/worker/src/reconciler/reconcile.js';
import type { DueSlot } from '../apps/worker/src/repositories/reconciler.js';

// Needs a migrated database: TEST_DATABASE_URL=postgresql://... pnpm test
const databaseUrl = process.env.TEST_DATABASE_URL;

const WEBHOOK = 'https://discord.test/api/webhooks/1/secret-token';
const LEASE_SECONDS = 60;

/** Stands in for SIGKILL: the processor stops at this point and leaves its state behind. */
class SimulatedCrash extends Error {}

describe.skipIf(!databaseUrl)('durable scheduler and reconciler', () => {
  let app: Express;
  let pool: Pool;
  let reconciler: Reconciler;
  let makeProcessor: (overrides?: Partial<PublishProcessorDeps>) => {
    publishSlot: (slotId: string) => Promise<string>;
  };
  const enqueued: DueSlot[] = [];
  const woken: { id: string; attemptCount: number; runAt: Date }[] = [];
  let discordCalls = 0;
  const unique = randomUUID();
  const sourceUrl = `https://example.com/blog/${unique}`;
  const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

  const fakeFetch = ((_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') discordCalls += 1;
    const body =
      init?.method === 'POST'
        ? { id: `${Date.now()}${discordCalls}`, channel_id: '222' }
        : { guild_id: '111' };
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }) as typeof fetch;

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
    const { createSlotsRouter } = await import('../apps/api/src/routes/slots.js');
    const { createVariantsRouter } = await import('../apps/api/src/routes/variants.js');
    const { createGenerationService } =
      await import('../apps/api/src/services/generation-service.js');
    const { createHistoryService } = await import('../apps/api/src/services/history-service.js');
    const { createIngestService } = await import('../apps/api/src/services/ingest-service.js');
    const { createReviewService } = await import('../apps/api/src/services/review-service.js');
    const { createSlotsService } = await import('../apps/api/src/services/slots-service.js');
    const { createPublisherRegistry } = await import('../apps/worker/src/adapters/registry.js');
    const { createPublishingRepository } =
      await import('../apps/worker/src/repositories/publishing.js');
    const { createReconcilerRepository } =
      await import('../apps/worker/src/repositories/reconciler.js');
    const { createPublishProcessor } = await import('../apps/worker/src/processors/publish.js');
    const { createReconciler } = await import('../apps/worker/src/reconciler/reconcile.js');
    const { logger } = await import('../apps/worker/src/lib/logger.js');

    pool = dbPool;
    const posts = createPostsRepository(pool);
    const variants = createVariantsRepository(pool);
    const slots = createSlotsRepository(pool);
    const wake = (slot: { id: string; attemptCount: number; runAt: Date }) => {
      woken.push(slot);
      return Promise.resolve();
    };
    const review = createReviewService({
      posts,
      variants,
      slots,
      adapters: { x: 'mock_x', discord: 'discord', telegram: 'mock_telegram' },
      adapterEnv: { DISCORD_WEBHOOK_URL: WEBHOOK },
      wake,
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
    app.use(
      '/api',
      requireOwner,
      createHistoryRouter({
        history: createHistoryService({ history: createHistoryRepository(pool), slots }),
      }),
    );
    app.use(
      '/api',
      requireOwner,
      createSlotsRouter({ slots: createSlotsService({ slots, wake }) }),
    );
    app.use(
      createPreviewRouter({
        history: createHistoryService({ history: createHistoryRepository(pool), slots }),
      }),
    );
    app.use(errorHandler);

    const publishing = createPublishingRepository(pool);
    const resolvePublisher = createPublisherRegistry({
      db: pool,
      env: { DISCORD_WEBHOOK_URL: WEBHOOK },
      publicApiUrl: 'http://localhost:4000',
      fetchImpl: fakeFetch,
    });
    makeProcessor = (overrides = {}) =>
      createPublishProcessor({
        repo: publishing,
        resolvePublisher,
        logger,
        workerId: 'test-worker',
        maxAttempts: 3,
        secrets: [WEBHOOK],
        ...overrides,
      });
    reconciler = createReconciler({
      repo: createReconcilerRepository(pool),
      publishing,
      resolvePublisher,
      enqueue: (slot) => {
        enqueued.push(slot);
        return Promise.resolve();
      },
      logger,
      leaseSeconds: LEASE_SECONDS,
      horizonSeconds: 2 * 60 * 60,
    });
  });

  afterAll(async () => {
    if (pool) await cancelPendingSlots(pool, `Scheduler ${unique}`);
    await pool?.end();
  });

  let counter = 0;
  async function scheduledSlot(adapter?: string): Promise<{ slotId: string; variantId: string }> {
    counter += 1;
    const post = await request(app)
      .post('/api/posts')
      .send({
        markdown: `# Scheduler ${unique} ${counter}\n\nSome text.`,
        canonicalUrl: sourceUrl,
      });
    expect(post.status).toBe(201);
    const variant = await request(app)
      .post(`/api/posts/${post.body.post.id}/variants`)
      .send({ platform: 'x', body: `Survive a crash (${counter}). ${sourceUrl} #backend` });
    expect(variant.status).toBe(201);
    const variantId: string = variant.body.variant.id;
    expect((await request(app).post(`/api/variants/${variantId}/approve`).send()).status).toBe(200);
    const res = await request(app)
      .post(`/api/variants/${variantId}/schedule`)
      .send({ scheduledAt: inOneHour(), ...(adapter ? { adapter } : {}) });
    expect(res.status).toBe(201);
    return { slotId: res.body.slot.id, variantId };
  }

  /** Runs the processor until the crash point, as a killed worker would. */
  async function crashAt(slotId: string, point: CrashPoint): Promise<void> {
    const processor = makeProcessor({
      crash: (at) => {
        if (at === point) throw new SimulatedCrash(point);
      },
    });
    await expect(processor.publishSlot(slotId)).rejects.toBeInstanceOf(SimulatedCrash);
  }

  /** Makes the dead worker's lease older than PUBLISH_LEASE_SECONDS. */
  async function expireLease(slotId: string): Promise<void> {
    await pool.query(
      `UPDATE slots SET claimed_at = now() - make_interval(secs => $2) WHERE id = $1`,
      [slotId, LEASE_SECONDS + 5],
    );
  }

  /** A restarted worker: one reconciler pass, then run every job it enqueued for this slot. */
  async function restartWorker(slotId: string): Promise<string[]> {
    enqueued.length = 0;
    await reconciler.runOnce();
    const jobs = enqueued.filter((slot) => slot.id === slotId);
    const processor = makeProcessor();
    return Promise.all(jobs.map((job) => processor.publishSlot(job.id)));
  }

  async function finalState(slotId: string, variantId: string) {
    const slot = await pool.query<{ status: string }>('SELECT status FROM slots WHERE id = $1', [
      slotId,
    ]);
    const attempts = await pool.query<{ status: string; error_code: string | null }>(
      'SELECT status, error_code FROM publish_attempts WHERE slot_id = $1 ORDER BY attempt_no',
      [slotId],
    );
    const mockPosts = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM mock_posts WHERE idempotency_key LIKE $1',
      [`variant:${variantId}:%`],
    );
    return {
      slotStatus: slot.rows[0]!.status,
      attempts: attempts.rows.map((row) => row.status),
      errorCodes: attempts.rows.map((row) => row.error_code),
      successes: attempts.rows.filter((row) => row.status === 'succeeded').length,
      mockPosts: mockPosts.rows[0]!.n,
    };
  }

  it('enqueues a delayed wake-up job when a slot is scheduled', async () => {
    woken.length = 0;
    const { slotId } = await scheduledSlot();
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatchObject({ id: slotId, attemptCount: 0 });
    expect(woken[0]!.runAt.getTime()).toBeGreaterThan(Date.now() + 59 * 60 * 1000);
  });

  it('crash after claim: lease recovery retries, exactly one post', async () => {
    const { slotId, variantId } = await scheduledSlot();
    await crashAt(slotId, 'after_claim');
    expect((await finalState(slotId, variantId)).slotStatus).toBe('publishing');

    // A live lease is left alone.
    expect(await restartWorker(slotId)).toEqual([]);

    await expireLease(slotId);
    expect(await restartWorker(slotId)).toEqual(['published']);
    expect(await finalState(slotId, variantId)).toEqual({
      slotStatus: 'published',
      attempts: ['failed_retryable', 'succeeded'],
      errorCodes: ['LEASE_EXPIRED', null],
      successes: 1,
      mockPosts: 1,
    });
  });

  it('crash after the write-ahead mark (mock): lookup finds nothing, retries, one post', async () => {
    const { slotId, variantId } = await scheduledSlot();
    await crashAt(slotId, 'after_mark');
    await expireLease(slotId);

    expect(await restartWorker(slotId)).toEqual(['published']);
    const state = await finalState(slotId, variantId);
    expect(state).toMatchObject({ slotStatus: 'published', successes: 1, mockPosts: 1 });
    expect(state.attempts).toEqual(['failed_retryable', 'succeeded']);
  });

  it('crash after send (mock): lookup finds the post, records it, no second post', async () => {
    const { slotId, variantId } = await scheduledSlot();
    await crashAt(slotId, 'after_send');
    expect((await finalState(slotId, variantId)).mockPosts).toBe(1);
    await expireLease(slotId);

    // Settled by the lookup during the pass; nothing left to run.
    expect(await restartWorker(slotId)).toEqual([]);
    expect(await finalState(slotId, variantId)).toEqual({
      slotStatus: 'published',
      attempts: ['succeeded'],
      errorCodes: [null],
      successes: 1,
      mockPosts: 1,
    });
  });

  it('crash after send (Discord): uncertain, never re-sent, a person resolves it', async () => {
    discordCalls = 0;
    const { slotId, variantId } = await scheduledSlot('discord');
    await crashAt(slotId, 'after_send');
    await expireLease(slotId);

    expect(await restartWorker(slotId)).toEqual([]);
    expect(await restartWorker(slotId)).toEqual([]);
    expect(discordCalls).toBe(1);
    expect((await finalState(slotId, variantId)).slotStatus).toBe('uncertain');

    const resolved = await request(app)
      .post(`/api/slots/${slotId}/resolve`)
      .send({ outcome: 'published', externalUrl: 'https://discord.com/channels/111/222/333' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.slot).toMatchObject({
      status: 'published',
      externalUrl: 'https://discord.com/channels/111/222/333',
    });
    const state = await finalState(slotId, variantId);
    expect(state).toMatchObject({ slotStatus: 'published', successes: 1 });
    const variant = await request(app).get(`/api/variants/${variantId}`);
    expect(variant.body.variant.status).toBe('published');
  });

  it('resolving an uncertain slot as retry publishes it again and wakes the worker', async () => {
    const { slotId, variantId } = await scheduledSlot('discord');
    await crashAt(slotId, 'after_send');
    await expireLease(slotId);
    await restartWorker(slotId);

    woken.length = 0;
    const res = await request(app).post(`/api/slots/${slotId}/resolve`).send({ outcome: 'retry' });
    expect(res.status).toBe(200);
    expect(res.body.slot.status).toBe('retry_wait');
    expect(woken).toEqual([expect.objectContaining({ id: slotId, attemptCount: 1 })]);

    expect(await makeProcessor().publishSlot(slotId)).toBe('published');
    const state = await finalState(slotId, variantId);
    expect(state.attempts).toEqual(['uncertain', 'succeeded']);
    expect(state.successes).toBe(1);
  });

  it('Redis flushed: the reconciler re-enqueues from the slots table', async () => {
    const { slotId, variantId } = await scheduledSlot();
    // No job exists for this slot (as after FLUSHALL). One pass brings it back.
    enqueued.length = 0;
    await reconciler.runOnce();
    const job = enqueued.find((slot) => slot.id === slotId);
    expect(job).toMatchObject({ id: slotId, attemptCount: 0 });

    // A second pass enqueues the same (slot, attempt): BullMQ drops it by job id,
    // and even if it ran twice the claim lets only one through.
    await reconciler.runOnce();
    const outcomes = await Promise.all([
      makeProcessor().publishSlot(slotId),
      makeProcessor().publishSlot(slotId),
    ]);
    expect(outcomes.sort()).toEqual(['published', 'skipped']);
    expect((await finalState(slotId, variantId)).mockPosts).toBe(1);
  });

  it('cancels a scheduled slot whose variant stopped being approved', async () => {
    const { slotId, variantId } = await scheduledSlot();
    await pool.query(
      `UPDATE variants SET status = 'draft', reviewed_at = NULL, reviewed_by = NULL WHERE id = $1`,
      [variantId],
    );
    enqueued.length = 0;
    const report = await reconciler.runOnce();
    expect(report.cancelled).toBeGreaterThanOrEqual(1);
    expect(enqueued.some((slot) => slot.id === slotId)).toBe(false);
    const slot = await pool.query('SELECT status, cancel_reason FROM slots WHERE id = $1', [
      slotId,
    ]);
    expect(slot.rows[0]).toEqual({
      status: 'cancelled',
      cancel_reason: 'variant_no_longer_approved',
    });
  });

  it('lists slots on the calendar with their platform and post', async () => {
    const { slotId } = await scheduledSlot();
    const from = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const res = await request(app).get('/api/slots').query({ from, status: 'scheduled' });
    expect(res.status).toBe(200);
    const slot = res.body.slots.find((s: { id: string }) => s.id === slotId);
    expect(slot).toMatchObject({ status: 'scheduled', platform: 'x', adapterKey: 'mock_x' });
    expect(slot.postTitle).toContain('Scheduler');

    expect((await request(app).get('/api/slots').query({ status: 'nope' })).status).toBe(400);
  });

  it('cancels a scheduled slot once; a second cancel or a published slot is 409', async () => {
    const { slotId } = await scheduledSlot();
    const first = await request(app).delete(`/api/slots/${slotId}`);
    expect(first.status).toBe(200);
    expect(first.body.slot).toMatchObject({
      status: 'cancelled',
      cancelReason: 'cancelled_by_user',
    });
    expect(await makeProcessor().publishSlot(slotId)).toBe('skipped');

    const again = await request(app).delete(`/api/slots/${slotId}`);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_SLOT_STATE');

    const published = await scheduledSlot();
    await makeProcessor().publishSlot(published.slotId);
    expect((await request(app).delete(`/api/slots/${published.slotId}`)).status).toBe(409);

    expect((await request(app).delete(`/api/slots/${randomUUID()}`)).status).toBe(404);
  });

  it('publishes through mock_telegram and shows a Telegram-style preview', async () => {
    const { slotId, variantId } = await scheduledSlot('mock_telegram');
    expect(await makeProcessor().publishSlot(slotId)).toBe('published');
    const state = await finalState(slotId, variantId);
    expect(state).toMatchObject({ slotStatus: 'published', successes: 1, mockPosts: 1 });

    const slot = await pool.query<{ external_url: string }>(
      'SELECT external_url FROM slots WHERE id = $1',
      [slotId],
    );
    const path = new URL(slot.rows[0]!.external_url).pathname;
    expect(path).toMatch(/^\/preview\/mock_telegram\//);
    const page = await request(app).get(path);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Posted to Telegram');
  });

  it('refuses to resolve a slot that is not uncertain', async () => {
    const { slotId } = await scheduledSlot();
    const res = await request(app).post(`/api/slots/${slotId}/resolve`).send({ outcome: 'retry' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_SLOT_STATE');
    const bad = await request(app).post(`/api/slots/${slotId}/resolve`).send({ outcome: 'maybe' });
    expect(bad.status).toBe(400);
  });
});
