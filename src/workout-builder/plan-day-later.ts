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

/** An exercise taken off and added again in the same save is the same one, moved: the first taken off, the first added. */
function withMoved(
  standing: readonly AssignmentExerciseRow[],
  placed: readonly PlacedRow[],
): PlacedRow[] {
  const off = standing.filter((s) => !placed.some((r) => r.from === s.order));
  return placed.map((r) => {
    const at = r.from === null ? off.findIndex((s) => keyOfRow(s) === keyOfRow(r)) : -1;
    return at < 0 ? r : { ...r, from: off.splice(at, 1)[0].order };
  });
}

/** `standing`: this day before the change; `sent`: the coach's new list for it (placedRows). */
export function changeFor(
  standing: readonly AssignmentExerciseRow[],
  sent: readonly PlacedRow[],
): CarryTo {
  const list = withMoved(standing, sent);
  const listed = list.map(keyOfRow);
  const after = new Map(list.map((r) => [r.from, r]));
  const here = standing.map((before) => ({
    before,
    key: keyOfRow(before),
    after: after.get(before.order),
  }));
  type Here = (typeof here)[number];
  const leaves = (h: Here) => !h.after || keyOfRow(h.after) !== h.key;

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
    // Swapped for an exercise that stands there already: the old one goes off where the new one would stand more often
    // than on this day, unless the old one did so before.
    const cameFrom = rows.filter((r) => !r.swapped).map((r) => ({ now: r.key, was: r.key }));
    const stand = rows.filter(({ row, key: was, swapped }) => {
      if (!swapped) return true;
      const now = keyOfRow(row);
      const same = cameFrom.filter((other) => other.now === now);
      const onThisDay = listed.filter((key) => key === now).length;
      const stays = same.length < onThisDay || same.every((other) => other.was === was);
      if (stays) cameFrom.push({ now, was });
      return stays;
    });
    // The same exercises in the same old order: they get the order of this day too, new or not.
    if (keys.length === here.length && keys.every((key, i) => key === here[i].key)) {
      const at = (r: (typeof stand)[number]) => list.findIndex((l) => l === r.by?.after);
      stand.sort((a, b) => at(a) - at(b));
    }

    const placed: PlacedRow[] = stand.map((r) => r.row);
    /** Where a row of this day's list stands on the later one: its own place there, or that of the same exercise. */
    const placeOf = (r: PlacedRow): number => {
      const own = stand.find((s) => s.by?.after === r)?.row ?? r;
      if (placed.includes(own)) return placed.indexOf(own);
      const went = rows.some((s) => s.by?.after === r);
      return r.from === null || went ? placed.findIndex((p) => keyOfRow(p) === keyOfRow(r)) : -1;
    };
    // An added one comes as long as it then stands there no more often than on this day, what stands there counted first.
    list.forEach((added, i) => {
      const often = (keys: string[]) => keys.filter((key) => key === keyOfRow(added)).length;
      if (added.from !== null || often(placed.map(keyOfRow)) >= often(listed)) return;
      const behind = i === 0 ? -1 : placeOf(list[i - 1]);
      let at = i > 0 && behind < 0 ? placed.length : behind + 1;
      const group = placed[at - 1]?.superset_group_id;
      while (group && placed[at]?.superset_group_id === group) at += 1;
      placed.splice(at, 0, added);
    });

    return placed.length === 0 || leavesAll(later, placed) ? null : aloneIsNormal(placed);
  };
}

type Fields = Partial<Omit<AssignmentExerciseRow, 'order'>>;

/**
 * What one exercise takes over, without its sets: each field only where the later day had the old value. The weight of a
 * swapped one, and its count when the unit is another, say nothing of the new exercise: those are this day's.
 */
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
    ...((swapped && unit !== before.unit) || had('reps_or_duration_seconds', 'unit')
      ? { reps_or_duration_seconds, unit }
      : {}),
    ...(had('rest_seconds') ? { rest_seconds } : {}),
    ...(swapped
      ? { exercise_external_id: after.exercise_external_id, alternative_external_ids: [], notes }
      : had('notes') && { notes }),
    ...(swapped || had('weight_lbs') ? { weight_lbs } : {}),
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
