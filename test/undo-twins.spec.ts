/** LS lens, growth-project-backend#1423: own examples and invariants for a change carried to a later day. */
import * as edits from '../src/workout-builder/plan-day-edits';
import { changeFor } from '../src/workout-builder/plan-day-later';

const LISTED: Record<string, string> = { squat: 'seed:legs-001', front: 'seed:legs-002' };
type Row = any;
const FORM = /^(\S+)(?: (\d+)x(\d+)(s?))?(?: \/(\d+))?(?: @([\d.]+))?(?: "([^"]*)")?(?: \((\w)\))?$/;
const day = (rows: string[], start = 1): Row[] =>
  rows.map((text, i) => {
    const [, id, sets, count, seconds, rest, weight, notes, group] = FORM.exec(text)!;
    return {
      ...{ exercise_external_id: LISTED[id] ?? id, order: i + start, sets: Number(sets ?? 3) },
      ...{ reps_or_duration_seconds: Number(count ?? 10), unit: seconds ? 'seconds' : 'reps' },
      ...{ rest_seconds: Number(rest ?? 90), weight_lbs: weight ? Number(weight) : null },
      ...{ notes: notes ?? null, superset_group_id: group ?? null },
      alternative_external_ids: ['choice'],
    };
  });
const nameOf = (r: Row) =>
  Object.keys(LISTED).find((n) => LISTED[n] === r.exercise_external_id) ?? r.exercise_external_id;
const text = (r: Row) =>
  [
    nameOf(r),
    `${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}`,
    r.rest_seconds === 90 ? null : `/${r.rest_seconds}`,
    r.weight_lbs === null ? null : `@${r.weight_lbs}`,
    r.notes === null ? null : `"${r.notes}"`,
    r.superset_group_id === null ? null : `(${r.superset_group_id})`,
  ]
    .filter((p) => p !== null)
    .join(' ');
const out: string[] = [];
const say = (...x: unknown[]) => out.push(x.map((y) => (typeof y === 'string' ? y : JSON.stringify(y))).join(' '));
afterAll(() => {
  process.stdout.write('\n' + out.map((l) => `LS| ${l}`).join('\n') + '\n');
});
/** The edited day after the save, and the later day after it (or null). */
const both = (here: Row[], list: any[], there: Row[]) => {
  const placed = edits.placedRows(here, list)!;
  return {
    here: edits.leavesAll(here, placed) ? here : edits.aloneIsNormal(placed),
    there: changeFor(here, placed)(there),
  };
};
const show = (what: string, here: string[], list: any[], ...days: string[][]) => {
  const rows = days.map((d) => both(day(here), list, day(d)));
  say(`${what}: here ${JSON.stringify(here)} -> ${JSON.stringify((both(day(here), list, day(here)).here as Row[]).map(text))}`);
  rows.forEach((r, i) => say(`    later ${JSON.stringify(days[i])} -> ${r.there ? JSON.stringify(r.there.map(text)) : 'stays'}`));
  return rows.map((r) => r.there?.map(text) ?? 'stays');
};
const id = (n: string) => ({ exercise_external_id: LISTED[n] ?? n });
const add = (n: string, o: object = {}) => ({ ...id(n), sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 90, ...o });

