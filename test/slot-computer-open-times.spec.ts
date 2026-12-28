/**
 * OPEN-TIMES-BE: the open times of a day are counted from the coach's own
 * hours, never from the minute of asking (pure; no DB).
 */
import {
  computeOpenSlots,
  isIntervalBookable,
  localDayKey,
  overlapsTimeOff,
  type ComputeInput,
} from '../src/scheduling/slot-computer.service';

const LA = 'America/Los_Angeles';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (iso: string) => new Date(iso);
const later = (d: Date, ms: number) => new Date(d.getTime() + ms);
const daily = (start_minute: number, end_minute: number) =>
  [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ day_of_week, start_minute, end_minute }));

// 2026-05-11 is a Monday.
function monday(extra: Partial<ComputeInput> = {}): ComputeInput {
  return {
    from: at('2026-05-11T00:00:00Z'),
    to: at('2026-05-12T00:00:00Z'),
    durationMinutes: 45,
    coachTimezone: 'UTC',
    windows: [{ day_of_week: 1, start_minute: 9 * 60, end_minute: 17 * 60 }],
    overrides: [],
    bookings: [],
    ...extra,
  };
}
const starts = (input: ComputeInput) => computeOpenSlots(input).map((s) => s.start_at);
const clock = (input: ComputeInput) => starts(input).map((s) => s.slice(11, 16));

const session = (start: string, end: string) => ({
  start_at: at(`2026-05-11T${start}:00Z`),
  end_at: at(`2026-05-11T${end}:00Z`),
});

describe('open times count from the start of the free piece', () => {
  it('asked at 9:41 the list is the one of 9:00 without the times that are over', () => {
    const nine = clock(monday({ from: at('2026-05-11T09:00:00Z') }));
    expect(nine.slice(0, 4)).toEqual(['09:00', '09:45', '10:30', '11:15']);
    expect(clock(monday({ from: at('2026-05-11T09:41:00Z') }))).toEqual(nine.slice(1));
    expect(clock(monday({ from: at('2026-05-11T09:46:00Z') }))).toEqual(nine.slice(2));
  });

  it('counts anew after a break and after a session with its gap', () => {
    const input = monday({
      from: at('2026-05-11T09:41:00Z'),
      overrides: [{ date: '2026-05-11', start_minute: 660, end_minute: 700, kind: 'block' }],
      bookings: [session('13:10', '14:00')],
      bufferAfterMinutes: 10,
    });
    expect(clock(input)).toEqual(['09:45', '11:40', '14:10', '14:55', '15:40']);
  });

  it.each(
    [30, 45, 60, 90].flatMap((minutes) => [
      { minutes, name: 'no session', bookings: [] },
      { minutes, name: 'a session at 9:15', bookings: [session('09:15', '09:40')] },
    ]),
  )('minute by minute from 9 to 12, $minutes minutes, $name', ({ minutes, bookings }) => {
    const input = monday({ durationMinutes: minutes, bookings });
    const whole = starts(input);
    expect(whole.length).toBeGreaterThan(3);
    for (let m = 0; m <= 180; m++) {
      const from = later(at('2026-05-11T09:00:00Z'), m * MINUTE);
      expect(starts({ ...input, from })).toEqual(whole.filter((s) => at(s) >= from));
    }
  });
});

describe('a length is a whole number of minutes', () => {
  it.each([0, -30, 0.5, 30.5, 481, Number.NaN, Number.POSITIVE_INFINITY])(
    'a length that is not a whole number from 1 to 480 has no times: %p',
    (durationMinutes) => {
      expect(computeOpenSlots(monday({ durationMinutes }))).toEqual([]);
    },
  );

  it('one answer holds at most 4,100 times, the earliest; the shortest type a coach can save has fewer', () => {
    const from = at('2026-05-11T00:00:00Z');
    const all = (durationMinutes: number) =>
      starts(monday({ from, to: later(from, 14 * DAY), windows: daily(0, 1440), durationMinutes }));
    expect(all(5)).toHaveLength(4032);
    const minutes = all(1);
    expect(minutes).toHaveLength(4100);
    expect(minutes[4099]).toBe(later(from, 4099 * MINUTE).toISOString());
  });
});

describe('a time belongs to the range it starts in', () => {
  it('at from and before to, also when it ends after to', () => {
    const range = { from: at('2026-05-11T09:45:00Z'), to: at('2026-05-11T11:15:00Z') };
    expect(clock(monday(range))).toEqual(['09:45', '10:30']);
    expect(clock(monday({ ...range, to: at('2026-05-11T11:16:00Z') }))).toEqual([
      '09:45',
      '10:30',
      '11:15',
    ]);
  });

  it.each(['09:20', '09:45', '23:50', '00:20'])(
    'two pages of 14 days with the seam at %s hold every time once',
    (hhmm) => {
      const from = at(`2026-05-11T${hhmm}:00Z`);
      const [seam, end] = [later(from, 14 * DAY), later(from, 28 * DAY)];
      const input = monday({ windows: [...daily(0, 120), ...daily(540, 1440)] });
      const pages = [
        ...starts({ ...input, from, to: seam }),
        ...starts({ ...input, from: seam, to: end }),
      ];
      expect(pages).toEqual(starts({ ...input, from, to: end }));
      expect(new Set(pages).size).toBe(pages.length);
      if (hhmm === '09:20') expect(pages).toContain('2026-05-25T09:00:00.000Z');
    },
  );
});

