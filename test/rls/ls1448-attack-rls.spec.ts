/** LS lens round 1 on #1448: attacks on a real Postgres. Throwaway lane file, never merged. */
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuditService } from '../../src/audit/audit.service';
import { CoachService } from '../../src/coach/coach.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { BulkAssignProgramDto } from '../../src/workout-builder/program-library.dto';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
const DAY = '2027-01-18';
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const say = (what: string, x: unknown) => process.stdout.write(`LSOUT ${what}: ${JSON.stringify(x)}\n`);
type R = { client_id: string; status: string; code?: string; message?: string };
const word = (r: R) => (r.status === 'failed' ? `failed:${r.code}` : r.status);
const NO = 'failed:not_your_client';

function services(url: string, log = false) {
  const prisma: any = new PrismaService({
    datasources: { db: { url } },
    ...(log ? { log: [{ emit: 'event', level: 'query' }] } : {}),
  } as never);
  const told: string[] = [];
  const phone = stub<never>({
    createNotification: async () => undefined,
    sendPush: async (p: { user_id: string }) => void told.push(p.user_id),
  });
  const scope = new SubCoachScopeService(prisma);
  const coach = new CoachService(prisma, new AuditService(prisma), undefined, scope);
  const meals = new RealMealPlansService(prisma, phone);
  const builder = new WorkoutBuilderService(prisma, undefined, scope, phone);
  const library = new ProgramLibraryService(prisma, builder, new ProgramDeliveryService(prisma), scope, phone);
  return { prisma, told, coach, meals, builder, library };
}

