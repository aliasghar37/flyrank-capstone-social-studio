import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../lib/http-error.js';
import { ownerId } from '../middleware/auth.js';
import type { ReviewService } from '../services/review-service.js';

const editBody = z.strictObject({ body: z.string().max(10_000) });
const rejectBody = z
  .strictObject({ reason: z.string().trim().min(1).max(1000).optional() })
  .optional();
const scheduleBody = z.strictObject({
  scheduledAt: z.iso.datetime({ offset: true }),
  adapter: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/)
    .optional(),
});

function variantId(raw: string | string[] | undefined): string {
  const id = z.uuid().safeParse(raw);
  if (!id.success) throw new HttpError(404, 'VARIANT_NOT_FOUND', 'Variant not found');
  return id.data;
}

export function createReviewRouter(deps: { review: ReviewService }): Router {
  const router = Router();

  router.get('/variants/:id', async (req, res) => {
    const id = variantId(req.params.id);
    const variant = await deps.review.getVariant(ownerId(res), id);
    res.json({ variant, slots: await deps.review.listSlots(ownerId(res), id) });
  });

  router.patch('/variants/:id', async (req, res) => {
    const { body } = editBody.parse(req.body);
    const result = await deps.review.edit(ownerId(res), variantId(req.params.id), body);
    res.json(result);
  });

  router.post('/variants/:id/approve', async (req, res) => {
    res.json({ variant: await deps.review.approve(ownerId(res), variantId(req.params.id)) });
  });

  router.post('/variants/:id/reject', async (req, res) => {
    const body = rejectBody.parse(req.body ?? undefined);
    const variant = await deps.review.reject(ownerId(res), variantId(req.params.id), body?.reason);
    res.json({ variant });
  });

  router.post('/variants/:id/schedule', async (req, res) => {
    const input = scheduleBody.parse(req.body);
    const slot = await deps.review.schedule(ownerId(res), variantId(req.params.id), {
      scheduledAt: new Date(input.scheduledAt),
      adapter: input.adapter,
    });
    res.status(201).json({ slot });
  });

  return router;
}
