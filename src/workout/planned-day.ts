/**
 * COACH-WEEK-DAY-BE: the day (YYYY-MM-DD) a planned workout stands on, from its `scheduled_for`: the phone's rule
 * (assignmentDay in its src/utils/workout/workoutDay.ts), so coach and client name the same day. A plain date is saved
 * as that day at 00:00 UTC and is that day as written, whatever the zone; any other moment is the client's local day
 * it falls on, by the function handed in.
 */
export function plannedDay(at: Date, localDay: (at: Date) => string): string {
  return at.getTime() % 86_400_000 === 0 ? at.toISOString().slice(0, 10) : localDay(at);
}

/** A client's open workouts from today on: any moment from their own midnight, and today as a plain date (00:00 UTC). */
export const openFromToday = (clientId: string, today: string, todayFrom: Date) => ({
  ...{ client_id: clientId, completed_at: null, skipped_at: null },
  OR: [{ scheduled_for: { gte: todayFrom } }, { scheduled_for: new Date(today) }],
});
