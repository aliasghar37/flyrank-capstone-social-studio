import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Platform, SocialPublisher } from '@studio/shared';
import { PublishError } from '@studio/shared';
import { AdapterNotConfiguredError, type ResolvePublisher } from '../adapters/registry.js';
import type { ClaimedSlot, PublishingRepository } from '../repositories/publishing.js';

export interface PublishJobData {
  slotId: string;
  attemptCount: number;
}

export type CrashPoint = 'after_claim' | 'after_mark' | 'after_send';

export type PublishOutcome =
  | 'published'
  | 'skipped' // not claimable: already published, cancelled, or another worker has it
  | 'cancelled' // variant is no longer approved
  | 'retry_wait'
  | 'failed'
  | 'uncertain'
  | 'lease_lost';

// Seconds to wait before attempt n+1 (spec 15.5).
const BACKOFF_SECONDS = [5, 15, 45, 120, 300];

export interface PublishProcessorDeps {
  repo: PublishingRepository;
  resolvePublisher: ResolvePublisher;
  logger: Logger;
  workerId: string;
  maxAttempts: number;
  /** FORCE_ADAPTER: applied at publish time to every unpublished slot. Empty = use the slot's adapter. */
  forceAdapter?: string;
  /** Secret values to strip from stored error messages. */
  secrets?: string[];
  /** Test hook used by the crash demo. Undefined in normal runs. */
  crash?: (point: CrashPoint) => void;
}

/**
 * Publishes one slot at most once. The order of the steps is what makes it safe:
 * atomic claim, approval re-check, attempt journal, write-ahead mark, send, then
 * record the result in one transaction. See spec 15.3 and 15.6.
 */
export function createPublishProcessor(deps: PublishProcessorDeps) {
  const crash = deps.crash ?? (() => {});

  function sanitize(message: string): string {
    let clean = message;
    for (const secret of deps.secrets ?? []) {
      if (secret) clean = clean.split(secret).join('[redacted]');
    }
    return clean.slice(0, 2000);
  }

  async function publishSlot(slotId: string): Promise<PublishOutcome> {
    const slot = await deps.repo.claim(slotId, randomUUID(), deps.workerId);
    if (!slot) return 'skipped';
    const log = deps.logger.child({ slotId, attempt: slot.attemptCount });

    // Defence in depth (spec 13.4): the API checked at schedule time, check again now.
    const variant = await deps.repo.getVariant(slot.variantId);
    if (!variant || variant.status !== 'approved') {
      await deps.repo.cancelNotApproved(slot.id, slot.claimToken);
      log.warn({ variantStatus: variant?.status }, 'slot cancelled: variant is not approved');
      return 'cancelled';
    }

    const adapterKey = deps.forceAdapter || slot.adapterKey;
    const attemptId = await deps.repo.startAttempt(slot, adapterKey, deps.workerId);
    crash('after_claim');

    let publisher: SocialPublisher;
    try {
      publisher = deps.resolvePublisher(adapterKey);
    } catch (error) {
      if (!(error instanceof AdapterNotConfiguredError)) throw error;
      await deps.repo.recordPermanentFailure({
        slotId: slot.id,
        claimToken: slot.claimToken,
        attemptId,
        message: error.message,
        errorCode: 'ADAPTER_NOT_CONFIGURED',
      });
      log.error({ adapterKey }, error.message);
      return 'failed';
    }

    if (!(await deps.repo.markRequestSent(attemptId, slot.claimToken))) {
      log.warn('lease lost before sending; not publishing');
      return 'lease_lost';
    }
    crash('after_mark');

    let result;
    try {
      result = await publisher.publish({
        idempotencyKey: slot.idempotencyKey,
        text: variant.body,
        platform: variant.platform as Platform,
        linkUrl: variant.sourceUrl ?? undefined,
        ownerId: slot.ownerId,
      });
    } catch (error) {
      return handleFailure(slot, attemptId, publisher, error, log);
    }
    crash('after_send');

    const recorded = await deps.repo.recordSuccess({
      slotId: slot.id,
      claimToken: slot.claimToken,
      attemptId,
      variantId: variant.id,
      externalId: result.externalId,
      externalUrl: result.externalUrl,
    });
    if (!recorded) {
      log.error(
        { externalUrl: result.externalUrl },
        'posted, but the lease was lost before recording',
      );
      return 'lease_lost';
    }
    log.info({ adapterKey, externalUrl: result.externalUrl }, 'published');
    return 'published';
  }

  async function handleFailure(
    slot: ClaimedSlot,
    attemptId: string,
    publisher: SocialPublisher,
    error: unknown,
    log: Logger,
  ): Promise<PublishOutcome> {
    const publishError =
      error instanceof PublishError
        ? error
        : // Unknown error after the request was sent: we cannot tell if it went out.
          new PublishError((error as Error).message ?? String(error), 'ambiguous');
    const failure = {
      slotId: slot.id,
      claimToken: slot.claimToken,
      attemptId,
      message: sanitize(publishError.message),
      httpStatus: publishError.httpStatus,
      retryAfterMs: publishError.retryAfterMs,
    };

    if (publishError.kind === 'ambiguous') {
      // Mock adapters can tell us whether the post exists. Real ones cannot (decision 007).
      if (publisher.supportsIdempotentLookup && publisher.findByIdempotencyKey) {
        const existing = await publisher.findByIdempotencyKey(slot.idempotencyKey);
        if (existing) {
          await deps.repo.recordSuccess({
            slotId: slot.id,
            claimToken: slot.claimToken,
            attemptId,
            variantId: slot.variantId,
            externalId: existing.externalId,
            externalUrl: existing.externalUrl,
          });
          return 'published';
        }
      } else {
        await deps.repo.markUncertain({ ...failure, errorCode: 'OUTCOME_UNKNOWN' });
        log.warn({ error: failure.message }, 'outcome unknown; slot marked uncertain');
        return 'uncertain';
      }
    }

    if (publishError.kind === 'permanent' || slot.attemptCount >= deps.maxAttempts) {
      const errorCode =
        publishError.kind === 'permanent' ? 'PERMANENT_ERROR' : 'MAX_ATTEMPTS_REACHED';
      await deps.repo.recordPermanentFailure({ ...failure, errorCode });
      log.error({ error: failure.message, errorCode }, 'publish failed');
      return 'failed';
    }

    const backoff = BACKOFF_SECONDS[Math.min(slot.attemptCount, BACKOFF_SECONDS.length) - 1]!;
    const delaySeconds = Math.max(backoff, Math.ceil((publishError.retryAfterMs ?? 0) / 1000));
    await deps.repo.recordRetryableFailure({
      ...failure,
      errorCode: 'RETRYABLE_ERROR',
      delaySeconds,
    });
    log.warn({ error: failure.message, delaySeconds }, 'publish failed; will retry');
    return 'retry_wait';
  }

  return { publishSlot };
}

export type PublishProcessor = ReturnType<typeof createPublishProcessor>;
