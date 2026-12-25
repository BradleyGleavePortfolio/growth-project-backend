/**
 * PLAN-DAYS-LATER-BE: one change of a client's day carried to a later day: the change, never the whole day, so a later day
 * keeps what it had of its own. Plain functions without a database; the rules by letter stand in the pull request.
 */
import { aloneIsNormal, compared, keyOf, leavesAll, type PlacedRow } from './plan-day-edits';
import type { AssignmentExerciseRow } from './plan-exercise-fields';

/** The later day's new list, as placedRows gives this day's; null: the day stays as it is. */
export type CarryTo = (later: readonly AssignmentExerciseRow[]) => PlacedRow[] | null;

const keyOfRow = (r: Pick<PlacedRow, 'exercise_external_id'>): string =>
  keyOf(r.exercise_external_id);

/** `standing`: this day before the change; `list`: the coach's new list for it (placedRows). */
export function changeFor(
  standing: readonly AssignmentExerciseRow[],
  list: readonly PlacedRow[],
): CarryTo {
  const after = new Map(list.map((r) => [r.from, r]));
  const here = standing.map((before) => ({
    before,
    key: keyOfRow(before),
    after: after.get(before.order),
  }));
  type Here = (typeof here)[number];
  const leaves = (h: Here) => !h.after || keyOfRow(h.after) !== h.key;
  const places = list.map((r) => here.findIndex((h) => r.from !== null && h.after === r));
  const moved = places.filter((i) => i >= 0).some((i, n, all) => n > 0 && i < all[n - 1]);

  /**
   * The exercise of this day that each one of the later day goes by: the first for the first, the second for the second.
   * One more than here is on its own, unless every one here was swapped or taken off: then it goes with the last.
   */
  const guides = (keys: readonly string[]): (Here | undefined)[] =>
    keys.map((key, i) => {
      const same = here.filter((h) => h.key === key);
      const nth = keys.slice(0, i).filter((k) => k === key).length;
      return same[nth] ?? (same.every(leaves) ? same[same.length - 1] : undefined);
    });

  return (later) => {
    const keys = later.map(keyOfRow);
    const guide = guides(keys);
    const rounds = roundsOf(later, guide);
    const rows = later.flatMap((row, i) => {
      const by = guide[i];
      if (by && !by.after) return [];
      const swapped = by !== undefined && leaves(by);
      const next = by?.after ? carried(row, by.before, by.after, swapped) : row;
      const { order: from, ...rest } = { ...row, ...next, sets: rounds[i] };
      return [{ row: { ...rest, from }, by, key: keys[i], swapped }];
    });
    // Swapped for an exercise that stands there already: the old one goes off, so that none comes to stand twice.
    const cameFrom = new Map(rows.filter((r) => !r.swapped).map((r) => [r.key, r.key]));
    const stand = rows.filter(({ row, key, swapped }) => {
      if (!swapped) return true;
      const other = cameFrom.get(keyOfRow(row)) ?? key;
      cameFrom.set(keyOfRow(row), other);
      return other === key;
    });
    if (moved && keys.length === here.length && keys.every((key, i) => key === here[i].key)) {
      const at = (r: (typeof stand)[number]) => list.findIndex((l) => l === r.by?.after);
      stand.sort((a, b) => at(a) - at(b));
    }

    const placed: PlacedRow[] = stand.map((r) => r.row);
    /** Where a row of this day's list stands on the later one: its own place there, or that of the same exercise. */
    const placeOf = (r: PlacedRow): number => {
      const own = stand.find((s) => s.by?.after === r);
      if (own) return placed.indexOf(own.row);
      const went = rows.some((s) => s.by?.after === r);
      return r.from === null || went ? placed.findIndex((p) => keyOfRow(p) === keyOfRow(r)) : -1;
    };
    list.forEach((added, i) => {
      if (added.from !== null || placeOf(added) >= 0) return;
      const behind = i === 0 ? -1 : placeOf(list[i - 1]);
      let at = i > 0 && behind < 0 ? placed.length : behind + 1;
      const group = placed[at - 1]?.superset_group_id;
      while (group && placed[at]?.superset_group_id === group) at += 1;
      placed.splice(at, 0, { ...added });
    });

    return placed.length === 0 || leavesAll(later, placed) ? null : aloneIsNormal(placed);
  };
}

type Fields = Partial<Omit<AssignmentExerciseRow, 'order'>>;

/** What one exercise takes over, without its sets: each field only where the later day had the old value. */
function carried(
  row: AssignmentExerciseRow,
  before: AssignmentExerciseRow,
  after: PlacedRow,
  swapped: boolean,
): Fields {
  const had = (...fields: Parameters<typeof compared>[1][]) =>
    fields.every((f) => compared(row, f) === compared(before, f));
  const { weight_lbs, notes, rest_seconds, reps_or_duration_seconds, unit } = after;
  return {
    ...(had('reps_or_duration_seconds', 'unit') ? { reps_or_duration_seconds, unit } : {}),
    ...(had('rest_seconds') ? { rest_seconds } : {}),
    ...(swapped
      ? { exercise_external_id: after.exercise_external_id, alternative_external_ids: [], notes }
      : had('notes') && { notes }),
    ...(had('weight_lbs') ? { weight_lbs } : swapped && { weight_lbs: null }),
  };
}

/** The sets of each row; in a superset they are its rounds: all its rows change, or none does. */
function roundsOf(
  later: readonly AssignmentExerciseRow[],
  guide: readonly ({ before: AssignmentExerciseRow; after?: PlacedRow } | undefined)[],
): number[] {
  const asked = later.map(({ sets }, i) => {
    const by = guide[i];
    return by?.after && by.before.sets === sets ? by.after.sets : sets;
  });
  return later.map(({ sets, superset_group_id: group }, i) => {
    if (group === null) return asked[i];
    const together = later.flatMap((r, n) => (r.superset_group_id === group ? [n] : []));
    const news = new Set(together.map((n) => asked[n]).filter((n) => n !== sets));
    const one = together.every((n) => later[n].sets === sets) && news.size === 1;
    return one ? [...news][0] : sets;
  });
}
