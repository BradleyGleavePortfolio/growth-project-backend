/**
 * SWAP-ONE-UNDO-BE: a new exercise is stored where the coach put it, so a swap is one save and one Undo takes it back.
 * The real applyAutosave and applyUndo over a workout kept in memory. The number in a name is the point of the pull
 * request it holds. On a live database: test/rls/autosave-new-row-place-rls.spec.ts.
 */
import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import { computeLockToken } from '../src/workout-builder/lock-token.helper';
import { WorkoutBuilderAutosaveService } from '../src/workout-builder/workout-builder-autosave.service';
import { line, phoneOps, type Line } from './utils/phone-save-ops';
import { stub } from './utils/trial-fakes';

type Stored = Line & { id: string; order: number };
type Version = {
  id: string;
  revision_index: number;
  exercises_json: unknown;
  plan_meta_json: object;
};

/** One workout in memory: its rows, its versions and its number. */
function workout(...rows: Array<Line & { order?: number }>) {
  const day = { program_id: null, week_index: null, day_index: null, day_note: null };
  const about = { name: 'Lower A', type: 'strength', duration_estimate_minutes: 45 };
  const plan = { id: 'plan', coach_id: 'K', version: 1, head_revision_id: 'v0', ...day, ...about };
  const store = (r: object, i: number) => ({ order: i + 1, ...r, id: randomUUID() }) as Stored;
  let live = rows.map(store);
  const bare = () =>
    [...live].sort((a, b) => a.order - b.order).map(({ id: _id, ...r }): Omit<Stored, 'id'> => r);
  const first = { id: 'v0', revision_index: 0, exercises_json: bare(), plan_meta_json: about };
  const versions: Version[] = [first];
  const tx = {
    $queryRaw: async () => [{ head_revision_id: plan.head_revision_id, version: plan.version }],
    workoutPlan: {
      findUnique: async () => plan,
      findUniqueOrThrow: async () => plan,
      update: async ({ data: { version, ...data } }: { data: Record<string, unknown> }) =>
        Object.assign(plan, data, version ? { version: plan.version + 1 } : {}),
    },
    workoutPlanExercise: {
      findMany: async () => [...live].sort((a, b) => a.order - b.order),
      updateMany: async () => void (live = []),
      createMany: async ({ data }: { data: Array<Record<string, unknown>> }) =>
        void (live = data.map(({ workout_plan_id: _plan, ...r }, i) => store(r, i))),
    },
    workoutPlanRevision: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        const by = stub<{ revision_index: number } | undefined>(
          where.workout_plan_id_revision_index,
        );
        return versions.find((v) => v.id === where.id || v.revision_index === by?.revision_index);
      },
      create: async ({ data }: { data: Omit<Version, 'id'> }) => {
        versions.push({ ...data, id: `v${versions.length}` });
        return { id: `v${versions.length - 1}`, created_at: new Date(0) };
      },
    },
  };
  const user = { findUnique: async () => ({ coach_id: null }) };
  const prisma = { ...tx, user, $transaction: (run: (t: typeof tx) => unknown) => run(tx) };
  const none = stub<never>({});
  const service = new WorkoutBuilderAutosaveService(stub(prisma), none, none, none);
  const token = () => computeLockToken(plan.id, plan.version, plan.head_revision_id);
  return {
    token,
    head: () => versions.length - 1,
    rows: () => [...live].sort((a, b) => a.order - b.order),
    /** All that is stored of each row but its id, first to last. */
    stored: bare,
    names: () => bare().map((r) => r.exercise_external_id),
    save: (ops: object[], lock_token = token()) =>
      service.applyAutosave(
        plan.id,
        { userId: 'K' },
        { base_revision_index: versions.length - 1, lock_token, cause: 'autosave', ops },
      ),
    undo: (to_revision_index: number) =>
      service.applyUndo(plan.id, { userId: 'K' }, { to_revision_index }),
  };
}

const SQUAT = line('back-squat', {
  ...{ weight_lbs: 185, rest_seconds: 120, notes: 'Slow on the way down.' },
  alternative_external_ids: ['leg-press', 'goblet-squat'],
});
const BENCH = line('bench-press', { weight_lbs: 135, alternative_external_ids: ['push-up'] });
const PLANK = line('plank', { reps_or_duration_seconds: 45, unit: 'seconds' });
const THREE = ['row', 'press', 'curl'].map((name) => line(name, { superset_group_id: 'A' }));
const NEW = line('front-squat', { sets: 4 });
const add = (name: string, order: number) => ({
  op: 'upsert_exercise',
  payload: { exercise_external_id: name, order, sets: 3, reps_or_duration_seconds: 5 },
});