describe('hours that touch or overlap are one piece', () => {
  it.each([
    [[540, 600], [600, 660], ['09:00']],
    [
      [600, 720],
      [540, 630],
      ['09:00', '10:30'],
    ],
  ])('%j and %j offer 90 minutes', ([a, b], [c, d], expected) => {
    const windows = [
      { day_of_week: 1, start_minute: a, end_minute: b },
      { day_of_week: 1, start_minute: c, end_minute: d },
    ];
    expect(clock(monday({ windows, durationMinutes: 90 }))).toEqual(expected);
  });

  it('over midnight a session may run on, and each day counts from its own hours', () => {
    const input = monday({ windows: [...daily(0, 120), ...daily(1320, 1440)] });
    const night = { from: at('2026-05-11T20:00:00Z'), to: at('2026-05-12T12:00:00Z') };
    expect(clock({ ...input, ...night, durationMinutes: 90 })).toEqual(['22:00', '23:30', '00:00']);
    // Also when the range ends before midnight.
    const to = at('2026-05-11T23:59:00Z');
    expect(clock({ ...input, ...night, to, durationMinutes: 90 })).toEqual(['22:00', '23:30']);
  });

  it('open day and night: the times do not depend on the day of asking', () => {
    const input = monday({ windows: daily(0, 1440), durationMinutes: 50 });
    const to = at('2026-05-15T00:00:00Z');
    const whole = starts({ ...input, to });
    for (let hour = 0; hour < 72; hour++) {
      const from = later(input.from, hour * 60 * MINUTE);
      expect(starts({ ...input, from, to })).toEqual(whole.filter((s) => at(s) >= from));
    }
  });
});

describe('every listed time is one the booking check calls open', () => {
  const mixed = monday({
    windows: daily(540, 1020),
    to: at('2026-05-18T00:00:00Z'),
    overrides: [
      { date: '2026-05-11', start_minute: 720, end_minute: 780, kind: 'block' },
      { date: '2026-05-12', start_minute: null, end_minute: null, kind: 'holiday' },
      { date: '2026-05-12', start_minute: 840, end_minute: 960, kind: 'extra' },
      { date: '2026-05-13', start_minute: null, end_minute: null, kind: 'block' },
    ],
    bookings: [
      session('15:00', '16:00'),
      ...['09:00', '11:00'].map((t) => ({
        start_at: at(`2026-05-14T${t}:00Z`),
        end_at: later(at(`2026-05-14T${t}:00Z`), 60 * MINUTE),
      })),
    ],
    bufferBeforeMinutes: 5,
    bufferAfterMinutes: 10,
    dailyMax: 2,
  });
  const night = (date: string): ComputeInput => ({
    ...monday({ windows: [...daily(0, 170), ...daily(170, 600), ...daily(1200, 1440)] }),
    coachTimezone: LA,
    from: later(at(`${date}T00:00:00Z`), -DAY),
    to: later(at(`${date}T00:00:00Z`), 3 * DAY),
    overrides: [{ date, start_minute: 300, end_minute: 330, kind: 'block' }],
    bookings: [{ start_at: at(`${date}T09:30:00Z`), end_at: at(`${date}T10:15:00Z`) }],
    bufferAfterMinutes: 10,
  });

  it.each([
    ['the mixed week', mixed],
    ['the night the clocks go forward', night('2026-03-08')],
    ['the night the clocks go back', night('2026-11-01')],
  ])('%s', (_name, input) => {
    const gap = ((input.bufferBeforeMinutes ?? 0) + (input.bufferAfterMinutes ?? 0)) * MINUTE;
    for (const durationMinutes of [30, 45, 60, 90]) {
      for (const from of [input.from, later(input.from, 37 * 60 * MINUTE + 11 * MINUTE)]) {
        const listed = computeOpenSlots({ ...input, from, durationMinutes });
        expect(listed.length).toBeGreaterThan(5);
        for (const slot of listed) {
          const [start, end] = [at(slot.start_at), at(slot.end_at)];
          expect(end.getTime() - start.getTime()).toBe(durationMinutes * MINUTE);
          expect(isIntervalBookable({ ...input, from: start, to: end }, start, end)).toBe(true);
          expect(overlapsTimeOff(input.overrides, start, end, input.coachTimezone)).toBe(false);
          expect(
            input.bookings.some(
              (b) => start < later(b.end_at, gap) && end > later(b.start_at, -gap),
            ),
          ).toBe(false);
          if (input.dailyMax) expect(localDayKey(start, 'UTC')).not.toBe('2026-05-14');
        }
      }
    }
  });
});
