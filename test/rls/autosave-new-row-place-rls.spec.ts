/**
 * SWAP-ONE-UNDO-BE, points 1, 6 and 10 on the replayed migration chain with the real services: a new exercise is stored
 * where the coach put it, and one Undo gives back all that stood there before. The whole table, in memory, is in
 * test/autosave-new-row-place.spec.ts. Fictional coach. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutType } from '../../src/workout-builder/workout-builder.dto';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { line, phoneOps, type Line } from '../utils/phone-save-ops';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('autosave-new-row-place: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const SQUAT = line('back-squat', {
  ...{ weight_lbs: 185, rest_seconds: 120, notes: 'Slow on the way down.' },
  alternative_external_ids: ['leg-press', 'goblet-squat'],
});
const BENCH = line('bench-press', { weight_lbs: 135, alternative_external_ids: ['push-up'] });
const PLANK = line('plank', { reps_or_duration_seconds: 45, unit: 'seconds' });
const THREE = ['row', 'press', 'curl'].map((name) => line(name, { superset_group_id: 'A' }));
const NEW = line('front-squat', { sets: 4 });

(DB_URL ? describe : describe.skip)('SWAP-ONE-UNDO, live: a swap is one save and one Undo', () => {
  /** One server process: the runner gives each address one connection. */
  const server = () => {
    const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    const scope = new SubCoachScopeService(prisma);
    const builder = new WorkoutBuilderService(prisma, undefined, scope);
    const autosave = new WorkoutBuilderAutosaveService(prisma, builder, stub({}), scope);
    return { prisma, builder, autosave };
  };
  const [{ prisma, builder, autosave }, second] = [server(), server()];
  const K = randomUUID();

  /** A workout with these exercises, saved by "Save changes" (PUT) as they are; its versions are 0 (empty) and 1. */
  const workout = async (list: Line[], orders: number[]) => {
    const { id } = await builder.createPlan(K, { name: 'Lower A', type: WorkoutType.strength });
    await builder.setExercises(K, id, stub(list.map((r, i) => ({ ...r, order: orders[i] }))));
    return id;
  };
  const live = (workout_plan_id: string) =>
    prisma.workoutPlanExercise.findMany({
      where: { workout_plan_id, archived_at: null },
      orderBy: { order: 'asc' },
    });
  /** All that is stored of each row but its id; its number as its place, for the versions of "Save changes" count so. */
  const stored = async (id: string) =>
    (await live(id)).map(({ id: _id, ...r }, i) => ({ ...r, order: i + 1 }));
  const names = async (id: string) => (await live(id)).map((r) => r.exercise_external_id);
  const head = async (id: string) => {
    const plan = await prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
    const by = { where: { id: plan.head_revision_id ?? '' } };
    const { revision_index } = await prisma.workoutPlanRevision.findUniqueOrThrow(by);
    const lock_token = computeLockToken(id, plan.version, by.where.id);
    return { base_revision_index: revision_index, lock_token };
  };
  const swapped = async (id: string, at: number, by = NEW) => {
    const rows = stub<Line[]>(await live(id));
    const after = rows.map((r, i) =>
      i === at ? { ...by, superset_group_id: r.superset_group_id } : r,
    );
    return { ops: phoneOps(rows, after), after: after.map((r) => r.exercise_external_id) };
  };

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'swap-one-undo-test-secret-0123456789';
    const own = { id: K, supabase_id: K, email: `${K}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role: 'coach' } });
  });
  afterAll(() => Promise.all([prisma.$disconnect(), second.prisma.$disconnect()]));

  it.each<[string, Line[], number, number[]]>([
    ['1. the first', [SQUAT, BENCH, PLANK], 0, [1, 2, 3]],
    ['1. a middle one', [SQUAT, BENCH, PLANK], 1, [1, 2, 3]],
    ['1. the last', [SQUAT, BENCH, PLANK], 2, [1, 2, 3]],
    ['1. one in a superset of three', [SQUAT, ...THREE, PLANK], 2, [1, 2, 3, 4, 5]],
    ['6. the middle one of stored numbers 2, 5, 9', [SQUAT, BENCH, PLANK], 1, [2, 5, 9]],
    ['6. the last one of stored numbers 2, 5, 9', [SQUAT, BENCH, PLANK], 2, [2, 5, 9]],
  ])(
    '%s is swapped: one version more, the new one in its place; one Undo: all of before',
    async (_name, list, at, orders) => {
      const id = await workout(list, orders);
      const before = await stored(id);
      const { ops, after } = await swapped(id, at);
      await autosave.applyAutosave(
        id,
        { userId: K },
        { ...(await head(id)), cause: 'autosave', ops },
      );
      expect(await names(id)).toEqual(after);
      expect((await live(id)).map((r) => r.order)).toEqual(after.map((_, i) => i + 1));
      expect((await head(id)).base_revision_index).toBe(2);
      await autosave.applyUndo(id, { userId: K }, { to_revision_index: 1 });
      expect(await stored(id)).toEqual(before);
    },
  );

  it('10. an old lock token is a 409 and writes nothing; of two saves at once one stands, one gets the 409', async () => {
    const id = await workout([SQUAT, BENCH, PLANK], [1, 2, 3]);
    const where = { workout_plan_id: id };
    const state = async () => ({
      ...{ rows: await live(id), at: await head(id) },
      versions: await prisma.workoutPlanRevision.count({ where }),
      ever: await prisma.workoutPlanExercise.count({ where }),
    });
    const before = await state();
    const [one, two] = [await swapped(id, 0, line('one')), await swapped(id, 0, line('two'))];
    const send = (by: typeof autosave, ops: object[], more = {}) =>
      by.applyAutosave(id, { userId: K }, { ...before.at, cause: 'autosave', ops, ...more });
    const old = send(autosave, one.ops, { lock_token: '0'.repeat(16) });
    await expect(old).rejects.toMatchObject({
      status: 409,
      response: { code: 'autosave_lock_stale' },
    });
    expect(await state()).toEqual(before);

    const both = await Promise.allSettled([
      send(autosave, one.ops),
      send(second.autosave, two.ops),
    ]);
    const lost = both.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    expect(lost.map((e) => e instanceof ConflictException)).toEqual([true]);
    const kept = both[0].status === 'fulfilled' ? 'one' : 'two';
    expect((await names(id)).filter((n) => ['one', 'two'].includes(n))).toEqual([kept]);
    expect((await state()).versions).toBe(before.versions + 1);
  });
});
