// SlotComputerService — pure functions that materialize recurring
// availability windows into concrete UTC slot ranges, then subtract
// overrides (HOLIDAY/BLOCK) and existing active sessions, and finally
// add EXTRA-override-only windows.
//
// Intentionally has no Nest decorators, no DB access, and no
// dependencies. Every input is a plain object; every output is a
// plain object. This makes the unit tests trivial (no fakes, no
// mocks) and the function deterministic.
//
// All times in/out at the API boundary are UTC ISO strings. The coach
// timezone only matters to interpret CoachAvailability rows
// (day_of_week + start_minute/end_minute live in the coach's local
// clock). The offset is resolved at each window/override boundary, including
// when the UTC estimate and the actual local hour fall on opposite sides of DST.

export interface AvailabilityWindow {
  day_of_week: number; // 0=Sun..6=Sat
  start_minute: number; // minutes from local midnight
  end_minute: number;
  // The one kind of session this window is for; null/omitted = every kind.
  session_type_id?: string | null;
}

export interface AvailabilityOverride {
  // YYYY-MM-DD in coach local tz.
  date: string;
  // minutes from local midnight; null means full-day (only valid for holiday/block).
  start_minute: number | null;
  end_minute: number | null;
  kind: 'holiday' | 'block' | 'extra';
  note?: string | null;
}

export interface SessionInterval {
  start_at: Date;
  end_at: Date;
}

export interface ComputeInput {
  from: Date; // UTC
  to: Date; // UTC
  durationMinutes: number;
  coachTimezone: string;
  windows: AvailabilityWindow[];
  overrides: AvailabilityOverride[];
  bookings: SessionInterval[];
  // S-AVAIL-122 coach booking options (all optional; omitted = old rules).
  // Each session keeps `bufferBeforeMinutes` free before it and
  // `bufferAfterMinutes` free after it, so two sessions are at least
  // before + after apart. Buffers separate sessions from sessions only; they
  // may fall outside open hours.
  bufferBeforeMinutes?: number;
  bufferAfterMinutes?: number;
  // At most this many `bookings` may start on one coach-local day; a full day
  // offers no slots. null/undefined = no cap. `bookings` must then cover the
  // whole local days touched by [from, to] (the loader widens by a day).
  dailyMax?: number | null;
}

/** Why an interval is or is not bookable (isIntervalBookable's detail). */
export type IntervalBookability = 'open' | 'outside_hours' | 'daily_max' | 'buffer';

export interface ComputedSlot {
  start_at: string; // ISO UTC
  end_at: string; // ISO UTC
}

export interface RangeError {
  code: 'BAD_RANGE' | 'RANGE_TOO_LARGE';
  message: string;
}

export const MAX_RANGE_DAYS = 14;

/** The longest session (CreateSessionTypeDto). */
const MAX_SESSION_MINUTES = 8 * 60;

/** A session lasts a whole number of minutes, from 1 to 480. */
export const isSessionLength = (minutes: number): boolean =>
  Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_SESSION_MINUTES;

// One answer covers the first 4,100 times of its range. The shortest type a coach
// can save (5 minutes) has 4,032 in 14 days that are open around the clock.
const MAX_OPEN_TIMES = 4_100;

export function validateRange(from: Date, to: Date): RangeError | null {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    return { code: 'BAD_RANGE', message: 'from and to must be valid ISO timestamps' };
  }
  if (from.getTime() >= to.getTime()) {
    return { code: 'BAD_RANGE', message: 'from must be strictly before to' };
  }
  const spanMs = to.getTime() - from.getTime();
  const spanDays = spanMs / (1000 * 60 * 60 * 24);
  if (spanDays > MAX_RANGE_DAYS) {
    return {
      code: 'RANGE_TOO_LARGE',
      message: `range must be ${MAX_RANGE_DAYS} days or less`,
    };
  }
  return null;
}

