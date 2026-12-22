import { HttpError } from '../lib/http-error.js';
import type {
  CalendarSlot,
  SlotChangeOutcome,
  SlotRecord,
  SlotsRepository,
} from '../repositories/slots.js';
import type { WakeSlot } from './wake.js';

function settle(outcome: SlotChangeOutcome, action: string, allowed: string): SlotRecord {
  switch (outcome.kind) {
    case 'ok':
      return outcome.slot;
    case 'not_found':
      throw new HttpError(404, 'SLOT_NOT_FOUND', 'Slot not found');
    case 'wrong_status':
      throw new HttpError(
        409,
        'INVALID_SLOT_STATE',
        `Cannot ${action} a slot with status '${outcome.status}'; only ${allowed} slots can be ${action === 'cancel' ? 'cancelled' : 'resolved'}`,
      );
  }
}

export function createSlotsService(deps: { slots: SlotsRepository; wake: WakeSlot }) {
  return {
    listCalendar(
      ownerId: string,
      filters: { from?: Date; to?: Date; status?: string; limit?: number },
    ): Promise<CalendarSlot[]> {
      return deps.slots.listCalendar(ownerId, { ...filters, limit: filters.limit ?? 200 });
    },

    async cancel(ownerId: string, id: string): Promise<SlotRecord> {
      return settle(await deps.slots.cancel(ownerId, id), 'cancel', 'scheduled or retry_wait');
    },

    /**
     * Settles an 'uncertain' slot after a person checked the platform. 'published'
     * records the post; 'retry' publishes again, which is only safe when the person
     * confirmed the post is not there.
     */
    async resolve(
      ownerId: string,
      id: string,
      input: { outcome: 'published' | 'retry'; externalUrl?: string },
    ): Promise<SlotRecord> {
      if (input.outcome === 'published') {
        const outcome = await deps.slots.resolvePublished(ownerId, id, input.externalUrl ?? null);
        return settle(outcome, 'resolve', 'uncertain');
      }
      const slot = settle(await deps.slots.resolveRetry(ownerId, id), 'resolve', 'uncertain');
      await deps.wake({ id: slot.id, attemptCount: slot.attemptCount, runAt: new Date() });
      return slot;
    },
  };
}

export type SlotsService = ReturnType<typeof createSlotsService>;
