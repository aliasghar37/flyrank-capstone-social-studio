import { isAdapterKey } from '@studio/shared';
import { HttpError } from '../lib/http-error.js';
import type { AttemptRecord, HistoryRepository, MockPostRecord } from '../repositories/history.js';
import type { SlotRecord, SlotsRepository } from '../repositories/slots.js';

export function createHistoryService(deps: { history: HistoryRepository; slots: SlotsRepository }) {
  return {
    listAttempts(
      ownerId: string,
      filters: { slotId?: string; variantId?: string; status?: string; limit?: number },
    ): Promise<AttemptRecord[]> {
      return deps.history.listAttempts(ownerId, { ...filters, limit: filters.limit ?? 100 });
    },

    async getSlot(
      ownerId: string,
      id: string,
    ): Promise<{ slot: SlotRecord; attempts: AttemptRecord[] }> {
      const slot = await deps.slots.findById(ownerId, id);
      if (!slot) throw new HttpError(404, 'SLOT_NOT_FOUND', 'Slot not found');
      const attempts = await deps.history.listAttempts(ownerId, { slotId: id, limit: 100 });
      return { slot, attempts };
    },

    async getMockPost(adapterKey: string, id: string): Promise<MockPostRecord> {
      const post =
        adapterKey.startsWith('mock_') && isAdapterKey(adapterKey)
          ? await deps.history.findMockPost(adapterKey, id)
          : null;
      if (!post) throw new HttpError(404, 'PREVIEW_NOT_FOUND', 'Preview not found');
      return post;
    },
  };
}

export type HistoryService = ReturnType<typeof createHistoryService>;
