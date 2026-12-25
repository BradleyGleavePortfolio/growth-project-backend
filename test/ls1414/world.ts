import { randomUUID } from 'crypto';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { WorkoutBuilderAutosaveService as Head } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutBuilderAutosaveService as Main } from '../../src/workout-builder/ls1414-main-autosave.service';
import { unitField } from './exerciseUnit';
import type { WorkoutBuilderWorkingCopy as Copy } from './phoneDiff';

export type R = Record<string, any>;
/** A small seeded generator, so a red walk can be walked again. */
export const seeded = (seed: number) => {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, chance: (p: number) => next() < p, of: <T>(l: T[]): T => l[int(l.length)] };
};
export type Rnd = ReturnType<typeof seeded>;

/** One workout, the way the tables hold it, with the partial unique index of the live rows. */
export function server(which: 'head' | 'main', rows: R[]) {
  const plan: R = { id: 'plan', coach_id: 'K', version: 1, head_revision_id: 'v0', program_id: null, week_index: null, day_index: null, day_note: null, name: 'A', type: 'strength', duration_estimate_minutes: 45 };
  let live: R[] = rows.map((r, i) => ({ order: i + 1, ...r, id: r.id ?? randomUUID() }));
  const asc = () => [...live].sort((a, b) => a.order - b.order);
  const bare = () => asc().map(({ id: _id, ...r }) => r);
  const versions: R[] = [{ id: 'v0', revision_index: 0, exercises_json: bare(), plan_meta_json: { name: 'A', type: 'strength', duration_estimate_minutes: 45 } }];
  const tx: R = {
    $queryRaw: async () => [{ head_revision_id: plan.head_revision_id, version: plan.version }],
    workoutPlan: {
      findUnique: async () => plan,
      findUniqueOrThrow: async () => plan,
      update: async ({ data: { version, ...data } }: R) => Object.assign(plan, data, version ? { version: plan.version + 1 } : {}),
    },
    workoutPlanExercise: {
      findMany: async () => asc(),
      updateMany: async () => void (live = []),
      createMany: async ({ data }: R) => {
        const all = [...live, ...data.map(({ workout_plan_id: _p, ...r }: R) => ({ ...r, id: randomUUID() }))];
        if (new Set(all.map((r) => r.order)).size !== all.length) throw new Error('P2002 partial unique index');
        live = all;
      },
    },
    workoutPlanRevision: {
      findUnique: async ({ where }: R) => versions.find((v) => v.id === where.id || v.revision_index === where.workout_plan_id_revision_index?.revision_index),
      create: async ({ data }: R) => {
        versions.push({ ...data, id: `v${versions.length}` });
        return { id: `v${versions.length - 1}`, created_at: new Date(0) };
      },
    },
  };
  const prisma: R = { ...tx, user: { findUnique: async () => ({ coach_id: null }) }, $transaction: (run: any) => run(tx) };
  const none: any = {};
  const service: any = which === 'head' ? new Head(prisma as any, none, none, none) : new Main(prisma as any, none, none, none);
  const token = () => computeLockToken(plan.id, plan.version, plan.head_revision_id);
  return {
    rows: asc,
    stored: bare,
    versions,
    plan,
    head: () => versions.length - 1,
    token,
    /** The plan as GET answers it, and as the page lays it (serverCopyOf in CoachWorkoutBuilderScreen). */
    copy: (): Copy => ({
      meta: { name: plan.name, type: plan.type },
      rows: asc().map((r) => ({ key: r.id, rowId: r.id, exerciseExternalId: r.exercise_external_id, sets: r.sets, repsOrDurationSeconds: r.reps_or_duration_seconds, ...unitField(r.unit), restSeconds: r.rest_seconds, weightLbs: r.weight_lbs, supersetGroupId: r.superset_group_id, notes: r.notes })),
    }),
    save: (ops: R[], at: R = {}) => service.applyAutosave('plan', { userId: 'K' }, { base_revision_index: versions.length - 1, lock_token: token(), cause: 'autosave', ops, ...at }),
    undo: (to: number) => service.applyUndo('plan', { userId: 'K' }, { to_revision_index: to }),
  };
}
export type Server = ReturnType<typeof server>;

let made = 0;
export const newRow = (rnd: Rnd): R => {
  made += 1;
  const unit = rnd.of(['reps', 'seconds']);
  return { exercise_external_id: `ex-${made}`, sets: 1 + rnd.int(6), reps_or_duration_seconds: 1 + rnd.int(60), weight_lbs: rnd.of([null, 45, 135, 0]), rest_seconds: rnd.of([null, 60, 0]), superset_group_id: rnd.of([null, 'A', 'B']), notes: rnd.of([null, 'slow']), unit, alternative_external_ids: rnd.of([[], ['x', 'y'], ['z']]) };
};
export const startList = (rnd: Rnd, n: number, gaps: boolean): R[] => {
  let at = 0;
  return Array.from({ length: n }, () => {
    at += gaps ? 1 + rnd.int(5) : 1;
    return { ...newRow(rnd), order: at };
  });
};

let keys = 0;
/** One act of a coach on the page: what the page's own functions do to its copy. */
export function act(rnd: Rnd, page: Copy, kinds: string[]): Copy {
  const rows = page.rows.map((r) => ({ ...r }));
  const removed = [...(page.removed ?? [])];
  const fresh = () => {
    keys += 1;
    const r = newRow(rnd);
    return { key: `phone-${keys}`, exerciseExternalId: r.exercise_external_id, sets: r.sets, repsOrDurationSeconds: r.reps_or_duration_seconds, unit: r.unit, restSeconds: r.rest_seconds, weightLbs: r.weight_lbs, supersetGroupId: null, notes: null } as any;
  };
  const kind = rnd.of(kinds);
  const i = rnd.int(Math.max(rows.length, 1));
  if (kind === 'add') rows.push(fresh());
  if (kind === 'insert') rows.splice(rnd.int(rows.length + 1), 0, fresh());
  if (kind === 'meta') return { ...page, meta: { ...page.meta, name: `${page.meta.name}x`.slice(-20) } };
  if (rows.length === 0) return { ...page, rows, removed };
  if (kind === 'swap') {
    removed.push(rows[i].key as string);
    rows[i] = { ...fresh(), supersetGroupId: rows[i].supersetGroupId };
  }
  if (kind === 'remove') removed.push(rows.splice(i, 1)[0].key as string);
  if (kind === 'move') {
    const [r] = rows.splice(i, 1);
    rows.splice(rnd.int(rows.length + 1), 0, r);
  }
  if (kind === 'edit') rows[i].sets = 1 + rnd.int(9);
  if (kind === 'note') rows[i].notes = rnd.of([null, 'n1', 'n2']);
  return { ...page, rows, removed };
}
/** What the coach sees of a list, and what is stored of it, in the same words. */
export const seen = (c: Copy) => c.rows.map((r) => [r.exerciseExternalId, r.sets, r.repsOrDurationSeconds, r.unit ?? 'reps', r.restSeconds, r.weightLbs, r.supersetGroupId, r.notes]);
