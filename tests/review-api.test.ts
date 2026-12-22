import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelPendingSlots } from './cleanup.js';

// Needs a migrated database: TEST_DATABASE_URL=postgresql://... pnpm test
const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('review workflow API', () => {
  let app: Express;
  let pool: Pool;
  const unique = randomUUID();
  const sourceUrl = `https://example.com/blog/${unique}`;
  const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    const { pool: dbPool } = await import('../apps/api/src/db/pool.js');
    const { requireOwner } = await import('../apps/api/src/middleware/auth.js');
    const { errorHandler } = await import('../apps/api/src/middleware/error-handler.js');
    const { createPostsRepository } = await import('../apps/api/src/repositories/posts.js');
    const { createSlotsRepository } = await import('../apps/api/src/repositories/slots.js');
    const { createVariantsRepository } = await import('../apps/api/src/repositories/variants.js');
    const { createPostsRouter } = await import('../apps/api/src/routes/posts.js');
    const { createReviewRouter } = await import('../apps/api/src/routes/review.js');
    const { createVariantsRouter } = await import('../apps/api/src/routes/variants.js');
    const { createIngestService } = await import('../apps/api/src/services/ingest-service.js');
    const { createGenerationService } =
      await import('../apps/api/src/services/generation-service.js');
    const { createReviewService } = await import('../apps/api/src/services/review-service.js');

    pool = dbPool;
    const posts = createPostsRepository(pool);
    const variants = createVariantsRepository(pool);
    const generation = createGenerationService({
      posts,
      variants,
      enabledPlatforms: ['telegram', 'discord', 'x', 'linkedin'],
    });
    const review = createReviewService({
      posts,
      variants,
      slots: createSlotsRepository(pool),
      adapters: {
        telegram: 'telegram',
        discord: 'discord',
        x: 'mock_x',
        linkedin: 'mock_linkedin',
      },
    });
    app = express();
    app.use(express.json());
    app.use('/api', requireOwner, createPostsRouter({ ingest: createIngestService(posts) }));
    app.use('/api', requireOwner, createVariantsRouter({ generation }));
    app.use('/api', requireOwner, createReviewRouter({ review }));
    app.use(errorHandler);
  });

  afterAll(async () => {
    if (pool) await cancelPendingSlots(pool, `Review ${unique}`);
    await pool?.end();
  });

  let counter = 0;
  async function createVariant(platform = 'x'): Promise<string> {
    counter += 1;
    const post = await request(app)
      .post('/api/posts')
      .send({ markdown: `# Review ${unique} ${counter}\n\nSome text.`, canonicalUrl: sourceUrl });
    expect(post.status).toBe(201);
    const variant = await request(app)
      .post(`/api/posts/${post.body.post.id}/variants`)
      .send({ platform, body: validBody(counter) });
    expect(variant.status).toBe(201);
    return variant.body.variant.id;
  }

  const validBody = (n: number) =>
    `Keep the schedule in the database (${n}). ${sourceUrl} #backend`;

  const schedule = (id: string, scheduledAt = inOneHour(), extra: object = {}) =>
    request(app)
      .post(`/api/variants/${id}/schedule`)
      .send({ scheduledAt, ...extra });

  it('refuses to schedule a draft variant with 409 and an error message', async () => {
    const id = await createVariant();
    const res = await schedule(id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VARIANT_NOT_APPROVED');
    expect(res.body.error.message).toMatch(/status 'draft'/);
  });

  it('approves a draft, then schedules it once with the platform adapter', async () => {
    const id = await createVariant();
    const approved = await request(app).post(`/api/variants/${id}/approve`).send();
    expect(approved.status).toBe(200);
    expect(approved.body.variant).toMatchObject({ status: 'approved', reviewedBy: 'dev_user' });

    const scheduledAt = inOneHour();
    const res = await schedule(id, scheduledAt);
    expect(res.status).toBe(201);
    expect(res.body.slot).toMatchObject({
      variantId: id,
      adapterKey: 'mock_x',
      status: 'scheduled',
      scheduledAt: new Date(scheduledAt).toISOString(),
      idempotencyKey: `variant:${id}:slot:${res.body.slot.id}`,
    });

    const again = await schedule(id);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('VARIANT_ALREADY_SCHEDULED');
  });

  it('creates exactly one slot when schedule is called five times at once', async () => {
    const id = await createVariant();
    await request(app).post(`/api/variants/${id}/approve`).send();

    const results = await Promise.all(Array.from({ length: 5 }, () => schedule(id)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);

    const detail = await request(app).get(`/api/variants/${id}`);
    expect(detail.body.slots).toHaveLength(1);
  });

  it('rejects a draft with a reason, and a rejected variant cannot be scheduled', async () => {
    const id = await createVariant();
    const rejected = await request(app)
      .post(`/api/variants/${id}/reject`)
      .send({ reason: 'Too generic' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.variant).toMatchObject({
      status: 'rejected',
      rejectionReason: 'Too generic',
    });

    const res = await schedule(id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VARIANT_NOT_APPROVED');
  });

  it('only allows approve and reject from draft', async () => {
    const id = await createVariant();
    await request(app).post(`/api/variants/${id}/approve`).send();

    for (const action of ['approve', 'reject']) {
      const res = await request(app).post(`/api/variants/${id}/${action}`).send();
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_STATUS_TRANSITION');
    }
  });

  it('editing re-validates, returns the variant to draft and cancels its pending slot', async () => {
    const id = await createVariant();
    await request(app).post(`/api/variants/${id}/approve`).send();
    expect((await schedule(id)).status).toBe(201);

    const bad = await request(app)
      .patch(`/api/variants/${id}`)
      .send({ body: `${'x'.repeat(300)} #a #b #c` });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('CONSTRAINT_VIOLATION');
    expect((await request(app).get(`/api/variants/${id}`)).body.variant.status).toBe('approved');

    const body = `Edited: one row per slot survives a restart. ${sourceUrl} #backend`;
    const edited = await request(app).patch(`/api/variants/${id}`).send({ body });
    expect(edited.status).toBe(200);
    expect(edited.body.cancelledSlots).toBe(1);
    expect(edited.body.variant).toMatchObject({
      status: 'draft',
      body,
      version: 2,
      reviewedBy: null,
      reviewedAt: null,
    });

    const detail = await request(app).get(`/api/variants/${id}`);
    expect(detail.body.slots[0]).toMatchObject({
      status: 'cancelled',
      cancelReason: 'variant edited after scheduling',
    });
    expect((await schedule(id)).body.error.code).toBe('VARIANT_NOT_APPROVED');

    await request(app).post(`/api/variants/${id}/approve`).send();
    expect((await schedule(id)).status).toBe(201);
  });

  it('editing a rejected variant reopens it as a draft', async () => {
    const id = await createVariant();
    await request(app).post(`/api/variants/${id}/reject`).send({ reason: 'Weak hook' });

    const body = `Reworked hook: restarts should only delay work. ${sourceUrl} #backend`;
    const edited = await request(app).patch(`/api/variants/${id}`).send({ body });
    expect(edited.status).toBe(200);
    expect(edited.body.variant).toMatchObject({ status: 'draft', rejectionReason: null });
  });

  it('refuses a past time, an unknown adapter and a malformed time', async () => {
    const id = await createVariant();
    await request(app).post(`/api/variants/${id}/approve`).send();

    const past = await schedule(id, new Date(Date.now() - 60_000).toISOString());
    expect(past.status).toBe(400);
    expect(past.body.error.code).toBe('SCHEDULE_TIME_IN_PAST');

    const unknown = await schedule(id, inOneHour(), { adapter: 'instagram' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe('UNKNOWN_ADAPTER');

    const malformed = await schedule(id, 'tomorrow');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR');

    const override = await schedule(id, inOneHour(), { adapter: 'mock_linkedin' });
    expect(override.status).toBe(201);
    expect(override.body.slot.adapterKey).toBe('mock_linkedin');
  });

  it('does not let a published variant be edited', async () => {
    const id = await createVariant();
    await request(app).post(`/api/variants/${id}/approve`).send();
    const slot = (await schedule(id)).body.slot;

    // Simulate the worker's success path: the slot publishes, then the variant.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE slots SET status = 'publishing', claim_token = gen_random_uuid(), claimed_at = now()
         WHERE id = $1`,
        [slot.id],
      );
      await client.query(
        `UPDATE slots SET status = 'published', claim_token = NULL, published_at = now() WHERE id = $1`,
        [slot.id],
      );
      await client.query(`UPDATE variants SET status = 'published' WHERE id = $1`, [id]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const res = await request(app)
      .patch(`/api/variants/${id}`)
      .send({ body: `Late edit. ${sourceUrl} #backend` });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VARIANT_PUBLISHED_IMMUTABLE');
    expect((await schedule(id)).body.error.code).toBe('VARIANT_NOT_APPROVED');
  });

  it('returns 404 for unknown variants', async () => {
    expect((await request(app).get(`/api/variants/${randomUUID()}`)).status).toBe(404);
    expect((await request(app).post('/api/variants/nope/approve').send()).status).toBe(404);
    expect((await schedule(randomUUID())).body.error.code).toBe('VARIANT_NOT_FOUND');
  });
});
