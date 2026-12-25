/** Throwaway attack of seat LS on b#1414, live. Never merge. */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutType } from '../../src/workout-builder/workout-builder.dto';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { act, seeded, seen, startList, type R } from '../ls1414/world';
import { diffWorkingCopy, layChanges } from '../ls1414/phoneDiff';
import { unitField } from '../ls1414/exerciseUnit';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL) throw new Error('needs TEST_DATABASE_URL');
jest.setTimeout(240_000);
const say = (...a: unknown[]) => process.stdout.write(`LS1414 ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);

describe('LS attack on 1414, live', () => {
  const none: any = { capture: () => undefined };
  const box = () => {
    const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } } as any);
    const scope = new SubCoachScopeService(prisma);
    const builder = new WorkoutBuilderService(prisma, undefined, scope);
    return { prisma, builder, autosave: new WorkoutBuilderAutosaveService(prisma, builder, none, scope) };
  };
  const boxes = Array.from({ length: 6 }, box);
  const [{ prisma, builder, autosave }, two, three, four, five, six] = boxes;
  const K = randomUUID();
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: coach_id ? 'student' : 'coach', coach_id } });
    return id;
  };
  const live = (id: string) => prisma.workoutPlanExercise.findMany({ where: { workout_plan_id: id, archived_at: null }, orderBy: { order: 'asc' } });
  const at = async (id: string) => {
    const plan = await prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
    const rev = await prisma.workoutPlanRevision.findUniqueOrThrow({ where: { id: plan.head_revision_id ?? '' } });
    return { base_revision_index: rev.revision_index, lock_token: computeLockToken(id, plan.version, rev.id), rev, plan };
  };
  const workout = async (rows: R[]) => {
    const { id } = await builder.createPlan(K, { name: 'Lower A', type: WorkoutType.strength });
    await builder.setExercises(K, id, rows as any);
    return id;
  };
  const copyOf = async (id: string): Promise<any> => {
    const plan = await prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
    return { meta: { name: plan.name, type: plan.type }, rows: (await live(id)).map((r) => ({ key: r.id, rowId: r.id, exerciseExternalId: r.exercise_external_id, sets: r.sets, repsOrDurationSeconds: r.reps_or_duration_seconds, ...unitField(r.unit), restSeconds: r.rest_seconds, weightLbs: r.weight_lbs, supersetGroupId: r.superset_group_id, notes: r.notes })) };
  };
  const send = async (b: typeof two, id: string, ops: R[], on: R) => b.autosave.applyAutosave(id, { userId: K }, { base_revision_index: on.base_revision_index, lock_token: on.lock_token, cause: 'autosave', ops });
  const frozen = async (client_id: string) => {
    const days = await prisma.clientWorkoutAssignment.findMany({ where: { client_id }, include: { snapshot: true }, orderBy: { scheduled_for: 'asc' } });
    return days.map((d) => (d.snapshot?.exercises_json as R[]).map((r) => r.exercise_external_id).join(' '));
  };
  const add = (x: string, order: number) => ({ op: 'upsert_exercise', payload: { exercise_external_id: x, order, sets: 3, reps_or_duration_seconds: 5 } });
  const named = (...n: string[]) => n.map((exercise_external_id, i) => ({ exercise_external_id, order: i + 1, sets: 3, reps_or_duration_seconds: 5 }));
  /** Runs `run` when `method` of `on` is reached, holds it, and goes on. */
  const during = async (on: any, method: string, ms: number, go: () => Promise<unknown>, run: () => Promise<unknown>) => {
    const real = on[method].bind(on);
    let other: Promise<unknown> = Promise.resolve();
    jest.spyOn(on, method).mockImplementationOnce(async (...a: any[]) => {
      other = run();
      other.catch(() => undefined);
      await new Promise((r) => setTimeout(r, ms));
      return real(...a);
    });
    await go();
    return other;
  };
  const DAY = '2026-10-15T00:00:00Z';

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'ls-1414-attack-secret-0123456789';
    await person(null, K);
  });
  afterAll(() => Promise.all(boxes.map((b) => b.prisma.$disconnect())));

  it('a. given while an Undo is being written: one client, several, both get the list after the Undo', async () => {
    const id = await workout(named('a', 'b', 'c'));
    const old = await live(id);
    await send(two, id, [add('X', 1), { op: 'remove_exercise', row_id: old[0].id }], await at(id));
    const [A, B, C] = [await person(K), await person(K), await person(K)];
    await during(two.autosave, 'writeRevision', 700, () => two.autosave.applyUndo(id, { userId: K }, { to_revision_index: 1 }), () => builder.assignPlan(K, id, { client_id: A, scheduled_for: DAY } as any));
    expect(await frozen(A)).toEqual(['a b c']);
    await during(two.autosave, 'writeRevision', 700, () => two.autosave.applyUndo(id, { userId: K }, { to_revision_index: 2 }), () => builder.assignPlanToSeveral(K, id, { client_ids: [B, C], scheduled_for: DAY } as any));
    expect([await frozen(B), await frozen(C)]).toEqual([['X b c'], ['X b c']]);
  });

  it('b. given while "Save changes" is being written: the day has the new list', async () => {
    const id = await workout(named('a', 'b', 'c'));
    const A = await person(K);
    await during(two.builder, 'recordSavedRevision', 700, () => two.builder.setExercises(K, id, named('c', 'N', 'a') as any), () => builder.assignPlan(K, id, { client_id: A, scheduled_for: DAY } as any));
    expect(await frozen(A)).toEqual(['c N a']);
  });

  it('c. given while the workout is being deleted: not found, no server error, nothing given', async () => {
    const id = await workout(named('a'));
    const A = await person(K);
    let giving: Promise<unknown> = Promise.resolve();
    await two.prisma.$transaction(async (tx) => {
      await tx.workoutPlan.delete({ where: { id } });
      giving = builder.assignPlan(K, id, { client_id: A, scheduled_for: DAY } as any);
      giving.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 700));
    });
    await expect(giving).rejects.toMatchObject({ status: 404 });
    expect(await frozen(A)).toEqual([]);
  });

  it('d. a save that hangs 7 seconds: several clients, the first ends after its 5 seconds, the next one gets the new list', async () => {
    const id = await workout(named('a', 'b'));
    const [A, B] = [await person(K), await person(K)];
    const t0 = Date.now();
    const on = await at(id);
    const out: any = await during(two.autosave, 'writeRevision', 4900 + 2100, () => two.prisma.$transaction(async () => undefined).then(() => send(two, id, [add('X', 1)], on)).catch((e) => { say('d save', String(e?.message ?? e).slice(0, 160)); }), () => builder.assignPlanToSeveral(K, id, { client_ids: [A, B], scheduled_for: DAY } as any));
    say('d', Date.now() - t0, out.summary, await frozen(A), await frozen(B), (await live(id)).map((r) => r.exercise_external_id));
    expect(out.summary.total).toBe(2);
  });

  it('e. a save that comes while a workout is being given waits, and is then saved: no 409, no error', async () => {
    const id = await workout(named('a', 'b'));
    const A = await person(K);
    const on = await at(id);
    let saving: Promise<any> = Promise.resolve();
    const real = (builder as any).writeAssignmentSnapshot.bind(builder);
    jest.spyOn(builder as any, 'writeAssignmentSnapshot').mockImplementationOnce(async (...a: any[]) => {
      saving = send(two, id, [add('X', 1)], on);
      saving.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 700));
      return real(...a);
    });
    await builder.assignPlan(K, id, { client_id: A, scheduled_for: DAY } as any);
    expect(await saving).toMatchObject({ head_revision_index: 2 });
    expect(await frozen(A)).toEqual(['a b']);
    expect((await live(id)).map((r) => [r.exercise_external_id, r.order])).toEqual([['a', 1], ['X', 2], ['b', 3]]);
  });

  it('f. 40 rounds, all at once: two phones with their own page, an Undo, "Save changes", one client, several: 409 or done; the head is the list; every frozen copy is one version', async () => {
    const tally: Record<string, number> = {};
    for (let round = 0; round < 40; round += 1) {
      const rnd = seeded(round * 101 + 7);
      const id = await workout(startList(rnd, 3 + rnd.int(3), true));
      const [A, B, C] = [await person(K), await person(K), await person(K)];
      const start = await copyOf(id);
      await send(two, id, diffWorkingCopy(start, act(rnd, start, ['swap'])), await at(id));
      const base = await copyOf(id);
      const on = await at(id);
      const [p1, p2] = [act(rnd, base, ['swap', 'insert']), act(rnd, base, ['swap', 'insert'])];
      const jobs: Array<[string, Promise<unknown>]> = [
        ['phone', send(two, id, diffWorkingCopy(base, p1), on)],
        ['phone', send(three, id, diffWorkingCopy(base, p2), on)],
        ['undo', four.autosave.applyUndo(id, { userId: K }, { to_revision_index: 1 })],
        ['put', five.builder.setExercises(K, id, startList(rnd, 3, true) as any)],
        ['one', six.builder.assignPlan(K, id, { client_id: A, scheduled_for: DAY } as any)],
        ['several', builder.assignPlanToSeveral(K, id, { client_ids: [B, C], scheduled_for: DAY } as any)],
      ];
      const ended = await Promise.allSettled(jobs.map(([, j]) => j));
      ended.forEach((e, i) => {
        const what = e.status === 'fulfilled' ? (jobs[i][0] === 'several' ? `done ${(e.value as any).summary.assigned}` : 'done') : `${(e.reason as any).status ?? (e.reason as any).code ?? 'error'}`;
        const key = `${jobs[i][0]} ${what}`;
        tally[key] = (tally[key] ?? 0) + 1;
        if (e.status === 'rejected' && !(e.reason as any).status) say('f raw', jobs[i][0], String((e.reason as any).message).slice(-200));
      });
      const versions = await prisma.workoutPlanRevision.findMany({ where: { workout_plan_id: id }, orderBy: { revision_index: 'asc' } });
      expect(versions.map((v) => v.revision_index)).toEqual(versions.map((_, i) => i));
      const names = (json: unknown) => (json as R[]).map((r) => r.exercise_external_id).join(' ');
      expect(names((await at(id)).rev.exercises_json)).toBe((await live(id)).map((r) => r.exercise_external_id).join(' '));
      const every = versions.map((v) => names(v.exercises_json));
      for (const c of [A, B, C]) for (const f of await frozen(c)) expect(every).toContain(f);
    }
    say('f', tally);
    expect(Object.keys(tally).filter((k) => !/done|409/.test(k) && !k.startsWith('put'))).toEqual([]);
  });

  it('g. 40 rounds: two phones send at the same moment; the one that lost reads, lays and saves once: its page is what is stored', async () => {
    let lost = 0;
    for (let round = 0; round < 40; round += 1) {
      const rnd = seeded(round * 71 + 1);
      const id = await workout(startList(rnd, 2 + rnd.int(4), rnd.chance(0.5)));
      const base = await copyOf(id);
      const on = await at(id);
      const pages = [act(rnd, act(rnd, base, ['swap', 'insert']), ['move', 'edit', 'insert']), act(rnd, act(rnd, base, ['swap', 'insert']), ['move', 'edit', 'remove'])];
      if (pages.some((x) => diffWorkingCopy(base, x).length === 0)) continue; // the page is as it was: a phone sends nothing
      const both = await Promise.allSettled([send(two, id, diffWorkingCopy(base, pages[0]), on), send(three, id, diffWorkingCopy(base, pages[1]), on)]);
      const at2 = both.findIndex((r) => r.status === 'rejected');
      expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((both[at2] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      lost += 1;
      const laid = layChanges(await copyOf(id), [{ base, mine: pages[at2], sent: [] }]);
      const ops = diffWorkingCopy(laid.base, laid.mine);
      if (ops.length) await send(four, id, ops, await at(id));
      expect({ round, rows: seen(await copyOf(id)) }).toEqual({ round, rows: seen(laid.mine) });
      expect((await live(id)).map((r) => r.order)).toEqual(laid.mine.rows.map((_, i) => i + 1));
    }
    say('g', { lost });
    expect(lost).toBeGreaterThan(25);
  });

  it('h. 40 rounds: one writer (a save, an Undo or "Save changes") and three givers at once: the writer is never refused because of them', async () => {
    const tally: Record<string, number> = {};
    for (let round = 0; round < 40; round += 1) {
      const id = await workout(named('a', 'b', 'c'));
      await send(two, id, [add('X', 1)], await at(id));
      const [A, B, C] = [await person(K), await person(K), await person(K)];
      const on = await at(id);
      const kind = ['save', 'undo', 'put'][round % 3];
      const write = () =>
        kind === 'save' ? send(two, id, [add('Y', 2)], on) : kind === 'undo' ? two.autosave.applyUndo(id, { userId: K }, { to_revision_index: 1 }) : two.builder.setExercises(K, id, named('p', 'q') as any);
      const givers = [three, four, five].map((b, i) => b.builder.assignPlan(K, id, { client_id: [A, B, C][i], scheduled_for: DAY } as any));
      const ended = await Promise.allSettled([write(), ...givers]);
      ended.forEach((e, i) => { const k = `${i ? 'giver' : kind} ${e.status}`; tally[k] = (tally[k] ?? 0) + 1; });
      const versions = await prisma.workoutPlanRevision.findMany({ where: { workout_plan_id: id } });
      const every = versions.map((v) => (v.exercises_json as R[]).map((r) => r.exercise_external_id).join(' '));
      for (const c of [A, B, C]) expect(every).toContain((await frozen(c))[0]);
    }
    say('h', tally);
    expect(Object.keys(tally).filter((k) => k.endsWith('rejected'))).toEqual([]);
  });
});
