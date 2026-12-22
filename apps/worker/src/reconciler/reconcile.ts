import type { Logger } from 'pino';
import type { ResolvePublisher } from '../adapters/registry.js';
import type { PublishingRepository } from '../repositories/publishing.js';
import type { DueSlot, ReconcilerRepository, StaleSentSlot } from '../repositories/reconciler.js';

export interface ReconcilerDeps {
  repo: ReconcilerRepository;
  publishing: PublishingRepository;
  resolvePublisher: ResolvePublisher;
  /** Adds a wake-up job for a slot. Must be idempotent for the same slot and attempt count. */
  enqueue: (slot: DueSlot) => Promise<void>;
  logger: Logger;
  leaseSeconds: number;
  /** Slots due within this many seconds get a delayed job now. */
  horizonSeconds: number;
}

export interface ReconcileReport {
  cancelled: number;
  recoveredNothingSent: number;
  resolvedByLookup: number;
  retriedAfterLookup: number;
  markedUncertain: number;
  enqueued: number;
}

/**
 * One reconciler pass (spec 16.3). The slots table is the job store; Redis jobs are
 * only wake-ups. This pass puts the two back in line after a crash or a Redis flush.
 * Order matters: cancel first so a cancelled slot is never enqueued, recover leases
 * before enqueueing so a recovered slot gets its job in the same pass.
 */
export function createReconciler(deps: ReconcilerDeps) {
  async function settleStaleSent(slot: StaleSentSlot): Promise<keyof ReconcileReport> {
    let publisher;
    try {
      publisher = deps.resolvePublisher(slot.attemptAdapterKey);
    } catch {
      publisher = undefined;
    }

    if (publisher?.supportsIdempotentLookup && publisher.findByIdempotencyKey) {
      const existing = await publisher.findByIdempotencyKey(slot.idempotencyKey);
      if (existing) {
        await deps.publishing.recordSuccess({
          slotId: slot.id,
          claimToken: slot.claimToken,
          attemptId: slot.attemptId,
          variantId: slot.variantId,
          externalId: existing.externalId,
          externalUrl: existing.externalUrl,
        });
        return 'resolvedByLookup';
      }
      await deps.repo.retryAfterLookupMiss(slot);
      return 'retriedAfterLookup';
    }

    // A real platform without lookup: we cannot know if it posted, so a person decides.
    await deps.publishing.markUncertain({
      slotId: slot.id,
      claimToken: slot.claimToken,
      attemptId: slot.attemptId,
      message: 'worker stopped after the request was sent; outcome unknown',
      errorCode: 'OUTCOME_UNKNOWN',
    });
    return 'markedUncertain';
  }

  async function runOnce(): Promise<ReconcileReport> {
    const report: ReconcileReport = {
      cancelled: 0,
      recoveredNothingSent: 0,
      resolvedByLookup: 0,
      retriedAfterLookup: 0,
      markedUncertain: 0,
      enqueued: 0,
    };

    report.cancelled = (await deps.repo.cancelSlotsForUnapprovedVariants()).length;
    report.recoveredNothingSent = (
      await deps.repo.recoverStaleLeasesNothingSent(deps.leaseSeconds)
    ).length;

    for (const slot of await deps.repo.findStaleLeasesRequestSent(deps.leaseSeconds)) {
      try {
        report[await settleStaleSent(slot)] += 1;
      } catch (error) {
        deps.logger.error({ slotId: slot.id, error }, 'could not settle a stale lease');
      }
    }

    const due = [
      ...(await deps.repo.findDueSlots(deps.horizonSeconds)),
      ...(await deps.repo.findRetryDueSlots(deps.horizonSeconds)),
    ];
    for (const slot of due) {
      await deps.enqueue(slot);
      report.enqueued += 1;
    }

    const changed = Object.entries(report).some(([key, n]) => key !== 'enqueued' && n > 0);
    deps.logger[changed ? 'info' : 'debug'](report, 'reconciler pass');
    return report;
  }

  return { runOnce };
}

export type Reconciler = ReturnType<typeof createReconciler>;
