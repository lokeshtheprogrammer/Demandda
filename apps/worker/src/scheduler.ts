// Recurring schedules are evaluated in UTC. Occurrences are computed from the
// schedule's own anchor, so a restart or a missed tick never shifts them.

export type Cadence = "DAILY" | "WEEKLY";

const stepMs: Record<Cadence, number> = {
  DAILY: 24 * 60 * 60 * 1000,
  WEEKLY: 7 * 24 * 60 * 60 * 1000,
};

export type Occurrence = { at: Date; key: string };

// Stable key per schedule and instant: BullMQ deduplicates on jobId, so an
// occurrence enqueued twice (overlapping scheduler ticks) runs once.
export function occurrenceKey(scheduleId: string, at: Date): string {
  return `schedule:${scheduleId}:${at.toISOString()}`;
}

/**
 * Returns the single occurrence to dispatch at `now`, or null if none is due.
 * Misfire policy: if the scheduler was down for several periods, only the most
 * recent due occurrence is dispatched; the older ones are reported as skipped.
 */
export function dueOccurrence(input: {
  scheduleId: string;
  cadence: Cadence;
  anchor: Date;
  lastDispatchedAt: Date | null;
  now: Date;
}): { dispatch: Occurrence | null; skipped: number } {
  const step = stepMs[input.cadence];
  if (step === undefined) throw new Error("unsupported cadence");
  const first = input.lastDispatchedAt
    ? input.lastDispatchedAt.getTime() + step
    : input.anchor.getTime();
  if (first > input.now.getTime()) return { dispatch: null, skipped: 0 };
  const extra = Math.floor((input.now.getTime() - first) / step);
  const latest = new Date(first + extra * step);
  return {
    dispatch: { at: latest, key: occurrenceKey(input.scheduleId, latest) },
    skipped: extra,
  };
}
