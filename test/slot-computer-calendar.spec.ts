/**
 * COACH-WEEK-BE: what every minute of a coach's calendar is (computeCalendar).
 * First the traps, one case each. Then the rule that holds it all, over whole
 * weeks in four zones: a quarter of an hour is `open` exactly when the booking
 * check (intervalBookability) says yes to a start on the quarter-hour grid
 * whose whole length covers it. In every case sessions and stretches must
 * cover the range without a gap or an overlap.
 */
import {
  computeCalendar,
  intervalBookability,
  type AvailabilityOverride,
  type AvailabilityWindow,
  type CalendarInput,
} from '../src/scheduling/slot-computer.service';

const LA = 'America/Los_Angeles';
const HOUR = 3_600_000;
const QUARTER = HOUR / 4;

const held = (start: Date, minutes: number) => ({
  start_at: start,
  end_at: new Date(+start + minutes * 60_000),
});
/** A time in Los Angeles in October 2026 (UTC-7), and a session that starts then. */
const la = (day: number, time: string) => new Date(`2026-10-${day}T${time}:00-07:00`);
const call = (day: number, time: string, minutes: number) => held(la(day, time), minutes);

const hours = (day: number, start: number, end: number, kind: string | null = null) =>
  ({
    day_of_week: day,
    start_minute: start * 60,
    end_minute: end * 60,
    session_type_id: kind,
  }) satisfies AvailabilityWindow;
const change = (
  date: string,
  kind: AvailabilityOverride['kind'],
  [start, end]: [number, number] | [null, null] = [null, null],
  note: string | null = null,
): AvailabilityOverride => ({
  date,
  kind,
  start_minute: start === null ? null : start * 60,
  end_minute: end === null ? null : end * 60,
  note,
});

/** Wednesday 2026-10-14 in Los Angeles, hours 9 to 17, one kind of 30 minutes. */
const wednesday = (other: Partial<CalendarInput> = {}): CalendarInput => ({
  from: la(14, '00:00'),
  to: la(15, '00:00'),
  coachTimezone: LA,
  windows: [hours(3, 9, 17)],
  overrides: [],
  bookings: [],
  shown: other.bookings ?? [],
  kinds: [{ id: 'call', duration_minutes: 30 }],
  ...other,
});

/** Sessions and stretches in order: they cover the range, and no two neighbours say the same. */
function cover(input: CalendarInput) {
  const pieces = [
    ...input.shown.map((s) => ({ what: 'session', start: +s.start_at, end: +s.end_at })),
    ...computeCalendar(input).stretches.map((s) => ({
      what: s.note === null ? s.kind : `${s.kind} (${s.note})`,
      start: Date.parse(s.start_at),
      end: Date.parse(s.end_at),
    })),
  ].sort((a, b) => a.start - b.start);
  expect(Math.max(pieces[0].start, +input.from)).toBe(+input.from);
  expect(Math.min(pieces[pieces.length - 1].end, +input.to)).toBe(+input.to);
  pieces.slice(1).forEach((piece, i) => {
    expect(piece.start).toBe(pieces[i].end);
    if (piece.what !== 'session') expect(piece.what).not.toBe(pieces[i].what);
  });
  return pieces;
}

/** The day as one line: what starts when, on the coach's clock or in UTC, the date where it changes. */
function read(input: CalendarInput, zone = input.coachTimezone): string {
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeStyle: 'short' });
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: 'numeric' });
  let last = '';
  return cover(input)
    .map((piece) => {
      const today = date.format(piece.start);
      const day = today === last ? '' : `[${today}] `;
      last = today;
      return `${day}${clock.format(piece.start)} ${piece.what}`;
    })
    .join(', ');
}

