import { Router } from 'express';
import { ATTEMPT_STATUSES } from '@studio/shared';
import { z } from 'zod';
import { HttpError } from '../lib/http-error.js';
import { ownerId } from '../middleware/auth.js';
import type { HistoryService } from '../services/history-service.js';

const historyQuery = z.strictObject({
  slotId: z.uuid().optional(),
  variantId: z.uuid().optional(),
  status: z.enum(ATTEMPT_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export function createHistoryRouter(deps: { history: HistoryService }): Router {
  const router = Router();

  router.get('/history', async (req, res) => {
    const filters = historyQuery.parse(req.query);
    res.json({ attempts: await deps.history.listAttempts(ownerId(res), filters) });
  });

  router.get('/slots/:id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) throw new HttpError(404, 'SLOT_NOT_FOUND', 'Slot not found');
    res.json(await deps.history.getSlot(ownerId(res), id.data));
  });

  return router;
}
