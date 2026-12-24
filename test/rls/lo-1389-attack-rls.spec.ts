/** LO lens attack on SEVERAL-CLIENTS-BE, live. Made-up people. Never merge. */
import { randomUUID } from 'crypto';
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
  const broadcasts = new BroadcastsService(prisma, scopes, segments, stub({}), notes);
  return { prisma, sql, news, meals, builder, broadcasts, app: severalClientsApp(meals, builder) };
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

  it('A1 meal plan: one and several leave the same row and the same notices', async () => {
    const [id, [a, b]] = [await mealPlan(), await people(2)];
    const app = await s.app;
    s.news.length = 0;
    const r1 = await app.post<any>(K, `/coach/daily-meal-plans/${id}/assignments`, { client_id: a, starts_on: MON, ends_on: SUN });
    await wait(300);
    const n1 = s.news.splice(0);
    await press(s, 'meal', id, [b]);
    await wait(300);
    const n2 = s.news.splice(0);
    const rows = await prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id: id } });
    const [ra, rb] = [a, b].map((c) => rows.find((r: any) => r.client_id === c));
    expect(r1.status).toBe(201);
    const strip = (r: any) => ({ ...r, id: 0, client_id: 0, created_at: 0 });
    expect(strip(rb)).toEqual(strip(ra));
    const swap = (n: any[], c: string, r: any) => JSON.parse(JSON.stringify(n).split(c).join('C').split(r.id).join('A'));
    expect(n1).toHaveLength(2);
    expect(swap(n2, b, rb)).toEqual(swap(n1, a, ra));
  });

  it('A1 workout: one and several leave the same row, copy and notices; a date and its noon are one day', async () => {
    const [id, [a, b]] = [await workout(), await people(2)];
    const app = await s.app;
    s.news.length = 0;
    const r1 = await app.post<any>(K, `/workout-plans/${id}/assignments`, { client_id: a, scheduled_for: MON, scheduled_time: '07:30' }, 'a1b2c3d4-0000-4000-8000-00000000000a');
    await wait(300);
    const n1 = s.news.splice(0);
    await press(s, 'workout', id, [b]);
    await wait(300);
    const n2 = s.news.splice(0);
    expect(r1.status).toBe(201);
    const rows = await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id }, include: { snapshot: true } });
    const [ra, rb] = [a, b].map((c) => rows.find((r: any) => r.client_id === c));
    const strip = (r: any) => ({ ...r, id: 0, client_id: 0, created_at: 0, updated_at: 0, snapshot: { ...r.snapshot, id: 0, assignment_id: 0, created_at: 0 } });
    expect(strip(rb)).toEqual(strip(ra));
    const swap = (n: any[], c: string, r: any) => JSON.parse(JSON.stringify(n).split(c).join('C').split(r.id).join('A'));
    expect(n1).toHaveLength(2);
    expect(swap(n2, b, rb)).toEqual(swap(n1, a, ra));
    const noon = await app.post(K, `/workout-plans/${id}/assignments/several`, { client_ids: [a, b], scheduled_for: `${MON}T23:59:00.000Z` });
    expect(outcomes(noon.data)).toEqual(['already_assigned', 'already_assigned']);
    expect(noon.data.results[0].assignment_id).toBe(ra.id);
  });

  it('A2 a server with a single database connection still gives to several (no read outside the transaction)', async () => {
    const five = await people(5);
    for (const client_id of five.slice(0, 3))
      await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id } });
    const start = Date.now();
    expect((await press(one, 'meal', await mealPlan(), five)).summary).toMatchObject({ assigned: 5, failed: 0 });
    expect((await press(one, 'workout', await workout(), five)).summary).toMatchObject({ assigned: 5, failed: 0 });
    expect((await press(one, 'workout', await workout(S), five, MON, S)).summary).toMatchObject({ assigned: 3, failed: 2 });
    expect(Date.now() - start).toBeLessThan(8000);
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
        if (!['archived', 'sub', 'coach'].includes(what)) expect([what, got.looked]).toEqual([what, 0]);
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

  it('A5 one client whose copy cannot be written: nothing of that client is left, the others have it, a second press heals only that one', async () => {
    const [id, [maya, ben, ana]] = [await workout(), await people(3)];
    await prisma.$executeRawUnsafe(`CREATE FUNCTION lo_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF EXISTS (SELECT 1 FROM "ClientWorkoutAssignment" WHERE id = NEW.assignment_id AND client_id = '${ben}') THEN RAISE EXCEPTION 'lo boom'; END IF; RETURN NEW; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER lo_boom BEFORE INSERT ON "ClientWorkoutAssignmentSnapshot" FOR EACH ROW EXECUTE FUNCTION lo_boom()`);
    s.news.length = 0;
    const first = await press(s, 'workout', id, [maya, ben, ana]);
    await wait(300);
    await prisma.$executeRawUnsafe(`DROP TRIGGER lo_boom ON "ClientWorkoutAssignmentSnapshot"`);
    expect(outcomes(first)).toEqual(['assigned', 'failed:assign_failed', 'assigned']);
    const holders = async () => (await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id } })).map((r: any) => r.client_id).sort();
    expect(await holders()).toEqual([maya, ana].sort());
    expect(s.news.filter((n) => n[0] === 'push').map((n) => n[1].user_id).sort()).toEqual([maya, ana].sort());
    s.news.length = 0;
    expect(outcomes(await press(s, 'workout', id, [maya, ben, ana]))).toEqual(['already_assigned', 'assigned', 'already_assigned']);
    await wait(300);
    expect(s.news.filter((n) => n[0] === 'push').map((n) => n[1].user_id)).toEqual([ben]);
    expect(await holders()).toEqual([maya, ben, ana].sort());
  });

  it('A7 list: an archived client picked in one message is left out of the exclusions of another one', async () => {
    const [maya, omar] = await people(2);
    const base = { body: 'Hi', timezone: 'UTC', status: 'draft' };
    const a: any = await s.broadcasts.create(K, { ...base, segment: { rules: [], exclude_client_ids: [omar] } }, '');
    const b: any = await s.broadcasts.create(K, { ...base, segment: { rules: [{ field: 'client', op: 'in', values: [maya, omar] }] } }, '');
    await prisma.user.update({ where: { id: omar }, data: { archived_at: new Date() } });
    const read: any = await s.broadcasts.get(K, a.id);
    const list: any = await s.broadcasts.list(K, { limit: 50 });
    const listed = list.items.find((i: any) => i.id === a.id);
    process.stdout.write(`LO A7 get=${JSON.stringify(read.segment.exclude_client_ids.length)} list=${JSON.stringify(listed.segment.exclude_client_ids.length)} b=${list.items.find((i: any) => i.id === b.id).segment.rules[0].values.length}\n`);
    expect(listed.segment).toEqual(read.segment);
  });

  it.each(['meal', 'workout'] as const)('A8 %s: two servers, the same client at the same moment, 25 rounds: one row, one notice', async (kind) => {
    const [id, all] = [kind === 'meal' ? await mealPlan() : await workout(), await people(25)];
    s.news.length = t.news.length = 0;
    for (const c of all) {
      const [x, y] = await Promise.all([press(s, kind, id, [c]), press(t, kind, id, [c])]);
      expect([...outcomes(x), ...outcomes(y)].sort()).toEqual(['already_assigned', 'assigned']);
      expect(x.results[0].assignment_id).toBe(y.results[0].assignment_id);
    }
    await wait(500);
    const pushes = [...s.news, ...t.news].filter((n) => n[0] === 'push').map((n) => n[1].user_id);
    expect(pushes.sort()).toEqual([...all].sort());
  });

  it.each(['meal', 'workout'] as const)('A9 %s: how many statements 50 clients take', async (kind) => {
    const [id, all] = [kind === 'meal' ? await mealPlan() : await workout(), await people(50)];
    s.sql.length = 0;
    const start = Date.now();
    await press(s, kind, id, all);
    const took = Date.now() - start;
    await wait(1500);
    process.stdout.write(`LO A9 ${kind}: ${s.sql.length} statements in all, ${took} ms\n`);
    s.sql.length = 0;
    await press(s, kind, id, all);
    process.stdout.write(`LO A9 ${kind} again: ${s.sql.length} statements\n`);
    expect(took).toBeLessThan(5000);
  });

  it('A11 a coach who saves the audience as it was read: refused when all have left, and a picked client who is away for now is dropped', async () => {
    const [maya, omar] = await people(2);
    const segment = { rules: [{ field: 'client', op: 'in', values: [maya, omar] }] };
    const recurrence = { freq: 'daily', local_time: '15:00' };
    const input = { body: 'Hi', timezone: 'UTC', recurrence };
    const { id }: any = await s.broadcasts.create(K, { ...input, segment }, '');
    await prisma.user.update({ where: { id: omar }, data: { archived_at: new Date() } });
    const read: any = await s.broadcasts.get(K, id);
    await s.broadcasts.update(K, id, { ...input, body: 'Hi again', segment: read.segment });
    await prisma.user.update({ where: { id: omar }, data: { archived_at: null } });
    const row = await prisma.coachBroadcast.findUniqueOrThrow({ where: { id } });
    process.stdout.write(`LO A11 stored picks after an edit: ${row.segment.rules[0].values.length} of 2\n`);
    await prisma.user.updateMany({ where: { id: { in: [maya, omar] } }, data: { coach_id: Z } });
    const empty: any = await s.broadcasts.get(K, id);
    const said = await s.broadcasts.update(K, id, { ...input, segment: empty.segment }).catch((e: any) => e.getResponse());
    process.stdout.write(`LO A11 ${JSON.stringify(said)}\n`);
    expect(said).toMatchObject({ code: 'broadcast.segment_invalid' });
  });
});
