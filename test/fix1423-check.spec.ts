/** LS lens, growth-project-backend#1423: own examples and invariants for a change carried to a later day. */
import { readdirSync, readFileSync } from 'fs';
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

describe('own examples, line a to i', () => {
  it('a: old and new id, first for first, second for second, all of them', () => {
    expect(show('a1 work sets', ['back-squat 1x3', 'rdl 2x6', 'squat 2x6'], [{ from: 1 }, { from: 2 }, { from: 3, sets: 3 }], ['squat 1x3', 'squat 2x6', 'rdl'], ['squat 2x6'])).toEqual([
      ['squat 1x3', 'squat 3x6', 'rdl 3x10'], 'stays']);
    expect(show('a2 every squat goes', ['squat 1x3', 'squat 2x6', 'dip'], [{ from: 3 }], ['squat', 'dip', 'back-squat', 'squat'], ['squat', 'squat'])).toEqual([['dip 3x10'], 'stays']);
    expect(show('a3 warm-up goes, work stays', ['squat 1x3', 'squat 2x6', 'dip'], [{ from: 2 }, { from: 3 }], ['squat 2x7', 'dip'], ['squat 1x3', 'dip', 'squat 2x7'])).toEqual([['dip 3x10'], ['dip 3x10', 'squat 2x7']]);
  });
  it('b, c: swap, numbers, unit', () => {
    expect(show('b swap with a note and new sets', ['squat 4x8 @100 "Old"', 'row'], [{ from: 1, ...id('press'), sets: 5, notes: 'New' }, { from: 2 }], ['row', 'squat 4x6 @120 "Mine"'], ['squat 3x8 @100'])).toEqual([
      ['row 3x10', 'press 5x6 "New"'], ['press 3x8 "New"']]);
    expect(show('c unit', ['plank 3x30s'], [{ from: 1, reps_or_duration_seconds: 45 }], ['plank 3x30s'], ['plank 3x30'], ['plank 2x30s /30'])).toEqual([['plank 3x45s'], 'stays', ['plank 2x45s /30']]);
  });
  it('d, e, i: supersets and removals', () => {
    expect(show('d rounds', ['squat (g)', 'press (g)'], [{ from: 1, sets: 4 }, { from: 2, sets: 4 }], ['squat', 'press'], ['press (x)', 'dip (x)', 'squat'], ['squat 5x5 (x)', 'press (x)'])).toEqual([
      ['squat 4x10', 'press 4x10'], ['press 4x10 (x)', 'dip 4x10 (x)', 'squat 4x10'], 'stays']);
    expect(show('e, i removal, a superset on one side only', ['squat (g)', 'press (g)', 'dip'], [{ from: 2 }, { from: 3 }], ['squat (x)', 'row (x)', 'press'], ['squat (x)', 'row (x)', 'dip (x)'], ['squat'])).toEqual([
      ['row 3x10', 'press 3x10'], ['row 3x10 (x)', 'dip 3x10 (x)'], 'stays']);
  });
  it('f, g: added and new order', () => {
    expect(show('f behind the second', ['squat', 'dip', 'squat', 'row'], [{ from: 1 }, { from: 2 }, { from: 3 }, add('curl'), { from: 4 }], ['squat', 'squat (x)', 'press (x)', 'dip'], ['squat', 'dip'], ['curl 1x1', 'squat', 'squat'])).toEqual([
      ['squat 3x10', 'squat 3x10 (x)', 'press 3x10 (x)', 'curl 3x10', 'dip 3x10'], ['squat 3x10', 'dip 3x10', 'curl 3x10'], 'stays']);
    expect(show('g order', ['squat', 'dip', 'row'], [{ from: 3 }, { from: 1 }, { from: 2 }], ['back-squat 5x5', 'dip', 'row'], ['dip', 'squat', 'row'], ['squat', 'dip'])).toEqual([
      ['row 3x10', 'back-squat 5x5', 'dip 3x10'], 'stays', 'stays']);
  });
});

