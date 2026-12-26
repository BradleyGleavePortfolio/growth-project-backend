/**
 * PACKAGE-REPEATS-BE: the pure rules of how often a message or a check-in of a package goes out and until when
 * (src/packages/text-schedule.ts), and its hour on the clock of the client (planPiece). The number in a name is the
 * point of the job it holds. 2027-01-04 is a Monday, 2027-01-07 a Thursday.
 */
import { zonedParts } from '../src/broadcasts/tz';
import { planPiece } from '../src/packages/drip-fire-at';
import { NY, on } from './support/package-world';

type Repeat = { every_days: number } | { weekdays: number[]; every_weeks: number };
type Ends = { times: number } | { offset_days: number } | { date: string };
type One = { on: string; n: number };
type Today = { date: string; hourGone: boolean };
interface Rules {
  firstAhead(p: object, first: string, plan: object, today: Today): One | null;
  oneAfter(p: object, first: string, taken: object, today: Today): One | null;
  scheduleForm(cadence_kind: string, p: unknown): string;
  repeats(p: unknown): boolean;
  isPaused(p: unknown): boolean;
}
/** Read when a case runs: the file is not there before the change, and each case is then red by itself. */
const rules = () => jest.requireActual<Rules>('../src/packages/text-schedule');
const firstAhead: Rules['firstAhead'] = (...args) => rules().firstAhead(...args);
const oneAfter: Rules['oneAfter'] = (...args) => rules().oneAfter(...args);
const scheduleForm: Rules['scheduleForm'] = (...args) => rules().scheduleForm(...args);
const repeats: Rules['repeats'] = (p) => rules().repeats(p);
const isPaused: Rules['isPaused'] = (p) => rules().isPaused(p);

const MONDAY = '2027-01-04';
const THURSDAY = '2027-01-07';
const before = { date: '2026-12-31', hourGone: false };

/** The first `most` of a repeat from its first day on, 'MM-DD', each one found from the one before it. */
function dates(repeat: Repeat, first: string, most: number, ends?: Ends, day1 = first) {
  const payload = { repeat, ...(ends && { ends }) };
  const found: One[] = [];
  let next = firstAhead(payload, first, { day1 }, before);
  while (next && found.length < most) {
    found.push(next);
    next = oneAfter(payload, first, { day1, ...next }, before);
  }
  expect(found.map(({ n }) => n)).toEqual(found.map((_, i) => i + 1));
  return found.map((one) => one.on.slice(5)).join(' ');
}
const weekly = (every_weeks: number, ...weekdays: number[]) => ({ weekdays, every_weeks });

describe('1: the dates of a repeat are counted from its first day', () => {
  it.each<[string, Repeat, string, string]>([
    ['every day', { every_days: 1 }, MONDAY, '01-04 01-05 01-06 01-07'],
    ['every 2 days', { every_days: 2 }, MONDAY, '01-04 01-06 01-08 01-10'],
    ['every 7 days', { every_days: 7 }, THURSDAY, '01-07 01-14 01-21 01-28'],
    ['every 90 days', { every_days: 90 }, MONDAY, '01-04 04-04 07-03 10-01'],
    ['Monday, from a Monday', weekly(1, 1), MONDAY, '01-04 01-11 01-18 01-25'],
    ['Monday, from a Tuesday', weekly(1, 1), '2027-01-05', '01-11 01-18 01-25 02-01'],
    ['Sunday, from a Monday', weekly(1, 7), MONDAY, '01-10 01-17 01-24 01-31'],
    ['Monday and Thursday', weekly(1, 1, 4), MONDAY, '01-04 01-07 01-11 01-14'],
    ['Monday and Thursday, from a Thursday', weekly(1, 1, 4), THURSDAY, '01-07 01-11 01-14 01-18'],
    ['all seven', weekly(1, 1, 2, 3, 4, 5, 6, 7), '2027-01-09', '01-09 01-10 01-11 01-12'],
    ['every 2 weeks on Monday, from a Thursday', weekly(2, 1), THURSDAY, '01-11 01-25 02-08 02-22'],
    ['every 3 weeks on Monday, from a Monday', weekly(3, 1), MONDAY, '01-04 01-25 02-15 03-08'],
    [
      'every 4 weeks on Sunday, from a Sunday',
      weekly(4, 7),
      '2027-01-10',
      '01-10 02-07 03-07 04-04',
    ],
    // Attack e. The week of a text that begins on a Sunday runs from Sunday to Saturday.
    [
      'every 3 weeks on Monday and Thursday, from a Sunday',
      weekly(3, 1, 4),
      '2027-01-10',
      '01-11 01-14 02-01 02-04',
    ],
    [
      'every 2 weeks on Wednesday and Saturday, from a Friday',
      weekly(2, 3, 6),
      '2027-01-08',
      '01-09 01-13 01-23 01-27',
    ],
    ['a day over the end of February', { every_days: 1 }, '2027-02-27', '02-27 02-28 03-01 03-02'],
  ])('1: %s', (_name, repeat, first, comes) => {
    expect(dates(repeat, first, 4)).toBe(comes);
  });

  it('1: every weekday and every number of weeks from every first day: right weekday, right distance', () => {
    for (let start = 4; start <= 10; start += 1)
      for (let wanted = 1; wanted <= 7; wanted += 1)
        for (let every = 1; every <= 4; every += 1) {
          const first = Date.UTC(2027, 0, start);
          const found = dates(
            weekly(every, wanted),
            `2027-01-${start < 10 ? `0${start}` : start}`,
            3,
          )
            .split(' ')
            .map((date) => Date.parse(`2027-${date}`));
          // From the first day itself to six days after it, then always the same distance.
          expect((found[0] - first) / 864e5).toBeLessThan(7);
          expect(found[0]).toBeGreaterThanOrEqual(first);
          expect(new Date(found[0]).getUTCDay()).toBe(wanted % 7);
          expect([found[1] - found[0], found[2] - found[1]]).toEqual([
            every * 7 * 864e5,
            every * 7 * 864e5,
          ]);
        }
  });

  it('1, attack e: every day for a year is 365 dates, none twice, over both changes of the clock', () => {
    const all = dates({ every_days: 1 }, '2027-01-01', 365).split(' ');
    expect([new Set(all).size, all[364]]).toEqual([365, '12-31']);
  });

  it('1: a first day of a thousand years ago is found at once', () => {
    const now = { date: MONDAY, hourGone: false };
    const next = firstAhead({ repeat: { every_days: 1 } }, '1000-01-01', { day1: MONDAY }, now);
    expect(next).toEqual({ on: MONDAY, n: 1 });
  });
});