(DB_URL ? describe : describe.skip)('LS attack', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
  const s = services(url, true);
  const { prisma, told, coach, meals, builder, library } = s;
  // K, Z head coaches; S seated on K's team; R was seated there and was taken off, delegations left open; N has a delegation of K and never a seat.
  const [K, Z, S, Rm, N] = Array.from({ length: 5 }, () => randomUUID());
  const add = async (coach_id: string | null, more: object = {}, id = randomUUID()) =>
    (await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: 'student', coach_id, ...more },
    })).id as string;
  const people = (n: number) => Promise.all(Array.from({ length: n }, () => add(K)));
  const tenant = (by: string) => (by === S || by === N ? K : by);
  const day = async (coach_id: string, more: object = {}) =>
    (await prisma.workoutPlan.create({
      data: {
        coach_id, name: 'Push day', type: 'strength', ...more,
        exercises: { create: { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 } },
      },
    })).id as string;
  const program = async (by = K) => {
    const { id } = await prisma.workoutProgram.create({
      data: { coach_id: tenant(by), owner_user_id: by, name: 'Base', weeks: 1, days_per_week: 2 },
    });
    for (const day_index of [0, 2]) await day(tenant(by), { program_id: id, week_index: 0, day_index, is_template: true });
    return id as string;
  };
  const holds = (rows: { client_id: string | null }[]) => rows.map((r) => r.client_id).sort();
  const kindsOf = (x: typeof s) => [
    {
      kind: 'meal plan',
      make: async (by = K) => (await prisma.dailyMealPlan.create({ data: { coach_id: by, name: 'Lean week' } })).id as string,
      give: async (id: string, client_ids: string[], _k: string, by = K) =>
        (await x.meals.assignPlanToSeveral(by, id, { client_ids, starts_on: DAY })).results as R[],
      who: async (id: string) => holds(await prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id: id } })),
    },
    {
      kind: 'workout',
      make: (by = K) => day(by),
      give: async (id: string, client_ids: string[], _k: string, by = K) =>
        (await x.builder.assignPlanToSeveral(by, id, { client_ids, scheduled_for: DAY })).results as R[],
      who: async (id: string) => holds(await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id } })),
    },
    {
      kind: 'program',
      make: (by = K) => program(by),
      give: async (id: string, client_ids: string[], key: string, by = K) =>
        (await x.library.bulkAssign(by, id, { client_ids, start_date: DAY }, key)).results as R[],
      who: async (id: string) => holds(await prisma.workoutProgram.findMany({ where: { cloned_from_id: id } })),
    },
  ];
  const kinds = kindsOf(s);
  const listOf = async (by: string) => {
    const out: string[] = [];
    for (let cursor: string | undefined; ; ) {
      const rows = await coach.getClients(by, 'active', 'coach', cursor, 50);
      out.push(...rows.map((r) => r.id));
      if (rows.length < 50) return new Set(out);
      cursor = rows[rows.length - 1].id;
    }
  };
  const archive = (id: string) => coach.archiveClient(K, id, 'coach');

  const flag = process.env.FEATURE_MWB_TEMPLATES;
  beforeAll(async () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    for (const id of [K, Z]) await add(null, { role: 'coach' }, id);
    for (const id of [S, Rm, N]) await add(K, { role: 'coach' }, id);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: Rm, archived_at: new Date() } });
  }, 60_000);
  afterAll(async () => {
    process.env.FEATURE_MWB_TEMPLATES = flag ?? '';
    await prisma.$disconnect();
  });

  it('A: every kind of person, five coaches: who gets it is who stands on the list, to the letter', async () => {
    const all: { id: string; what: string; deleted: boolean }[] = [];
    for (const [cn, coach_id] of [['K', K], ['Z', Z], ['S', S], ['none', null]] as const)
      for (const [dn, sub, open] of [['-', null, false], ['Sopen', S, true], ['Sclosed', S, false], ['Ropen', Rm, true], ['Nopen', N, true]] as const)
        for (const [w, more] of [
          ['live', {}], ['archived', { archived_at: new Date() }], ['deleted', { deleted_at: new Date() }],
          ['leaving', { deletion_scheduled_at: new Date() }], ['coach', { role: 'coach' }],
        ] as const) {
          const id = await add(coach_id, more);
          if (sub)
            await prisma.subCoachAssignment.create({
              data: { head_coach_id: K, sub_coach_id: sub, client_id: id, unassigned_at: open ? null : new Date() },
            });
          all.push({ id, what: `coach=${cn} seat=${dn} ${w}`, deleted: w === 'deleted' });
        }
    const wrong: string[] = [];
    const subMeal: string[] = [];
    const counts: Record<string, number> = {};
    for (const [bn, by] of [['K', K], ['Z', Z], ['S', S], ['R', Rm], ['N', N]] as const) {
      const list = await listOf(by);
      for (const k of kinds) {
        const id = await k.make(by);
        const got: R[] = [];
        for (let i = 0; i < all.length; i += 50) got.push(...(await k.give(id, all.slice(i, i + 50).map((p) => p.id), randomUUID(), by)));
        const has = new Set(await k.who(id));
        all.forEach((p, i) => {
          const want = p.deleted ? 'failed:client_not_found' : list.has(p.id) ? 'assigned' : NO;
          const is = word(got[i]);
          if ((is === 'assigned') !== has.has(p.id)) wrong.push(`${bn} ${k.kind} ${p.what}: says ${is}, has ${has.has(p.id)}`);
          if (is !== want) (k.kind === 'meal plan' && is === NO && want === 'assigned' ? subMeal : wrong).push(`${bn} ${k.kind} ${p.what}: ${is}, list says ${want}`);
          if (is === 'assigned') counts[`${bn} ${k.kind}`] = (counts[`${bn} ${k.kind}`] ?? 0) + 1;
        });
        if (list.size && !has.size && k.kind !== 'meal plan') wrong.push(`${bn} ${k.kind}: nobody got it`);
      }
    }
    say('A given', counts);
    say('A on the list and refused, meal plan', subMeal);
    say('A deleted ones on a list', (await Promise.all([K, Z, S].map(listOf))).map((l) => all.filter((p) => p.deleted && l.has(p.id)).length));
    // The four routes for one client, for the head coach and the sub-coach.
    for (const [bn, by] of [['K', K], ['S', S]] as const) {
      const list = await listOf(by);
      const [w, m, pr] = [await kinds[1].make(by), await kinds[0].make(by), await kinds[2].make(by)];
      for (const p of all) {
        const want = !p.deleted && list.has(p.id);
        const one: [string, () => Promise<unknown>][] = [
          ['one workout', () => builder.assignPlan(by, w, { client_id: p.id, scheduled_for: DAY }, randomUUID())],
          ['one meal plan', () => meals.assignPlan(by, m, { client_id: p.id, starts_on: DAY })],
          ['one program days', () => builder.assignProgramToClient(by, pr, { client_id: p.id, start_date: DAY }, randomUUID())],
          ['one program copy', () => builder.cloneProgramToClient(pr, p.id, by)],
        ];
        for (const [n, give] of one) {
          const ended = await give().then(() => 'given', (e) => `${e.status} ${e.message}`);
          if ((ended === 'given') !== want) (n === 'one meal plan' && want ? subMeal : wrong).push(`${bn} ${n} ${p.what}: ${ended}, on the list ${want}`);
        }
      }
    }
    say('A meal plan refused to who stands on the list, in all', subMeal.length);
    say('A wrong', wrong);
    expect(wrong).toEqual([]);
    expect(subMeal.every((x) => /^[SN] /.test(x))).toBe(true);
  }, 300_000);

  it.each(kinds.map((k) => [k.kind, k] as const))('B: an archive or a move in the same moment, 40 times: %s', async (_n, k) => {
    const ends: Record<string, number> = {};
    for (let i = 0; i < 40; i += 1) {
      const [id, [x, y]] = [await k.make(), await people(2)];
      const leave = async () => {
        await sleep(Math.random() * 14);
        return i % 2 ? archive(x) : prisma.user.update({ where: { id: x }, data: { coach_id: Z } });
      };
      const [res] = await Promise.all([k.give(id, i % 4 < 2 ? [x, y] : [y, x], randomUUID()), leave()]);
      const of = (c: string) => word(res.find((r) => r.client_id === c) as R);
      expect(of(y)).toBe('assigned');
      expect(['assigned', NO]).toContain(of(x));
      expect(await k.who(id)).toEqual((of(x) === 'assigned' ? [x, y] : [y]).sort());
      ends[of(x)] = (ends[of(x)] ?? 0) + 1;
      // Once it is through, the next press gives nothing to who left.
      expect(word((await k.give(id, [x], randomUUID()))[0])).toBe(NO);
    }
    say(`B ${k.kind}`, ends);
  }, 120_000);

  it.each(kinds.map((k) => [k.kind, k] as const))('C: two presses at once, one key and two keys, one client archived, one twice in the list: %s', async (_n, k) => {
    for (let i = 0; i < 12; i += 1) {
      const [id, key, [x, y, gone]] = [await k.make(), randomUUID(), await people(3)];
      await archive(gone);
      const ids = k.kind === 'program' ? [x, gone, y] : [x, gone, y, x, gone];
      const both = await Promise.all([k.give(id, ids, key), k.give(id, ids, i % 2 ? key : randomUUID())]);
      for (const res of both) {
        expect(res.map((r) => r.client_id)).toEqual([x, gone, y]);
        expect(word(res[1])).toBe(NO);
        expect(res.every((r) => ['assigned', 'already_assigned', NO].includes(word(r)))).toBe(true);
      }
      expect(await k.who(id)).toEqual([x, y].sort());
      await sleep(150);
      expect(told.filter((t) => t === x)).toHaveLength(1);
      expect(told.filter((t) => t === gone)).toHaveLength(0);
    }
    // An id of nobody, and one in capitals.
    const [id, [x]] = [await k.make(), await people(1)];
    expect((await k.give(id, [randomUUID(), x.toUpperCase()], randomUUID())).map(word)).toEqual(['failed:client_not_found', 'failed:client_not_found']);
    expect(await k.who(id)).toEqual([]);
  }, 120_000);

  it('C2: two programs, a meal plan, a workout, a taking back and an archive of one client at once: no deadlock, no fault', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 25; i += 1) {
      const [x] = await people(1);
      const [p1, p2, m, w] = [await program(), await program(), await kinds[0].make(), await day(K)];
      await kinds[2].give(p1, [x], randomUUID());
      const out = await Promise.all([
        library.bulkAssign(K, p1, { client_ids: [x], start_date: DAY, allow_repeat: true }, randomUUID()).then((r) => word(r.results[0] as R)),
        kinds[2].give(p2, [x], randomUUID()).then((r) => word(r[0])),
        kinds[0].give(m, [x], randomUUID()).then((r) => word(r[0])),
        kinds[1].give(w, [x], randomUUID()).then((r) => word(r[0])),
        library.unassignClient(K, p1, x).then(() => 'taken back', (e) => `taking back ${e.status} ${e.message}`),
        sleep(Math.random() * 20).then(() => archive(x)).then(() => 'archived'),
      ]);
      for (const o of out) seen[o] = (seen[o] ?? 0) + 1;
    }
    say('C2', seen);
    expect(Object.keys(seen).filter((o) => /assign_failed|undefined/.test(o))).toEqual([]);
  }, 120_000);

  it('D: the form of a program refuses a doubled client and more than 50', async () => {
    const bad = async (client_ids: string[]) =>
      (await validate(plainToInstance(BulkAssignProgramDto, { client_ids, start_date: DAY }))).flatMap((e) => Object.keys(e.constraints ?? {}));
    const id = randomUUID();
    expect(await bad([id])).toEqual([]);
    expect(await bad([id, id])).toEqual(['arrayUnique']);
    expect(await bad(Array.from({ length: 51 }, () => randomUUID()))).toEqual(['arrayMaxSize']);
  });

  it('F: the number of statements for each client is the same for 1, 10 and 50, given or refused, for a head coach and a sub-coach', async () => {
    let n = 0;
    prisma.$on('query', () => (n += 1));
    const count = async (f: () => Promise<unknown>) => {
      await sleep(400);
      n = 0;
      await f();
      await sleep(300);
      return n;
    };
    for (const k of kinds)
      for (const [bn, by] of [['K', K], ['S', S]] as const) {
        if (bn === 'S' && k.kind === 'meal plan') continue;
        const row: Record<string, number> = {};
        for (const [how, more] of [['given', {}], ['archived', { archived_at: new Date() }]] as const)
          for (const size of [1, 10, 50]) {
            const ids = await Promise.all(Array.from({ length: size }, () => add(K, more)));
            if (by === S) await prisma.subCoachAssignment.createMany({ data: ids.map((client_id) => ({ head_coach_id: K, sub_coach_id: S, client_id })) });
            const id = await k.make(by);
            // The pushes go out after the answer, so they are not in this number for certain; the statements of the give are.
            row[`${how} ${size}`] = await count(() => k.give(id, ids, randomUUID(), by));
          }
        say(`F ${k.kind} by ${bn}`, row);
        const each = (how: string, a: number, b: number) => (row[`${how} ${b}`] - row[`${how} ${a}`]) / (b - a);
        expect(Math.abs(each('archived', 1, 10) - each('archived', 10, 50))).toBeLessThan(0.5);
        expect(each('archived', 1, 50)).toBeLessThan(each('given', 1, 50));
      }
  }, 240_000);

  it('G: as the server role itself (service_role), and under row security: an archived client reads what they have, and gets nothing', async () => {
    const asServer = services(`${url}&options=-c%20role%3Dservice_role`);
    const [{ who }] = await asServer.prisma.$queryRawUnsafe('SELECT current_user::text AS who');
    say('G role', who);
    expect(who).toBe('service_role');
    for (const k of kindsOf(asServer)) {
      const [id, later, [x, gone, moved]] = [await k.make(), await k.make(), await people(3)];
      await archive(gone);
      await prisma.user.update({ where: { id: moved }, data: { coach_id: Z } });
      expect((await k.give(id, [x, gone, moved], randomUUID())).map(word)).toEqual(['assigned', NO, NO]);
      await archive(x);
      expect((await k.give(later, [x], randomUUID())).map(word)).toEqual([NO]);
      const table = k.kind === 'meal plan' ? 'DailyMealPlanAssignment' : 'ClientWorkoutAssignment';
      const reads = (id_: string, role: string) =>
        prisma.$transaction(async (tx: any) => {
          await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
          await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id_);
          await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, role);
          await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, JSON.stringify({ sub: id_, role: 'authenticated' }));
          const [{ n }] = await tx.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${table}" WHERE "client_id" = ANY($1::text[])`, [x, gone, moved]);
          return n;
        });
      const seen = { x: await reads(x, 'student'), gone: await reads(gone, 'student'), K: await reads(K, 'coach'), Z: await reads(Z, 'coach') };
      say(`G ${k.kind}`, seen);
      expect(seen).toMatchObject({ x: k.kind === 'program' ? 2 : 1, gone: 0, Z: 0 });
    }
    await asServer.prisma.$disconnect();
  }, 60_000);

  it('H: the row of a client held by somebody else for 9 and for 33 seconds: what each route answers', async () => {
    for (const [ms, use] of [[9000, kinds], [33000, [kinds[2]]]] as const)
      for (const k of use) {
        const [id, [x, y]] = [await k.make(), await people(2)];
        let answer: Promise<R[]> = Promise.resolve([]);
        const at = Date.now();
        let took = 0;
        await prisma.$transaction(
          async (tx: any) => {
            await tx.user.update({ where: { id: x }, data: { name: 'Held' } });
            answer = k.give(id, [x, y], randomUUID()).then((r) => ((took = Date.now() - at), r));
            await sleep(ms);
          },
          { timeout: 60_000 },
        );
        const res = await answer;
        const has = await k.who(id);
        say(`H ${k.kind} held ${ms}`, { took, x: word(res[0]), y: word(res[1]), xHas: has.includes(x), yHas: has.includes(y) });
        expect(has.includes(x)).toBe(res[0].status === 'assigned');
        expect(word(res[1])).toBe('assigned');
      }
  }, 200_000);

  it('L: the logs name no person; a refusal is no fault', async () => {
    const lines: string[] = [];
    const levels = ['log', 'warn', 'error', 'debug', 'verbose'] as const;
    const spies = levels.map((l) =>
      jest.spyOn(Logger.prototype, l).mockImplementation((...a: unknown[]) => void lines.push(`${l} ${JSON.stringify(a)}`)));
    for (const k of kinds) {
      const [id, [gone]] = [await k.make(), await people(1)];
      await archive(gone);
      await k.give(id, [gone], randomUUID());
    }
    await sleep(200);
    spies.forEach((x) => x.mockRestore());
    say('L lines of three refusals', lines);
    expect(lines.filter((x) => /example\.test|Live person|^error/.test(x))).toEqual([]);
  });

  it('M: archived and brought back: the same key answers the one that was made, once', async () => {
    const [w, [x], key] = [await day(K), await people(1), randomUUID()];
    const give = () => builder.assignPlan(K, w, { client_id: x, scheduled_for: DAY }, key).then((r) => r.id, (e) => e.status);
    const first = await give();
    await archive(x);
    expect(await give()).toBe(403);
    await coach.unarchiveClient(K, x, 'coach');
    expect(await give()).toBe(first);
    expect(await kinds[1].who(w)).toEqual([x]);
  });
});
