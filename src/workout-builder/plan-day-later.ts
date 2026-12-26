/**
 * PLAN-DAYS-LATER-BE: one change of a client's day carried to a later day: the change, never the whole day, so a later day
 * keeps what it had of its own. Plain functions without a database; the rules by letter stand in the pull request.
 */
import {
  aloneIsNormal,
  compared,
  dayText,
  givenAs,
  keyOf,
  type PlacedRow,
  type PlanDayEdits,
} from './plan-day-edits';
import type { AssignmentExerciseRow } from './plan-exercise-fields';

/** The later day's new list, as placedRows gives this day's; null: the day stays as it is. `edits`: that day's own. */
export type CarryTo = (
  later: readonly AssignmentExerciseRow[],
  edits?: PlanDayEdits | null,
) => PlacedRow[] | null;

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
  const here = aloneIsNormal(standing).map((before) => ({
    before,
    key: keyOfRow(before),
    after: after.get(before.order),
  }));
  type Here = (typeof here)[number];
  const leaves = (h: Here) => !h.after || keyOfRow(h.after) !== h.key;
  /** Out of its superset: only one that was taken off and added again, as an added one stands in none. */
  const isOut = (h: Here) =>
    h.after?.superset_group_id === null && h.before.superset_group_id !== null;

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

  return (later, edits = null) => {
    const keys = later.map(keyOfRow);
    const guide = guides(keys);
    // Out of its superset here: out of the one there too, and from between two that stay in it to behind them.
    const left = guide.map((by, i) => !!by && isOut(by) && later[i].superset_group_id !== null);
    const day = later.map((r, i) => (left[i] ? { ...r, superset_group_id: null } : r));
    const groups = day.map((r) => r.superset_group_id);
    const place = later.map(({ superset_group_id: group }, i) => {
      const [first, last] = [groups.indexOf(group), groups.lastIndexOf(group)];
      return left[i] && first < i && i < last ? last + 0.5 : i;
    });
    const rounds = roundsOf(day, guide);
    const rows = day.flatMap((row, i) => {
      const by = guide[i];
      if (by && !by.after) return [];
      const swapped = by !== undefined && leaves(by);
      const next = by?.after ? carried(row, by.before, by.after, swapped) : row;
      const { order: from, ...rest } = { ...row, ...next, sets: rounds[i] };
      // Swapped back to what that day was first given: its own first weight, never the one of this day.
      const own = swapped ? givenAs(edits, from) : undefined;
      if (own && keyOfRow(own) === keyOfRow(rest)) {
        rest.weight_lbs = fits(own, rest) ? own.weight_lbs : null;
      }
      return [{ row: { ...rest, from }, by, key: keys[i], swapped, place: place[i] }];
    });
    rows.sort((a, b) => a.place - b.place);
    // Swapped for an exercise that stands there already: the old one goes off where the new one would stand more often
    // than on this day, unless the old one did so before. What that day had more of the new one before the save, when
    // this day had it too, is its own and does not count.
    const cameFrom = rows.filter((r) => !r.swapped).map((r) => ({ now: r.key, was: r.key }));
    const stand = rows.filter(({ row, key: was, swapped }) => {
      if (!swapped) return true;
      const now = keyOfRow(row);
      const same = cameFrom.filter((other) => other.now === now);
      const onThisDay = listed.filter((key) => key === now).length;
      const before = here.filter((h) => h.key === now).length;
      const more = before && Math.max(0, keys.filter((key) => key === now).length - before);
      const stays = same.length < onThisDay + more || same.every((other) => other.was === was);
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
      return went ? placed.findIndex((p) => keyOfRow(p) === keyOfRow(r)) : -1;
    };
    // An added one counts as one swapped in does (above): it comes while fewer of it stand there than may, and those that
    // stand there already count first. Where it does not come, the next one goes behind the one before it.
    let last: PlacedRow | undefined;
    for (const r of list) {
      if (r.from === null) {
        const times = (all: readonly string[]) => all.filter((key) => key === keyOfRow(r)).length;
        const before = times(here.map((h) => h.key));
        const more = before && Math.max(0, times(keys) - before);
        if (times(placed.map(keyOfRow)) >= times(listed) + more) continue;
        const behind = last ? placeOf(last) : -1;
        let at = last && behind < 0 ? placed.length : behind + 1;
        const group = placed[at - 1]?.superset_group_id;
        while (group && placed[at]?.superset_group_id === group) at += 1;
        placed.splice(at, 0, r);
      }
      last = r;
    }

    // A day that reads the same stays, also where a superset of one or the order of two that are alike is another one.
    const asItWas = dayText(later, null) === dayText(placed, null);
    return placed.length === 0 || asItWas ? null : aloneIsNormal(placed);
  };
}

type Fields = Partial<Omit<AssignmentExerciseRow, 'order'>>;

type Load = Pick<PlacedRow, 'weight_lbs' | 'reps_or_duration_seconds' | 'unit'>;
/**
 * Whether a weight fits a count: one of the same unit, at most a quarter higher than the count it was given for. No weight
 * and 0 lb (body weight) fit every count.
 */
const fits = (given: Load, count: Load): boolean =>
  !given.weight_lbs ||
  (given.unit === count.unit &&
    count.reps_or_duration_seconds <= given.reps_or_duration_seconds * 1.25);

/** The same weight or more there than here, or none on both days (0 lb is as good as none). None beside a load: not known. */
const noLighter = (there: number | null, here: number | null): boolean =>
  (!there && !here) || (there !== null && here !== null && there >= here);

/**
 * What one exercise takes over, without its sets: each field only where the later day had the old value. After a swap to
 * another unit the count is this day's, and after any swap the weight is this day's or none. Without a swap a weight that
 * does not fit the count the row ends with gives way to the one of the other day; the later day's own only to a lighter one.
 */
function carried(
  row: AssignmentExerciseRow,
  before: AssignmentExerciseRow,
  after: PlacedRow,
  swapped: boolean,
): Fields {
  const had = (...fields: Parameters<typeof compared>[1][]) =>
    fields.every((f) => compared(row, f) === compared(before, f));
  const { exercise_external_id, notes, rest_seconds, reps_or_duration_seconds, unit } = after;
  const newCount = (swapped && unit !== before.unit) || had('reps_or_duration_seconds', 'unit');
  const count = newCount ? after : row;
  const comes = !after.weight_lbs || noLighter(row.weight_lbs, before.weight_lbs);
  let weights: Load[] = had('weight_lbs') ? [after, row] : [row, after];
  if (swapped) weights = comes ? [after] : [];
  // What is lighter than a weight that fits, fits too.
  const stays = (row.weight_lbs ?? 0) <= (after.weight_lbs ?? 0);
  return {
    ...(newCount ? { reps_or_duration_seconds, unit } : {}),
    weight_lbs:
      weights.find((given) => fits(given, count) || (given === row && stays))?.weight_lbs ?? null,
    ...(had('rest_seconds') ? { rest_seconds } : {}),
    ...(swapped
      ? { exercise_external_id, alternative_external_ids: [], notes }
      : had('notes') && { notes }),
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