describe('2: the first one is the first date whose hour is still ahead', () => {
  const daily = { repeat: { every_days: 1 } };
  it.each([
    [false, MONDAY],
    [true, '2027-01-05'],
  ])('2: today, its hour gone: %s', (hourGone, comes) => {
    const next = firstAhead(daily, MONDAY, { day1: MONDAY }, { date: MONDAY, hourGone });
    expect(next).toEqual({ on: comes, n: 1 });
  });

  it('2: a client who joins after the first day starts at the next of its dates, not today', () => {
    const today = { date: '2027-01-09', hourGone: false };
    const every3 = { repeat: { every_days: 3 } };
    expect(firstAhead(every3, MONDAY, { day1: today.date }, today)).toEqual({
      on: '2027-01-10',
      n: 1,
    });
  });

  it('9b: planned again it keeps its number, and is later than the last one the client was given', () => {
    const today = { date: '2027-01-09', hourGone: false };
    const waits = { day1: MONDAY, n: 6 };
    expect(firstAhead(daily, MONDAY, waits, today)).toEqual({ on: '2027-01-09', n: 6 });
    expect(firstAhead(daily, MONDAY, { ...waits, after: '2027-01-09' }, today)).toEqual({
      on: '2027-01-10',
      n: 6,
    });
  });

  it('5: after the take the next date ahead; every date that went by counts', () => {
    const taken = { day1: MONDAY, on: MONDAY, n: 1 };
    const at = (date: string, hourGone: boolean) =>
      oneAfter(daily, MONDAY, taken, { date, hourGone });
    expect(at(MONDAY, true)).toEqual({ on: '2027-01-05', n: 2 });
    expect(at('2027-01-24', false)).toEqual({ on: '2027-01-24', n: 21 });
    expect(at('2027-01-24', true)).toEqual({ on: '2027-01-25', n: 22 });
  });

  it('4: a row without n is number 1', () => {
    const next = oneAfter(daily, MONDAY, { day1: MONDAY, on: MONDAY }, before);
    expect(next).toEqual({ on: '2027-01-05', n: 2 });
  });
});