describe('a day of the coach calendar', () => {
  it('two sessions, the time kept free around them, open time, before and after the hours', () => {
    const bookings = [call(14, '10:00', 45), call(14, '13:00', 60)];
    expect(read(wednesday({ bookings, bufferAfterMinutes: 15 }))).toBe(
      '[14] 00:00 outside_hours, 09:00 open, 09:45 break, 10:00 session, 10:45 break, 11:00 open, ' +
        '12:45 break, 13:00 session, 14:00 break, 14:15 open, 17:00 outside_hours',
    );
  });

  it('two sessions share one break, also where they keep more time free than there is', () => {
    const bookings = [call(14, '09:00', 60), call(14, '10:15', 60)];
    expect(read(wednesday({ bookings, bufferBeforeMinutes: 5, bufferAfterMinutes: 25 }))).toContain(
      '09:00 session, 10:00 break, 10:15 session, 11:15 break, 11:45 open, 17:00',
    );
    expect(read(wednesday({ bookings }))).toContain(
      '10:00 not_bookable, 10:15 session, 11:15 open',
    );
  });

  it('a session over the first and over the last minute, and a range to the second', () => {
    const bookings = [call(14, '08:30', 60), call(14, '11:30', 60)];
    const [from, to] = [la(14, '09:00'), la(14, '12:00')];
    expect(read(wednesday({ bookings, from, to }))).toBe(
      '[14] 08:30 session, 09:30 open, 11:30 session',
    );
    const seconds = { from: new Date(+from - 30_500), to: new Date(+from + 45_000) };
    expect(cover(wednesday(seconds)).map((p) => p.end - p.start)).toEqual([30_500, 45_000]);
    // A time whose minutes a double cannot hold: rounded, not cut to the millisecond before.
    const later = new Date('2035-06-21T08:56:42.325Z');
    expect(cover(wednesday({ from: later, to: new Date(+later + 1000) }))[0].start).toBe(+later);
  });

  it('hours to 24:00 and from 0:00 the next day are one stretch, not cut at midnight', () => {
    const windows = [hours(3, 22, 24), hours(4, 0, 2)];
    expect(read(wednesday({ windows, to: la(15, '12:00') }))).toBe(
      '[14] 00:00 outside_hours, 22:00 open, [15] 02:00 outside_hours',
    );
    // Also where the range ends or starts at that midnight: the piece is judged whole.
    const short = [hours(3, 23.75, 24), hours(4, 0, 0.25)];
    const [from, to] = [la(15, '00:00'), la(14, '23:59')];
    expect(read(wednesday({ windows: short, to }))).toContain('23:45 open');
    expect(read(wednesday({ windows: short, from, to: la(15, '01:00') }))).toContain('00:00 open');
  });

  it('a coach in Sydney, a phone in Los Angeles: the range starts in the middle of the day', () => {
    const sydney = wednesday({ coachTimezone: 'Australia/Sydney', windows: [hours(4, 9, 20)] });
    expect(read(sydney)).toBe('[14] 18:00 outside_hours, [15] 09:00 open');
  });
});

describe('time off', () => {
  const day = '2026-10-14';

  it('a day off is the whole local day with its note; an extra puts its own minutes back', () => {
    const overrides = [
      change(day, 'holiday', undefined, 'Family'),
      change(day, 'extra', [18, 19]),
      // A blocked piece says nothing on a day off, as in a booking.
      change(day, 'block', [18, 20], 'Dentist'),
    ];
    expect(read(wednesday({ overrides }))).toBe(
      '[14] 00:00 time_off (Family), 18:00 open, 19:00 time_off (Family)',
    );
  });

  it('a blocked piece wins over an extra under it, and a session over the block', () => {
    const overrides = [
      change(day, 'extra', [18, 20]),
      change(day, 'block', [16, 19], 'Dentist'),
      change(day, 'holiday', [9, 12]),
    ];
    expect(read(wednesday({ overrides, bookings: [call(14, '10:00', 60)] }))).toBe(
      '[14] 00:00 outside_hours, 09:00 time_off, 10:00 session, 11:00 time_off, 12:00 open, ' +
        '16:00 time_off (Dentist), 19:00 open, 20:00 outside_hours',
    );
  });

  it('two days off are one stretch with one note, two with two; of two notes the first by letter', () => {
    const overrides = [
      change(day, 'holiday', undefined, 'Trip'),
      change('2026-10-15', 'block', undefined, 'Trip'),
      change('2026-10-16', 'holiday', undefined, ''),
      change('2026-10-16', 'block', undefined, 'Sleep'),
      change('2026-10-16', 'block', undefined, 'Rest'),
    ];
    expect(read(wednesday({ overrides, to: la(17, '00:00') }))).toBe(
      '[14] 00:00 time_off (Trip), [16] 00:00 time_off (Rest)',
    );
  });
});

