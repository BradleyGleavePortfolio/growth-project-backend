/** LO lens attack on SEVERAL-CLIENTS-BE, live. Made-up people. Never merge. */
import { randomUUID } from 'crypto';
import { BroadcastDispatcherService } from '../../src/broadcasts/broadcast-dispatcher.service';
import { CardsService } from '../../src/broadcasts/cards.service';
import { BroadcastScopeService } from '../../src/broadcasts/broadcast-scope.service';
import { BroadcastsService } from '../../src/broadcasts/broadcasts.service';
import { SegmentResolverService } from '../../src/broadcasts/segment-resolver.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { outcomes, severalClientsApp } from '../utils/several-clients-app';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const [MON, SUN] = ['2027-01-18', '2027-01-24'];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function server(limit: number) {
  const url = DB_URL.replace('connection_limit=1', `connection_limit=${limit}`);
  const prisma: any = new PrismaService({
    datasources: { db: { url } },
    log: [{ emit: 'event', level: 'query' }],
  } as never);
  const sql: Array<{ query: string; params: string }> = [];
  prisma.$on('query', (e: any) => sql.push({ query: e.query, params: e.params }));
  const news: any[] = [];
  const notes = stub<never>({
    createNotification: async (a: object) => void news.push(['row', a]),
    sendPush: async (a: object) => void news.push(['push', a]),
    write: async () => undefined,
  });
  const scope = new SubCoachScopeService(prisma);
  const meals = new RealMealPlansService(prisma, notes);
  const builder = new WorkoutBuilderService(prisma, undefined, scope, notes);
  const scopes = new BroadcastScopeService(scope, prisma);
  const segments = new SegmentResolverService(prisma);
  const broadcasts = new BroadcastsService(prisma, scopes, segments, new CardsService(prisma), notes);
  const quiet = stub<never>({ pingChat: async () => undefined, emit: async (id: string) => void news.push(['chat', id]) });
  const runs = new BroadcastDispatcherService(prisma, scopes, segments, quiet, quiet);
  return { runs, prisma, sql, news, meals, builder, broadcasts, app: severalClientsApp(meals, builder) };
}

