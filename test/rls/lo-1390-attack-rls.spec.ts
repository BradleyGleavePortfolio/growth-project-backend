// @ts-nocheck
/** LO lens, round 1 of #1390: what coach Kim can read out of an answer, against what stands in the database. */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { BroadcastScopeService } from '../../src/broadcasts/broadcast-scope.service';
import { BroadcastsService } from '../../src/broadcasts/broadcasts.service';
import { SegmentResolverService } from '../../src/broadcasts/segment-resolver.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { RealMealPlansService as OldMeals } from '../../src/real-meal-plans/real-meal-plans.service.old';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { WorkoutBuilderService as OldBuilder } from '../../src/workout-builder/workout-builder.service.old';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { outcomes, severalClientsApp } from '../utils/several-clients-app';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
const say = (s: string) => process.stdout.write(`LO1390 ${s}\n`);
const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 1);
const dayOf = (n: number) => new Date(T0 + n * DAY).toISOString().slice(0, 10);
const any = (n: number) => Math.floor(Math.random() * n);
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
type Told = { user_id: string; kind: string };

describe('LO 1390', () => {
  const at = (limit: number) => DB_URL.replace('connection_limit=1', `connection_limit=${limit}`);
  const prisma = new PrismaService({ datasources: { db: { url: at(10) } } });
  const single = new PrismaService({ datasources: { db: { url: at(1) } } });
  const quiet = async () => undefined;
  const rows: Told[] = [];
  const pushes: Told[] = [];
  const notes = stub<never>({
    createNotification: async (n: Told) => void rows.push(n),
    sendPush: async (n: Told) => void pushes.push(n),
    write: quiet,
    pingChat: quiet,
    emit: quiet,
  });
  const build = (db: PrismaService, old = false) => {
    const scope = new SubCoachScopeService(db);
    const meals = new (old ? OldMeals : RealMealPlansService)(db, notes);
    const builder = new (old ? OldBuilder : WorkoutBuilderService)(db, undefined, scope, notes);
    return { meals, builder, app: severalClientsApp(meals, builder) };
  };
  const big = build(prisma);
  const small = build(single);
  const [K, Z] = [randomUUID(), randomUUID()];
  const person = async (coach_id: string | null, name = 'Live person', id = randomUUID()) => {
    const role = [K, Z].includes(id) ? ('coach' as const) : ('student' as const);
    const email = `${id}@example.test`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name, role, coach_id } });
    return id;
  };
  const people = (n: number) => Promise.all(Array.from({ length: n }, () => person(K)));
  const mealPlan = async (name = 'Lean week') =>
    (await prisma.dailyMealPlan.create({ data: { coach_id: K, name } })).id;
  const workout = async (day_note?: string) => {
    const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const own = { coach_id: K, name: 'Push day', type: 'strength' as const, day_note };
    return (await prisma.workoutPlan.create({ data: { ...own, exercises: { create: bench } } })).id;
  };
  const kinds = [
    {
      kind: 'meal plan',
      plan: mealPlan,
      give: async (id: string, client_ids: string[], w = big, starts_on = '2027-01-18') =>
        (await (await w.app).post(K, `/coach/daily-meal-plans/${id}/assignments/several`, {
          client_ids,
          starts_on,
        })).data,
      one: (id: string, client_id: string, w = big) =>
        w.meals.assignPlan(K, id, { client_id, starts_on: '2027-01-18' }),
      holds: (id: string) =>
        prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id: id } }),
      archive: (id: string) => big.meals.archivePlan(K, id),
      table: Prisma.sql`"DailyMealPlan"`,
    },
    {
      kind: 'workout',
      plan: workout,
      give: async (id: string, client_ids: string[], w = big, _from?: string) =>
        (await (await w.app).post(K, `/workout-plans/${id}/assignments/several`, {
          client_ids,
          scheduled_for: '2027-01-18T12:00:00.000Z',
        })).data,
      one: (id: string, client_id: string, w = big) =>
        w.builder.assignPlan(K, id, { client_id, scheduled_for: '2027-01-18T12:00:00.000Z' }),
      holds: (id: string) =>
        prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id } }),
      archive: (id: string) => big.builder.archivePlan(K, id),
      table: Prisma.sql`"WorkoutPlan"`,
    },
  ];
  const held = <T>(sql: Prisma.Sql, ms: number, during: () => Promise<T>) => {
    let answer: Promise<T>;
    return prisma
      .$transaction(
        async (tx) => {
          await tx.$executeRaw(sql);
          answer = during();
          await wait(ms);
        },
        { timeout: 40_000 },
      )
      .then(() => answer);
  };
  const account = (id: string) => Prisma.sql`SELECT 1 FROM "User" WHERE "id" = ${id} FOR UPDATE`;
  const settle = async () => {
    await wait(700);
    return [rows.splice(0), pushes.splice(0)].map((l) => l.map((n) => n.user_id).sort());
  };

  beforeAll(async () => {
    await person(null, 'Kim', K);
    await person(null, 'Zoe', Z);
  }, 60_000);
  afterAll(async () => {
    await (await big.app).close();
    await (await small.app).close();
    await prisma.$disconnect();
    await single.$disconnect();
  });

  /** The days of [from, to] (28 days when open) on which the client has this plan, as the client's own page finds it. */
  const window = (from: number, to: number | null) =>
    Array.from({ length: (to ?? from + 27) - from + 1 }, (_, i) => from + i);

  it.each([
    [1, 30],
    [3, 30],
  ])('S1: out of the answer Kim can tell every day; at most %s rows before', async (most, rounds) => {
    const count = { already: 0, exact: 0, silent: 0, wrong: 0, page: 0, laterThough: 0 };
    for (let round = 0; round < rounds; round++) {
      const [id, ten] = [await mealPlan(), await people(10)];
      for (const client_id of ten) {
        for (let i = any(most + 1); i > 0; i--) {
          const from = any(28);
          const ends = Math.random() < 0.35 ? undefined : dayOf(from + any(12));
          await big.meals.assignPlan(K, id, { client_id, starts_on: dayOf(from), ends_on: ends });
        }
      }
      const from = any(28);
      const to = Math.random() < 0.5 ? null : from + any(14);
      const answer = (
        await (await big.app).post(K, `/coach/daily-meal-plans/${id}/assignments/several`, {
          client_ids: ten,
          starts_on: dayOf(from),
          ...(to === null ? {} : { ends_on: dayOf(to) }),
        })
      ).data;
      expect(answer.summary.failed).toBe(0);
      const stored = await kinds[0].holds(id);
      for (const r of answer.results) {
        const own = stored.filter((s) => s.client_id === r.client_id);
        const days = (s: { starts_on: Date; ends_on: Date | null }) => [
          s.starts_on.toISOString().slice(0, 10),
          s.ends_on ? s.ends_on.toISOString().slice(0, 10) : null,
        ];
        const named = own.find((s) => 'id' in s && s.id === r.assignment_id);
        if (r.status === 'already_assigned') {
          count.already++;
          expect(Object.keys(r).sort()).toEqual(['also_on', 'assignment_id', 'client_id', 'held', 'status']);
          expect([r.held?.starts_on, r.held?.ends_on]).toEqual(days(stub(named)));
        } else expect(r).not.toHaveProperty('held');
        const [a, b] = r.held ? [r.held.starts_on, r.held.ends_on] : [dayOf(from), to === null ? null : dayOf(to)];
        const said = window(from, to).filter((d) => a <= dayOf(d) && (b === null || b >= dayOf(d)));
        const truth = window(from, to).filter((d) =>
          own.some((s) => {
            const [x, y] = days(stub(s));
            return stub<string>(x) <= dayOf(d) && (y === null || y >= dayOf(d));
          }),
        );
        if (said.some((d) => !truth.includes(d))) count.wrong++;
        else if (said.length === truth.length) count.exact++;
        else count.silent++;
        if (r.held && r.held.starts_on > dayOf(from) && truth.includes(from)) count.laterThough++;
        if (round < 6) {
          const d = window(from, to)[any(window(from, to).length)];
          const seen = await big.meals.getTodayForClient(r.client_id, dayOf(d));
          expect(seen.assignments.length > 0).toBe(truth.includes(d));
          count.page++;
        }
      }
    }
    say(`S1 rows<=${most}: ${JSON.stringify(count)}`);
    expect(count.wrong).toBe(0);
    if (most === 1) expect(count.silent).toBe(0);
  }, 240_000);

  it('S2: two rows without an end: which start does Kim read', async () => {
    const [id, thirty] = [await mealPlan(), await people(30)];
    for (const client_id of thirty) {
      await big.meals.assignPlan(K, id, { client_id, starts_on: '2027-01-04' });
      await big.meals.assignPlan(K, id, { client_id, starts_on: '2027-02-01' });
    }
    const { results } = await kinds[0].give(id, thirty);
    const starts = results.map((r) => r.held?.starts_on);
    say(`S2 from 4 Jan: ${starts.filter((s) => s === '2027-01-04').length}, from 1 Feb: ${starts.filter((s) => s === '2027-02-01').length}`);
    const again = await kinds[0].give(id, thirty);
    expect(again.results).toEqual(results);
  }, 60_000);

  it('S3: ten clients, three have it already: the answer in the order asked, seven notices', async () => {
    const [id, ten] = [await mealPlan(), await people(10)];
    await big.meals.assignPlan(K, id, { client_id: ten[2], starts_on: '2027-01-11', ends_on: '2027-01-18' });
    await big.meals.assignPlan(K, id, { client_id: ten[5], starts_on: '2027-01-01' });
    await big.meals.assignPlan(K, id, { client_id: ten[8], starts_on: '2027-01-25', ends_on: '2027-01-31' });
    await settle();
    const { results, summary } = await kinds[0].give(id, ten);
    expect(results.map((r) => r.client_id)).toEqual(ten);
    expect(summary).toEqual({ total: 10, assigned: 7, already_assigned: 3, failed: 0 });
    const days = results.map((r) => r.held && [r.held.starts_on, r.held.ends_on]);
    const no = undefined;
    expect(days).toEqual([no, no, ['2027-01-11', '2027-01-18'], no, no, ['2027-01-01', null], no, no, ['2027-01-25', '2027-01-31'], no]);
    const seven = ten.filter((_, i) => ![2, 5, 8].includes(i)).sort();
    expect(await settle()).toEqual([seven, seven]);
    const gym = await workout('Slow on the way down.');
    await big.builder.assignPlan(K, gym, { client_id: ten[2], scheduled_for: '2027-01-18T12:00:00.000Z' });
    const w = await kinds[1].give(gym, ten);
    expect(w.results.map((r) => Object.keys(r).sort().join())).toEqual(ten.map(() => 'assignment_id,client_id,status'));
    const notes = await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: gym } });
    expect(notes.map((n) => n.client_note)).toEqual(ten.map(() => 'Slow on the way down.'));
    await settle();
  }, 60_000);

  it.each(kinds)('S4: $kind: held for 8 seconds in the middle of ten, on a server with one connection', async (k) => {
    const [id, ten] = [await k.plan(), await people(10)];
    await settle();
    const t = Date.now();
    let took = 0;
    const answer = await held(account(ten[4]), 8000, () =>
      k.give(id, ten, small).then((a) => ((took = Date.now() - t), a)),
    );
    say(`S4 ${k.kind}: ${took} ms ${outcomes(answer).join(' ')}`);
    expect(outcomes(answer)).toEqual(ten.map((_, i) => (i === 4 ? 'failed:assign_failed' : 'assigned')));
    expect(await settle()).toEqual([1, 2].map(() => ten.filter((_, i) => i !== 4).sort()));
    const look = await single.$queryRaw`SELECT current_setting('lock_timeout') AS "limit"`;
    expect(look).toEqual([{ limit: '0' }]);
    const again = await k.give(id, ten, small);
    expect(outcomes(again)).toEqual(ten.map((_, i) => (i === 4 ? 'assigned' : 'already_assigned')));
    expect(await settle()).toEqual([[ten[4]], [ten[4]]]);
  }, 90_000);

  it.each(kinds)('S5: $kind: two presses meet while one client is held for 8 seconds', async (k) => {
    const [id, six] = [await k.plan(), await people(6)];
    const [a, b] = await held(account(six[2]), 8000, () => Promise.all([k.give(id, six), k.give(id, six)]));
    say(`S5 ${k.kind}: ${outcomes(a).join(' ')} | ${outcomes(b).join(' ')}`);
    const got = (await k.holds(id)).map((r) => r.client_id).sort();
    expect(new Set(got).size).toBe(got.length);
    const all = [...a.results, ...b.results];
    for (const c of six) {
      const mine = all.filter((r) => r.client_id === c);
      expect(mine.filter((r) => r.status === 'assigned')).toHaveLength(got.includes(c) ? 1 : 0);
      if (c !== six[2]) expect(mine.map((r) => r.status).sort()).toEqual(['already_assigned', 'assigned']);
    }
    await settle();
  }, 60_000);

  it.each(kinds)('S6: $kind: the plan itself is held for 7 seconds', async (k) => {
    const [id, three] = [await k.plan(), await people(3)];
    const sql = Prisma.sql`SELECT 1 FROM ${k.table} WHERE "id" = ${id} FOR UPDATE`;
    const answer = await held(sql, 7000, () => k.give(id, three));
    say(`S6 ${k.kind}: ${outcomes(answer).join(' ')}`);
    await k.give(id, three);
    expect((await k.holds(id)).map((r) => r.client_id).sort()).toEqual([...three].sort());
    await settle();
  }, 60_000);

  it.each(kinds)('S7: $kind: archived at any moment of a press for 12', async (k) => {
    let [cut, late] = [0, 0];
    for (let round = 0; round < 20; round++) {
      const [id, twelve] = [await k.plan(), await people(12)];
      const press = k.give(id, twelve);
      await wait(any(130));
      await k.archive(id);
      const archivedAt = Date.now();
      const answer = await press;
      if (answer.results === undefined) continue; // a 404: archived before the first look
      const [ids, given] = [
        (await k.holds(id)).map((r) => r.client_id).sort(),
        answer.results.filter((r) => r.status === 'assigned').map((r) => r.client_id),
      ];
      expect([...given].sort()).toEqual(ids);
      const seq = outcomes(answer).join(' ');
      expect(seq).toMatch(/^(assigned ?)*(failed:assign_failed ?)*$/);
      if (seq.includes('failed')) cut++;
      const told = (await settle())[0].filter((u) => twelve.includes(u));
      expect([...new Set(told)].sort()).toEqual(ids);
      late += Date.now() - archivedAt > 60_000 ? 1 : 0;
      if (seq.includes('failed')) {
        const next = await k.give(id, twelve);
        expect(next.results).toBeUndefined();
      }
    }
    say(`S7 ${k.kind}: cut in the middle in ${cut} of 20 rounds`);
    expect(late).toBe(0);
  }, 120_000);

  it.each(kinds)('S8: $kind: 50 clients, five presses, and the same again', async (k) => {
    const statements: string[] = [];
    const db = new PrismaService(
      stub({ datasources: { db: { url: at(8) } }, log: [{ emit: 'event', level: 'query' }] }),
    );
    stub<{ $on: (e: string, f: (q: { query: string }) => void) => void }>(db).$on('query', (q) => statements.push(q.query));
    const both = [build(db, true), build(db)];
    const [first, second, n] = [[[], []], [[], []], [0, 0]];
    for (let i = 0; i < 9; i++) {
      for (const j of i % 2 ? [0, 1] : [1, 0]) {
        const [id, fifty] = [await k.plan(), await people(50)];
        statements.length = 0;
        let t = Date.now();
        expect((await k.give(id, fifty, both[j])).summary.assigned).toBe(50);
        first[j].push(Date.now() - t);
        n[j] = statements.length;
        await wait(400);
        t = Date.now();
        expect((await k.give(id, fifty, both[j])).summary.already_assigned).toBe(50);
        second[j].push(Date.now() - t);
        await wait(200);
      }
    }
    const mid = (l) => [...l].sort((x, y) => x - y)[4];
    say(`S8 ${k.kind}: main ${mid(first[0])} ms (${n[0]} statements), head ${mid(first[1])} ms (${n[1]}); again main ${mid(second[0])}, head ${mid(second[1])}; all ${JSON.stringify(first)}`);
    const w = { app: Promise.all(both.map((x) => x.app)).then((l) => ({ close: () => Promise.all(l.map((x) => x.close())) })) };
    await settle();
    await (await w.app).close();
    await db.$disconnect();
  }, 120_000);

  it('S9: twelve messages, clients who come and go: the list, the read by id and the same key again say the same', async () => {
    const flag = process.env.FEATURE_COACH_BROADCASTS;
    process.env.FEATURE_COACH_BROADCASTS = 'true';
    const scope = new SubCoachScopeService(prisma);
    const scopes = new BroadcastScopeService(scope, prisma);
    const service = new BroadcastsService(prisma, scopes, new SegmentResolverService(prisma), stub({}), notes);
    const [stays, ...eight] = await people(9);
    const some = () => eight.filter(() => Math.random() < 0.4);
    const make = () => {
      const rules: object[] = [{ field: 'client', op: 'in', values: [stays, ...some()] }];
      if (Math.random() < 0.5) rules.push({ field: 'tag', op: 'in', values: ['morning', 'deadbeef'] });
      if (Math.random() < 0.5) rules.push({ field: 'client', op: 'in', values: [stays, ...some()] });
      const exclude_client_ids = some();
      return { match: 'any', rules, ...(Math.random() < 0.8 ? { exclude_client_ids } : {}) };
    };
    const send_at = new Date(Date.now() + 5 * DAY).toISOString();
    const sent = Array.from({ length: 12 }, (_, i) => ({
      key: `k${i}`,
      dto: { body: 'Hi', timezone: 'UTC', send_at, segment: make() },
    }));
    const ids: string[] = [];
    for (const m of sent) ids.push((await service.create(K, m.dto, m.key)).id);
    const before = await prisma.coachBroadcast.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
    const states = [
      { archived_at: new Date() },
      { archived_at: null },
      { coach_id: Z },
      { coach_id: null },
      { coach_id: K },
      { deleted_at: new Date() },
      { deleted_at: null },
    ];
    let hidden = 0;
    for (let step = 0; step < 40; step++) {
      await prisma.user.update({ where: { id: eight[any(8)] }, data: states[any(7)] });
      const users = await prisma.user.findMany({ where: { id: { in: eight } } });
      const kims = new Set(users.filter((u) => u.coach_id === K).map((u) => u.id));
      const listed = new Set([stays, ...users.filter((u) => u.coach_id === K && !u.archived_at && !u.deleted_at).map((u) => u.id)]);
      const want = sent.map(({ dto: { segment: s } }) => ({
        ...s,
        rules: s.rules.map((r) => {
          const { field, values } = stub<{ field: string; values: string[] }>(r);
          return field === 'client' ? { ...r, values: values.filter((v) => listed.has(v)) } : r;
        }),
        ...(s.exclude_client_ids ? { exclude_client_ids: s.exclude_client_ids.filter((v) => kims.has(v)) } : {}),
      }));
      const { items } = await service.list(K, { limit: 50 });
      const list = ids.map((id) => items.find((m) => m.id === id)?.segment);
      const one = await Promise.all(ids.map(async (id) => (await service.get(K, id)).segment));
      const same = await Promise.all(sent.map(async (m) => (await service.create(K, m.dto, m.key)).segment));
      expect(list).toEqual(want);
      expect(one).toEqual(want);
      expect(same).toEqual(want);
      if (JSON.stringify(want) !== JSON.stringify(sent.map((m) => m.dto.segment))) hidden++;
    }
    say(`S9: 40 states, something left out of the read in ${hidden}`);
    const after = await prisma.coachBroadcast.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
    expect(after).toEqual(before);
    process.env.FEATURE_COACH_BROADCASTS = flag ?? '';
  }, 120_000);

  it.each(kinds)('S10: $kind: the route for one while the client is held for 6.5 seconds, and on an archived plan', async (k) => {
    const [id, [ana]] = [await k.plan(), await people(1)];
    const start = Date.now();
    const what = await held(account(ana), 6500, () =>
      k.one(id, ana, small).then(
        (r) => `given: ${Object.keys(r).sort().join()}`,
        (e) => `refused: ${e.code ?? e.message}`,
      ),
    );
    const took = Math.round((Date.now() - start) / 500) / 2;
    await k.archive(id);
    const gone = await k.one(id, ana, small).then(() => 'given', (e) => `refused: ${e.message}`);
    say(`S10 ${k.kind}: ${took} s, ${what}; rows ${(await k.holds(id)).length}; archived: ${gone}`);
    await settle();
  }, 30_000);

  it('S11: the plan this week and next week, given for each week on its own: what Kim reads from Saturday on', async () => {
    const [id, [ana]] = [await mealPlan(), await people(1)];
    await big.meals.assignPlan(K, id, { client_id: ana, starts_on: '2027-01-11', ends_on: '2027-01-17' });
    await big.meals.assignPlan(K, id, { client_id: ana, starts_on: '2027-01-18', ends_on: '2027-01-24' });
    const [r] = (await kinds[0].give(id, [ana], big, '2027-01-16')).results;
    const today = await big.meals.getTodayForClient(ana, '2027-01-16');
    say(`S11: ${r.status} ${JSON.stringify(r.held)}; on 16 Jan the client sees ${today.assignments.length}`);
  });
});
