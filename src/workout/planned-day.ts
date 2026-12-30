const DAY_MS = 86_400_000;
/** Saved as a plain date: exact midnight UTC. */
export const isPlainDate = (at: Date) => at.getTime() % DAY_MS === 0;

/**
 * COACH-WEEK-DAY-BE: the day (YYYY-MM-DD) a planned workout stands on, from its `scheduled_for`: the phone's rule
 * (assignmentDay in its src/utils/workout/workoutDay.ts), so coach and client name the same day. A plain date is saved
 * as that day at 00:00 UTC and is that day as written, whatever the zone; any other moment is the client's local day
 * it falls on, by the function handed in.
 */
export function plannedDay(at: Date, localDay: (at: Date) => string): string {
  return isPlainDate(at) ? at.toISOString().slice(0, 10) : localDay(at);
}

/**
 * PLAN-DAYS-MOVE-BE: the moment a day is saved as, so that plannedDay reads that day: 12:00 UTC, as programs are saved.
 * Where that is the next day already (zones 12 hours ahead of UTC and more) the plain date.
 */
export function plannedMoment(day: string, localDay: (at: Date) => string): Date {
  const noon = new Date(`${day}T12:00:00Z`);
  return localDay(noon) === day ? noon : new Date(day);
}

/** ROMAN-WHICH-DAY-BE: a window to read by planned day: a day more on both sides, as a plain date is off local midnight. */
export const dayMore = (from: Date, to: Date) => ({
  gte: new Date(from.getTime() - DAY_MS),
  lt: new Date(to.getTime() + DAY_MS),
});

/** The rows whose planned day lies in [first, last], by day; within a day in the order they were read (moment, then id). */
export function plannedWithin<T extends { scheduled_for: Date }>(
  rows: readonly T[],
  localDay: (at: Date) => string,
  first: string,
  last: string,
): T[] {
  return rows
    .map((row) => ({ row, day: plannedDay(row.scheduled_for, localDay) }))
    .filter(({ day }) => day >= first && day <= last)
    .sort((a, b) => a.day.localeCompare(b.day))
    .map(({ row }) => row);
}

/** Planned for `day` or later: any moment from the client's own midnight on, and the day as a plain date (00:00 UTC). */
export const plannedFrom = (day: string, dayFrom: Date) => ({
  OR: [{ scheduled_for: { gte: dayFrom } }, { scheduled_for: new Date(day) }],
});

/** A client's open workouts from today on. */
export const openFromToday = (clientId: string, today: string, todayFrom: Date) => ({
  ...{ client_id: clientId, completed_at: null, skipped_at: null },
  ...plannedFrom(today, todayFrom),
});
