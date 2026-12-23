/** LS lens, round 1 on growth-project-backend#1381: attacks on the finish, the asks and the removal. Never merged. */
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../src/prisma.service';
import { WorkoutService } from '../../src/workout/workout.service';
import * as edits from '../../src/workout-builder/plan-day-edits';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import * as builderFile from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
const [squat, front, push] = ['seed:legs-001', 'seed:legs-002', 'seed:push-003'];
type Rows = builderFile.AssignmentExerciseRow[];
const edit =
  (over: object) =>
  (rows: Rows): edits.PlacedRow[] =>
    rows.map(({ order, ...r }, i) => ({ ...r, ...(i ? {} : over), from: order }));

(DB_URL ? describe : describe.skip)('LS-1381-R1', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const builder = new builderFile.WorkoutBuilderService(prisma);
  const signals = stub<never>({ emit: () => undefined, invalidateForUser: () => undefined });
  const workouts = new WorkoutService(prisma, signals, signals);
  const said: string[] = [];
  for (const level of ['error', 'warn', 'log'] as const)
    jest.spyOn(Logger.prototype, level).mockImplementation((...w: unknown[]) => {
      said.push(w.map(String).join(' '));
    });
  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const K = randomUUID();
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = coach_id ? ('student' as const) : ('coach' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    return (await prisma.user.create({ data: { ...own, role, coach_id } })).id;
  };
  const own = { coach_id: K, name: 'Core', type: 'strength' as const };
  const bench = { exercise_external_id: push, order: 1, sets: 3, reps_or_duration_seconds: 8 };
  const plank = {
    ...bench,
    ...{ exercise_external_id: front, order: 2, reps_or_duration_seconds: 60 },
    unit: 'seconds' as const,
  };
  const given = async (of: object = {}, client?: string, samePlan?: string) => {
    const data = { ...own, ...of, exercises: { create: [bench, plank] } };
    const plan = samePlan ?? (await prisma.workoutPlan.create({ data })).id;
    const A = client ?? (await person(K));
    const day = { client_id: A, scheduled_for: '2026-12-21T00:00:00Z' };
    return { A, plan, id: (await builder.assignPlan(K, plan, day)).id };
  };
  const who = (clientId: string) => ({ actorId: K, tenantId: K, clientId });
  const off = (clientId: string, id: string) =>
    prisma.$transaction((tx) => takeOffPlan(tx, who(clientId), { workoutIds: [id] }));
  const newer = [{ ...bench, exercise_external_id: squat, sets: 5, reps_or_duration_seconds: 5 }];
  const change = (plan: string) => builder.setExercises(K, plan, newer);
  const dayOf = async (id: string, db: Prisma.TransactionClient = prisma) => {
    const include = { snapshot: true };
    const day = await db.clientWorkoutAssignment.findUniqueOrThrow({ where: { id }, include });
    const rows = builderFile.parseAssignmentRows(day.snapshot!.exercises_json);
    const column = edits.readEdits(day.snapshot!.coach_edits_json, id);
    return { ...day, rows, edits: column, note: day.client_note, roman: [] };
  };
  const held = <T>(id: string, then: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignment" WHERE "id" = ${id} FOR UPDATE`;
        return then(tx);
      },
      { timeout: 20_000 },
    );
  const save = (id: string, how: ReturnType<typeof edit>, note?: string | null) =>
    held(id, async (tx) => {
      const day = await dayOf(id, tx);
      const text = note === undefined ? day.note : note;
      const as = { id: randomUUID(), by: K, at: '2026-12-20T09:00:00Z', note: text };
      const out = edits.withNewNumbers(day, how(day.rows), as)!;
      const update = stub<object>({ exercises_json: out.rows, coach_edits_json: out.edits });
      const data = { client_note: text, snapshot: { update } };
      await tx.clientWorkoutAssignment.update({ where: { id }, data });
    });
  const store = (id: string, data: object) =>
    prisma.clientWorkoutAssignmentSnapshot.update({
      where: { assignment_id: id },
      data: stub<object>(data),
    });
  const sets = (plan_assignment_id: string, ...numbers: number[]) =>
    numbers.map((plan_order, i) => ({
      ...{ exercise_name: `n${i}`, muscle_group: 'chest' as const, sets_completed: 1 },
      ...{ reps_per_set: [8], weight_per_set: [100], plan_assignment_id, plan_order },
    }));
  const log = (client: string, exercises: object[]) => {
    const w = { date: '2026-12-21', workout_name: 'Full body A', workout_type: 'strength' };
    return workouts.createWorkout(client, stub({ ...w, exercises }));
  };
  const finish = (client: string, id: string) =>
    builder.completeAssignment(client, id, { idempotency_key: 'key', post_rpe: 7 });
  const asks = async (workout: { id: string }) => {
    const where = { workout_id: workout.id };
    const rows = await prisma.exerciseSet.findMany({ where, orderBy: { exercise_name: 'asc' } });
    return rows
      .map((s) =>
        s.plan_order === null
          ? 'none'
          : `${s.plan_order}: ${s.asked_sets}x${s.asked_count} ${s.asked_unit}`,
      )
      .join(', ');
  };
  const shows = async (id: string) =>
    (await dayOf(id)).rows.map((r) => `${r.order} ${r.exercise_external_id} x${r.sets}`).join(', ');
  const ASKED = '1: 3x8 reps, 2: 3x60 seconds';
  const GIVEN = `1 ${push} x3, 2 ${front} x3`;

  beforeAll(() => person(null, K));
  beforeEach(() => void said.splice(0));
  afterAll(() => prisma.$disconnect());

  describe('H1 a damaged column', () => {
    type Good = Record<string, unknown> & { versions: Array<Record<string, unknown>> };
    it.each<[string, (good: Good) => unknown]>([
      ['a word', () => 'Private'],
      ['a number', () => 7],
      ['json null', () => Prisma.JsonNull],
      ['a list', () => ['Private']],
      ['empty', () => ({})],
      ['no versions', (g) => ({ ...g, versions: null })],
      [
        'a version without rows',
        (g) => ({ ...g, versions: [{ ...g.versions[0], rows: 'Private' }] }),
      ],
      ['a null version', (g) => ({ ...g, versions: [null] })],
      [
        'the same number twice in one version',
        (g) => {
          const rows = g.versions[0].rows as object[];
          return { ...g, versions: [{ ...g.versions[0], rows: [rows[0], rows[0]] }] };
        },
      ],
      ['next is a word', (g) => ({ ...g, next: 'Private' })],
      ['origins of words', (g) => ({ ...g, origins: { '3': 'Private' } })],
    ])('%s: finish, asks and reads go on; nothing of it is told', async (_what, damage) => {
      const { A, id } = await given();
      await save(id, edit({ sets: 4 }), 'Private');
      const good = (await dayOf(id)).snapshot!.coach_edits_json as unknown as Good;
      await store(id, { coach_edits_json: damage(good) });
      const w = await log(A, sets(id, 3, 1));
      expect(await asks(w)).toBe('3: 4x8 reps, none');
      expect(await finish(A, id)).toMatchObject({
        id,
        post_rpe: 7,
        completed_at: expect.any(Date),
      });
      expect(await shows(id)).toBe(`3 ${push} x4, 4 ${front} x3`);
      const read = await builder.getMyAssignment(A, id);
      expect(read.coach_changes).toBeNull();
      expect(JSON.stringify({ ...read, client_note: null })).not.toMatch(
        /Private|coach_edits|versions/,
      );
      expect(said.join('\n')).not.toMatch(/Private/);
    });

    it('two versions with the same number: the finish goes through and the set has one ask', async () => {
      const { A, id } = await given();
      await save(id, edit({ sets: 4 }));
      await save(id, edit({ sets: 5 }));
      const good = (await dayOf(id)).snapshot!.coach_edits_json as unknown as Good;
      const [first, second] = good.versions;
      await store(id, {
        coach_edits_json: { ...good, versions: [first, { ...second, rows: first.rows }] },
      });
      expect(await asks(await log(A, sets(id, 1)))).toBe('1: 3x8 reps');
      await finish(A, id);
      expect(await shows(id)).toBe(GIVEN);
    });

    it('OBS-DUP the standing exercises share a number, the column is whole: it stays readable after the step', async () => {
      const { A, id } = await given();
      await save(id, edit({ sets: 4 }));
      const { rows } = await dayOf(id);
      await store(id, { exercises_json: [rows[0], { ...rows[1], order: rows[0].order }] });
      await log(A, sets(id, 1));
      await finish(A, id);
      expect(await shows(id)).toBe(GIVEN);
      expect((await dayOf(id)).edits).not.toBeNull();
    });
  });

  describe('H2 an error in every line of the step', () => {
    const break_ = (what: string) => {
      const fail = () => Promise.reject(new Error('Private'));
      const table = (t: object, fns: string[]) =>
        new Proxy(t, { get: (o, k) => (fns.includes(String(k)) ? fail : Reflect.get(o, k)) });
      const real = prisma.$transaction.bind(prisma) as (
        fn: (tx: Prisma.TransactionClient) => Promise<unknown>,
      ) => Promise<unknown>;
      return jest.spyOn(prisma, '$transaction').mockImplementation(((
        fn: (tx: Prisma.TransactionClient) => Promise<unknown>,
      ) =>
        real(async (tx) => {
          const broken = new Proxy(tx, {
            get: (t, k) => {
              if (k === what) return fail;
              const v = Reflect.get(t, k);
              if (k === 'clientWorkoutAssignment') return table(v as object, [what]);
              return k === 'exerciseSet' && what === 'findMany' ? table(v as object, [what]) : v;
            },
          });
          const out = await fn(broken);
          if (what === 'commit') throw new Error('Private');
          return out;
        })) as never);
    };
    it.each(['$executeRaw', '$queryRaw', 'findUniqueOrThrow', 'findMany', 'update', 'commit'])(
      '%s fails: the finish and a workout answer as ever, nothing half written, one line without a word',
      async (what) => {
        const { A, id } = await given();
        await save(id, edit({ sets: 4 }), 'Private');
        await log(A, sets(id, 1, 2));
        const spy = break_(what);
        const done = await finish(A, id);
        expect(await log(A, sets(id, 1))).toMatchObject({ exercises: [{ plan_order: 1 }] });
        spy.mockRestore();
        expect(done).toMatchObject({ id, post_rpe: 7, completed_at: expect.any(Date) });
        expect(await shows(id)).toBe(`3 ${push} x4, 4 ${front} x3`);
        const line = `the version trained on assignment ${id} was not kept`;
        expect(said).toEqual([line, line]);
        expect(await finish(A, id)).toMatchObject({ id });
        expect(await shows(id)).toBe(GIVEN);
      },
    );

    it('somebody holds the frozen copy, not the day: the finish still answers in time', async () => {
      const { A, id } = await given();
      await save(id, edit({ sets: 4 }));
      await log(A, sets(id, 1, 2));
      const from = Date.now();
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignmentSnapshot" WHERE "assignment_id" = ${id} FOR UPDATE`;
          expect(await finish(A, id)).toMatchObject({ id, post_rpe: 7 });
        },
        { timeout: 20_000 },
      );
      expect(Date.now() - from).toBeLessThan(3_500);
      expect(said).toHaveLength(1);
      await finish(A, id);
      expect(await shows(id)).toBe(GIVEN);
    }, 30_000);

    it('two workouts and a finish wait for the same day: each answers, none waits for the others', async () => {
      const { A, id } = await given();
      await save(id, edit({ sets: 4 }));
      await finish(A, id);
      const from = Date.now();
      await held(id, () => Promise.all([log(A, sets(id, 1)), log(A, sets(id, 2)), finish(A, id)]));
      expect(Date.now() - from).toBeLessThan(4_000);
      expect(said).toHaveLength(3);
      const limits = await Promise.all(
        Array.from(
          { length: 8 },
          () => prisma.$queryRaw<Array<{ lock_timeout: string }>>`SHOW lock_timeout`,
        ),
      );
      expect(new Set(limits.flat().map((r) => r.lock_timeout))).toEqual(new Set(['0']));
    }, 30_000);
  });

  describe('H3 the numbers', () => {
    const odd = [2147483647, 2147483648, 9007199254740991, 9007199254740992, -1, 1.5, 99];
    it('odd numbers on a standing changed day and on a removed one: no ask, the workout is saved', async () => {
      const { A, id } = await given();
      const { id: gone } = await given({}, A);
      await save(id, edit({ sets: 4 }));
      await off(A, gone);
      const w = await log(
        A,
        [...sets(id, ...odd), ...sets(gone, ...odd)].map((s, i) => ({
          ...s,
          exercise_name: `n${10 + i}`,
        })),
      );
      expect(await asks(w)).toBe(Array(14).fill('none').join(', '));
      await finish(A, id);
      expect(await shows(id)).toBe(`3 ${push} x4, 4 ${front} x3`);
    });

    it('every order of an edit of the plan, a workout, the finish and one more workout, after a removal', async () => {
      const orders = (left: number[]): number[][] =>
        left.length
          ? left.flatMap((n) => orders(left.filter((x) => x !== n)).map((o) => [n, ...o]))
          : [[]];
      const program = async (is_template: boolean) => {
        const p = { coach_id: K, owner_user_id: K, name: 'P', weeks: 1, days_per_week: 1 };
        const { id: program_id } = await prisma.workoutProgram.create({
          data: { ...p, is_template },
        });
        return { program_id, week_index: 0, day_index: 0 };
      };
      const bad: string[] = [];
      for (const kind of ['single', 'library', 'copy'] as const)
        for (const order of orders([0, 1, 2, 3])) {
          const { A, id, plan } = await given(
            kind === 'single' ? {} : await program(kind === 'library'),
          );
          await off(A, id);
          const logs: Array<{ id: string }> = [];
          const steps = [
            () => change(plan),
            async () => void logs.push(await log(A, sets(id, 1, 2))),
            () => finish(A, id),
            async () => void logs.push(await log(A, sets(id, 1, 2))),
          ];
          for (const n of order) await steps[n]();
          const day = await shows(id);
          const got = [day, ...(await Promise.all(logs.map(asks)))].join(' | ');
          const wrong = kind === 'copy' ? /1: 5x5/ : /x5/;
          const whole = got === [GIVEN, ASKED, ASKED].join(' | ');
          if (wrong.test(got) || (kind !== 'copy' && !whole))
            bad.push(`${kind} ${order.join('')}: ${got}`);
        }
      expect(bad).toEqual([]);
    }, 120_000);

    it('two clients on one plan, one day changed, both removed: each has its own ask, never the other one', async () => {
      const one = await given();
      const two = await given({}, undefined, one.plan);
      await save(one.id, edit({ sets: 9 }));
      for (const d of [one, two]) await off(d.A, d.id);
      expect(
        await asks(
          await log(
            one.A,
            [...sets(one.id, 1, 3), ...sets(two.id, 1)].map((s, i) => ({
              ...s,
              exercise_name: `n${i}`,
            })),
          ),
        ),
      ).toBe('none, 3: 9x8 reps, none');
      expect(await asks(await log(two.A, sets(two.id, 1, 3)))).toBe('1: 3x8 reps, none');
      await expect(finish(two.A, one.id)).rejects.toMatchObject({ status: 404 });
      await finish(one.A, one.id);
      await finish(two.A, two.id);
      expect([await shows(one.id), await shows(two.id)]).toEqual([
        `3 ${push} x9, 4 ${front} x3`,
        GIVEN,
      ]);
      await expect(finish(two.A, one.id)).rejects.toMatchObject({ status: 403 });
    });

    it('a row frozen before units, its note says seconds: kept without the note it is still seconds', async () => {
      const { A, id, plan } = await given();
      const row = {
        exercise_external_id: front,
        order: 2,
        sets: 3,
        reps_or_duration_seconds: 60,
        notes: 'SECONDS. Hold',
        weight_lbs: 0,
        rest_seconds: 0,
        superset_group_id: 'g',
      };
      await store(id, { exercises_json: [row] });
      await change(plan);
      await off(A, id);
      expect(await asks(await log(A, sets(id, 2)))).toBe('2: 3x60 seconds');
      await finish(A, id);
      expect((await dayOf(id)).rows).toMatchObject([
        {
          order: 2,
          unit: 'seconds',
          weight_lbs: 0,
          rest_seconds: 0,
          superset_group_id: 'g',
          notes: null,
        },
      ]);
    });

    it("C1 a day of the client's own copy, the copy edited after the removal: a workout corrected after the finish never gets the ask of the new exercise", async () => {
      const p = { coach_id: K, owner_user_id: K, name: 'P', weeks: 1, days_per_week: 1 };
      const { id: program_id } = await prisma.workoutProgram.create({
        data: { ...p, is_template: false },
      });
      const { A, id, plan } = await given({ program_id, week_index: 0, day_index: 0 });
      await off(A, id);
      const hold = { ...bench, exercise_external_id: front, sets: 5, reps_or_duration_seconds: 45 };
      await builder.setExercises(K, plan, [{ ...hold, unit: 'seconds' }]);
      const w = await log(A, sets(id, 1));
      expect(await asks(w)).toMatch(/^(none|1: 3x8 reps)$/);
      await finish(A, id);
      const [set] = sets(id, 1);
      await workouts.updateWorkout(A, w.id, stub({ exercises: [{ ...set, reps_per_set: [9] }] }));
      const { sessions } = await workouts.getExerciseHistory(A, { name: 'n0' });
      expect([await asks(w), sessions[0].unit]).not.toEqual(['1: 5x45 seconds', 'seconds']);
      expect(await asks(w)).toMatch(/^(none|1: 3x8 reps)$/);
    });

    it('OBS-PUT a correction takes away the sets of the newer version, the older workout is left: the day follows', async () => {
      const { A, id } = await given();
      await save(id, edit({ sets: 4 }));
      await log(A, sets(id, 1, 2));
      const w = await log(A, sets(id, 3, 4));
      await finish(A, id);
      await workouts.updateWorkout(A, w.id, stub({ exercises: [] }));
      expect(await shows(id)).toBe(GIVEN);
    });
  });

  describe('H4 a moment between two reads', () => {
    it('OBS-RACE1 the coach edits the plan while the sets of a removed single workout are saved: never the new ask', async () => {
      const { A, id, plan } = await given();
      await off(A, id);
      let saving!: Promise<{ id: string }>;
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE "WorkoutPlanExercise" IN ACCESS EXCLUSIVE MODE`;
          const live = { workout_plan_id: plan, archived_at: null };
          await tx.workoutPlanExercise.updateMany({
            where: live,
            data: { archived_at: new Date() },
          });
          await tx.workoutPlanExercise.create({ data: { ...newer[0], workout_plan_id: plan } });
          await tx.workoutPlan.update({ where: { id: plan }, data: { version: { increment: 1 } } });
          saving = log(A, sets(id, 1, 2));
          await sleep(1_000);
        },
        { timeout: 20_000 },
      );
      expect(await asks(await saving)).toBe(ASKED);
    }, 30_000);

    it('OBS-RACE2 the same with the finish: the day never shows the new exercises', async () => {
      const { A, id, plan } = await given();
      await off(A, id);
      let done!: Promise<unknown>;
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE "WorkoutPlanExercise" IN ACCESS EXCLUSIVE MODE`;
          const live = { workout_plan_id: plan, archived_at: null };
          await tx.workoutPlanExercise.updateMany({
            where: live,
            data: { archived_at: new Date() },
          });
          await tx.workoutPlanExercise.create({ data: { ...newer[0], workout_plan_id: plan } });
          await tx.workoutPlan.update({ where: { id: plan }, data: { version: { increment: 1 } } });
          done = finish(A, id);
          await sleep(1_000);
        },
        { timeout: 20_000 },
      );
      await done;
      expect(await shows(id)).toBe(GIVEN);
    }, 30_000);

    it('OBS-RACE3 the day is taken off while its sets are saved, its plan edited before: never the new ask', async () => {
      const { A, id, plan } = await given();
      await change(plan);
      let saving!: Promise<{ id: string }>;
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE "ClientWorkoutAssignmentSnapshot" IN ACCESS EXCLUSIVE MODE`;
          await takeOffPlan(tx, who(A), { workoutIds: [id] });
          saving = log(A, sets(id, 1, 2));
          await sleep(1_000);
        },
        { timeout: 20_000 },
      );
      expect(['none, none', ASKED]).toContain(await asks(await saving));
    }, 30_000);
  });

  describe('H5 words', () => {
    it('every text of the column is a secret: the client is told the first exercise note at most, the audit row and the log none', async () => {
      const { A, id } = await given();
      const { rows } = await dayOf(id);
      await store(id, { exercises_json: rows.map((r) => ({ ...r, notes: 'W-first' })) });
      await save(id, edit({ notes: 'W-middle', sets: 4 }), 'W-daynote1');
      await save(
        id,
        edit({ notes: 'W-last', sets: 5, alternative_external_ids: ['W-swap'] }),
        'W-daynote2',
      );
      const read = JSON.stringify(await builder.getMyAssignment(A, id));
      const { items } = await builder.listMyAssignments(A);
      for (const text of [read, JSON.stringify(items)]) {
        expect(text).not.toMatch(
          /W-middle|W-daynote1|coach_edits_json|versions|change_id|origins|note_before/,
        );
      }
      const { coach_changes } = await builder.getMyAssignment(A, id);
      expect(coach_changes?.rows).toEqual([{ order: 5, was: { sets: 3, notes: 'W-first' } }]);
      await off(A, id);
      const [row] = await prisma.auditLog.findMany({ where: { target_user_id: A } });
      expect(JSON.stringify(row)).not.toMatch(/W-/);
      await log(A, sets(id, 1, 5));
      await finish(A, id);
      expect(said.join('\n')).not.toMatch(/W-/);
      expect(await builder.getMyAssignment(A, id)).toMatchObject({
        coach_changes: null,
        snapshot_source: true,
      });
    });
  });

  it.each([
    'trained-version',
    'planned-workout-removal',
    'plan-day-edits',
    'workout-builder.service',
  ])('H6 %s loaded first: the files that import each other are whole', async (name) => {
    let first!: Record<string, unknown>;
    let service!: typeof builderFile;
    let days!: typeof edits;
    jest.isolateModules(() => {
      first = require(`../../src/workout-builder/${name}`);
      service = require('../../src/workout-builder/workout-builder.service');
      days = require('../../src/workout-builder/plan-day-edits');
    });
    expect(Object.values(first).every((v) => v !== undefined)).toBe(true);
    const rows = [
      { ...bench, weight_lbs: null, rest_seconds: null, superset_group_id: null, notes: null },
    ];
    const column = {
      next: 2,
      first: rows,
      origins: {},
      versions: [],
      last: null,
      note_by: null,
      kept_earlier: false,
    };
    expect(days.readEdits(column, 'x')).not.toBeNull();
    expect(service.parseAssignmentRows(rows)).toHaveLength(1);
  });
});
