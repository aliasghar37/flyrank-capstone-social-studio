import { Router } from 'express';
import { SLOT_STATUSES } from '@studio/shared';
import { z } from 'zod';
import { HttpError } from '../lib/http-error.js';
import { ownerId } from '../middleware/auth.js';
import type { SlotsService } from '../services/slots-service.js';

const calendarQuery = z.strictObject({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  status: z.enum(SLOT_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const resolveBody = z.strictObject({
  outcome: z.enum(['published', 'retry']),
  externalUrl: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
});

function slotId(raw: string | string[] | undefined): string {
  const id = z.uuid().safeParse(raw);
  if (!id.success) throw new HttpError(404, 'SLOT_NOT_FOUND', 'Slot not found');
  return id.data;
}

export function createSlotsRouter(deps: { slots: SlotsService }): Router {
  const router = Router();

  router.get('/slots', async (req, res) => {
    const query = calendarQuery.parse(req.query);
    const slots = await deps.slots.listCalendar(ownerId(res), {
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
      status: query.status,
      limit: query.limit,
    });
    res.json({ slots });
  });

  router.delete('/slots/:id', async (req, res) => {
    res.json({ slot: await deps.slots.cancel(ownerId(res), slotId(req.params.id)) });
  });

  router.post('/slots/:id/resolve', async (req, res) => {
    const input = resolveBody.parse(req.body);
    res.json({ slot: await deps.slots.resolve(ownerId(res), slotId(req.params.id), input) });
  });

  return router;
}
