/**
 * NEW-CLIENTS: GET /coach/clients says, for each client in the first seven days with this coach, the day, the four
 * marks and where a client is stuck. One coach with 45 clients, 10 of them new, on the replayed migration chain with
 * the real ConsentService and SubCoachScopeService.
 *
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'new-clients-first-week-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

(DB_URL ? describe : describe.skip)('the first seven days on GET /coach/clients (live)', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const scope = new SubCoachScopeService(prisma);
  const audit = { write: async () => undefined };
  const coaches = new CoachService(
    prisma,
    stub(audit),
    new ConsentService(prisma, stub(audit), scope),
    scope,
  );

  const now = new Date();
  const zone = 'America/New_York';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(now);
  /** n days from today as a plan's or a log's day. */
  const day = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000);
  /** Joined so that today is day `d`: noon in New York, or this minute on day 1. */
  const joined = (d: number) => (d === 1 ? now : new Date(day(1 - d).getTime() + 17 * 3_600_000));

  const [head, sub, other] = [randomUUID(), randomUUID(), randomUUID()];
  let planId = '';
  const ids: Record<string, string> = {};

  async function client(
    name: string,
    d: number,
    has: {
      done?: boolean;
      yes?: boolean;
      plan?: number[];
      skipped?: number[];
      mealPlan?: boolean;
      workout?: number;
      meal?: number;
      coach?: string;
    } = {},
  ) {
    const id = randomUUID();
    ids[name] = id;
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.test`,
        name,
        role: 'student',
        coach_id: has.coach ?? head,
        created_at: joined(Math.max(d, 1)),
        profile: { create: { onboardingCompleted: has.done !== false } },
      },
    });
    await prisma.$transaction([
      // the database itself writes this day and lets no one change it
      prisma.$executeRaw`SET LOCAL session_replication_role = replica`,
      prisma.$executeRaw`UPDATE "User" SET "coach_joined_at" = ${joined(d)} WHERE "id" = ${id}`,
    ]);
    await prisma.clientOnboardingIntake.create({
      data: {
        client_id: id,
        version: 'consult-v1',
        answers: {},
        screening_any_yes: has.yes === true,
        completed_at: has.done === false ? null : joined(d),
      },
    });
    for (const n of has.plan ?? []) {
      await prisma.clientWorkoutAssignment.create({
        data: {
          workout_plan_id: planId,
          client_id: id,
          assigned_by_coach_id: head,
          scheduled_for: day(n),
          skipped_at: has.skipped?.includes(n) ? now : null,
        },
      });
    }
    if (has.mealPlan)
      await prisma.mealPlan.create({
        data: { coach_id: head, client_id: id, title: 'Week one', items: [] },
      });
    if (has.workout !== undefined) {
      await prisma.workoutSession.create({
        data: {
          user_id: id,
          date: day(has.workout),
          workout_name: 'Full body A',
          workout_type: 'strength',
        },
      });
    }
    if (has.meal !== undefined) {
      const food = await prisma.foodItem.create({
        data: {
          name: 'Oats',
          serving_description: '40 g',
          serving_size_grams: 40,
          calories: 380,
          protein_g: 13,
          carbs_g: 67,
          fat_g: 7,
        },
      });
      await prisma.loggedFoodEntry.create({
        data: { user_id: id, date: day(has.meal), meal_type: 'breakfast', food_item_id: food.id },
      });
    }
    return id;
  }

  beforeAll(async () => {
    for (const [id, coach_id] of [
      [head, null],
      [sub, head],
      [other, null],
    ] as const) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name: 'Coach',
          role: 'coach',
          coach_id,
        },
      });
      await prisma.coachProfile.create({ data: { user_id: id, invite_code: id, timezone: zone } });
    }
    planId = (
      await prisma.workoutPlan.create({
        data: { coach_id: head, name: 'Full body A', type: 'strength' },
      })
    ).id;

    const noon = (n: number) => new Date(day(n).getTime() + 12 * 3_600_000);
    const give = (who: string, n: number, coach = head) =>
      prisma.clientWorkoutAssignment.create({
        data: { workout_plan_id: planId, client_id: ids[who], assigned_by_coach_id: coach, scheduled_for: noon(n) },
      });
    await client('yes, questions open', 3, { yes: true, done: false });
    await client('yes, no program', 4, { yes: true });
    await client('program from today', 3, { meal: 0 });
    await give('program from today', 0);
    await give('program from today', 2);
    await client('program from yesterday', 3, { meal: 0 });
    await give('program from yesterday', -1);
    await client('program from the join day', 3);
    await give('program from the join day', -2);
    await client('new day plan', 3, { meal: 0 });
    const dmp = await prisma.dailyMealPlan.create({ data: { coach_id: head, name: 'Day plan' } });
    await prisma.dailyMealPlanAssignment.create({
      data: { daily_meal_plan_id: dmp.id, client_id: ids['new day plan'], assigned_by_coach_id: head, starts_on: day(0) },
    });
    await client('planned before the join only', 3);
    await give('planned before the join only', -5, other);
    await client('meal plan of the coach before', 3);
    await prisma.mealPlan.create({
      data: { coach_id: other, client_id: ids['meal plan of the coach before'], title: 'Old', items: [], created_at: day(-60) },
    });
    await client('one workout, skipped', 3, { plan: [-2], skipped: [-2], meal: 0 });
    await client('trained on their own, no program', 3, { workout: -1, meal: 0 });
    await client('program only today given, all done', 3, { workout: 0, meal: 0 });
    await give('program only today given, all done', 0);
    await client('old profile, no questions row', 3, { plan: [1], meal: 0 });
    await prisma.clientOnboardingIntake.delete({ where: { client_id: ids['old profile, no questions row'] } });
    await client('archived', 3);
    await prisma.user.update({ where: { id: ids['archived'] }, data: { archived_at: now } });
    await client('leaving', 3);
    await prisma.user.update({ where: { id: ids['leaving'] }, data: { deletion_scheduled_at: now } });
    await client('day 7', 7);
    await client('day 8', 8);
  }, 120_000);
  afterAll(() => prisma.$disconnect());

  const read = async (caller: string) => {
    const page = await coaches.withRosterActivity(
      caller,
      'coach',
      await coaches.getClients(caller, 'active', 'coach', undefined, 50),
    );
    const name = new Map(Object.entries(ids).map(([n, id]) => [id, n]));
    return {
      page,
      weeks: Object.fromEntries(
        page.filter((r) => r.first_week).map((r) => [name.get(r.id), r.first_week]),
      ),
    };
  };

  it('LO: what each walk says', async () => {
    const { weeks } = await read(head);
    const line = Object.fromEntries(
      Object.entries(weeks).map(([n, w]) => [n, `d${w!.day} s${+w!.signed_up} p${+w!.plan} w${+!!w!.workout} m${+!!w!.meal} ${w!.stuck}`]),
    );
    expect(line).toEqual({
      'yes, questions open': 'd3 s0 p0 w0 m0 null',
      'yes, no program': 'd4 s1 p0 w0 m0 null',
      'program from today': 'd3 s1 p1 w0 m1 null',
      'program from yesterday': 'd3 s1 p1 w0 m1 workout',
      'program from the join day': 'd3 s1 p1 w0 m0 workout',
      'new day plan': 'd3 s1 p1 w0 m1 null',
      'planned before the join only': 'd3 s1 p0 w0 m0 plan',
      'meal plan of the coach before': 'd3 s1 p0 w0 m0 plan',
      'one workout, skipped': 'd3 s1 p1 w0 m1 null',
      'trained on their own, no program': 'd3 s1 p0 w1 m1 plan',
      'program only today given, all done': 'd3 s1 p1 w1 m1 null',
      'old profile, no questions row': 'd3 s1 p1 w0 m1 null',
      'day 7': 'd7 s1 p0 w0 m0 plan',
    });
  });

  it('LO: the roster still comes when the new reads fail', async () => {
    const spy = jest.spyOn(prisma.dailyMealPlanAssignment, 'groupBy').mockRejectedValue(new Error('down') as never);
    const { page, weeks } = await read(head);
    spy.mockRestore();
    expect(page.length).toBeGreaterThan(10);
    expect(page.every((r) => r.first_week === null && r.activity)).toBe(true);
    expect(weeks).toEqual({});
  });
});
