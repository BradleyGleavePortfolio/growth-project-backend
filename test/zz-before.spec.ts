// @ts-nocheck
// ROMAN-WHICH-DAY-BE: Roman, the Copilot and the proposals to the coach name the same day for a workout as the client's
// own Train page. The expected day is the phone's rule, written out by hand here; it never comes from the server's own.
import 'reflect-metadata';
import { ConsentScope, type ConsentService } from '../src/consent/consent.service';
import { CopilotTurnService, copilotChange, copilotSection } from '../src/copilot/copilot-turn';
import { CopilotService } from '../src/copilot/copilot.service';
import { RomanClientContextService } from '../src/roman/context/roman-client-context.service';
import type { RomanClientContext } from '../src/roman/context/roman-client-context.types';
import { RomanTimelineReader } from '../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../src/roman/tools/roman-read-tools';
import { RomanAdjustService } from '../src/roman-adjust/roman-adjust.service';
import type { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from './ai-egress/ai-egress.fakes';
import * as personas from './roman/fixtures/roman-personas';

jest.mock('../src/roman/context/roman-client-context.service', () => jest.requireActual('../src/roman/context/roman-client-context.service.old'));
jest.mock('../src/roman/memory/roman-timeline.reader', () => jest.requireActual('../src/roman/memory/roman-timeline.reader.old'));
jest.mock('../src/roman/tools/roman-read-tools', () => jest.requireActual('../src/roman/tools/roman-read-tools.old'));
jest.mock('../src/roman-adjust/roman-adjust.service', () => jest.requireActual('../src/roman-adjust/roman-adjust.service.old'));
jest.mock('../src/copilot/copilot.service', () => jest.requireActual('../src/copilot/copilot.service.old'));
jest.mock('../src/copilot/copilot-turn', () => jest.requireActual('../src/copilot/copilot-turn.old'));
jest.setTimeout(60_000);
const { P1: ME, matches } = personas;
const DAY = 86_400_000;
const [LA, NY, TOKYO] = ['America/Los_Angeles', 'America/New_York', 'Asia/Tokyo'];
const ZONES = [LA, NY, 'Europe/London', 'Asia/Kolkata', TOKYO, 'Pacific/Auckland'];
const [MON, TUE, WED] = ['2026-10-12', '2026-10-13', '2026-10-14'];
/** The Sundays the clock changes in 2026: in the US, in London, in Auckland. */
const CHANGES = '2026-03-08 2026-11-01 2026-03-29 2026-10-25 2026-04-05 2026-09-27'.split(' ');

// The phone, by hand. A formatter is dear, so each is made once; `shown` reads "2026-10-13 09:00:00".
const STYLE = { dateStyle: 'short', timeStyle: 'medium' } as const;
const FORMAT = ZONES.map((timeZone) => new Intl.DateTimeFormat('sv-SE', { ...STYLE, timeZone }));
const shown = (at: Date, tz: string) => FORMAT[ZONES.indexOf(tz)].format(at);
const ymd = (at: Date) => at.toISOString().slice(0, 10);
const plus = (day: string, n: number) => ymd(new Date(Date.parse(day) + n * DAY));
const dateIn = (at: Date, tz: string) => shown(at, tz).slice(0, 10);
const isPlain = (at: Date) => at.toISOString().endsWith('T00:00:00.000Z');
/** assignmentDay (the phone's src/utils/workout/workoutDay.ts at its main 25db9a8d): the day Train shows. */
const trainDay = (at: Date, tz: string) => (isPlain(at) ? ymd(at) : dateIn(at, tz));
/** The moment the client's clock shows this day and time. */
function clock(day: string, time: string, tz: string): Date {
  const want = Date.parse(`${day}T${time}:00Z`);
  let t = want;
  for (const _ of [1, 2, 3]) t += want - Date.parse(`${shown(new Date(t), tz).replace(' ', 'T')}Z`);
  return new Date(t);
}
const GB = { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' } as const;
const SHORT = new Intl.DateTimeFormat('en-GB', GB);
const label = (day: string) => SHORT.format(new Date(day)); // "Tue 13 Oct"

type Row = Record<string, unknown>;
type Workout = Row & { id: string; scheduled_for: Date; completed_at: Date | null };
const workout = (id: string, scheduled_for: Date, completed_at: Date | null = null): Workout => ({
  ...{ id, client_id: ME, assigned_by_coach_id: 'coach-A', scheduled_for, completed_at },
  ...{ started_at: null, skipped_at: null, post_rpe: null, post_notes: null },
  snapshot: { plan_name: id, plan_type: 'strength', exercises_json: [] },
  workout_plan: { name: id, type: 'strength', program: null, exercises: [] },
});
/** How a workout is saved: a coach's plain date, a program's 12:00 UTC, a real evening; or all of these, one plain date more. */
const SAVED = ['plain date', '12:00 UTC', 'real evening', 'all'];
type Case = { tz: string; today: string; now: Date; saved: string };
/** Workouts for the days so many away from today, each named by the day meant and a letter. */
const planned = ({ tz, today, saved }: Omit<Case, 'now'>, away: number[], done: number[] = []) =>
  away.flatMap((n) => {
    const day = plus(today, n);
    const all = [new Date(day), new Date(`${day}T12:00Z`), clock(day, '19:00', tz), new Date(day)];
    const end = done.includes(n) ? clock(day, '20:00', tz) : null;
    const saves = saved === 'all' ? all : [all[SAVED.indexOf(saved)]];
    return saves.map((at, i) => workout(`${day}${'abcd'[i]}`, at, end));
  });
/** What Train shows: the workouts by day, then moment, then id. */
const byDay = (rows: Workout[], tz: string) =>
  rows
    .map((r) => ({ ...r, at: r.scheduled_for, day: trainDay(r.scheduled_for, tz) }))
    .sort((a, b) => a.day.localeCompare(b.day) || +a.at - +b.at || a.id.localeCompare(b.id));
const named = (r?: { id: string; day: string }) => (r ? `${r.id} ${r.day}` : null);

type Find = { where?: Row; orderBy?: object | object[]; take?: number };
/** A table that keeps the where, the order and the cap it is asked for; what no order tells apart comes the wrong way round. */
const table = (rows: Row[]) => ({
  findMany: async ({ where, orderBy, take }: Find) => {
    const text = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    const order = [orderBy ?? []].flat().flatMap(Object.entries);
    const found = rows.filter((r) => matches(r, where));
    if (order[0]?.[1] === 'asc') found.reverse();
    for (const [key, way] of order.reverse()) {
      found.sort((x, y) => text(x[key]).localeCompare(text(y[key])) * (way === 'asc' ? 1 : -1));
    }
    return found.slice(0, take ?? found.length);
  },
});
function dbOf(rows: Workout[], tz: string, more: object = {}) {
  const db = personas.makePersonaDb();
  db.raw.users = db.raw.users.map((u) => ({ ...u, notification_prefs: { timezone: tz } }));
  db.raw.workoutSessions = [];
  return Object.assign(db.prisma, { clientWorkoutAssignment: table(rows), ...more });
}

/** 1. Roman's view of the client. */
async function romanView(rows: Workout[], tz: string, now: Date) {
  const intake = new personas.FakeSafetyIntakeSource();
  const view = new RomanClientContextService(dbOf(rows, tz), intake, grantAllEgress());
  const { context } = await view.build({ id: ME, role: 'student' }, now);
  return { plan: context.plan, truncated: context.data_quality.truncated };
}
/** 2. Roman's timeline, with the water and the food a test adds. */
function timeline(rows: Workout[], tz: string, water: Row[] = [], food: Row[] = []) {
  const db = dbOf(rows, tz, { waterLog: table(water), loggedFoodEntry: table(food) });
  const reader = new RomanTimelineReader(db, grantAllEgress());
  const kinds = ['workout_done', 'workout_missed', 'water', 'food_day'] as const;
  type Page = { from: Date; to: Date; now: Date; limit?: number; cursor?: string | null };
  const read = (page: Page) => reader.read(ME, { ...page, kinds });
  /** The ids from a cursor to the end, page by page. */
  const rest = async (page: Page): Promise<string[]> => {
    const { events, next_cursor: cursor } = await read(page);
    const ids = events.map((e) => e.source.id);
    return cursor ? [...ids, ...(await rest({ ...page, cursor }))] : ids;
  };
  return { read, rest, tools: new RomanReadToolbox(db, reader) };
}
/** 3. The workout a proposal is made for, and the waiting ones that are closed, for a client whose recovery dipped. */
async function proposals(rows: Workout[], tz: string, now: Date) {
  const [made, closed]: string[][] = [[], []];
  const samples = Array.from({ length: 24 }, (_, i) => {
    const at = new Date(`${plus(dateIn(now, tz), -(i >> 1))}T10:00Z`); // that day in every zone here
    const [metric, dipped, usual] = i % 2 ? ['HRV_MS', 46, 60] : ['RESTING_HEART_RATE_BPM', 61, 55];
    return { user_id: ME, metric, value: i < 6 ? dipped : usual, start_at: at, end_at: at };
  });
  const client = { id: ME, name: 'Maya Lopez', notification_prefs: { timezone: tz } };
  const waiting = rows.map((r) => ({ id: r.id, assignment: { ...r, client } }));
  const db = dbOf(rows, tz, {
    user: { findMany: async () => [client] },
    wearableSample: table(samples),
    workoutAdjustmentProposal: {
      findUnique: async () => null,
      findMany: async ({ where }: { where: Row }) => (where.OR ? [] : waiting),
      create: async ({ data }: { data: Record<string, string> }) => {
        made.push(`${data.assignment_id} ${/trimming (\w{3})\w*day's/.exec(data.roman_text)?.[1]}`);
        return { id: 'new' };
      },
      updateMany: async ({ where }: { where: Row }) => ({ count: closed.push(String(where.id)) }),
    },
    workoutAdjustmentEvent: { create: async () => ({}) },
  });
  const read = async (_tx: object, id: string) => ({
    ...{ ok: true, exercises: [{ exercise_external_id: 'ex-1', order: 0, sets: 10 }] },
    ...{ plan_name: 'Legs', scheduled_for: rows.find((r) => r.id === id)?.scheduled_for },
  });
  const builder = fakeOf<WorkoutBuilderService>({ readAssignmentPrescription: read });
  await new RomanAdjustService(db, builder, grantAllEgress()).listForCoach('coach-A', now);
  return { next: made.join(), closed: closed.sort() };
}
/** 4. The Copilot's "done of planned" this week. */
async function week(rows: Workout[], tz: string, now: Date) {
  const db = dbOf(rows, tz, { checkIn: { findFirst: async () => null } });
  const { workouts } = await new CopilotService(db, grantAllEgress()).week(ME, now);
  return `${workouts.done} of ${workouts.total}`;
}
/** 5. The sessions the Copilot lists as "can move", and the moment a move of one of them is saved with. */
async function copilot(rows: Workout[], tz: string, now: Date) {
  const shares = new Map([[ME, new Set([ConsentScope.FITNESS_WORKOUTS])]]);
  const consent = fakeOf<ConsentService>({ grantedScopesByClient: async () => shares });
  const ctx = fakeOf<RomanClientContext>({
    ...{ identity: { timezone: tz }, coach: {}, weight_trend: { points: [] }, plan: null },
    ...{ last_7_days: { days_logged: 0 }, macro_method: {} },
  });
  const turn = new CopilotTurnService(dbOf(rows, tz), consent, grantAllEgress());
  const facts = await turn.facts(ME, ctx, now);
  const id = '33333333-3333-4333-8333-333333333333';
  const sessions = facts.sessions.map((s) => ({ ...s, assignment_id: id }));
  const move = (n: number, to: string) => {
    const asked = { kind: 'move_session', session: `S${n}`, to, reason: 'Busy that day.' };
    const change = copilotChange(asked, { ...facts, sessions }, now)?.change;
    return change?.kind === 'move_session' ? new Date(change.to_at) : null;
  };
  return { listed: copilotSection(facts).match(/^S\d: .*$/gm) ?? [], move };
}

describe('red on main: workouts saved as plain dates, for a client in the US', () => {
  const now = clock(TUE, '09:00', LA);
  const rows = [MON, TUE, WED].map((day) => workout(day, new Date(day)));

  it("1. Tuesday 09:00: Roman names Tuesday's workout as today's and Wednesday's as the next", async () => {
    const { plan } = await romanView(rows.slice(1), LA, now);
    expect(plan?.today_session).toMatchObject({ date: TUE, name: TUE });
    expect(plan?.next_session).toMatchObject({ date: WED, name: WED });
  });

  it("2. Tuesday 09:00: the timeline and Roman's history tool have Monday's as missed on Monday, Tuesday's not", async () => {
    const { read, tools } = timeline(rows, LA);
    const [from, to] = [MON, WED].map((day) => clock(day, '00:00', LA));
    const { events } = await read({ from, to, now });
    const seen = events.map((e) => [e.kind, e.source.id, e.local_date, e.at]);
    expect(seen).toEqual([['workout_missed', MON, MON, `${MON}T07:00:00.000Z`]]);
    const asked = { from: MON, to: TUE, kinds: ['workout_missed'] };
    const out = await tools.run({ id: ME, role: 'student' }, 'read_history', asked, { now });
    const missed = { date: MON, kind: 'workout_missed', plan_name: MON };
    expect(JSON.parse(out.content).events).toEqual([missed]);
  });

  it("3. the coach is offered Tuesday's workout all Tuesday, and a waiting proposal lives until the day is over", async () => {
    for (const time of ['09:00', '18:00', '23:50']) {
      const got = await proposals(rows, LA, clock(TUE, time, LA));
      expect([time, got]).toEqual([time, { next: `${TUE} Tue`, closed: [MON] }]);
    }
    const { closed } = await proposals(rows, LA, clock(WED, '00:10', LA));
    expect(closed).toEqual([MON, TUE]);
    // A real moment has its own day also when that day has 25 hours.
    const [early, late] = ['00:10', '23:50'].map((time) => clock('2026-11-01', time, LA));
    expect((await proposals([workout('Early', early)], LA, late)).closed).toEqual([]);
  });

  it("4. the Copilot's week counts this Monday and leaves the next one out", async () => {
    const done = { ...rows[0], completed_at: clock(MON, '18:00', LA) };
    const next = workout('2026-10-19', new Date('2026-10-19'));
    expect(await week([done, ...rows.slice(1), next], LA, now)).toBe('1 of 3');
  });

  it('5. New York: Tuesday\'s moved "to Wednesday 14" is on Wednesday 14 on the card and on the plan', async () => {
    const { listed, move } = await copilot([rows[1]], NY, clock(TUE, '09:00', NY));
    expect(listed).toEqual([`S1: ${TUE}, Tue 13 Oct (${TUE})`]);
    const to = move(1, WED) ?? new Date(0);
    // The card writes the day in the client's own zone (the phone's shortDay); the coach's yes saves this very moment.
    expect([label(dateIn(to, NY)), trainDay(to, NY)]).toEqual(['Wed 14 Oct', WED]);
  });
});

type Answer = [got: unknown, want: unknown];
/** Asks one place every question of one zone: how many answers are not what Train shows, and the first of them. */
async function wrong(tz: string, ask: (c: Case) => Promise<Answer[]>) {
  const [all, bad]: string[][] = [[], []];
  for (const today of [TUE, ...CHANGES]) {
    for (const time of ['00:10', '09:00', '16:30', '23:50']) {
      for (const saved of SAVED) {
        for (const pair of await ask({ tz, today, now: clock(today, time, tz), saved })) {
          const [got, want] = pair.map((x) => JSON.stringify(x));
          all.push(got);
          if (got !== want) bad.push(`${today} ${time}, ${saved}: ${got} and not ${want}`);
        }
      }
    }
  }
  return `${bad.length} of ${all.length} wrong. ${bad[0] ?? ''}`;
}

const PLACES: Record<string, (c: Case) => Promise<Answer[]>> = {
  "1. Roman's view": async (c, { tz, today, now } = c) => {
    const monday = -((new Date(today).getUTCDay() + 6) % 7);
    const away = new Set([-15, -14, -13, -2, -1, monday, 0, 1, 2, monday + 7, 13, 14, 15]);
    const rows = planned(c, [...away], [-15, -14, -13, -2, -1, monday || -1]);
    const { plan } = await romanView(rows, tz, now);
    const seen = byDay(rows, tz).filter((r) => r.day <= plus(today, 14));
    const past = seen.filter((r) => r.day >= plus(today, -14) && r.day <= today);
    const done = past.filter((r) => r.completed_at);
    const open = seen.filter((r) => !r.completed_at);
    const ahead = new Set(seen.map((r) => r.day).filter((d) => d > today)).size;
    const read = (s?: { name: string; date: string } | null) => (s ? `${s.name} ${s.date}` : null);
    return [
      [read(plan?.today_session), named(open.find((r) => r.day === today))],
      [read(plan?.next_session), named(open.find((r) => r.day > today))],
      [plan?.recent_completions.map(read), done.slice(-10).map(named)],
      [plan?.days_per_week, Math.min(7, Math.ceil(ahead / 2))],
      [plan?.adherence_14d, { completed: done.length, scheduled: past.length }],
    ];
  },
  '2. the timeline': async (c, { tz, today, now } = c) => {
    const rows = planned(c, [-9, -8, -7, -3, -2, -1, 0, 1, 2], [-3, -1]);
    const [from, to] = [-8, 1].map((n) => clock(plus(today, n), '00:00', tz));
    const { events } = await timeline(rows, tz).read({ from, to, now });
    const day = (e: (typeof events)[number]) => e.facts.scheduled_date ?? e.local_date;
    const want = byDay(rows, tz)
      .filter((r) => r.completed_at || (r.day > plus(today, -9) && r.day < today))
      .map((r) => `workout_${r.completed_at ? 'done' : 'missed'} ${named(r)}`);
    return [[events.map((e) => `${e.kind} ${e.source.id} ${day(e)}`).sort(), want.sort()]];
  },
  '3. the proposals': async (c, { tz, today, now } = c) => {
    const [soon, dayAgo] = [new Date(+now + 3 * DAY), new Date(+now - DAY)];
    const answers: Answer[] = [];
    for (const n of [0, 1, 3, 4]) {
      const rows = byDay(planned(c, [-2, -1, n, 5]), tz);
      const { next, closed } = await proposals(rows, tz, now);
      const over = rows.filter((r) => r.day < today && (isPlain(r.at) || r.at < dayAgo));
      const near = rows.filter((r) => (isPlain(r.at) ? r.day <= dateIn(soon, tz) : r.at <= soon));
      const first = near.find((r) => r.day >= today);
      answers.push([next, first ? `${first.id} ${label(first.day).slice(0, 3)}` : '']);
      answers.push([closed, over.map((r) => r.id).sort()]);
    }
    return answers;
  },
  "4. the Copilot's week": async (c) => {
    const monday = -((new Date(c.today).getUTCDay() + 6) % 7);
    const away = [-1, 0, 6, 7].map((n) => monday + n);
    const rows = planned(c, away, [monday - 1, monday]);
    const [first, last] = [plus(c.today, monday), plus(c.today, monday + 6)];
    const mine = byDay(rows, c.tz).filter((r) => r.day >= first && r.day <= last);
    const done = mine.filter((r) => r.completed_at).length;
    return [[await week(rows, c.tz, c.now), `${done} of ${mine.length}`]];
  },
  '5. a move in the Copilot': async (c, { tz, today, now } = c) => {
    const rows = byDay(planned(c, [-3, -2, -1, 0, 1, 7, 8]), tz);
    const { listed, move } = await copilot(rows, tz, now);
    const [from, to] = [new Date(+now - 2 * DAY), new Date(+now + 7 * DAY)];
    const near = (day: string) => day >= dateIn(from, tz) && day <= dateIn(to, tz);
    const can = rows.filter((r) => (isPlain(r.at) ? near(r.day) : r.at >= from && r.at <= to));
    const sessions = can.slice(0, 8);
    const want = sessions.map((r, i) => `S${i + 1}: ${r.id}, ${label(r.day)} (${r.day})`);
    const moves = sessions.flatMap((r, i) =>
      [today, plus(today, 1), plus(today, 5)].map((day): Answer => {
        const at = move(i + 1, day); // Read on the plan and on the card.
        return [at && [trainDay(at, tz), dateIn(at, tz)], day === r.day ? null : [day, day]];
      }),
    );
    return [[listed, want], ...moves];
  },
};
describe.each(ZONES)('%s: the day Train shows', (tz) => {
  it.each(Object.keys(PLACES))('%s', async (place) => {
    expect(await wrong(tz, PLACES[place])).toMatch(/^0 of \d{3,} wrong/);
  });
});

it.each([LA, TOKYO])("%s: a limit counts the window's rows, a cut is named", async (tz) => {
  /** n workouts over the days from..to, plain dates and real ones in turn. */
  const some = (n: number, from: number, to = from, done: Date | null = null) =>
    Array.from({ length: n }, (_, i) => {
      const day = plus(TUE, from + (i % (to - from + 1)));
      return workout(`${day}-${i}`, i % 2 ? new Date(day) : clock(day, '15:15', tz), done);
    });
  const view = (...rows: Workout[][]) => romanView(rows.flat(), tz, clock(TUE, '09:00', tz));
  const past = (n: number) => view(some(n, -14, 0, new Date(TUE)), some(10, -15), some(10, 1));
  const [p40, p41] = [await past(40), await past(41)];
  expect([p40.truncated, p41.truncated]).toEqual([[], ['plan.history']]);
  const whole = { completed: 40, scheduled: 40 };
  expect([p40.plan?.adherence_14d, p41.plan?.adherence_14d]).toEqual([whole, null]);
  const coming = (n: number) => view(some(n, 0, 14), some(10, -1), some(10, 15));
  const [c30, c31] = [await coming(30), await coming(31)];
  expect([c30.truncated, c31.truncated]).toEqual([[], ['plan.upcoming']]);
  expect([c30.plan?.days_per_week, c31.plan?.days_per_week]).toEqual([7, null]);
  const { truncated } = await view(some(80, 1), some(80, -1));
  expect(truncated).toEqual(['plan.history', 'plan.upcoming']);
});

describe('the timeline has every event once', () => {
  const water = (days: string[], tz: string) =>
    days.map((day) => ({ id: `w ${day}`, user_id: ME, logged_at: clock(day, '05:00', tz) }));

  it.each(ZONES)('%s: ten days in pages of two, forwards from every cursor', async (tz) => {
    const away = Array.from({ length: 11 }, (_, i) => i - 10);
    const rows = planned({ tz, today: TUE, saved: 'all' }, away, [-10, -7, -4, -1]);
    const days = away.slice(1).map((n) => plus(TUE, n));
    const food_item = { calories: 500, protein_g: 30, carbs_g: 50, fat_g: 15 };
    const meal = { user_id: ME, quantity_multiplier: 1, food_item };
    const food = days.map((day) => ({ ...meal, date: new Date(day) }));
    const { read, rest } = timeline(rows, tz, water(days, tz), food);
    const from = clock(days[0], '00:00', tz);
    const page = { from, to: clock(TUE, '23:59', tz), now: clock(TUE, '23:50', tz) };
    const all = (await read({ ...page, limit: 500 })).events.map((e) => e.source.id);
    const kept = byDay(rows, tz).filter((r) =>
      r.completed_at ? r.completed_at >= from : r.day >= days[0] && r.day < TUE,
    );
    const others = days.flatMap((day) => [day, `w ${day}`]);
    expect([...all].sort()).toEqual([...kept.map((r) => r.id), ...others].sort());
    for (let n = 1; n < all.length; n++) {
      const { next_cursor: cursor } = await read({ ...page, limit: n });
      expect(await rest({ ...page, limit: 2, cursor })).toEqual(all.slice(n));
    }
  });

  it.each([LA, TOKYO])('%s: a cut read stops before what it has not read', async (tz) => {
    // 20 plain dates and 20 real mornings a day: 1,200 rows for a read of 1,001. In Tokyo the water of 05:00 lies after
    // the start of its day and before the midnight UTC its plain dates are saved at.
    const days = Array.from({ length: 30 }, (_, i) => plus(TUE, i - 30));
    const saves = days.flatMap((day) => [new Date(day), clock(day, '08:00', tz)]);
    const rows = Array.from({ length: 1200 }, (_, i) => workout(`${i}`, saves[i % 60]));
    const page = { from: clock(days[0], '00:00', tz), to: clock(TUE, '00:00', tz), limit: 500 };
    const { rest } = timeline(rows, tz, water(days, tz));
    const seen = await rest({ ...page, now: clock(TUE, '09:00', tz) });
    expect([seen.length, new Set(seen).size]).toEqual([1230, 1230]);
  });
});