// Returns the y/m/d/h/m/s of `instant` projected into `tz`. Used to
// determine "what local date and minute-of-day is this UTC instant in
// the coach's timezone". Uses Intl.DateTimeFormat parts so DST is
// honored without needing tzdata in the app.
export function localPartsInTz(
  instant: Date,
  tz: string,
): { year: number; month: number; day: number; weekday: number; minuteOfDay: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = fmt.formatToParts(instant);
  const byType: Record<string, string> = {};
  for (const p of parts) byType[p.type] = p.value;
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const hour = Number(byType.hour === '24' ? '0' : byType.hour);
  const minute = Number(byType.minute);
  return {
    year: Number(byType.year),
    month: Number(byType.month),
    day: Number(byType.day),
    weekday: weekdayMap[byType.weekday] ?? 0,
    minuteOfDay: hour * 60 + minute,
  };
}

// Inverse of localPartsInTz: take a year/month/day + minuteOfDay in
// the named tz, return the UTC instant. Re-project after each correction:
// an offset read at the initial UTC guess can precede a DST change while the
// requested local hour follows it. Ambiguous hours keep the first valid
// interpretation; the bounded correction retains the forward step for a gap.
export function utcFromLocal(
  year: number,
  month: number, // 1-12
  day: number,
  minuteOfDay: number,
  tz: string,
): Date {
  // First-pass guess: assume the UTC clock matches the local clock.
  let guess = new Date(
    Date.UTC(year, month - 1, day, Math.floor(minuteOfDay / 60), minuteOfDay % 60),
  );
  const wantedMin = (Date.UTC(year, month - 1, day) + minuteOfDay * 60_000) / 60_000;
  for (let pass = 0; pass < 3; pass++) {
    const projected = localPartsInTz(guess, tz);
    const projectedMin =
      (Date.UTC(projected.year, projected.month - 1, projected.day) +
        projected.minuteOfDay * 60_000) /
      60_000;
    const correctionMin = wantedMin - projectedMin;
    if (correctionMin === 0) return guess;
    guess = new Date(guess.getTime() + correctionMin * 60_000);
  }
  return guess;
}

function addDays(d: Date, days: number): Date {
  const r = new Date(d);
  r.setUTCDate(r.getUTCDate() + days);
  return r;
}