describe('SWAP-ONE-UNDO: a new exercise is stored where the coach put it', () => {
  beforeAll(() => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'swap-one-undo-test-secret-0123456789';
  });

  it.each<[string, Line[], number]>([
    ['the first', [SQUAT, BENCH, PLANK], 0],
    ['a middle one', [SQUAT, BENCH, PLANK], 1],
    ['the last', [SQUAT, BENCH, PLANK], 2],
    ['one in a superset of three', [SQUAT, ...THREE, PLANK], 2],
  ])(
    '1. swap %s: it stands there after one save, and one Undo gives back all of before',
    async (_name, list, at) => {
      const w = workout(...list);
      const [rows, before] = [w.rows(), w.stored()];
      const { superset_group_id } = rows[at];
      const after = rows.map((r, i): Line => (i === at ? { ...NEW, superset_group_id } : r));
      const ops = phoneOps(rows, after);
      expect(ops.map((o) => o.op)).toEqual(['upsert_exercise', 'remove_exercise']);
      await w.save(ops);
      expect(w.names()).toEqual(after.map((r) => r.exercise_external_id));
      expect([w.head(), w.stored()[at].superset_group_id]).toEqual([1, superset_group_id]);
      await w.undo(0);
      expect(w.stored()).toEqual(before);
    },
  );

  const [N, M, O] = ['new-1', 'new-2', 'new-3'].map((name) => line(name));
  it.each<[string, Line[], (r: Line[]) => Line[]]>([
    [
      '2. two new ones at places 2 and 4 of five',
      [SQUAT, BENCH, PLANK],
      ([a, b, c]) => [a, N, b, M, c],
    ],
    ['2. three new ones at the end, in the order they came', [SQUAT], ([a]) => [a, N, M, O]],
    [
      '3. a new one at place 1, every other row one further',
      [SQUAT, BENCH, PLANK],
      (r) => [N, ...r],
    ],
    [
      '4. one taken out at the end, a new one at place 2',
      [SQUAT, BENCH, PLANK],
      ([a, b]) => [a, N, b],
    ],
    [
      '4. the first one taken out, a new one before the last',
      [SQUAT, BENCH, PLANK],
      ([, b, c]) => [b, N, c],
    ],
  ])('%s: the list is stored as the coach sees it', async (_name, list, change) => {
    const w = workout(...list);
    const [rows, before] = [w.rows(), w.stored()];
    const after = change(rows);
    await w.save(phoneOps(rows, after));
    expect(w.stored().map((r) => [r.order, r.exercise_external_id])).toEqual(
      after.map((r, i) => [i + 1, r.exercise_external_id]),
    );
    await w.undo(0);
    expect(w.stored()).toEqual(before);
  });

  it('5. every other row keeps all its fields, its unit and its alternatives; the new one has no alternatives', async () => {
    const w = workout(SQUAT, BENCH, PLANK, ...THREE);
    await w.save(phoneOps(w.rows(), [NEW, ...w.rows()]));
    const others = w.stored().filter((r) => r.exercise_external_id !== 'front-squat');
    expect(others.map(({ order: _order, ...r }) => r)).toEqual([SQUAT, BENCH, PLANK, ...THREE]);
    const [made] = w.stored().filter((r) => r.exercise_external_id === 'front-squat');
    expect(made).toMatchObject({ sets: 4, unit: 'reps' });
    expect(made.alternative_external_ids).toBeUndefined();
  });

  it.each([
    ['first', 0],
    ['middle', 1],
    ['last', 2],
  ])(
    '6. stored numbers with gaps (2, 5, 9), a swap of the %s one: it stands there',
    async (_name, at) => {
      const w = workout({ ...SQUAT, order: 2 }, { ...BENCH, order: 5 }, { ...PLANK, order: 9 });
      const after = w.rows().map((r, i): Line => (i === at ? NEW : r));
      await w.save(phoneOps(w.rows(), after));
      expect(w.names()).toEqual(after.map((r) => r.exercise_external_id));
    },
  );

  it('7. new rows that all say place 1 stand behind the one that was there, in the order they came', async () => {
    const w = workout(SQUAT);
    await w.save([add('a', 1), add('b', 1), add('c', 1)]);
    expect(w.names()).toEqual(['back-squat', 'a', 'b', 'c']);
  });

  it('8. a reorder gives the order it names, alone and behind other changes of the same save', async () => {
    const w = workout(SQUAT, BENCH, PLANK);
    const [a, b, c] = w.rows();
    await w.save([{ op: 'reorder', row_ids: [c.id, a.id, b.id] }]);
    expect(w.names()).toEqual(['plank', 'back-squat', 'bench-press']);
    const [d, e, f] = w.rows();
    const ops = phoneOps(w.rows(), [f, { ...d, sets: 5 }, e]);
    expect(ops[ops.length - 1].op).toBe('reorder');
    await w.save(ops);
    expect(w.stored().map((r) => [r.order, r.exercise_external_id, r.sets])).toEqual([
      [1, 'bench-press', 3],
      [2, 'plank', 5],
      [3, 'back-squat', 3],
    ]);
  });

  it('8. a save with only a name, a number or a removal leaves the order', async () => {
    const w = workout(SQUAT, BENCH, PLANK);
    await w.save([{ op: 'plan_meta', meta: { name: 'Lower B' } }]);
    const [a, b, c] = w.rows();
    await w.save(phoneOps(w.rows(), [a, { ...b, sets: 5 }, c]));
    expect(w.names()).toEqual(['back-squat', 'bench-press', 'plank']);
    await w.save([{ op: 'remove_exercise', row_id: w.rows()[1].id }]);
    expect(w.stored().map((r) => [r.order, r.exercise_external_id])).toEqual([
      [1, 'back-squat'],
      [2, 'plank'],
    ]);
  });

  it('9. a place past the end is the last one, and the numbers have no gap', async () => {
    const w = workout(SQUAT, BENCH);
    await w.save([add('far', 99)]);
    expect(w.stored().map((r) => [r.order, r.exercise_external_id])).toEqual([
      [1, 'back-squat'],
      [2, 'bench-press'],
      [3, 'far'],
    ]);
  });

  it('10. a save with an old lock token is the 409 of today, and nothing is written', async () => {
    const w = workout(SQUAT, BENCH);
    const old = w.token();
    await w.save([add('a', 3)]);
    const before = w.stored();
    const refused = await w.save([add('b', 1)], old).catch((e: ConflictException) => e);
    expect(refused).toBeInstanceOf(ConflictException);
    expect(stub<ConflictException>(refused).getResponse()).toMatchObject({
      code: 'autosave_lock_stale',
      head_revision_index: 1,
    });
    expect([w.head(), w.stored()]).toEqual([1, before]);
  });
});