describe('3: until when', () => {
  it.each<[string, Repeat, Ends | undefined, string]>([
    ['after 5 times', { every_days: 3 }, { times: 5 }, '01-04 01-07 01-10 01-13 01-16'],
    ['after 1 time', { every_days: 3 }, { times: 1 }, '01-04'],
    [
      'on Day 10, that day included',
      { every_days: 3 },
      { offset_days: 9 },
      '01-04 01-07 01-10 01-13',
    ],
    ['on Day 9', { every_days: 3 }, { offset_days: 8 }, '01-04 01-07 01-10'],
    ['on its first day', { every_days: 1 }, { offset_days: 0 }, '01-04'],
    [
      'on a date, that day included',
      weekly(1, 1, 4),
      { date: '2027-01-14' },
      '01-04 01-07 01-11 01-14',
    ],
    ['the day before that date', weekly(1, 1, 4), { date: '2027-01-13' }, '01-04 01-07 01-11'],
  ])('3: %s', (_name, repeat, ends, comes) => {
    expect(dates(repeat, MONDAY, 20, ends)).toBe(comes);
  });

  it('3: a day of the end is a day of the plan, not of the text', () => {
    // The text begins on Day 4; the last day is Day 6.
    expect(dates({ every_days: 1 }, THURSDAY, 20, { offset_days: 5 }, MONDAY)).toBe(
      '01-07 01-08 01-09',
    );
  });

  it('3: without an end it goes on; the plan ends it', () => {
    expect(dates({ every_days: 1 }, MONDAY, 400).split(' ')).toHaveLength(400);
  });

  it('3, 5: what went by counts for the times', () => {
    const payload = { repeat: { every_days: 1 }, ends: { times: 5 } };
    const taken = { day1: MONDAY, on: MONDAY, n: 1 };
    const at = (date: string) => oneAfter(payload, MONDAY, taken, { date, hourGone: false });
    expect([at('2027-01-08'), at('2027-01-09')]).toEqual([{ on: '2027-01-08', n: 5 }, null]);
  });

  it('a text that goes once has no next one', () => {
    expect(oneAfter({}, MONDAY, { day1: MONDAY, on: MONDAY }, before)).toBeNull();
    expect([repeats({}), repeats({ repeat: { every_days: 1 } })]).toEqual([false, true]);
    expect([isPaused({}), isPaused(null), isPaused({ paused: true })]).toEqual([
      false,
      false,
      true,
    ]);
  });
});

describe('4: one fixed form of a schedule', () => {
  const day = (more: object) => scheduleForm('relative_to_purchase', { offset_days: 2, ...more });
  const date = (release_at: string) => scheduleForm('fixed_calendar', { release_at });

  it.each([
    ['an hour left out is 9:00', day({}), day({ at: '09:00' })],
    [
      'the plan, the pause and the questions do not count',
      day({}),
      day({ paused: true, plan: { n: 3 }, check_in: {} }),
    ],
    [
      'the order of the keys does not count',
      day({ repeat: { weekdays: [1, 4], every_weeks: 2 } }),
      day({ repeat: { every_weeks: 2, weekdays: [1, 4] } }),
    ],
    [
      'one moment written in two ways',
      date('2027-01-05T14:00:00.000Z'),
      date('2027-01-05T09:00:00-05:00'),
    ],
  ])('4: the same: %s', (_name, one, other) => {
    expect(one).toBe(other);
  });

  it('4: another kind, day, hour, rhythm or end is another schedule', () => {
    const repeat = { every_days: 7 };
    const all = [
      date('2027-01-05T14:00:00.000Z'),
      date('2027-01-06T14:00:00.000Z'),
      day({}),
      day({ offset_days: 3 }),
      day({ at: '18:30' }),
      day({ repeat }),
      day({ repeat: { every_days: 8 } }),
      day({ repeat: { weekdays: [1], every_weeks: 1 } }),
      day({ repeat: { weekdays: [1], every_weeks: 2 } }),
      day({ repeat: { weekdays: [1, 4], every_weeks: 1 } }),
      day({ repeat, ends: { times: 5 } }),
      day({ repeat, ends: { times: 6 } }),
      day({ repeat, ends: { offset_days: 5 } }),
    ];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('2: at its hour on the clock of the client', () => {
  const text = { asset_type: 'auto_message', cadence_kind: 'relative_to_purchase' };
  const clock = { zone: NY, own: true };
  const planned = (cadence_payload: object, bought: Date) =>
    planPiece({ ...text, cadence_payload }, bought, bought, clock);
  const daily = { repeat: { every_days: 1 }, offset_days: 0 };

  it.each([
    ['00:00', '01-04 12:00', '01-05 00:00'],
    ['23:59', '01-04 12:00', '01-04 23:59'],
    ['07:00', '01-04 23:00', '01-05 07:00'],
    ['07:00', '01-04 06:59', '01-04 07:00'],
    // An hour the clocks skip that night is the first one after it; the day stays.
    ['02:30', '03-13 12:00', '03-14 03:30'],
    ['02:30', '03-14 12:00', '03-15 02:30'],
    ['01:30', '11-06 12:00', '11-07 01:30'],
  ])('2: every day at %s, joined on %s: the first one on %s', (at, bought, comes) => {
    const { fire_at, plan } = planned({ ...daily, at }, on(NY, bought))!;
    const p = zonedParts(fire_at!, NY);
    const two = (n: number) => String(n).padStart(2, '0');
    expect(`${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`).toBe(comes);
    expect(plan).toEqual({
      day1: `2027-${bought.slice(0, 5)}`,
      on: `2027-${comes.slice(0, 5)}`,
      n: 1,
    });
  });

  it('2, 3: joined after the hour of the only day it has: nothing is planned', () => {
    const only = { ...daily, at: '07:00', ends: { offset_days: 0 } };
    expect(planned(only, on(NY, '01-04 23:00'))).toBeNull();
  });
});