function ymdString(year: number, month: number, day: number): string {
  return `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;
}

interface MinuteRange {
  startMin: number; // minutes since UTC epoch
  endMin: number;
}

// Subtract `holes` from `solid`. Returns merged, sorted remaining
// pieces. Assumes pieces are already sorted by start and may overlap
// in `holes`.
function subtractRanges(solid: MinuteRange[], holes: MinuteRange[]): MinuteRange[] {
  if (!holes.length) return solid.slice();
  // Merge holes first.
  const merged: MinuteRange[] = [];
  const sortedHoles = holes.slice().sort((a, b) => a.startMin - b.startMin);
  for (const h of sortedHoles) {
    const last = merged[merged.length - 1];
    if (last && h.startMin <= last.endMin) {
      last.endMin = Math.max(last.endMin, h.endMin);
    } else {
      merged.push({ startMin: h.startMin, endMin: h.endMin });
    }
  }
  const out: MinuteRange[] = [];
  for (const s of solid) {
    let pieces: MinuteRange[] = [{ startMin: s.startMin, endMin: s.endMin }];
    for (const h of merged) {
      const next: MinuteRange[] = [];
      for (const p of pieces) {
        if (h.endMin <= p.startMin || h.startMin >= p.endMin) {
          next.push(p);
          continue;
        }
        if (h.startMin > p.startMin) next.push({ startMin: p.startMin, endMin: h.startMin });
        if (h.endMin < p.endMin) next.push({ startMin: h.endMin, endMin: p.endMin });
      }
      pieces = next;
      if (!pieces.length) break;
    }
    out.push(...pieces);
  }
  return out;
}

// The times are counted from the start of each free piece, never from the
// minute of asking, and those that start in [from, to) are listed. A piece that
// runs over the coach's midnight is counted anew there: what is known of the
// day before depends on `from`, the day itself does not. A length that is no
// whole number of at least 1 has no times.
export function computeOpenSlots(input: ComputeInput): ComputedSlot[] {
  const { from, to, durationMinutes, coachTimezone } = input;
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1) return [];
  // The last session of the range may end on the day after `to`.
  const lastEnd = new Date(to.getTime() + durationMinutes * 60_000);
  const free = joinRanges(computeFreeRanges({ ...input, to: lastEnd }));
  const fullDays = fullLocalDays(input);
  const out: ComputedSlot[] = [];
  let counted = 0;
  const lastDay = localDayKey(to, coachTimezone);
  let date = localDayKey(from, coachTimezone);
  while (date <= lastDay) {
    const day = localRange(date, 0, 24 * 60, coachTimezone);
    for (const piece of free) {
      let cursor = Math.max(piece.startMin, day.startMin);
      while (cursor < day.endMin && cursor + durationMinutes <= piece.endMin) {
        const start = new Date(cursor * 60_000);
        cursor += durationMinutes;
        if (start < from || start >= to) continue;
        if (++counted > MAX_OPEN_TIMES) return out;
        if (fullDays?.has(localDayKey(start, coachTimezone))) continue;
        out.push({
          start_at: start.toISOString(),
          end_at: new Date(cursor * 60_000).toISOString(),
        });
      }
    }
    date = addDays(new Date(`${date}T00:00:00Z`), 1)
      .toISOString()
      .slice(0, 10);
  }
  return out;
}

// S-SCHED-2: the authoritative booking check. True when [start, end) lies
// entirely inside the coach's bookable time: recurring windows + extra
// overrides, minus holidays/blocks, minus the supplied occupying bookings.
// Containment (not "equals a sliced slot") so a free interval stays bookable
// after a neighbouring booking shifts the slice grid. `from`/`to` in `input`
// should bracket [start, end) (the caller passes the interval itself).
export function isIntervalBookable(
  input: Omit<ComputeInput, 'durationMinutes'>,
  start: Date,
  end: Date,
): boolean {
  return intervalBookability(input, start, end) === 'open';
}

// S-AVAIL-122: the same check with the reason, so a refusal can say why.
// Order: outside open hours (or overlapping a session, ignoring buffers)
// first, then the coach's daily maximum, then the buffers.
export function intervalBookability(
  input: Omit<ComputeInput, 'durationMinutes'>,
  start: Date,
  end: Date,
): IntervalBookability {
  const startMin = start.getTime() / 60_000;
  const endMin = end.getTime() / 60_000;
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) {
    return 'outside_hours';
  }
  const durationMinutes = endMin - startMin;
  const unbuffered = { ...input, durationMinutes, bufferBeforeMinutes: 0, bufferAfterMinutes: 0 };
  if (!containsInterval(computeFreeRanges(unbuffered), startMin, endMin)) return 'outside_hours';
  const fullDays = fullLocalDays(input);
  if (fullDays && fullDays.has(localDayKey(start, input.coachTimezone))) return 'daily_max';
  if (!containsInterval(computeFreeRanges({ ...input, durationMinutes }), startMin, endMin)) {
    return 'buffer';
  }
  return 'open';
}

function containsInterval(free: MinuteRange[], startMin: number, endMin: number): boolean {
  // Free pieces can abut (a window that ends where an extra override
  // starts); merge touching pieces before testing containment.
  return joinRanges(free).some((r) => r.startMin <= startMin && r.endMin >= endMin);
}

// Sorted, with touching and overlapping pieces as one. A piece that does not
// end after it starts (2:30 to 3:00 on the night the clocks skip that hour) is
// none.
function joinRanges(ranges: MinuteRange[]): MinuteRange[] {
  const merged: MinuteRange[] = [];
  const real = ranges.filter((r) => r.endMin > r.startMin);
  for (const r of real.sort((a, b) => a.startMin - b.startMin)) {
    const last = merged[merged.length - 1];
    if (last && r.startMin <= last.endMin) {
      last.endMin = Math.max(last.endMin, r.endMin);
    } else {
      merged.push({ startMin: r.startMin, endMin: r.endMin });
    }
  }
  return merged;
}

/** YYYY-MM-DD of `instant` on the coach's local calendar. */
export function localDayKey(instant: Date, tz: string): string {
  const p = localPartsInTz(instant, tz);
  return ymdString(p.year, p.month, p.day);
}

// Coach-local days that already hold `dailyMax` bookings (by start time) with
// how many, or null when there is no cap.
function fullLocalDays(input: Omit<ComputeInput, 'durationMinutes'>): Map<string, number> | null {
  const cap = input.dailyMax;
  if (cap === null || cap === undefined) return null;
  const counts = new Map<string, number>();
  for (const b of input.bookings) {
    const key = localDayKey(b.start_at, input.coachTimezone);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Map([...counts].filter(([, n]) => n >= cap));
}

// Free minute ranges (UTC minutes) over the local days touched by
// [from, to]: availability minus overrides minus bookings. Not clipped.
function computeFreeRanges(input: ComputeInput): MinuteRange[] {
  const { from, to, coachTimezone, windows, overrides } = input;

  // Determine the local date range to walk. We expand by ±1 day on
  // each side to catch windows that span midnight in tz vs UTC.
  const fromLocal = localPartsInTz(from, coachTimezone);
  const toLocal = localPartsInTz(to, coachTimezone);
  const startDay = new Date(Date.UTC(fromLocal.year, fromLocal.month - 1, fromLocal.day));
  const endDay = new Date(Date.UTC(toLocal.year, toLocal.month - 1, toLocal.day));
  const dayCount = Math.round((endDay.getTime() - startDay.getTime()) / (1000 * 60 * 60 * 24)) + 1;

  const overridesByDate = new Map<string, AvailabilityOverride[]>();
  for (const o of overrides) {
    const list = overridesByDate.get(o.date) ?? [];
    list.push(o);
    overridesByDate.set(o.date, list);
  }

  // Build the available minute ranges (in UTC-minutes) day by day.
  const solid: MinuteRange[] = [];
  for (let i = 0; i < dayCount; i++) {
    const date = addDays(startDay, i);
    const y = date.getUTCFullYear();
    const m = date.getUTCMonth() + 1;
    const d = date.getUTCDate();
    const dateKey = ymdString(y, m, d);
    const dayOverrides = overridesByDate.get(dateKey) ?? [];
    const isHoliday = dayOverrides.some((o) => o.kind === 'holiday' && o.start_minute === null);
    const fullDayBlocks = dayOverrides.filter((o) => o.kind === 'block' && o.start_minute === null);
    if (isHoliday || fullDayBlocks.length > 0) {
      // Whole day off — only EXTRA can put it back.
      const extras = dayOverrides.filter((o) => o.kind === 'extra');
      for (const e of extras) {
        if (e.start_minute === null || e.end_minute === null) continue;
        const startUtc = utcFromLocal(y, m, d, e.start_minute, coachTimezone);
        const endUtc = utcFromLocal(y, m, d, e.end_minute, coachTimezone);
        solid.push({ startMin: startUtc.getTime() / 60_000, endMin: endUtc.getTime() / 60_000 });
      }
      continue;
    }

    // 1. Recurring windows matching this weekday.
    const weekdayProbe = utcFromLocal(y, m, d, 0, coachTimezone);
    const probeWeekday = localPartsInTz(weekdayProbe, coachTimezone).weekday;
    const dayWindows = windows.filter((w) => w.day_of_week === probeWeekday);
    const daySolid: MinuteRange[] = [];
    for (const w of dayWindows) {
      const startUtc = utcFromLocal(y, m, d, w.start_minute, coachTimezone);
      const endUtc = utcFromLocal(y, m, d, w.end_minute, coachTimezone);
      daySolid.push({ startMin: startUtc.getTime() / 60_000, endMin: endUtc.getTime() / 60_000 });
    }
    // 2. Add EXTRA overrides.
    for (const e of dayOverrides.filter((o) => o.kind === 'extra')) {
      if (e.start_minute === null || e.end_minute === null) continue;
      const startUtc = utcFromLocal(y, m, d, e.start_minute, coachTimezone);
      const endUtc = utcFromLocal(y, m, d, e.end_minute, coachTimezone);
      daySolid.push({ startMin: startUtc.getTime() / 60_000, endMin: endUtc.getTime() / 60_000 });
    }
    // 3. Subtract partial HOLIDAY/BLOCK overrides.
    const partialHoles: MinuteRange[] = [];
    for (const o of dayOverrides.filter(
      (x) => (x.kind === 'holiday' || x.kind === 'block') && x.start_minute !== null,
    )) {
      if (o.start_minute === null || o.end_minute === null) continue;
      const startUtc = utcFromLocal(y, m, d, o.start_minute, coachTimezone);
      const endUtc = utcFromLocal(y, m, d, o.end_minute, coachTimezone);
      partialHoles.push({
        startMin: startUtc.getTime() / 60_000,
        endMin: endUtc.getTime() / 60_000,
      });
    }
    const dayResult = subtractRanges(daySolid, partialHoles);
    solid.push(...dayResult);
  }

  return subtractRanges(solid, sessionRanges(input.bookings, bufferGap(input)));
}

// Bookings are widened by the buffers (S-AVAIL-122): a new session keeps
// `before` free ahead of it and every booked session keeps `after` free
// behind it (and the reverse), so each side needs before + after.
function bufferGap(input: Pick<ComputeInput, 'bufferBeforeMinutes' | 'bufferAfterMinutes'>) {
  return Math.max(0, input.bufferBeforeMinutes ?? 0) + Math.max(0, input.bufferAfterMinutes ?? 0);
}

function sessionRanges(sessions: SessionInterval[], gap = 0): MinuteRange[] {
  return sessions.map((s) => ({
    startMin: s.start_at.getTime() / 60_000 - gap,
    endMin: s.end_at.getTime() / 60_000 + gap,
  }));
}

// ---------------- The coach's own calendar (COACH-WEEK-BE) ----------------

/** What a piece of a coach's calendar is while no session stands on it. */
export interface CalendarStretch {
  kind: 'time_off' | 'break' | 'open' | 'not_bookable' | 'outside_hours';
  start_at: string; // ISO UTC
  end_at: string; // ISO UTC
  /** The coach's own note on time off; null for every other kind. */
  note: string | null;
}

export interface CalendarDays {
  stretches: CalendarStretch[];
  /** The days (YYYY-MM-DD in the coach's zone) that hold the daily maximum. */
  full_days: { date: string; taken: number; max: number }[];
}

export interface CalendarInput extends Omit<ComputeInput, 'durationMinutes'> {
  /** The sessions of the answer: their minutes get no stretch. */
  shown: SessionInterval[];
  /** The coach's active kinds of session. */
  kinds: { id: string; duration_minutes: number }[];
}

const LONGEST_SESSION_MS = MAX_SESSION_MINUTES * 60_000;

type Layer = [CalendarStretch['kind'], MinuteRange[], string | null];

/**
 * What every minute of [from, to) is that no session of the answer holds, in
 * order, without a gap or an overlap. It stands on the same free pieces as
 * intervalBookability: a minute is `open` when a session over it could be
 * booked, the coach's notice and booking window aside. A session over a minute
 * of the range can start or end outside it, so `overrides` and `bookings` must
 * reach a day further on both sides.
 */
export function computeCalendar(input: CalendarInput): CalendarDays {
  const { from, to, coachTimezone, windows, kinds } = input;
  const asked = sessionRanges([{ start_at: from, end_at: to }]);
  const held = sessionRanges(input.bookings);
  const kept = joinRanges(sessionRanges(input.bookings, bufferGap(input)));
  const fullDays = [...(fullLocalDays(input) ?? [])].map(([date, taken]) => ({
    ...localRange(date, 0, 24 * 60, coachTimezone),
    day: { date, taken, max: input.dailyMax ?? taken },
  }));

  // The kinds without windows of their own share their free pieces (null), and
  // only the shortest of them counts. The windows of an archived kind are in no
  // set: they are not hours.
  const sets = new Map<string | null, number>([[null, Infinity]]);
  for (const { id, duration_minutes } of kinds) {
    const own = windows.some((w) => w.session_type_id === id) ? id : null;
    sets.set(own, Math.min(sets.get(own) ?? Infinity, duration_minutes));
  }
  const hoursOf = (kind: string | null) =>
    computeFreeRanges({
      ...input,
      from: new Date(from.getTime() - LONGEST_SESSION_MS),
      to: new Date(to.getTime() + LONGEST_SESSION_MS),
      windows: windows.filter((w) => (w.session_type_id ?? null) === kind),
      bookings: [],
      durationMinutes: 0,
    });
  const shared = hoursOf(null);
  const hours = [...shared];
  const free: MinuteRange[] = [];
  const open: MinuteRange[] = [];
  for (const [own, shortest] of sets) {
    const mine = own === null ? [] : hoursOf(own);
    hours.push(...mine);
    for (const piece of subtractRanges(joinRanges([...shared, ...mine]), kept)) {
      free.push(piece);
      // A session belongs to the day it starts on: beside a full day a part of
      // the piece is open when one that starts in it ends inside the piece.
      for (const part of subtractRanges([piece], fullDays)) {
        if (piece.endMin - part.startMin >= shortest) open.push(part);
      }
    }
  }

  // The first that can be said of a minute wins.
  const layers: Layer[] = [
    ...timeOffLayers(input.overrides, coachTimezone),
    ['break', subtractRanges(joinRanges(hours), joinRanges([...held, ...free])), null],
    ['open', open, null],
    ['not_bookable', [...hours, ...held], null],
    ['outside_hours', asked, null],
  ];
  const isoOf = (minute: number) => new Date(Math.round(minute * 60_000)).toISOString();
  const stretches: CalendarStretch[] = [];
  let rest = subtractRanges(asked, joinRanges(sessionRanges(input.shown)));
  for (const [kind, ranges, note] of layers) {
    const left = subtractRanges(rest, joinRanges(ranges));
    for (const r of subtractRanges(rest, left)) {
      stretches.push({ kind, start_at: isoOf(r.startMin), end_at: isoOf(r.endMin), note });
    }
    rest = left;
  }
  return {
    stretches: stretches.sort((a, b) => (a.start_at < b.start_at ? -1 : 1)),
    full_days: fullDays
      .filter((d) => d.startMin < asked[0].endMin && d.endMin > asked[0].startMin)
      .map((d) => d.day)
      .sort((a, b) => (a.date < b.date ? -1 : 1)),
  };
}

function localRange(date: string, startMinute: number, endMinute: number, tz: string): MinuteRange {
  const [y, m, d] = date.split('-').map(Number);
  return {
    startMin: utcFromLocal(y, m, d, startMinute, tz).getTime() / 60_000,
    endMin: utcFromLocal(y, m, d, endMinute, tz).getTime() / 60_000,
  };
}

// The coach's days off and blocked pieces by note, those without a note last.
// The rules are computeFreeRanges': on a whole day off only an EXTRA counts,
// and it puts its own minutes back.
function timeOffLayers(overrides: AvailabilityOverride[], tz: string): Layer[] {
  const pieces = (o: AvailabilityOverride) =>
    o.start_minute === null || o.end_minute === null
      ? []
      : [localRange(o.date, o.start_minute, o.end_minute, tz)];
  const isDayOff = (o: AvailabilityOverride) => o.kind !== 'extra' && o.start_minute === null;
  const byNote = new Map<string | null, MinuteRange[]>();
  for (const o of overrides.filter((x) => x.kind !== 'extra')) {
    const day = overrides.filter((x) => x.date === o.date);
    const back = joinRanges(day.filter((x) => x.kind === 'extra').flatMap(pieces));
    const ranges = isDayOff(o)
      ? subtractRanges([localRange(o.date, 0, 24 * 60, tz)], back)
      : day.some(isDayOff)
        ? []
        : pieces(o);
    byNote.set(o.note || null, [...(byNote.get(o.note || null) ?? []), ...ranges]);
  }
  return [...byNote]
    .sort(([a], [b]) => (a === null ? 1 : b === null || a < b ? -1 : 1))
    .map(([note, ranges]): Layer => ['time_off', ranges, note]);
}

/** Does a day off or a blocked piece, by the rules above, lie over [start, end)? */
export function overlapsTimeOff(
  overrides: AvailabilityOverride[],
  start: Date,
  end: Date,
  tz: string,
): boolean {
  const days = [localDayKey(start, tz), localDayKey(end, tz)];
  const [asked] = sessionRanges([{ start_at: start, end_at: end }]);
  return timeOffLayers(
    overrides.filter((o) => days.includes(o.date)),
    tz,
  ).some(([, ranges]) =>
    joinRanges(ranges).some((r) => r.startMin < asked.endMin && r.endMin > asked.startMin),
  );
}