(DB_URL ? describe : describe.skip)('LO 1389 attack', () => {
  const s = server(8);
  const t = server(8);
  const one = server(1);
  const { prisma } = s;
  const [K, Z, S, E] = Array.from({ length: 4 }, () => randomUUID());
  const person = async (coach_id: string | null, more: object = {}, id = randomUUID()) => {
    const role = [K, Z, S, E].includes(id) ? 'coach' : 'student';
    const email = `${id}@example.test`;
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'Live person', role, coach_id, ...more },
    });
    return id;
  };
  const people = (n: number) => Promise.all(Array.from({ length: n }, () => person(K)));
  const mealPlan = async (coach_id = K) =>
    (await prisma.dailyMealPlan.create({ data: { coach_id, name: 'Lean week' } })).id as string;
  const workout = async (coach_id = K) => {
    const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const data = { coach_id, name: 'Push day', type: 'strength', exercises: { create: bench } };
    return (await prisma.workoutPlan.create({ data })).id as string;
  };
  const press = async (srv: typeof s, kind: 'meal' | 'workout', id: string, client_ids: string[], day = MON, by = K) => {
    const app = await srv.app;
    return kind === 'meal'
      ? (await app.post(by, `/coach/daily-meal-plans/${id}/assignments/several`, { client_ids, starts_on: day, ends_on: SUN })).data
      : (await app.post(by, `/workout-plans/${id}/assignments/several`, { client_ids, scheduled_for: day, scheduled_time: '07:30' })).data;
  };

  beforeAll(async () => {
    await person(null, {}, K);
    await person(null, {}, Z);
    await person(null, {}, E);
    await person(K, {}, S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
  }, 60_000);
  afterAll(async () => {
    for (const x of [s, t, one]) {
      await (await x.app).close();
      await x.prisma.$disconnect();
    }
  });

  it('A3 preview and stored reads: a foreign, left, deleted, archived, coach or own id reads like nobody, byte by byte and query by query', async () => {
    const [maya] = await people(1);
    const nobody = randomUUID();
    const cases: Record<string, string> = {
      foreign: await person(Z),
      coachless: await person(null),
      deleted: await person(K, { deleted_at: new Date() }),
      archived: await person(K, { archived_at: new Date() }),
      coach: Z,
      sub: S,
      own: K,
    };
    const rule = (...values: string[]) => ({ rules: [{ field: 'client', op: 'in', values }] });
    const ask = async (by: string, id: string, extra: object = {}) => {
      s.sql.length = 0;
      const answer = JSON.stringify(await s.broadcasts.preview(by, { ...rule(maya, id), ...extra })).split(id).join('X');
      await wait(30);
      // The asker's own id is always in the reads of the asker's own list.
      const looked = id === by ? 0 : s.sql.filter((q) => q.params.includes(id)).length;
      return { answer, queries: s.sql.length, looked };
    };
    for (const by of [K, S, E]) {
      const base = await ask(by, nobody);
      for (const [what, id] of Object.entries(cases)) {
        const got = await ask(by, id);
        expect([what, got.answer, got.queries]).toEqual([what, base.answer, base.queries]);
        // An archived client of the asker is read with the asker's own roster, never by the picked id.
        if (!['archived', 'sub', 'coach', 'own'].includes(what)) expect([what, got.looked]).toEqual([what, 0]);
      }
    }
    // Stored: the draft's echo, the read and the list.
    const store = async (id: string) => {
      const draft: any = await s.broadcasts.create(K, { body: 'Hi', timezone: 'UTC', status: 'draft', segment: { ...rule(maya, id), exclude_client_ids: [] } }, '');
      const read: any = await s.broadcasts.get(K, draft.id);
      return JSON.stringify([draft.segment, read.segment]);
    };
    const base = await store(nobody);
    expect(base).not.toContain(nobody);
    for (const id of Object.values(cases)) expect(await store(id)).toBe(base);
  });

  it('B4 a check-in asked of 200 picked, two servers run it at once: one message and one card each, own first name, nobody else', async () => {
    process.env.FEATURE_COACH_BROADCASTS = 'true';
    const all = await Promise.all(Array.from({ length: 200 }, (_, i) => person(K, { name: `Name${i} Last` })));
    const bystanders = await people(3);
    const foreign = await person(Z);
    const picks = [...all.slice(0, 199), foreign];
    const values = [{ field: 'client', op: 'in', values: picks }];
    const row: any = await s.broadcasts.create(K, { body: 'Hi {first_name}', timezone: 'UTC', urgent: true, card: { type: 'check_in', note: 'Mood?' }, segment: { rules: values } }, 'lo-key-1');
    const again: any = await s.broadcasts.create(K, { body: 'Hi {first_name}', timezone: 'UTC', urgent: true, card: { type: 'check_in', note: 'Mood?' }, segment: { rules: values } }, 'lo-key-1');
    expect(again.id).toBe(row.id);
    const now = new Date(Date.now() + 1000);
    await Promise.all([s.runs.tick(now), t.runs.tick(now)]);
    await Promise.all([s.runs.tick(now), t.runs.tick(now)]);
    const got = await prisma.coachMessage.findMany({ where: { client_id: { in: [...all, ...bystanders, foreign] } }, select: { client_id: true, body: true, coach_id: true, id: true } });
    expect(got.map((m: any) => `${m.client_id} ${m.body}`).sort()).toEqual(all.slice(0, 199).map((id, i) => `${id} Hi Name${i}`).sort());
    const cards = await prisma.coachMessageCard.findMany({ where: { message_id: { in: got.map((m: any) => m.id) } } });
    expect([cards.length, new Set(cards.map((c: any) => c.card_type)).size]).toEqual([199, 1]);
    const read: any = await s.broadcasts.get(K, row.id);
    expect(read.status).toBe('sent');
    expect(read.stats).toMatchObject({ total: 199, delivered: 199 });
  }, 60_000);

  it('B2 a sub-coach: only who was handed over is on the list; after it is taken back the stored pick names nobody to the sub-coach', async () => {
    const [mine, heads] = await people(2);
    const where = { head_coach_id: K, sub_coach_id: S, client_id: mine };
    await prisma.subCoachAssignment.create({ data: where });
    const segment = { rules: [{ field: 'client', op: 'in', values: [mine, heads] }] };
    const seen: any = await s.broadcasts.preview(S, segment);
    expect([seen.client_ids, seen.blocked_client_ids, seen.not_on_list_ids]).toEqual([[mine], [], [heads]]);
    const d: any = await s.broadcasts.create(S, { body: 'Hi', timezone: 'UTC', status: 'draft', segment }, '');
    expect(d.segment.rules[0].values).toEqual([mine]);
    await prisma.subCoachAssignment.updateMany({ where, data: { unassigned_at: new Date() } });
    const after: any = await s.broadcasts.preview(S, segment);
    expect([after.client_ids, after.not_on_list_ids]).toEqual([[], [mine, heads]]);
    expect(((await s.broadcasts.get(S, d.id)) as any).segment.rules[0].values).toEqual([]);
    expect(((await s.broadcasts.get(K, d.id)) as any).segment.rules[0].values).toEqual([mine, heads]);
  });

  it('B14 the plan runs out on the first asked day: what the coach is told, and what the client sees the day after', async () => {
    const [id, [maya, ana]] = [await mealPlan(), await people(2)];
    const app = await s.app;
    await app.post(K, `/coach/daily-meal-plans/${id}/assignments/several`, { client_ids: [ana], starts_on: '2027-01-11', ends_on: MON });
    const { data } = await app.post(K, `/coach/daily-meal-plans/${id}/assignments/several`, { client_ids: [maya, ana], starts_on: MON });
    process.stdout.write(`LO B14 ${JSON.stringify(data).split(maya).join('MAYA').split(ana).join('ANA')}\n`);
    const tue = async (c: string) => (await s.meals.getTodayForClient(c, '2027-01-19')).assignments.length;
    expect(outcomes(data)).toEqual(['assigned', 'already_assigned']);
    process.stdout.write(`LO B14 plans on the next day: maya ${await tue(maya)}, ana ${await tue(ana)}\n`);
  });

  it('B12 also_on: a plan kept from an earlier coach is named, one archived by this coach is not', async () => {
    const [maya, ben] = await people(2);
    const old = await mealPlan(Z);
    await prisma.dailyMealPlan.update({ where: { id: old }, data: { name: 'Old coach plan', archived_at: new Date() } });
    const mine = await mealPlan();
    for (const [plan, client, by] of [[old, maya, Z], [mine, ben, K]])
      await prisma.dailyMealPlanAssignment.create({ data: { daily_meal_plan_id: plan, client_id: client, assigned_by_coach_id: by, starts_on: new Date('2027-01-01') } });
    await s.meals.archivePlan(K, mine);
    const answer = await press(s, 'meal', await mealPlan(), [maya, ben]);
    expect(answer.results.map((r) => r.also_on)).toEqual([{ name: 'Old coach plan', ends_on: null }, null]);
  });
});