describe('random days against rules read from the order, not from the code', () => {
  const rng = (seed: number) => { let last = seed; return () => (last = (last * 48271) % 2147483647) / 2147483647; };
  const world = (seed: number, groups: 'none' | 'whole' | 'raw') => {
    const r = rng(seed);
    const pick = <X>(...from: X[]): X => from[Math.floor(r() * from.length)];
    const name = () => pick('squat', 'back-squat', 'front', 'press', 'row', 'dip', 'curl', 'plank');
    const random = (): Row[] => {
      const rows = day(Array.from({ length: 1 + Math.floor(r() * 7) }, () => `${name()} ${pick(3, 3, 4)}x${pick(8, 10)}${pick('', '', ' /60')}${pick('', '', ' @60')}${pick('', '', ' "Slow"')}`), pick(0, 1, 5));
      if (groups === 'raw') return rows.map((row) => ({ ...row, superset_group_id: r() < 0.5 ? pick('g', 'h') : null }));
      if (groups === 'whole') {
        let i = 0; let g = 0;
        while (i < rows.length) {
          const n = r() < 0.4 ? 2 + Math.floor(r() * 2) : 1;
          if (n > 1 && i + n <= rows.length) { const sets = rows[i].sets; for (let k = 0; k < n; k++) rows[i + k] = { ...rows[i + k], sets: r() < 0.9 ? sets : 5, superset_group_id: `s${g}` }; g++; }
          i += n;
        }
      }
      return rows;
    };
    const fields = () => ({
      ...(r() < 0.3 ? { sets: pick(3, 4, 5) } : {}),
      ...(r() < 0.25 ? { reps_or_duration_seconds: pick(8, 10, 12), unit: pick('reps', 'reps', 'seconds') } : {}),
      ...(r() < 0.2 ? { rest_seconds: pick(null, 45) } : {}),
      ...(r() < 0.2 ? { weight_lbs: pick(null, 100), notes: pick(null, 'Deep') } : {}),
    });
    const change = (here: Row[]) => {
      const list: any[] = here.filter(() => r() > 0.15).map((row) => ({ from: row.order, ...fields(), ...(r() < 0.25 ? id(name()) : {}) }));
      if (!list.length || r() < 0.3) list.splice(pick(0, 1, 9), 0, add(name(), fields()));
      if (r() < 0.3) list.splice(Math.floor(r() * list.length), 0, ...list.splice(0, 1));
      return list;
    };
    return { r, pick, random, change };
  };
  const key = (row: Row) => edits.keyOf(row.exercise_external_id);

  it.each([[9, 0], [77, 0], [1225, 0], [9, 0.3], [77, 0.3], [1225, 0.3]])('the twins, no supersets, seed %i, a second one added at %f', (seed, second) => {
    const w = world(seed, 'none');
    const seen: Record<string, number> = {};
    const add1 = (k: string) => (seen[k] = (seen[k] ?? 0) + 1);
    for (let n = 0; n < 6000; n++) {
      const here = w.random();
      const list = w.change(here);
      const first = list.find((p: any) => p.from === undefined);
      if (second && w.r() < second) list.push({ ...(first ?? add(w.pick('squat', 'curl', 'dip'))), sets: 1 });
      const one = (rows: Row[]) => rows.map((r) => ({ ...r, exercise_external_id: key(r) }));
      const got = both(here, list, here);
      const [mine, there] = [one(got.here), got.there && one(got.there)];
      const twin = there ?? one(here);
      const placed = edits.placedRows(here, list)!;
      const keysOf = (rows: any[]) => rows.map(key).sort().join();
      if (placed.some((p) => placed.some((o) => o !== p && key(o) === key(p)))) add1('of all: an exercise twice after the save');
      if (here.some((p) => here.some((o) => o !== p && key(o) === key(p)))) add1('of all: an exercise twice before it');
      const off = here.filter((h) => !placed.some((p) => p.from === h.order)).map(key);
      if (placed.some((p) => p.from === null && off.includes(key(p)))) {
        add1('of all: taken off and added again');
        if (!there) add1('of all: taken off and added again just as it was');
      }
      // What the coach left standing here, in number: none of it may be missing on the twin.
      const left = placed.filter((p) => p.from !== null);
      if (twin.length < left.length) { add1('LOST AN EXERCISE'); say('LOST', here.map(text), list, twin.map(text)); }
      if (JSON.stringify(mine.map(text)) === JSON.stringify(twin.map(text))) { add1('same'); continue; }
      const extra = placed.findIndex((p) => p.from === null);
      const without = mine.filter((_, i) => i !== extra);
      const stands = extra >= 0 && placed.some((p, i) => i !== extra && key(p) === key(placed[extra])) && !off.includes(key(placed[extra]));
      if (stands && JSON.stringify(without.map(text)) === JSON.stringify(twin.map(text))) { add1('an added exercise that stands here already does not come (rule f), all else the same'); continue; }
      add1(`OTHER ${keysOf(mine) === keysOf(twin) ? 'numbers or order' : 'exercises'}`);
      if (Object.keys(seen).length && (seen['shown'] = (seen['shown'] ?? 0) + 1) <= 6) say(`   other: ${JSON.stringify(here.map(text))} list ${JSON.stringify(list)} edited ${JSON.stringify(mine.map(text))} twin ${JSON.stringify(twin.map(text))}`);
    }
    say(`twins seed ${seed} second ${second}`, seen);
    expect([seen.same, Object.keys(seen).filter((k) => /^(OTHER|LOST)|rule f/.test(k))]).toEqual([6000, []]);
  });
});
