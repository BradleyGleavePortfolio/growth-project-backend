/** LS lens, round 1, #1390: attacks on a real Postgres. Made-up people. Never merge. */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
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
const [given, has, failed] = ['assigned', 'already_assigned', 'failed:assign_failed'];
const say = (s: string) => process.stdout.write(`LS1390 ${s}\n`);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const iso = (n: number) => new Date(Date.UTC(2027, 0, 1 + n)).toISOString().slice(0, 10);
const rnd = (n: number) => Math.floor(Math.random() * n);
/** The same words whatever order Postgres keeps the keys in. */
const flat = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );

(DB_URL ? describe : describe.skip)('LS1390 attacks', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  let statements = 0;
  const prisma = new PrismaService({
    datasources: { db: { url } },
    log: [{ emit: 'event', level: 'query' }],
  });
  (prisma as unknown as { $on(e: string, f: () => void): void }).$on('query', () => {
    statements += 1;
  });
  const single = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const scope = new SubCoachScopeService(prisma);
  const quiet = async () => undefined;
  const news: Array<{ user_id: string; at: number; kind: string }> = [];
  const teller = {
    createNotification: async (a: { user_id: string; kind: string }) =>
      void news.push({ user_id: a.user_id, kind: a.kind, at: Date.now() }),
    sendPush: quiet,
    write: quiet,
    pingChat: quiet,
    emit: quiet,
  };
  const silent = stub<never>(teller);
  const meals = new RealMealPlansService(prisma, silent);
  const builder = new WorkoutBuilderService(prisma, undefined, scope, silent);
  const app = severalClientsApp(meals, builder);
  const app1 = severalClientsApp(
    new RealMealPlansService(single, silent),
    new WorkoutBuilderService(single, undefined, new SubCoachScopeService(single), silent),
  );
  const [K, Z, S] = Array.from({ length: 3 }, () => randomUUID());
  const person = async (coach_id: string | null, id = randomUUID()) => {
    const role = [K, Z, S].includes(id) ? ('coach' as const) : ('student' as const);
    const email = `${id}@example.test`;
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'Live person', role, coach_id },
    });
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
  const press = async (path: string, body: object, on = app) =>
    (await (await on).post(K, `${path}/assignments/several`, body)).data;
  const giveMeal = (id: string, client_ids: string[], from = iso(20), ends_on?: string, on = app) =>
    press(`/coach/daily-meal-plans/${id}`, { client_ids, starts_on: from, ends_on }, on);
  const giveWorkout = (
    id: string,
    client_ids: string[],
    day = iso(20),
    _to?: string,
    on = app,
  ) =>
    press(`/workout-plans/${id}`, { client_ids, scheduled_for: `${day}T12:00:00.000Z` }, on);
  const mealRows = (daily_meal_plan_id: string) =>
    prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id } });
  const workoutRows = (workout_plan_id: string) =>
    prisma.clientWorkoutAssignment.findMany({
      where: { workout_plan_id },
      include: { snapshot: true },
    });
  const each = [
    { kind: 'meal', plan: () => mealPlan(), give: giveMeal, rows: mealRows, by: meals },
    { kind: 'workout', plan: () => workout(), give: giveWorkout, rows: workoutRows, by: builder },
  ];
  /** Another connection holds these for `ms`; resolves once it holds them. */
  const hold = async (sqls: Prisma.Sql[], ms: number) => {
    let ready = () => undefined as void;
    const held = new Promise<void>((r) => (ready = () => r()));
    const done = prisma.$transaction(
      async (tx) => {
        for (const s of sqls) await tx.$executeRaw(s);
        ready();
        await sleep(ms);
      },
      { timeout: 60_000 },
    );
    await held;
    return { done };
  };
  const account = (id: string) => Prisma.sql`SELECT 1 FROM "User" WHERE "id" = ${id} FOR UPDATE`;

  beforeAll(async () => {
    await person(null, K);
    await person(null, Z);
    await person(K, S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
  }, 60_000);
  afterAll(async () => {
    await (await app).close();
    await (await app1).close();
    await prisma.$disconnect();
    await single.$disconnect();
  });

  it('A1 held: 400 random clients with 0 to 5 rows of the plan and rows of another one: id and days are of one row, the one that ends last', async () => {
    const [id, other] = [await mealPlan(), await mealPlan('Other')];
    let already = 0;
    let gaps = 0;
    let both = 0;
    for (let round = 0; round < 8; round++) {
      const fifty = await people(50);
      const data = fifty.flatMap((client_id) =>
        Array.from({ length: rnd(6) }, () => {
          const from = rnd(30);
          const to = rnd(5) === 0 ? null : from + rnd(6);
          return {
            client_id,
            daily_meal_plan_id: rnd(3) === 0 ? other : id,
            assigned_by_coach_id: K,
            starts_on: new Date(iso(from)),
            ends_on: to === null ? null : new Date(iso(to)),
          };
        }),
      );
      await prisma.dailyMealPlanAssignment.createMany({ data });
      const from = rnd(30);
      const to = rnd(3) === 0 ? undefined : from + rnd(8);
      const before = await prisma.dailyMealPlanAssignment.findMany({
        where: { client_id: { in: fifty } },
      });
      const { results } = await giveMeal(id, fifty, iso(from), to === undefined ? to : iso(to));
      for (const r of results) {
        const d = (x: Date | null) => (x ? x.toISOString().slice(0, 10) : null);
        const over = before
          .filter((a) => a.client_id === r.client_id)
          .filter((a) => (to === undefined || d(a.starts_on)! <= iso(to)))
          .filter((a) => a.ends_on === null || d(a.ends_on)! >= iso(from));
        const mine = over.filter((a) => a.daily_meal_plan_id === id);
        const theirs = over.filter((a) => a.daily_meal_plan_id === other);
        const lastOf = (l: typeof over) =>
          [...l].sort((x, y) => {
            const [a, b] = [d(x.ends_on) ?? '9999', d(y.ends_on) ?? '9999'];
            return a === b ? (x.id < y.id ? -1 : 1) : a < b ? 1 : -1;
          })[0];
        if (mine.length === 0) {
          expect(r.status).toBe(given);
          expect(r).not.toHaveProperty('held');
        } else {
          already += 1;
          if (mine.length > 1) gaps += 1;
          if (theirs.length) both += 1;
          const row = lastOf(mine);
          expect(r).toMatchObject({
            status: has,
            assignment_id: row.id,
            held: { starts_on: d(row.starts_on), ends_on: d(row.ends_on) },
          });
        }
        expect(r.also_on ?? null).toEqual(
          theirs.length ? { name: 'Other', ends_on: d(lastOf(theirs).ends_on) } : null,
        );
      }
    }
    say(`A1 already=${already} with several rows=${gaps} beside another plan=${both}`);
    expect(Math.min(already, gaps, both)).toBeGreaterThan(20);
  }, 120_000);

  it.each(each)('A2 $kind: two presses with the same 20 while one client is held 7 s: nobody who was served reads failed in both, one row and one notice each', async (k) => {
    const [id, twenty] = [await k.plan(), await people(20)];
    news.length = 0;
    const h = await hold([account(twenty[9])], 7_000);
    const [a, b] = await Promise.all([k.give(id, twenty), k.give(id, twenty)]);
    await h.done;
    const rows = await k.rows(id);
    const [x, y] = [outcomes(a), outcomes(b)];
    say(`A2 ${k.kind} held one: first=${x[9]} second=${y[9]} rows=${rows.length}`);
    twenty.forEach((c, i) => {
      const mine = rows.filter((r) => r.client_id === c).length;
      const assigned = [x[i], y[i]].filter((s) => s === given).length;
      expect([i, mine]).toEqual([i, assigned]);
      if (i !== 9) expect([x[i], y[i]].sort()).toEqual([has, given].sort());
    });
    const again = await k.give(id, twenty);
    expect(again.summary.failed).toBe(0);
    await sleep(300);
    expect((await k.rows(id)).length).toBe(20);
    for (const c of twenty) expect(news.filter((n) => n.user_id === c)).toHaveLength(1);
  }, 60_000);

  it.each(each)("A3 $kind: the coach's own row held 12 s: what four clients read, and the press after it", async (k) => {
    const [id, four] = [await k.plan(), await people(4)];
    const h = await hold([account(K)], 12_000);
    const t = Date.now();
    const answer = await k.give(id, four);
    say(`A3 ${k.kind} coach row held 12 s: ${outcomes(answer)} after ${Date.now() - t} ms`);
    await h.done;
    const rows = (await k.rows(id)).map((r) => r.client_id).sort();
    expect(rows).toEqual(
      answer.results.filter((r) => r.status === given).map((r) => r.client_id).sort(),
    );
    expect((await k.give(id, four)).summary.failed).toBe(0);
  }, 60_000);

  it('A11 a client whose account is held while somebody else queues for it: how long one client can cost', async () => {
    const [id, [a, b]] = [await mealPlan(), await people(2)];
    const h = await hold([account(a)], 13_000);
    const queued = prisma.user.update({ where: { id: a }, data: { name: 'Queued' } });
    await sleep(300);
    const t = Date.now();
    const out = outcomes(await giveMeal(id, [a, b]));
    say(`A11 queue: ${out} after ${Date.now() - t} ms`);
    await h.done;
    await queued;
    const key = `${id}:${b}`;
    const pair = Prisma.sql`SELECT pg_advisory_xact_lock(${0x47495645}::int4, hashtext(${key}))`;
    const id2 = id;
    await prisma.dailyMealPlanAssignment.deleteMany({ where: { daily_meal_plan_id: id2 } });
    const [h1, h2] = [await hold([pair], 4_500), await hold([account(b)], 12_000)];
    const t2 = Date.now();
    const out2 = outcomes(await giveMeal(id2, [b, a]));
    say(`A11 pair then account: ${out2} after ${Date.now() - t2} ms`);
    await Promise.all([h1.done, h2.done]);
  }, 60_000);

  it.each(each)('A4 $kind: archived while the write waits for the row of the coach: is a row written after the plan is gone?', async (k) => {
    const [id, two] = [await k.plan(), await people(2)];
    news.length = 0;
    const h = await hold([account(K)], 3_000);
    const answer = k.give(id, two);
    await sleep(1_000);
    await k.by.archivePlan(K, id);
    const gone = Date.now();
    const out = outcomes(await answer);
    await h.done;
    await sleep(300);
    const rows = await k.rows(id);
    say(`A4 ${k.kind} ${out} rows=${rows.length} told after the archive=${news.filter((n) => two.includes(n.user_id) && n.at > gone).length}`);
    expect(rows).toHaveLength(out.filter((o) => o === given).length);
    expect(out[1]).toBe(failed);
  }, 60_000);

  it.each(each)('A5 $kind: an archive and a press of 15 at the same moment, 25 rounds: who is told after the archive has answered', async (k) => {
    let late = 0;
    let most = 0;
    let served = 0;
    for (let i = 0; i < 25; i++) {
      const [id, some] = [await k.plan(), await people(15)];
      news.length = 0;
      const answer = k.give(id, some);
      await sleep(10 + rnd(90));
      await k.by.archivePlan(K, id);
      const gone = Date.now();
      const out = outcomes(await answer).filter((o) => o === given || o === failed);
      if (out.length < 15) continue; // archived before the first look: the whole press is a 404
      const n = out.filter((o) => o === given).length;
      served += n;
      expect(await k.rows(id)).toHaveLength(n);
      // Served first, then failed, never one after a failed one.
      expect(out).toEqual([...Array(n).fill(given), ...Array(15 - n).fill(failed)]);
      await sleep(60);
      const after = news.filter((x) => some.includes(x.user_id) && x.at > gone + 1).length;
      if (after) late += 1;
      most = Math.max(most, after);
      expect(news.filter((x) => some.includes(x.user_id) && x.kind !== 'meal_plan_updated').length).toBeLessThanOrEqual(n);
    }
    say(`A5 ${k.kind} rounds with a notice after the archive=${late} most in one round=${most} served in all=${served}`);
    expect(most).toBeLessThanOrEqual(2);
  }, 120_000);

  it('A6 one connection only: a press that fails on a held client leaves no limit on it; the route for one then waits 7 s and gives', async () => {
    const [id, [a, b]] = [await mealPlan(), await people(2)];
    const h = await hold([account(a)], 6_500);
    expect(outcomes(await giveMeal(id, [a, b], iso(20), undefined, app1))).toEqual([failed, given]);
    await h.done;
    const left = await single.$queryRaw`SELECT current_setting('lock_timeout') AS l`;
    expect(left).toEqual([{ l: '0' }]);
    const h2 = await hold([account(a)], 7_000);
    const t = Date.now();
    const one = await (await app1).post(K, `/coach/daily-meal-plans/${id}/assignments`, {
      client_id: a,
      starts_on: iso(20),
    });
    say(`A6 the route for one waited ${Date.now() - t} ms, status ${one.status}`);
    expect(one.status).toBe(201);
    expect(Date.now() - t).toBeGreaterThan(6_000);
    await h2.done;
    // Two pressing at the same moment through one connection: both get through.
    const [id2, fifty] = [await mealPlan(), await people(50)];
    const both = await Promise.all([1, 2].map(() => giveMeal(id2, fifty, iso(20), undefined, app1)));
    expect(both.map((x) => x.summary.failed)).toEqual([0, 0]);
    expect(await mealRows(id2)).toHaveLength(50);
  }, 60_000);

  it('A7 the note of a workout (#1386) reaches each of several, also when it changes in between', async () => {
    const [id, five] = [await workout('Slow on the way down'), await people(5)];
    await giveWorkout(id, five.slice(0, 3));
    await prisma.workoutPlan.update({ where: { id }, data: { day_note: 'Belt on' } });
    await giveWorkout(id, five);
    const notes = new Map((await workoutRows(id)).map((r) => [r.client_id, r.client_note]));
    expect(five.map((c) => notes.get(c))).toEqual([
      ...Array(3).fill('Slow on the way down'),
      ...Array(2).fill('Belt on'),
    ]);
  });

  it.each(each)('A8 $kind: 50 clients: statements and time, first press and second press', async (k) => {
    for (let i = 0; i < 3; i++) {
      const [id, fifty] = [await k.plan(), await people(50)];
      const out: string[] = [];
      for (const label of ['first', 'again']) {
        await sleep(400);
        statements = 0;
        const t = Date.now();
        await k.give(id, fifty);
        const ms = Date.now() - t;
        await sleep(400);
        out.push(`${label} ${ms} ms ${statements} statements`);
      }
      say(`A8 ${k.kind} ${out.join(', ')}`);
    }
  }, 60_000);

  describe('messages', () => {
    const scopes = new BroadcastScopeService(scope, prisma);
    const segments = new SegmentResolverService(prisma);
    const service = new BroadcastsService(prisma, scopes, segments, stub({}), silent);
    const draft = (by: string, segment: object, key: string) =>
      service.create(by, { body: 'Hi', timezone: 'UTC', status: 'draft', segment }, key);

    it('A9 48 messages with random picks and exclusions, 14 clients who come and go, read by the head coach and by a sub-coach', async () => {
      const c = await people(14);
      const handed = async (id: string) =>
        prisma.subCoachAssignment.create({
          data: { head_coach_id: K, sub_coach_id: S, client_id: id },
        });
      for (const id of c.slice(0, 9)) await handed(id);
      const some = (n: number) => [...new Set(Array.from({ length: n }, () => c[rnd(14)]))];
      const sent = new Map<string, { by: string; key: string; segment: unknown }>();
      for (let i = 0; i < 48; i++) {
        const by = i % 3 === 0 ? S : K;
        const picks = Array.from({ length: rnd(3) }, () => ({
          field: 'client',
          op: 'in',
          values: some(1 + rnd(6)),
        }));
        const segment = {
          match: rnd(2) ? 'all' : 'any',
          rules: [...picks, { field: 'risk', op: 'in', values: ['red', 'green'] }],
          ...(rnd(4) ? { exclude_client_ids: some(rnd(6)) } : {}),
        };
        const key = randomUUID();
        const echo = await draft(by, segment, key);
        const { id } = echo;
        expect(flat(echo.segment)).toBe(flat((await service.get(by, id)).segment));
        sent.set(id, { by, key, segment });
      }
      const states: Array<() => Promise<unknown>> = [
        async () => undefined,
        () => prisma.user.updateMany({ where: { id: { in: [c[0], c[10]] } }, data: { archived_at: new Date() } }),
        () => prisma.user.updateMany({ where: { id: { in: [c[1], c[11]] } }, data: { coach_id: Z } }),
        () => prisma.user.updateMany({ where: { id: { in: [c[2], c[12]] } }, data: { coach_id: null } }),
        () => prisma.user.updateMany({ where: { id: { in: [c[3], c[13]] } }, data: { deleted_at: new Date() } }),
        () => prisma.subCoachAssignment.updateMany({ where: { client_id: { in: [c[4], c[5]] } }, data: { unassigned_at: new Date() } }),
        () => prisma.user.updateMany({ where: { id: { in: c } }, data: { archived_at: null, coach_id: K, deleted_at: null } }),
        () => prisma.subCoachAssignment.updateMany({ where: { client_id: { in: c } }, data: { unassigned_at: null } }),
      ];
      type Seg = { rules: Array<{ field: string; values: string[] }>; exclude_client_ids?: string[]; match: string };
      let differ = 0;
      const wrong: string[] = [];
      for (const [step, change] of states.entries()) {
        await change();
        const users = await prisma.user.findMany({ where: { id: { in: c } } });
        const open = await prisma.subCoachAssignment.findMany({
          where: { sub_coach_id: S, client_id: { in: c }, unassigned_at: null },
        });
        for (const reader of [K, S]) {
          const u = (id: string) => users.find((x) => x.id === id)!;
          const with_ = (id: string) => open.some((o) => o.client_id === id);
          const listed = new Set((await scopes.resolve(reader)).clientIds);
          const theirs = (id: string) =>
            reader === K ? u(id).coach_id === K : u(id).coach_id === K && with_(id);
          const { items } = await service.list(reader, { limit: 50 });
          for (const item of items) {
            const o = sent.get(item.id);
            if (!o) continue;
            const s = o.segment as Seg;
            const want = {
              match: s.match,
              rules: s.rules.map((r) =>
                r.field === 'client' ? { ...r, values: r.values.filter((x) => listed.has(x)) } : r,
              ),
              ...(s.exclude_client_ids
                ? { exclude_client_ids: s.exclude_client_ids.filter(theirs) }
                : {}),
            };
            const one = (await service.get(reader, item.id)).segment;
            if (flat(one) !== flat(item.segment)) differ += 1;
            if (flat(item.segment) !== flat(want)) wrong.push(`step ${step} ${reader === K ? 'head' : 'sub'}`);
            if (o.by === reader && step % 2) {
              const echo = await draft(reader, s, o.key);
              expect([echo.id, echo.segment]).toEqual([item.id, one]);
            }
          }
        }
      }
      const stored = await prisma.coachBroadcast.findMany({ where: { id: { in: [...sent.keys()] } } });
      for (const r of stored) expect(r.segment).toEqual(sent.get(r.id)!.segment);
      say(`A9 list and read differ=${differ} not as expected=${wrong.length} ${[...new Set(wrong)].join('; ')}`);
      expect([differ, wrong.length]).toEqual([0, 0]);
    }, 120_000);

    it('A10 a pick that is nobody and a tag with the same letters: does another message lose its tag in the list?', async () => {
      const tag = await draft(K, { match: 'all', rules: [{ field: 'tag', op: 'in', values: ['2026-2027'] }] }, randomUUID());
      const pick = await draft(K, { match: 'all', rules: [{ field: 'client', op: 'in', values: ['2026-2027'] }] }, randomUUID());
      const { items } = await service.list(K, { limit: 50 });
      const listed = items.find((i) => i.id === tag.id)?.segment;
      const alone = (await service.get(K, tag.id)).segment;
      say(`A10 list=${JSON.stringify(listed)} alone=${JSON.stringify(alone)} pick=${pick.id.length}`);
      expect(listed).toEqual(alone);
    });
  });
});
