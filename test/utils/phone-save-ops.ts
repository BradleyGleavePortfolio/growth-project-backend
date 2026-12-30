/** SWAP-ONE-UNDO-BE: one exercise of a workout as the builder has it; one without an id is new. */
export interface Line {
  id?: string;
  exercise_external_id: string;
  sets: number;
  reps_or_duration_seconds: number;
  weight_lbs: number | null;
  rest_seconds: number | null;
  superset_group_id: string | null;
  notes: string | null;
  unit: 'reps' | 'seconds';
  alternative_external_ids?: string[];
}

export const line = (exercise_external_id: string, more: Partial<Line> = {}): Line => ({
  ...{ exercise_external_id, sets: 3, reps_or_duration_seconds: 5, weight_lbs: null },
  ...{ rest_seconds: null, superset_group_id: null, notes: null, unit: 'reps' as const, ...more },
});

/** What an upsert carries: the swaps (alternatives) are not in it, only "Save changes" sets them. */
const payload = (r: Line, order: number) => {
  const { exercise_external_id, sets, reps_or_duration_seconds, unit } = r;
  const { weight_lbs, rest_seconds, superset_group_id, notes } = r;
  const load = { weight_lbs, rest_seconds, superset_group_id, notes };
  return { exercise_external_id, order, sets, reps_or_duration_seconds, unit, ...load };
};

/**
 * The ops the phone sends for one change (diffWorkingCopy in its workoutBuilderAutosaveDiff.ts): each new row and each
 * row whose fields or place changed, with its true place; then the rows taken out; then, when no row is new, the order.
 */
export function phoneOps(before: Line[], after: Line[]) {
  const upserts = after.flatMap((r, i) => {
    const now = payload(r, i + 1);
    const at = before.findIndex((b) => r.id && b.id === r.id);
    if (at >= 0 && JSON.stringify(payload(before[at], at + 1)) === JSON.stringify(now)) return [];
    return [{ op: 'upsert_exercise', ...(r.id ? { row_id: r.id } : {}), payload: now }];
  });
  const ids = after.flatMap((r) => r.id ?? []);
  const kept = before.flatMap((r) => r.id ?? []).filter((id) => ids.includes(id));
  const gone = before.flatMap((r) => (r.id && !ids.includes(r.id) ? [r.id] : []));
  const moved = ids.length === after.length && ids.length > 1 && ids.join() !== kept.join();
  return [
    ...upserts,
    ...gone.map((row_id) => ({ op: 'remove_exercise', row_id })),
    ...(moved ? [{ op: 'reorder', row_ids: ids }] : []),
  ];
}

export const SQUAT = line('back-squat', {
  ...{ weight_lbs: 185, rest_seconds: 120, notes: 'Slow on the way down.' },
  alternative_external_ids: ['leg-press', 'goblet-squat'],
});
export const BENCH = line('bench-press', {
  weight_lbs: 135,
  alternative_external_ids: ['push-up'],
});
export const PLANK = line('plank', { reps_or_duration_seconds: 45, unit: 'seconds' });
export const THREE = ['row', 'press', 'curl'].map((n) => line(n, { superset_group_id: 'A' }));
export const NEW = line('front-squat', { sets: 4 });
