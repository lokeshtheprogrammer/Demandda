// Recurring schedules are evaluated in UTC. Occurrences are computed from the
// schedule's own anchor, so a restart or a missed tick never shifts them.

export type Cadence = "DAILY" | "WEEKLY";

const stepMs: Record<Cadence, number> = {
  DAILY: 24 * 60 * 60 * 1000,
  WEEKLY: 7 * 24 * 60 * 60 * 1000,
};

export type Occurrence = { at: Date; key: string };

export type LocalCadence = "DAILY" | "WEEKLY";
export type LocalOccurrenceInput = {
  scheduleId: string;
  cadence: LocalCadence;
  /** A local wall-clock anchor in YYYY-MM-DDTHH:mm form. */
  anchorLocal: string;
  timeZone: string;
  lastDispatchedAt: Date | null;
  now: Date;
};

const localMinute = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

function zonedFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function civilEpoch(date: Date, formatter: Intl.DateTimeFormat) {
  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
  );
}

function sameCivilMinute(
  instant: Date,
  target: number,
  formatter: Intl.DateTimeFormat,
) {
  return civilEpoch(instant, formatter) === target;
}

/**
 * Resolve a wall-clock minute to UTC. A repeated fall-back minute chooses its
 * earlier instant; a nonexistent spring-forward minute moves to the first
 * valid minute after the gap. Both choices are deterministic across workers.
 */
function resolveCivilMinute(
  target: number,
  formatter: Intl.DateTimeFormat,
): Date {
  for (let shifted = 0; shifted <= 180; shifted += 1) {
    const civil = target + shifted * 60_000;
    const offsets = new Set<number>();
    for (let hours = -36; hours <= 36; hours += 6) {
      const probe = new Date(civil + hours * 3_600_000);
      offsets.add(civilEpoch(probe, formatter) - probe.getTime());
    }
    const matches = [...offsets]
      .map((offset) => new Date(civil - offset))
      .filter((candidate) => sameCivilMinute(candidate, civil, formatter))
      .sort((a, b) => a.getTime() - b.getTime());
    if (matches.length) return matches[0];
  }
  throw new RangeError("Could not resolve local schedule time");
}

/**
 * Compute a DST-aware daily/weekly occurrence from a local wall-clock anchor.
 * If several periods were missed, dispatch only the latest due one and report
 * the older skipped periods. The schedule ID and instant form its dedupe key.
 */
export function dueLocalOccurrence(input: LocalOccurrenceInput): {
  dispatch: Occurrence | null;
  skipped: number;
} {
  const match = localMinute.exec(input.anchorLocal);
  if (!match) throw new RangeError("Invalid local schedule anchor");
  const [, year, month, dayOfMonth, hour, minute] = match;
  const anchorCivil = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(dayOfMonth),
    Number(hour),
    Number(minute),
  );
  const parsed = new Date(anchorCivil);
  if (
    parsed.getUTCFullYear() !== Number(year) ||
    parsed.getUTCMonth() !== Number(month) - 1 ||
    parsed.getUTCDate() !== Number(dayOfMonth) ||
    Number(hour) > 23 ||
    Number(minute) > 59
  ) {
    throw new RangeError("Invalid local schedule anchor");
  }
  const formatter = zonedFormatter(input.timeZone);
  const step = input.cadence === "DAILY" ? 86_400_000 : 7 * 86_400_000;
  const estimate = Math.floor(
    (civilEpoch(input.now, formatter) - anchorCivil) / step,
  );
  for (let index = Math.max(0, estimate + 1); index >= 0; index -= 1) {
    const instant = resolveCivilMinute(anchorCivil + index * step, formatter);
    if (
      instant.getTime() <= input.now.getTime() &&
      (input.lastDispatchedAt === null ||
        instant.getTime() > input.lastDispatchedAt.getTime())
    ) {
      const lastIndex = input.lastDispatchedAt
        ? Math.floor(
            (civilEpoch(input.lastDispatchedAt, formatter) - anchorCivil) /
              step,
          )
        : index;
      return {
        dispatch: {
          at: instant,
          key: occurrenceKey(input.scheduleId, instant),
        },
        skipped: Math.max(0, index - Math.max(lastIndex, -1) - 1),
      };
    }
  }
  return { dispatch: null, skipped: 0 };
}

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