describe('what no client can book does not read as open', () => {
  it('a piece shorter than the kind; a piece is judged whole, not where the range cuts it', () => {
    const bookings = [call(14, '09:20', 460)];
    expect(read(wednesday({ bookings }))).toContain('09:00 not_bookable, 09:20 session');
    expect(read(wednesday({ to: la(14, '09:10') }))).toContain('09:00 open');
    expect(read(wednesday({ from: la(14, '16:50') }))).toContain('16:50 open');
  });

  it('without an active kind, and with a kind longer than every free piece', () => {
    for (const kinds of [[], [{ id: 'day', duration_minutes: 481 }]]) {
      expect(read(wednesday({ kinds }))).toContain('09:00 not_bookable, 17:00 outside_hours');
    }
  });

  it('a kind with hours of its own: those and the shared ones, joined where they touch', () => {
    const windows = [
      hours(3, 9, 10),
      hours(3, 10, 11, 'long'),
      hours(3, 14, 15, 'long'),
      hours(3, 20, 21, 'archived'),
    ];
    const long = { id: 'long', duration_minutes: 120 };
    expect(read(wednesday({ windows, kinds: [long] }))).toBe(
      '[14] 00:00 outside_hours, 09:00 open, 11:00 outside_hours, 14:00 not_bookable, 15:00 outside_hours',
    );
    // A kind without hours of its own stays out of them: 61 minutes do not fit into 9 to 10.
    const kinds = [
      { id: 'call', duration_minutes: 61 },
      { ...long, duration_minutes: 121 },
    ];
    expect(read(wednesday({ windows, kinds }))).toContain('09:00 not_bookable, 11:00');
  });

  it('the time of a session the answer leaves out, inside and outside the hours', () => {
    const bookings = [call(14, '10:00', 60), call(14, '18:00', 60)];
    expect(read(wednesday({ bookings, shown: [], bufferAfterMinutes: 15 }))).toBe(
      '[14] 00:00 outside_hours, 09:00 open, 09:45 break, 10:00 not_bookable, 11:00 break, ' +
        '11:15 open, 17:00 outside_hours, 18:00 not_bookable, 19:00 outside_hours',
    );
    const overrides = [change('2026-10-14', 'holiday')];
    expect(read(wednesday({ bookings, shown: [], overrides }))).toBe('[14] 00:00 time_off');
  });

  it('a session marked done before its end keeps its own minutes and no time around it', () => {
    const done = wednesday({ shown: [call(14, '10:00', 60)], bufferAfterMinutes: 15 });
    expect(read(done)).toContain('09:00 open, 10:00 session, 11:00 open');
  });

  it('a full day: nothing on it is open, also not over midnight from the evening before', () => {
    const windows = [hours(3, 23, 24), hours(4, 0, 2), hours(4, 23, 24), hours(5, 0, 1)];
    const full = wednesday({
      windows,
      bookings: [call(15, '09:00', 60), call(15, '10:00', 60)],
      kinds: [{ id: 'call', duration_minutes: 90 }],
      to: la(17, '00:00'),
      dailyMax: 2,
    });
    // 90 minutes from 23:00 on Wednesday end in the hours of Thursday. Friday is not full, but
    // 0:00 to 1:00 is too short for a start on it.
    expect(read(full)).toBe(
      '[14] 00:00 outside_hours, 23:00 open, [15] 00:00 not_bookable, 02:00 outside_hours, ' +
        '09:00 session, 10:00 session, 11:00 outside_hours, 23:00 not_bookable, [16] 01:00 outside_hours',
    );
    expect(computeCalendar(full).full_days).toEqual([{ date: '2026-10-15', taken: 2, max: 2 }]);
    for (const other of [
      { to: la(15, '00:00') },
      { from: la(16, '00:00') },
      { dailyMax: 3 },
      { dailyMax: null },
    ]) {
      expect(computeCalendar({ ...full, ...other }).full_days).toEqual([]);
    }
    const bookings = [call(16, '09:00', 60), call(14, '09:00', 60)];
    const days = computeCalendar({ ...full, bookings, dailyMax: 1 }).full_days;
    expect(days.map((d) => d.date)).toEqual(['2026-10-14', '2026-10-16']);
  });
});

describe('the two nights a year when the clocks change', () => {
  const back = { from: new Date('2026-11-01T07:00:00Z'), to: new Date('2026-11-02T08:00:00Z') };
  const ahead = { from: new Date('2027-03-14T08:00:00Z'), to: new Date('2027-03-15T07:00:00Z') };

  it('hours from 1:00 to 3:00 are three hours long in the fall and one in the spring', () => {
    const windows = [hours(0, 1, 3)];
    // 1:00 to 3:00 is 08:00Z to 11:00Z, and 09:00Z to 10:00Z.
    expect(read(wednesday({ ...back, windows }), 'UTC')).toBe(
      '[1] 07:00 outside_hours, 08:00 open, 11:00 outside_hours',
    );
    expect(read(wednesday({ ...ahead, windows }), 'UTC')).toBe(
      '[14] 08:00 outside_hours, 09:00 open, 10:00 outside_hours',
    );
  });

  it('hours and a block that end with the hour the spring skips are nothing', () => {
    const windows = [hours(0, 1, 2), hours(0, 2.5, 3)];
    const overrides = [change('2027-03-14', 'block', [2.25, 3], 'Nap')];
    expect(read(wednesday({ ...ahead, windows, overrides }), 'UTC')).toBe(
      '[14] 08:00 outside_hours, 09:00 open, 10:00 outside_hours',
    );
  });

  it('a day off is 25 hours long in the fall and 23 in the spring', () => {
    for (const [night, date, long] of [
      [back, '2026-11-01', 25],
      [ahead, '2027-03-14', 23],
    ] as const) {
      const from = new Date(+night.from - 24 * HOUR);
      const pieces = cover(wednesday({ ...night, from, overrides: [change(date, 'holiday')] }));
      expect(pieces.map((p) => [p.what, (p.end - p.start) / HOUR])).toEqual([
        ['outside_hours', 24],
        ['time_off', long],
      ]);
    }
  });
});

