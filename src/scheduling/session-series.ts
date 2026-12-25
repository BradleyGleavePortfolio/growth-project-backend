// The dates of a session that repeats every week. Pure functions: no Nest, no
// database, no clock of their own. The wall clock is slot-computer's.
import type { CoachCalendarInputs } from './scheduling-open-slots.service';
import {
  intervalBookability,
  localPartsInTz,
  overlapsTimeOff,
  utcFromLocal,
  type SessionInterval,
} from './slot-computer.service';

/** What stands on a date: the first of these that is true. */
export type DateState = 'taken' | 'time_off' | 'outside_hours' | 'open';

export interface SeriesDate extends SessionInterval {
  state: DateState;
  /** Left out of the row. Decided here alone, so that no phone counts another way. */
  skipped: boolean;
  /** The time that is held, for a date that is taken. */
  taken_by: SessionInterval | null;
}

/**
 * The start `weeks` weeks after `first`: the same minute of the day on the wall
 * clock of `tz`, so 9:00 stays 9:00 when the clocks change.
 */
export function weeklyStart(first: Date, weeks: number, tz: string): Date {
  if (weeks === 0) return first;
  const { year, month, day, minuteOfDay } = localPartsInTz(first, tz);
  return utcFromLocal(year, month, day + 7 * weeks, minuteOfDay, tz);
}

const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * True when the starts rise and stand whole weeks apart by `weeklyStart`. The
 * first one may itself stand an hour late, on the night when the clocks skip
 * its minute; then the last one tells the time of the row.
 */
export function areWeeksApart(starts: Date[], tz: string): boolean {
  const follow = (one: Date) =>
    starts.every((start) => {
      const weeks = Math.round((start.getTime() - one.getTime()) / WEEK_MS);
      return weeklyStart(one, weeks, tz).getTime() === start.getTime();
    });
  const rise = starts.every((start, i) => i === 0 || start > starts[i - 1]);
  return rise && (follow(starts[0]) || follow(starts[starts.length - 1]));
}

/**
 * The dates of `count` sessions, one a week, with those that are left out
 * between them: a taken one always, a day off when it is not the first (that
 * one was picked by hand). Ends early at `until`, the last start that may be
 * booked. Breaks and the daily maximum are for clients and say nothing here.
 */
export function seriesDates(
  ask: { first: Date; count: number; durationMinutes: number; until: Date },
  calendar: Pick<CoachCalendarInputs, 'timezone' | 'windows' | 'overrides' | 'bookings'>,
): SeriesDate[] {
  const { timezone: coachTimezone, windows, overrides } = calendar;
  const held = [...calendar.bookings].sort((a, b) => a.start_at.getTime() - b.start_at.getTime());
  const stateOf = (from: Date, to: Date): DateState => {
    if (overlapsTimeOff(overrides, from, to, coachTimezone)) return 'time_off';
    const hours = { from, to, coachTimezone, windows, overrides, bookings: [] };
    return intervalBookability(hours, from, to) === 'open' ? 'open' : 'outside_hours';
  };
  const dates: SeriesDate[] = [];
  let missing = ask.count;
  for (let week = 0; missing > 0; week++) {
    const start_at = weeklyStart(ask.first, week, coachTimezone);
    if (start_at > ask.until) break;
    const end_at = new Date(start_at.getTime() + ask.durationMinutes * 60_000);
    const taken_by = held.find((s) => s.start_at < end_at && s.end_at > start_at) ?? null;
    const state = taken_by ? 'taken' : stateOf(start_at, end_at);
    const skipped = state === 'taken' || (state === 'time_off' && week > 0);
    if (!skipped) missing -= 1;
    dates.push({ start_at, end_at, state, skipped, taken_by });
  }
  return dates;
}
