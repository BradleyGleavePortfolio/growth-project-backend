import { AiService } from '../src/ai/ai.service';
import { ClientAIContextService } from '../src/ai/client-ai-context.service';
import { ClientContextService } from '../src/ai/context/client-context.service';
import { dayAssignments, workoutReminderStillDue } from '../src/engagement/workout-reminder-due';
import { DigestService } from '../src/notifications/digest.service';
import { NudgeDetectorService } from '../src/notifications/nudges/nudge-detector.service';
import type { PrismaService } from '../src/prisma.service';
import { RomanService } from '../src/roman/roman.service';
import { clientWeek } from '../src/coach/client-week';
import { ProgramDeliveryService } from '../src/workout-builder/program-delivery.service';
import { plannedDay } from '../src/workout/planned-day';
import { FakeTable, cast } from './engagement/_fake-db';

/**
 * EVENING: a person's day is the one where they are, also from four in the afternoon in Los Angeles on, when it is
 * the next day already in Greenwich, and just after midnight in Berlin, when it is still the day before there.
 * Fictional people.
 */
const LA = 'America/Los_Angeles';
const BERLIN = 'Europe/Berlin';
const DAY = 86_400_000;
const day = (key: string, back = 0) => new Date(Date.parse(key) - back * DAY);

/** When it is, where, and which day it is there. */
const MOMENTS: Array<[string, string, string, string]> = [
  ['six in the evening in Los Angeles', '2027-01-16T02:00:00Z', LA, '2027-01-15'],
  ['half past eleven at night in Los Angeles', '2027-01-16T07:30:00Z', LA, '2027-01-15'],
  ['one in the morning in Los Angeles', '2027-01-15T09:00:00Z', LA, '2027-01-15'],
  ['half past midnight in Berlin', '2027-01-14T23:30:00Z', BERLIN, '2027-01-15'],
  ['the evening of the last day of a month', '2027-02-01T02:00:00Z', LA, '2027-01-31'],
  ['the evening the clocks changed in Los Angeles', '2027-03-15T01:00:00Z', LA, '2027-03-14'],
  ['half past eleven that night', '2027-03-15T06:30:00Z', LA, '2027-03-14'],
];

type Tables = Record<string, FakeTable>;
function db(tables: Record<string, Array<Record<string, unknown>>>) {
  const known: Tables = {};
  for (const [name, rows] of Object.entries(tables)) {
    known[name] = new FakeTable();
    known[name].rows = rows.map((row, i) => ({ id: `${name}-${i}`, ...row }));
  }
  const prisma = new Proxy(known, { get: (all, name: string) => (all[name] ??= new FakeTable()) });
  return { prisma: cast<PrismaService>(prisma), tables: known };
}
const people = (zone: string) => ({
  user: [
    { id: 'jordan', name: 'Jordan Reed', coach_id: 'sam', profile: null, role: 'student' },
    { id: 'sam', name: 'Sam Hale', coach_id: null, profile: null, role: 'coach' },
  ],
  notificationPreferences: [
    { user_id: 'jordan', timezone: zone, timezone_updated_at: new Date(0) },
    { user_id: 'sam', timezone: zone, timezone_updated_at: new Date(0) },
  ],
});
/** 500 kcal on the day itself, and 1000 on the day before. */
const food = (today: string) =>
  [500, 1000].map((calories, back) => ({
    ...{ user_id: 'jordan', date: day(today, back), quantity_multiplier: 1 },
    food_item: { name: 'Rice bowl', calories, protein_g: 40, carbs_g: 60, fat_g: 10 },
  }));

const clockAt = (now: string) =>
  jest.useFakeTimers({ now: new Date(now), doNotFake: ['nextTick', 'setImmediate'] });
afterEach(() => jest.useRealTimers());

