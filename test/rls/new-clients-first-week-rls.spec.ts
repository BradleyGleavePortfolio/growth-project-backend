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

    await client('no workout', 3, { plan: [-2, 0, 2], meal: -1 });
    await client('first day ahead', 3, { plan: [1, 3], meal: 0 });
    await client('skipped the first', 4, { plan: [-3, 1], skipped: [-3], meal: 0 });
    await client('no meal', 5, { plan: [-3, 2], workout: -3 });
    await client('no plan', 2);
    await client('not signed up', 2, { done: false });
    await client('a yes', 6, { yes: true, plan: [-4, -2] });
    await client('a yes, trains', 7, { yes: true, plan: [-4], workout: -4 });
    await client('meals only', 4, { mealPlan: true, meal: -1 });
    await client('today', 1);
    for (let i = 0; i < 35; i += 1) await client(`longer ${i}`, i === 0 ? 8 : 30);
    await client('of another coach', 3, { plan: [-2], coach: other });

    await prisma.teamSubCoachAssignment.create({
      data: { head_coach_id: head, sub_coach_id: sub },
    });
    await prisma.subCoachAssignment.create({
      data: {
        head_coach_id: head,
        sub_coach_id: sub,
        client_id: ids['no meal'],
        assigned_by_id: head,
      },
    });

    const say = (client_id: string, sender_id: string, more: object = {}) =>
      prisma.coachMessage.create({
        data: { coach_id: head, client_id, sender_id, body: 'Hi', ...more },
      });
    await say(ids['no workout'], head);
    await say(ids['no meal'], ids['no meal']);
    await say(ids['no plan'], head, { automated_by: 'coach_welcome' });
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

  it('LS: last_message_at on real rows: own words only, this coach, not removed, across no block, also for a team coach', async () => {
    const at = async (who: string) => {
      const { page } = await read(who);
      return Object.fromEntries(page.map((r) => [r.id, r.activity.last_message_at]));
    };
    const a = await at(head);
    expect(a[ids['no workout']]).toBeNull();
    expect(a[ids['no plan']]).toBeNull();
    expect(a[ids['no meal']]).not.toBeNull();
    expect((await at(sub))[ids['no meal']]).toBe(a[ids['no meal']]);
    const row = { client_id: ids['no meal'], sender_id: ids['no meal'], body: 'x' };
    const later = (n: number) => new Date(Date.now() + n * 60_000);
    const made = [
      await prisma.coachMessage.create({ data: { ...row, coach_id: other, created_at: later(5) } }),
      await prisma.coachMessage.create({ data: { ...row, coach_id: head, created_at: later(6), deleted_at: new Date() } }),
    ];
    expect((await at(head))[ids['no meal']]).toBe(a[ids['no meal']]);
    expect(Object.keys(await at(other))).not.toContain(ids['no meal']);
    const block = await prisma.userBlock.create({ data: { blocker_id: ids['no meal'], blocked_id: head } });
    expect((await at(head))[ids['no meal']]).toBeNull();
    await prisma.userBlock.delete({ where: { id: block.id } });
    await prisma.coachMessage.deleteMany({ where: { id: { in: made.map((m) => m.id) } } });
  });

  it('one answer: 45 clients, the 10 new ones with day, marks and where each is stuck', async () => {
    const { page, weeks } = await read(head);
    expect(page).toHaveLength(45);
    expect(weeks).toEqual({
      'no workout': {
        day: 3,
        signed_up: true,
        plan: true,
        workout: false,
        meal: true,
        stuck: 'workout',
        messaged_on: today,
      },
      'first day ahead': {
        day: 3,
        signed_up: true,
        plan: true,
        workout: false,
        meal: true,
        stuck: null,
        messaged_on: null,
      },
      'skipped the first': {
        day: 4,
        signed_up: true,
        plan: true,
        workout: false,
        meal: true,
        stuck: null,
        messaged_on: null,
      },
      'no meal': {
        day: 5,
        signed_up: true,
        plan: true,
        workout: true,
        meal: false,
        stuck: 'meal',
        messaged_on: null,
      },
      'no plan': {
        day: 2,
        signed_up: true,
        plan: false,
        workout: false,
        meal: false,
        stuck: 'plan',
        messaged_on: null,
      },
      'not signed up': {
        day: 2,
        signed_up: false,
        plan: false,
        workout: false,
        meal: false,
        stuck: 'sign_up',
        messaged_on: null,
      },
      // A yes among the health questions: never stuck while no workout is done, and nothing in the answer says why.
      'a yes': {
        day: 6,
        signed_up: true,
        plan: true,
        workout: false,
        meal: false,
        stuck: null,
        messaged_on: null,
      },
      'a yes, trains': {
        day: 7,
        signed_up: true,
        plan: true,
        workout: true,
        meal: false,
        stuck: 'meal',
        messaged_on: null,
      },
      'meals only': {
        day: 4,
        signed_up: true,
        plan: true,
        workout: false,
        meal: true,
        stuck: null,
        messaged_on: null,
      },
      today: {
        day: 1,
        signed_up: true,
        plan: false,
        workout: false,
        meal: false,
        stuck: null,
        messaged_on: null,
      },
    });
  });

  it('a team coach reads the own clients only', async () => {
    const { page, weeks } = await read(sub);
    expect(page.map((r) => r.id)).toEqual([ids['no meal']]);
    expect(Object.keys(weeks)).toEqual(['no meal']);
  });
});