describe('open is what the booking check opens, over whole weeks', () => {
  const kinds = [
    { id: 'short', duration_minutes: 30 },
    { id: 'own', duration_minutes: 45 },
    { id: 'long', duration_minutes: 90 },
  ];
  const windows = [
    ...[1, 2, 3, 4, 5].flatMap((day) => [hours(day, 9, 12), hours(day, 13, 17)]),
    // Over midnight into a full Wednesday, and out of it.
    ...[hours(2, 22, 24), hours(3, 0, 1.5), hours(3, 23, 24), hours(4, 0, 0.75)],
    // Hours of one kind: beside the shared ones, too short, apart from them, and of no kind.
    ...[hours(4, 17, 17.5, 'own'), hours(6, 10, 10.5, 'own'), hours(6, 11, 12.25, 'own')],
    hours(6, 15, 18, 'archived'),
    // The night the clocks change.
    hours(0, 1, 3),
  ];

  // Monday to Monday; the coach's hours from UTC on that Monday, the hours of the week.
  it.each([
    [LA, '2026-10-26', -7, 169],
    [LA, '2027-03-08', -8, 167],
    ['America/New_York', '2026-10-26', -4, 169],
    ['America/New_York', '2027-03-08', -5, 167],
    ['Australia/Sydney', '2026-10-26', 11, 168],
    ['Australia/Sydney', '2027-03-08', 11, 168],
    ['Australia/Sydney', '2026-09-28', 10, 167],
    ['Australia/Sydney', '2027-03-29', 11, 169],
    ['Asia/Kolkata', '2026-10-26', 5.5, 168],
    ['Asia/Kolkata', '2027-03-08', 5.5, 168],
  ])(
    '%s, the week of %s',
    (coachTimezone, monday, offset, long) => {
      const midnight = Date.parse(`${monday}T00:00:00Z`);
      const from = new Date(midnight - offset * HOUR);
      const date = (day: number) => new Date(midnight + day * 24 * HOUR).toISOString().slice(0, 10);
      const bookings = [
        [0, 9, 30],
        [0, 10.25, 45],
        [1, 11, 30],
        [1, 15, 30],
        // Three on Wednesday, the daily maximum.
        [2, 9.5, 30],
        [2, 11, 45],
        [2, 14, 60],
        [3, 16, 30],
        [4, 12.75, 45],
      ].map(([day, hour, minutes]) => held(new Date(+from + (day * 24 + hour) * HOUR), minutes));
      const input: CalendarInput = {
        from,
        to: new Date(+from + long * HOUR),
        coachTimezone,
        windows,
        overrides: [
          change(date(3), 'block', [10, 11.5], 'Dentist'),
          change(date(3), 'extra', [11, 12.5]),
          change(date(4), 'holiday', undefined, 'Family'),
          change(date(4), 'extra', [12, 14.25]),
        ],
        bookings,
        shown: bookings,
        kinds,
        bufferAfterMinutes: 15,
        dailyMax: 3,
      };
      const pieces = cover(input);
      expect(new Set(pieces.map((p) => p.what.split(' ')[0])).size).toBe(6);
      expect(computeCalendar(input).full_days).toEqual([{ date: date(2), taken: 3, max: 3 }]);

      const day = new Intl.DateTimeFormat('en-CA', { timeZone: coachTimezone });
      const bookable = new Set<number>();
      for (const { id, duration_minutes } of kinds) {
        const mine = windows.filter((w) => w.session_type_id === null || w.session_type_id === id);
        for (let t = +from - 2 * HOUR; t < +input.to; t += QUARTER) {
          const { start_at, end_at } = held(new Date(t), duration_minutes);
          const asked = { ...input, windows: mine, from: start_at, to: end_at };
          if (intervalBookability(asked, start_at, end_at) !== 'open') continue;
          for (let q = t; q < +end_at; q += QUARTER) {
            // No quarter of a full day is open, whatever runs into it.
            if (q >= +from && q < +input.to && day.format(q) !== date(2)) bookable.add(q);
          }
        }
      }
      const open = pieces
        .filter((p) => p.what === 'open')
        .flatMap((p) =>
          Array.from({ length: (p.end - p.start) / QUARTER }, (_, i) => p.start + i * QUARTER),
        );
      expect(open.length).toBeGreaterThan(40);
      expect(open).toEqual([...bookable].sort((a, b) => a - b));
    },
    60_000,
  );
});