describe.each(MOMENTS)('%s', (_when, now, zone, today) => {
  beforeEach(() => clockAt(now));

  it("the coach's look at a client counts the food of the client's own day", async () => {
    const { prisma } = db({ ...people(zone), loggedFoodEntry: food(today) });
    const seen = await new ClientContextService(prisma).build('jordan', 'sam');
    expect(seen.today).toMatchObject({ date: today });
    expect(seen.today.calories).toBe(500);
    expect(seen.food_log_totals_last_7d.avg_calories).toBe(1000);
  });

  it("the client's own chat with the guide knows the food and the meal plan of the day", async () => {
    const { prisma, tables } = db({
      ...people(zone),
      loggedFoodEntry: food(today),
      // A plan that ends this very day.
      dailyMealPlanAssignment: [
        {
          ...{ client_id: 'jordan', starts_on: day(today, 6), ends_on: day(today) },
          daily_meal_plan: { name: 'This week', notes: null, created_at: day(today, 6), slots: [] },
        },
      ],
    });
    tables.dailyMealPlanAssignment.relations.daily_meal_plan = () => true;
    const context = new ClientAIContextService(prisma);
    const seen = await context.buildFresh('jordan');
    expect(seen.today).toMatchObject({ date: today });
    expect(seen.today.calories).toBe(500);
    expect(JSON.stringify(seen)).toContain('This week');

    const ai: AiService = Object.create(AiService.prototype);
    Object.assign(ai, { prisma, contextSvc: { build: () => context.buildFresh('jordan') } });
    const { todays_logs } = await ai.getUserContext('jordan');
    expect(todays_logs.map((row) => row.date)).toEqual([day(today)]);
  });

  it('a workout is the reminder of its own day, also when it was given in the evening', async () => {
    const given = (at: Date) => ({ client_id: 'jordan', scheduled_for: at, skipped_at: null });
    // A program given at this hour five days ago: each day carries that hour. And one saved as plain dates.
    const moments = [-1, 0, 1].map((n) => new Date(Date.parse(now) + n * DAY));
    const dates = [-1, 0, 1].map((n) => day(today, -n));
    for (const days of [moments, dates]) {
      const { prisma } = db({ ...people(zone), clientWorkoutAssignment: days.map(given) });
      const found = await dayAssignments(prisma, 'jordan', day(today), zone);
      expect(found.map((row) => row.id)).toEqual(['clientWorkoutAssignment-1']);
      const held = { localDate: today, assignmentId: found[0].id };
      expect(await workoutReminderStillDue(prisma, 'jordan', held)).toBe(true);
    }
  });

  it('who checked in today, on the tenth day in a row, hears nothing of a broken rhythm', async () => {
    const rows = Array.from({ length: 10 }, (_, back) => ({
      user_id: 'jordan',
      date: day(today, back),
    }));
    const { prisma, tables } = db({ ...people(zone), checkIn: rows });
    tables.checkIn.relations.user = () => true;
    expect(await new NudgeDetectorService(prisma).detectStreakBroken(new Date())).toEqual([]);
  });

  it('who checked in yesterday has not missed two days', async () => {
    const last = (back: number) => {
      const { prisma, tables } = db(people(zone));
      const groupBy = async () => [{ user_id: 'jordan', _max: { date: day(today, back) } }];
      Object.assign(tables, { checkIn: { groupBy } });
      return new NudgeDetectorService(prisma).detectMissedCheckin(new Date());
    };
    expect(await last(1)).toEqual([]);
    expect(await last(2)).toHaveLength(1);
    expect(await last(6)).toHaveLength(1);
    expect(await last(7)).toEqual([]);
  });

  it("the coach's summary counts the check-ins of the coach's own day, under its date", async () => {
    const { prisma, tables } = db({
      ...people(zone),
      checkIn: [{ user_id: 'jordan', date: day(today) }],
    });
    for (const table of ['checkIn', 'coachMessage']) {
      const from = (tables[table] ??= new FakeTable());
      const count = async (args: { where: Record<string, unknown> }) =>
        (await from.findMany(args)).length;
      Object.assign(from, { count });
    }
    const grantedScopesByClient = async (_coach: string, ids: string[], scopes: string[]) =>
      new Map(ids.map((id) => [id, new Set(scopes)]));
    const consent = { grantedScopesByClient };
    const digest: DigestService = Object.create(DigestService.prototype);
    Object.assign(digest, { prisma, consent });
    const text = await digest['_buildCoachDigestData']('sam', 'daily');
    expect(text.rosterStats).toMatchObject({ checkinsToday: 1, needingReview: 0 });
    expect(text.date).toBe(
      day(today).toLocaleDateString('en-GB', {
        ...{ day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' },
      }),
    );
  });

  it("the chat with Roman that was opened at noon is still there: one chat for the person's day", async () => {
    const { prisma } = db(people(zone));
    const roman: RomanService = Object.create(RomanService.prototype);
    Object.assign(roman, { prisma });
    const caller = { id: 'jordan', role: 'student' };
    const noon = new Date(Date.parse(today) + (zone === LA ? 20 : 11) * 3_600_000);
    const open = () => roman.openOrResumeSession(cast(caller), 'client');
    jest.setSystemTime(noon);
    const { id } = await open();
    jest.setSystemTime(new Date(now));
    expect((await open()).id).toBe(id);
    jest.setSystemTime(new Date(noon.getTime() + DAY));
    expect((await open()).id).not.toBe(id);
  });
});

it("a coach in Berlin sees the food of their client's evening in Los Angeles, not of the coach's own day", async () => {
  clockAt('2027-01-16T02:00:00Z');
  const tables = { ...people(LA), loggedFoodEntry: food('2027-01-15') };
  tables.notificationPreferences[1].timezone = BERLIN;
  const seen = await new ClientContextService(db(tables).prisma).build('jordan', 'sam');
  expect(seen.today).toMatchObject({ date: '2027-01-15', calories: 500 });
});

describe('a program of a package, given late in the evening', () => {
  const given = async (now: string, zone: string, stamped = true, startAt = new Date(now)) => {
    clockAt(now);
    const tables: Record<string, unknown> = Object.create(db(people(zone)).prisma);
    const saved: Array<{ scheduled_for: Date }> = [];
    const write = async () => ({});
    const master = { id: 'master', name: 'Base', is_template: true };
    const plan = { name: 'Lower A', type: 'strength', day_index: 0, exercises: [] };
    Object.assign(tables, {
      $executeRaw: write,
      user: { findFirst: async () => ({ id: 'jordan' }), findUnique: async () => null },
      workoutProgram: {
        findUnique: async () => null,
        findFirst: async () => master,
        create: write,
      },
      workoutPlan: {
        findMany: async () => [0, 1, 2, 3].map((week_index) => ({ ...plan, week_index })),
        createMany: write,
      },
      workoutPlanRevision: { createMany: write },
      workoutProgramRevision: { create: write },
      clientWorkoutAssignmentSnapshot: { createMany: write },
      clientWorkoutAssignment: {
        createMany: async ({ data }: { data: typeof saved }) => saved.push(...data),
      },
      ...(stamped ? {} : { notificationPreferences: new FakeTable() }),
    });
    await new ProgramDeliveryService(cast(tables)).deliverInTx(cast(tables), {
      ...{ masterProgramId: 'master', tenantCoachId: 'sam', actingUserId: 'sam' },
      ...{ authorKind: 'coach', clientId: 'jordan', deliveryKey: 'pkg:one', source: 'package' },
      startAt,
    });
    return saved.map((row) => row.scheduled_for);
  };
  const shown = (days: Date[], zone: string) =>
    days.map((at) => plannedDay(at, clientWeek(new Date(), zone).dayOf));

  it('keeps its weekday when the clocks change', async () => {
    // Sunday the 28th of February, half past eleven at night; the clocks change on the 14th of March.
    expect(shown(await given('2027-03-01T07:30:00Z', LA), LA)).toEqual([
      ...['2027-02-28', '2027-03-07', '2027-03-14', '2027-03-21'],
    ]);
    // Monday the 18th of October, half past midnight; the clocks change on the 31st.
    expect(shown(await given('2027-10-17T22:30:00Z', BERLIN), BERLIN)).toEqual([
      ...['2027-10-18', '2027-10-25', '2027-11-01', '2027-11-08'],
    ]);
  });

  it('a start that is a plain date is that day, whatever the zone', async () => {
    const start = new Date('2027-03-01');
    const days = await given('2027-03-01T07:30:00Z', LA, true, start);
    expect(shown(days, LA)[0]).toBe('2027-03-01');
  });

  it('with no zone known yet, begins at the moment it is given, as before', async () => {
    const now = '2027-03-01T07:30:00Z';
    expect((await given(now, LA, false))[0]).toEqual(new Date(now));
  });
});
