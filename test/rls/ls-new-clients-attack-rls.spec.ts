/** LS seat, backend#1540: attacks on `first_week`. Throwaway, never merged. */
import { randomUUID } from 'crypto';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');

(DB_URL ? describe : describe.skip)('LS attacks on first_week (live)', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const scope = new SubCoachScopeService(prisma);
  const audit = { write: async () => undefined };
  const make = (p: PrismaService) =>
    new CoachService(p, stub(audit), new ConsentService(p, stub(audit), scope), scope);
  const coaches = make(prisma);
  const zone = 'America/New_York';
  const now = new Date();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(now);
  const day = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000);
  const noon = (n: number) => new Date(day(n).getTime() + 12 * 3_600_000);
  const joined = (d: number) => new Date(day(1 - d).getTime() + 17 * 3_600_000);
  const [head, sub, empty, other] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const ids: Record<string, string> = {};
  let plan = '';
  let othersPlan = '';

  async function client(name: string, d: number, o: { coach?: string; yes?: boolean; archived?: boolean } = {}) {
    const id = randomUUID();
    ids[name] = id;
    await prisma.user.create({
      data: {
        id, supabase_id: id, email: `${id}@example.test`, name, role: 'student',
        coach_id: o.coach ?? head, created_at: joined(40),
        archived_at: o.archived ? now : null,
        profile: { create: { onboardingCompleted: true } },
      },
    });
    await prisma.$transaction([
      prisma.$executeRaw`SET LOCAL session_replication_role = replica`,
      prisma.$executeRaw`UPDATE "User" SET "coach_joined_at" = ${joined(d)} WHERE "id" = ${id}`,
    ]);
    await prisma.clientOnboardingIntake.create({
      data: { client_id: id, version: 'consult-v1', answers: {}, screening_any_yes: o.yes === true, completed_at: joined(d) },
    });
    return id;
  }
  const given = (client_id: string, n: number, by = head, p = plan) =>
    prisma.clientWorkoutAssignment.create({
      data: { workout_plan_id: p, client_id, assigned_by_coach_id: by, scheduled_for: noon(n) },
    });
  const say = (client_id: string, sender_id: string, more: object = {}) =>
    prisma.coachMessage.create({ data: { coach_id: head, client_id, sender_id, body: 'Hi', ...more } });
  const read = async (caller: string, svc = coaches, role = 'coach') => {
    const page = await svc.withRosterActivity(caller, role, await svc.getClients(caller, 'all', role, undefined, 50));
    const name = new Map(Object.entries(ids).map(([n, id]) => [id, n]));
    return { page, weeks: Object.fromEntries(page.map((r) => [name.get(r.id) ?? '?', r.first_week])) };
  };

  beforeAll(async () => {
    for (const [id, coach_id] of [[head, null], [sub, head], [empty, head], [other, null]] as const) {
      await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Coach', role: 'coach', coach_id } });
      await prisma.coachProfile.create({ data: { user_id: id, invite_code: id, timezone: zone } });
    }
    plan = (await prisma.workoutPlan.create({ data: { coach_id: head, name: 'A', type: 'strength' } })).id;
    othersPlan = (await prisma.workoutPlan.create({ data: { coach_id: other, name: 'B', type: 'strength' } })).id;

    await given(await client('noon days', 3), -2);
    await given(await client('planned today only', 3), 0);
    const moved = await client('moved here', 3);
    await given(moved, -9, other, othersPlan);
    await prisma.coachMessage.create({ data: { coach_id: other, client_id: moved, sender_id: other, body: 'Hi', created_at: joined(2) } });
    const fedBefore = await client('moved, fed before', 3);
    await prisma.mealPlan.create({ data: { coach_id: other, client_id: fedBefore, title: 'Old', items: [] } });
    await given(await client('a yes', 5, { yes: true }), -3);
    await client('a yes, no plan', 5, { yes: true });
    await given(await client('archived', 3, { archived: true }), -2);
    const blocked = await client('blocked', 3);
    await given(blocked, -2);
    await say(blocked, head);
    await prisma.userBlock.create({ data: { blocker_id: head, blocked_id: blocked } });
    const team = await client('of the team coach', 4);
    await given(team, -3);
    await say(team, sub);
    const gone = await client('message deleted', 4);
    await given(gone, -3);
    await say(gone, head, { deleted_at: now });
    await client('not mine', 3, { coach: other });
    await prisma.teamSubCoachAssignment.createMany({ data: [sub, empty].map((sub_coach_id) => ({ head_coach_id: head, sub_coach_id })) });
    await prisma.subCoachAssignment.create({
      data: { head_coach_id: head, sub_coach_id: sub, client_id: team, assigned_by_id: head },
    });
  }, 120_000);
  afterAll(() => prisma.$disconnect());

  it('each attack gives the right reason', async () => {
    const { weeks } = await read(head);
    const said = Object.fromEntries(
      Object.entries(weeks).map(([n, w]) => [n, w && [w.day, w.plan, w.stuck, w.messaged_on]]),
    );
    expect(said).toEqual({
      'noon days': [3, true, 'workout', null],
      'planned today only': [3, true, 'meal', null],
      'moved here': [3, false, 'plan', null],
      'moved, fed before': [3, true, 'meal', null],
      'a yes': [5, true, null, null],
      'a yes, no plan': [5, false, null, null],
      archived: null,
      blocked: [3, true, 'workout', today],
      'of the team coach': [4, true, 'workout', today],
      'message deleted': [4, true, 'workout', null],
    });
  });

  it('another coach and a team coach with nobody read nothing of these clients', async () => {
    expect(Object.keys((await read(other)).weeks)).toEqual(['not mine']);
    expect(Object.keys((await read(sub)).weeks)).toEqual(['of the team coach']);
    expect((await read(empty)).page).toEqual([]);
  });

  it('two reads at once say the same and write nothing', async () => {
    const count = async () => [await prisma.coachMessage.count(), await prisma.notification.count(), await prisma.clientWorkoutAssignment.count()];
    const before = await count();
    const [a, b] = await Promise.all([read(head), read(head)]);
    expect(a.weeks).toEqual(b.weeks);
    expect(await count()).toEqual(before);
  });

  it.each(['clientOnboardingIntake', 'clientWorkoutAssignment', 'dailyMealPlanAssignment', 'mealPlan', 'coachMessage'])(
    'a failed read of %s keeps the roster whole, without first_week',
    async (table) => {
      const broken: PrismaService = new Proxy(prisma, {
        get: (t, k) => {
          if (k === table)
            return { findMany: async () => { throw new Error('x'); }, groupBy: async () => { throw new Error('x'); } };
          const v: unknown = Reflect.get(t, k, t);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      const good = (await read(head)).page;
      const bad = (await read(head, make(broken))).page;
      expect(bad.map((r) => r.first_week)).toEqual(bad.map(() => null));
      expect(bad.map(({ first_week: _w, ...r }) => r)).toEqual(good.map(({ first_week: _w, ...r }) => r));
    },
  );
});