describe('the sign-up programs, whose days all have an exercise twice', () => {
  const file: any = JSON.parse(readFileSync(`seed/${readdirSync('seed').find((f) => f.endsWith('-programs.v1.json'))}`, 'utf8'));
  const plans = file.programs.flatMap((p: any) => p.plans.map((x: any) => ({ program: p, rows: x.exercises ?? x.rows ?? x.planned_exercises ?? [] })));
  const rowsOf = (p: any): Row[] =>
    [...p.rows].sort((a: any, b: any) => a.order - b.order).map((r: any) => ({
      ...{ exercise_external_id: r.exercise_external_id, order: r.order, sets: r.sets, reps_or_duration_seconds: r.reps_or_duration_seconds },
      ...{ unit: r.unit ?? (String(r.notes ?? '').startsWith('SECONDS.') ? 'seconds' : 'reps'), rest_seconds: r.rest_seconds ?? null },
      ...{ weight_lbs: r.weight_lbs ?? null, notes: r.notes ?? null, superset_group_id: r.superset_group_id ?? null, alternative_external_ids: [] },
    }));
  const short = (r: Row) => `${r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''} ${/WARM-UP|WORK|COOLDOWN/.exec(r.notes ?? '')?.[0] ?? '-'}`;
  it('work sets of the squat, a swap of the work squat, and all squats out: over every later day of the program', () => {
    expect(plans.length).toBeGreaterThan(20);
    const byProgram = new Map<any, Row[][]>();
    for (const p of plans) byProgram.set(p.program, [...(byProgram.get(p.program) ?? []), rowsOf(p)]);
    let bad = 0;
    for (const [, days] of byProgram) {
      const here = days[0];
      const squats = here.filter((r) => edits.keyOf(r.exercise_external_id) === edits.keyOf('back-squat'));
      const work = squats[squats.length - 1];
      if (!work) { say('no squat in', here.map(short)); continue; }
      const list = (over: any) => here.map((r) => ({ from: r.order, ...over[r.order] }));
      const more = list({ [work.order]: { sets: work.sets + 1 } });
      const swap = list({ [work.order]: { exercise_external_id: 'leg-press' } });
      const off = here.filter((r) => !squats.includes(r)).map((r) => ({ from: r.order }));
      say('program day 1', here.map(short));
      for (const [n, l] of Object.entries({ more, swap, off })) {
        const placed = edits.placedRows(here, l)!;
        const carry = changeFor(here, placed);
        days.slice(1).forEach((d, i) => {
          const after = carry(d);
          const was = d.map(short);
          const now = after?.map(short) ?? null;
          if (i < 2 || !after) say(`  ${n} later day ${i + 2}`, was.join(' | '), '=>', now?.join(' | ') ?? 'stays');
          // Warm-ups and cool-downs are never what a change of the work set touches.
          const calm = (rows: string[]) => rows.filter((x) => /WARM-UP|COOLDOWN/.test(x)).join();
          if (now && n !== 'off' && calm(was) !== calm(now)) { bad++; say('   BAD', n, i + 2, was, now); }
          if (n === 'off' && now?.some((x) => x.startsWith('back-squat'))) { bad++; say('   BAD off', now); }
        });
      }
    }
    let back = 0;
    for (const [, days] of byProgram) for (const here of days) for (const work of here) {
      const save = (h: Row[], rest: Row[][], to: any) => {
        const placed = edits.placedRows(h, h.map((r) => ({ from: r.order, ...(r.order === to.order ? to.over : {}) })))!;
        const carry = changeFor(h, placed);
        const num = (rows: Row[], next: any): Row[] => next ? edits.withNewNumbers({ rows, note: null, edits: null, roman: [] }, next, { id: 'k', by: 'c', at: 't', note: null })!.rows : rows;
        return [num(h, edits.aloneIsNormal(placed)), rest.map((d) => num(d, carry(d)))] as [Row[], Row[][]];
      };
      const [mine, others] = save(here, days, { order: work.order, over: { exercise_external_id: 'my-own-move' } });
      const at = mine[here.indexOf(work)].order;
      const [mine2, others2] = save(mine, others, { order: at, over: { exercise_external_id: work.exercise_external_id, notes: work.notes, weight_lbs: work.weight_lbs } });
      const plain = (d: Row[]) => d.map((r) => `${edits.keyOf(r.exercise_external_id)} ${r.sets}x${r.reps_or_duration_seconds} ${r.unit} ${r.rest_seconds}`).join('|');
      expect(plain(mine2)).toBe(plain(here));
      others2.forEach((d, i) => { back++; if (plain(d) !== plain(days[i])) { bad++; if (bad < 8) say('   BACK', plain(days[i]), '=>', plain(d)); } });
    }
    say('swapped and swapped back, days read', back, 'not as before', bad);
    expect(bad).toBe(0);
  });
});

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
  const F = ['reps_or_duration_seconds', 'unit', 'rest_seconds', 'weight_lbs', 'notes'] as const;

  it.each([['none', 5], ['none', 77], ['whole', 5], ['whole', 77], ['raw', 5]] as const)('supersets %s, seed %i', (groups, seed) => {
    const w = world(seed, groups);
    const seen: Record<string, number> = {};
    const count = (what: string, sample?: () => string) => {
      seen[what] = (seen[what] ?? 0) + 1;
      if (sample && seen[what] <= 2) say(`   sample [${groups}] ${what}: ${sample()}`);
    };
    for (let n = 0; n < 6000; n++) {
      const here = w.random();
      const there = w.random();
      const list = w.change(here);
      const placed = edits.placedRows(here, list)!;
      const frozen = JSON.stringify([here, there, placed]);
      const after = changeFor(here, placed)(there);
      expect(JSON.stringify([here, there, placed])).toBe(frozen); // nothing read is written to
      const sample = () => `${JSON.stringify(here.map(text))} list ${JSON.stringify(list)} later ${JSON.stringify(there.map(text))} => ${JSON.stringify(after?.map(text))}`;
      if (!after) { count('stays'); continue; }
      count('changed');
      // e: never empty; every number once and from this day.
      expect(after.length).toBeGreaterThan(0);
      const from = after.flatMap((x) => x.from ?? []);
      expect(new Set(from).size).toBe(from.length);
      expect(from.every((o) => there.some((t) => t.order === o))).toBe(true);
      // The rows as they are written: new numbers, unique, never one of before.
      const next = edits.withNewNumbers({ rows: there, note: null, edits: null, roman: [] }, after, { id: 'k', by: 'c', at: 't', note: null })!;
      const orders = next.rows.map((x) => x.order);
      expect(new Set([...orders, ...there.map((t) => t.order)]).size).toBe(orders.length + there.length);
      // No exercise more often than before.
      const times = (rows: Row[], k: string) => rows.filter((x) => key(x) === k).length;
      for (const k of new Set(after.map(key))) {
        const came = Math.max(times(there, k), 1);
        const gone = Math.max(...here.map((h) => times(there, key(h))), 1);
        if (times(after, k) > Math.max(came, gone, times(placed, k))) count('DOUBLED', sample);
      }
      // What nobody changed here is not changed there.
      const sameHere = (k: string) => {
        const mine = here.filter((h) => key(h) === k);
        return mine.every((h) => { const p = placed.find((x) => x.from === h.order); return p && key(p) === k && p.sets === h.sets && F.every((f) => p[f] === h[f]); });
      };
      for (const t of there) {
        const now = after.find((x) => x.from === t.order);
        if (!sameHere(key(t))) continue;
        if (!now) { count('UNTOUCHED GONE', sample); continue; }
        if (key(now) !== key(t) || F.some((f) => now[f] !== t[f])) count('UNTOUCHED CHANGED', sample);
        if (now.sets !== t.sets) {
          // Only as a round of a superset that still stands after the change, next to one that was changed.
          const at = after.indexOf(now);
          const partner = [after[at - 1], after[at + 1]].some((p) => p && now.superset_group_id && p.superset_group_id === now.superset_group_id);
          count(partner ? 'rounds' : 'UNTOUCHED SETS, NO PARTNER', partner ? undefined : sample);
        }
      }
      // d: a superset that was even stays even, while it stands.
      const blocks = (rows: Row[]) => rows.reduce<Row[][]>((all, x) => { const l = all[all.length - 1]; if (l && x.superset_group_id && l[0].superset_group_id === x.superset_group_id) l.push(x); else all.push([x]); return all; }, []);
      for (const b of blocks(after).filter((x) => x.length > 1)) {
        const old = b.map((x) => there.find((t) => t.order === x.from)).filter(Boolean);
        if (new Set(old.map((o) => o.sets)).size === 1 && new Set(b.map((x) => x.sets)).size > 1) count('UNEVEN SUPERSET', sample);
        if (b.some((x) => x.from === null)) count('ADDED INSIDE A SUPERSET', sample);
      }
      // Alone in a superset: none.
      const alone = after.some((x, i) => x.superset_group_id && ![after[i - 1], after[i + 1]].some((p) => p?.superset_group_id === x.superset_group_id));
      if (alone) count('ALONE', sample);
    }
    say(`random [${groups}] seed ${seed}`, seen);
    if (groups !== 'raw') for (const k of ['DOUBLED', 'UNTOUCHED GONE', 'UNTOUCHED CHANGED', 'ADDED INSIDE A SUPERSET', 'ALONE']) expect([k, seen[k] ?? 0]).toEqual([k, 0]);
  });

  it.each([9, 77, 1225])('the twins, no supersets, seed %i: what differs and why', (seed) => {
    const w = world(seed, 'none');
    const seen: Record<string, number> = {};
    const add1 = (k: string) => (seen[k] = (seen[k] ?? 0) + 1);
    for (let n = 0; n < 6000; n++) {
      const here = w.random();
      const list = w.change(here);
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
    say(`twins seed ${seed}`, seen);
    expect(Object.keys(seen).filter((k) => /^(OTHER|LOST)/.test(k))).toEqual([]);
  });
});
