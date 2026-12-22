/**
 * Wakes the worker for a slot. The slot row is already committed, so a failure here
 * loses nothing: the worker's reconciler finds the slot on its next pass.
 */
export type WakeSlot = (slot: { id: string; attemptCount: number; runAt: Date }) => Promise<void>;

export const noWake: WakeSlot = () => Promise.resolve();
