import {
  extractHashtags,
  isAdapterKey,
  missingAdapterVars,
  PROFILES,
  validateVariant,
} from '@studio/shared';
import type { Platform } from '@studio/shared';
import { HttpError } from '../lib/http-error.js';
import type { PostsRepository } from '../repositories/posts.js';
import type { SlotRecord, SlotsRepository } from '../repositories/slots.js';
import type { VariantRecord, VariantsRepository } from '../repositories/variants.js';
import { LiveVariantExistsError } from '../repositories/variants.js';
import { constraintViolation } from './constraint-error.js';
import { noWake, type WakeSlot } from './wake.js';

export function createReviewService(deps: {
  posts: PostsRepository;
  variants: VariantsRepository;
  slots: SlotsRepository;
  /** Platform -> adapter key, from config/platforms.json. */
  adapters: Partial<Record<Platform, string>>;
  /** Environment holding adapter credentials. Real adapters without them are refused. */
  adapterEnv?: Record<string, string | undefined>;
  /** FORCE_ADAPTER: every publish goes through this adapter, so only it must be configured. */
  forceAdapter?: string;
  /** Adds the delayed wake-up job for a new slot. */
  wake?: WakeSlot;
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  const wake = deps.wake ?? noWake;
  const knownAdapters = new Set(Object.values(deps.adapters));

  async function loadVariant(ownerId: string, id: string): Promise<VariantRecord> {
    const variant = await deps.variants.findById(ownerId, id);
    if (!variant) throw new HttpError(404, 'VARIANT_NOT_FOUND', 'Variant not found');
    return variant;
  }

  async function validate(ownerId: string, variant: VariantRecord, body: string) {
    const post = await deps.posts.findById(ownerId, variant.postId);
    const profile = PROFILES[variant.platform as Platform];
    if (!post || !profile) throw new Error(`variant ${variant.id} has no post or profile`);
    return validateVariant(body, profile, { sourceUrl: post.sourceUrl });
  }

  function invalidTransition(variant: VariantRecord, action: string): HttpError {
    return new HttpError(
      409,
      'INVALID_STATUS_TRANSITION',
      `Cannot ${action} a variant with status '${variant.status}'; only draft variants can be ${action}d`,
    );
  }

  return {
    getVariant: loadVariant,

    async approve(ownerId: string, id: string): Promise<VariantRecord> {
      const variant = await loadVariant(ownerId, id);
      if (variant.status !== 'draft') throw invalidTransition(variant, 'approve');

      // Profiles can change after a variant was stored, so check the rules again.
      const validation = await validate(ownerId, variant, variant.body);
      if (!validation.passed) throw constraintViolation(variant.platform, validation.violations);

      const approved = await deps.variants.review(ownerId, id, {
        status: 'approved',
        reviewer: ownerId,
      });
      if (!approved) throw invalidTransition(await loadVariant(ownerId, id), 'approve');
      return approved;
    },

    async reject(ownerId: string, id: string, reason?: string): Promise<VariantRecord> {
      const variant = await loadVariant(ownerId, id);
      if (variant.status !== 'draft') throw invalidTransition(variant, 'reject');

      const rejected = await deps.variants.review(ownerId, id, {
        status: 'rejected',
        reviewer: ownerId,
        reason: reason ?? null,
      });
      if (!rejected) throw invalidTransition(await loadVariant(ownerId, id), 'reject');
      return rejected;
    },

    async edit(
      ownerId: string,
      id: string,
      body: string,
    ): Promise<{ variant: VariantRecord; cancelledSlots: number }> {
      const variant = await loadVariant(ownerId, id);
      if (variant.status === 'published') throw publishedImmutable();

      const validation = await validate(ownerId, variant, body);
      if (!validation.passed) throw constraintViolation(variant.platform, validation.violations);

      let outcome;
      try {
        outcome = await deps.variants.edit(ownerId, id, {
          body,
          hashtags: extractHashtags(body),
          validationReport: validation,
        });
      } catch (error) {
        if (error instanceof LiveVariantExistsError) {
          throw new HttpError(409, 'LIVE_VARIANT_EXISTS', error.message);
        }
        throw error;
      }

      switch (outcome.kind) {
        case 'ok':
          return { variant: outcome.variant, cancelledSlots: outcome.cancelledSlots };
        case 'not_found':
          throw new HttpError(404, 'VARIANT_NOT_FOUND', 'Variant not found');
        case 'published':
          throw publishedImmutable();
        case 'publishing':
          throw new HttpError(
            409,
            'VARIANT_PUBLISHING',
            'Variant is being published right now; try again once the publish finishes',
          );
      }
    },

    async schedule(
      ownerId: string,
      id: string,
      input: { scheduledAt: Date; adapter?: string },
    ): Promise<SlotRecord> {
      const variant = await loadVariant(ownerId, id);
      if (variant.status !== 'approved') throw notApproved(variant.status);

      if (input.scheduledAt.getTime() <= now().getTime()) {
        throw new HttpError(400, 'SCHEDULE_TIME_IN_PAST', 'scheduledAt must be in the future');
      }

      const adapterKey = input.adapter ?? deps.adapters[variant.platform as Platform];
      if (!adapterKey) {
        throw new HttpError(
          422,
          'ADAPTER_NOT_CONFIGURED',
          `No adapter is configured for platform '${variant.platform}'`,
        );
      }
      if (!knownAdapters.has(adapterKey)) {
        throw new HttpError(400, 'UNKNOWN_ADAPTER', `Adapter '${adapterKey}' is not configured`, [
          { adapters: [...knownAdapters] },
        ]);
      }

      // No silent fallback to a mock: an unconfigured real adapter is refused here.
      const publishVia = deps.forceAdapter || adapterKey;
      const missing = isAdapterKey(publishVia)
        ? missingAdapterVars(publishVia, deps.adapterEnv ?? {})
        : [];
      if (missing.length) {
        throw new HttpError(
          422,
          'ADAPTER_NOT_CONFIGURED',
          `Adapter '${publishVia}' is not configured; set ${missing.join(', ')} or schedule with another adapter`,
          [{ adapter: publishVia, missing }],
        );
      }

      const outcome = await deps.slots.create({
        ownerId,
        variantId: id,
        adapterKey,
        scheduledAt: input.scheduledAt,
      });
      switch (outcome.kind) {
        case 'ok':
          await wake({
            id: outcome.slot.id,
            attemptCount: outcome.slot.attemptCount,
            runAt: outcome.slot.scheduledAt,
          });
          return outcome.slot;
        case 'not_approved':
          throw notApproved(outcome.status);
        case 'already_scheduled':
          throw new HttpError(
            409,
            'VARIANT_ALREADY_SCHEDULED',
            'Variant already has an active slot; cancel it before scheduling again',
          );
      }
    },

    async listSlots(ownerId: string, id: string): Promise<SlotRecord[]> {
      await loadVariant(ownerId, id);
      return deps.slots.listByVariant(ownerId, id);
    },
  };
}

function notApproved(status: string): HttpError {
  return new HttpError(
    409,
    'VARIANT_NOT_APPROVED',
    `Variant has status '${status}'; only approved variants can be scheduled`,
  );
}

function publishedImmutable(): HttpError {
  return new HttpError(409, 'VARIANT_PUBLISHED_IMMUTABLE', 'Published variants cannot be edited');
}

export type ReviewService = ReturnType<typeof createReviewService>;
