/** LO lens round 3 of #1423: own numbers. A row: 'squat 5x3 @225 (g)'; 30s is seconds. */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { materialiseClientPlans, parseFixture } from '../src/onboarding/consultation-programs';
import { aloneIsNormal, keyOf, placedRows, withNewNumbers } from '../src/workout-builder/plan-day-edits';
import * as live from '../src/workout-builder/plan-day-later';
import { parseAssignmentRows } from '../src/workout-builder/plan-exercise-fields';
import * as cureA from './lo1423-r3/cure-a';
import * as cureB from './lo1423-r3/cure-b';
import * as old from './lo1423-r3/old';
import * as phone from './lo1423-r3/phone';

jest.setTimeout(400000);
const say = (line: string) => {
  process.stdout.write(`LO3 ${line}\n`);
  console.log(`LO3 ${line}`);
};
const CODES: Record<string, any> = { old, now: live, cureA, cureB };
const ID: Record<string, string> = { squat: 'seed:legs-001', front: 'seed:legs-002' };
const FORM = /^(\S+)(?: (\d+)x(\d+)(s?))?(?: @([\d.]+))?(?: \((\w)\))?$/;
const day = (...rows: string[]): any[] =>
  rows.map((t, i) => {
    const [, id, sets, count, s, w, g] = FORM.exec(t)!;
    return {
      exercise_external_id: ID[id] ?? id, order: i + 1, sets: Number(sets ?? 3), reps_or_duration_seconds: Number(count ?? 10),
      unit: s ? 'seconds' : 'reps', weight_lbs: w ? Number(w) : null, rest_seconds: 90, superset_group_id: g ?? null, notes: null,
      alternative_external_ids: ['choice'],
    };
  });
const text = (r: any) =>
  [
    Object.keys(ID).find((n) => ID[n] === r.exercise_external_id) ?? r.exercise_external_id,
    `${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}`,
    r.weight_lbs === null ? null : `@${r.weight_lbs}`,
    r.superset_group_id ? `(${r.superset_group_id})` : null,
  ].filter(Boolean).join(' ');
const go = (here: string[], list: any[], there: string[], code: any = live): string[] | string => {
  const h = day(...here);
  return code.changeFor(h, placedRows(h, list) as any)(day(...there))?.map(text) ?? 'stays';
};
const id = (n: string) => ({ exercise_external_id: ID[n] ?? n });
const add = (n: string, over = {}) => ({ ...id(n), sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60, ...over });
const reps = (n: number, over = {}) => [{ from: 1, reps_or_duration_seconds: n, ...over }];

describe('the weight: own numbers', () => {
  it('the squat of point 2 ends at 155 on both days', () => {
    const list = reps(10, { sets: 3, weight_lbs: 155 });
    expect(go(['squat 5x3 @225'], list, ['squat 5x3 @225'])).toEqual(['squat 3x10 @155']);
    expect(go(['squat 5x3 @225'], list, ['squat 5x3 @235'])).toEqual(['squat 3x10 @155']);
  });
  it('a swap: no weight on a lighter day, more than a quarter more reps, another unit, or an unknown one', () => {
    const swap = [{ from: 1, ...id('front'), weight_lbs: 160 }];
    const here = ['squat 5x5 @200'];
    expect(go(here, swap, ['squat 5x5 @205'])).toEqual(['front 5x5 @160']);
    expect(go(here, swap, ['squat 5x6 @200'])).toEqual(['front 5x6 @160']);
    expect(go(here, swap, ['squat 5x7 @205'])).toEqual(['front 5x7']);
    expect(go(here, swap, ['squat 5x5 @199.5'])).toEqual(['front 5x5']);
    expect(go(here, swap, ['squat 5x5'])).toEqual(['front 5x5']);
    expect(go(here, swap, ['squat 5x5s @205'])).toEqual(['front 5x5s']);
    expect(go(['squat 5x5'], swap, ['squat 5x5 @45'])).toEqual(['front 5x5']);
    const seconds = [{ from: 1, ...id('hold'), weight_lbs: 25, unit: 'seconds', reps_or_duration_seconds: 40 }];
    expect(go(here, seconds, ['squat 5x12 @205'])).toEqual(['hold 5x40s @25']);
    expect(go(here, seconds, ['squat 5x5 @95'])).toEqual(['hold 5x40s']);
  });
  // The coach raises the reps by more than a quarter; a later day that was written lighter must not get heavier.
  it.each([
    ['deload week, only the reps changed here', ['squat 5x5 @200'], reps(8), ['squat 3x5 @150'], 0, 150],
    ['deload week, reps and weight changed here', ['squat 5x5 @200'], reps(8, { weight_lbs: 175 }), ['squat 3x5 @150'], 0, 150],
    ['light Friday, 8 to 12 reps', ['squat 3x8 @100'], reps(12), ['press', 'squat 3x8 @70'], 1, 70],
    ['a warm-up in front of the work sets there', ['squat 3x5 @200'], reps(8, { weight_lbs: 175 }), ['squat 1x5 @45', 'squat 3x5 @205'], 0, 45],
    ['an old injury: the light day of a hold', ['plank 3x30s @45'], reps(60), ['plank 3x30s @10'], 0, 10],
  ])('LIGHT DAY %s', (what, here, list, there, at, own) => {
    for (const [name, code] of Object.entries(CODES)) say(`light | ${what} | ${name} | ${there.join(', ')} -> ${go(here, list, there, code)}`);
    const h = day(...here);
    const rows: any = live.changeFor(h, placedRows(h, list as any) as any)(day(...there)) ?? day(...there);
    expect(rows[at].weight_lbs ?? 0).toBeLessThanOrEqual(own);
  });
});

it('six week programs: what every later week reads', () => {
  const plans: Record<string, string[]> = {
    linear: ['5x5 @200', '5x5 @205', '5x5 @210', '3x5 @150', '5x5 @215', '5x5 @220'],
    'reps 8 to 10': ['3x8 @135', '3x9 @135', '3x10 @135', '3x8 @145', '3x9 @145', '3x10 @145'],
    'reps 8 to 12': ['3x8 @100', '3x10 @100', '3x12 @100', '3x8 @105', '3x10 @105', '3x12 @105'],
    wave: ['4x8 @155', '4x6 @170', '4x4 @185', '4x8 @160', '4x6 @175', '4x4 @190'],
    'heavy and light': ['5x5 @200', '3x8 @150', '5x5 @205', '3x8 @155', '5x5 @210', '3x8 @160'],
    'no weights': ['3x10', '3x10', '3x12', '3x10', '3x12', '3x12'],
  };
  const edits: [string, (w: number, n: number) => any[]][] = [
    ['swap with a weight', (w) => [{ from: 1, ...id('front'), weight_lbs: Math.round((w || 100) * 0.8) }]],
    ['only 5 lb more', (w) => [{ from: 1, weight_lbs: (w || 100) + 5 }]],
    ['only more reps, by half', (_w, n) => reps(Math.ceil(n * 1.5))],
    ['more reps by half, less weight', (w, n) => reps(Math.ceil(n * 1.5), { weight_lbs: Math.round((w || 100) * 0.85) })],
  ];
  for (const [plan, weeks] of Object.entries(plans))
    for (const [what, list] of edits) {
      const [first, ...later] = weeks.map((w) => [`squat ${w}`]);
      const [h] = day(...first);
      for (const [name, code] of Object.entries(CODES))
        say(`plan | ${plan} | ${what} | ${name} | ${first} | ${later.map((l) => go(first, list(h.weight_lbs, h.reps_or_duration_seconds), l, code)).join(' ; ')}`);
    }
});

describe('supersets', () => {
  const three = ['squat 4x8 @145 (g)', 'row 4x10 (g)', 'dip 4x12 (g)', 'curl 3x12'];
  it('two of three off, one added again: it stands alone, the third is a normal one with its own sets', () => {
    const list = [{ from: 3 }, { from: 4 }, add('row')];
    expect(go(three, list, three)).toEqual(['dip 4x12', 'curl 3x12', 'row 3x10']);
    const own = ['plank 3x30s', 'squat 5x8 @150 (h)', 'row 5x11 (h)', 'dip 5x12 (h)'];
    const rows = go(three, list, own) as string[];
    say(`superset | two of three off, one again | ${rows}`);
    expect([...rows].sort()).toEqual(['dip 5x12', 'plank 3x30s', 'row 5x11']);
  });
  it('both of two off, one added again; and both added again in the other order', () => {
    const pair = ['squat 4x8 @145 (g)', 'row 4x10 (g)', 'curl 3x12'];
    const week = ['squat 4x9 @150 (g)', 'row 4x11 @50 (g)', 'curl 3x12'];
    expect(go(pair, [{ from: 3 }, add('row')], pair)).toEqual(['curl 3x12', 'row 3x10']);
    expect(go(pair, [{ from: 3 }, add('row')], week)).toEqual(['curl 3x12', 'row 3x11 @50']);
    expect(go(pair, [{ from: 3 }, add('row'), add('squat')], pair)).toEqual(['curl 3x12', 'row 3x10', 'squat 3x10']);
    expect(go(pair, [{ from: 3 }, add('row'), add('squat')], ['press', ...week])).toEqual(['press 3x10', 'squat 3x9 @150', 'row 3x11 @50', 'curl 3x12']);
  });
  it('the partner of one that left keeps its rounds, or takes the new ones the coach gave it', () => {
    const pair = ['squat 4x8 (g)', 'row 4x10 (g)', 'curl 3x12'];
    expect(go(pair, [{ from: 1 }, { from: 3 }, add('row')], ['squat 4x8 (g)', 'row 4x10 (g)', 'dip 4x12 (g)'])).toEqual(['squat 4x8 (g)', 'dip 4x12 (g)', 'row 3x10']);
    expect(go(pair, [{ from: 1, sets: 5 }, { from: 3 }, add('row')], pair)).toEqual(['squat 5x8', 'curl 3x12', 'row 3x10']);
  });
  it('the same exercise twice on one day, one of them in a superset', () => {
    const twice = ['squat 4x8 (g)', 'row 4x10 (g)', 'squat 2x12'];
    expect(go(twice, [{ from: 2 }, { from: 3 }, add('squat')], twice)).toEqual(['row 4x10', 'squat 2x12', 'squat 3x10']);
    expect(go(twice, [{ from: 1 }, { from: 2 }, add('squat')], twice)).toEqual(['squat 4x8 (g)', 'row 4x10 (g)', 'squat 3x10']);
    expect(go(twice, [{ from: 2 }, add('squat'), add('squat', { reps_or_duration_seconds: 5 })], twice)).toEqual(['row 4x10', 'squat 3x10', 'squat 3x5']);
    const inside = ['squat 4x8 (g)', 'row 4x10 (g)', 'squat 4x5 (g)'];
    expect(go(inside, [{ from: 2 }, { from: 3 }, add('squat')], inside)).toEqual(['row 4x10 (g)', 'squat 4x5 (g)', 'squat 3x10']);
    expect(go(inside, [{ from: 2 }, add('squat')], inside)).toEqual(['row 4x10', 'squat 3x10']);
    expect(go(['squat 1x5', 'press', 'squat 4x6'], [{ from: 1 }, { from: 2 }, { from: 3, ...id('front') }], ['squat 1x5', 'squat 4x6', 'squat 2x12'])).toEqual(['squat 1x5', 'front 4x6', 'squat 2x12']);
  });
});

it('the sign-up programs: every exercise swapped on all days and back', () => {
  const seed = join(__dirname, '..', 'seed');
  const fx = parseFixture(readFileSync(join(seed, readdirSync(seed).find((n) => n.endsWith('-programs.v1.json'))!), 'utf8'));
  const state = (rows: any) => ({ rows, note: null, edits: null, roman: [] });
  const change = { id: 'k', by: 'c', at: '2026-12-26T09:00:00.000Z', note: null };
  const seen = new Set<string>();
  const count: Record<string, any> = Object.fromEntries(Object.keys(CODES).map((c) => [c, { read: 0, lost: 0 }]));
  for (const p of fx.programs as any[])
    for (const selected_days of [2, 3, 4, 5, 6])
      for (const equipment_variant of ['gym', 'home']) {
        let days: any[][];
        try {
          days = materialiseClientPlans(p.plans, p.fixture_key, { selected_days, equipment_variant, overlay: null } as any, fx.materialisation).map((x: any) => parseAssignmentRows(x.exercises));
        } catch {
          continue;
        }
        if (days.length < 2 || seen.has(JSON.stringify(days))) continue;
        seen.add(JSON.stringify(days));
        for (const [name, code] of Object.entries(CODES))
          for (let d = 0; d < days.length; d++)
            for (let at = 0; at < days[d].length; at++) {
              const others = days.filter((_, i) => i !== d);
              const save = (edited: any[], later: any[][], over: any) => {
                const list: any = placedRows(edited, edited.map((r, i) => ({ from: r.order, ...(i === at ? over : {}) })));
                const carry = code.changeFor(edited, list);
                return { edited: withNewNumbers(state(edited), aloneIsNormal(list) as any, change)!.rows, later: later.map((l) => { const n = carry(l); return (n && withNewNumbers(state(l), n, change)?.rows) || l; }) };
              };
              const a = save(days[d], others, { exercise_external_id: 'my-own-one' });
              const b = save(a.edited, a.later, { exercise_external_id: days[d][at].exercise_external_id, notes: days[d][at].notes });
              const read = (rows: any[]) => rows.map((r) => `${keyOf(r.exercise_external_id)} ${r.sets}x${r.reps_or_duration_seconds}${r.unit}`).join();
              b.later.forEach((l, i) => { count[name].read++; if (read(l) !== read(others[i])) count[name].lost++; });
            }
      }
  say(`programs | ${seen.size} mixes | ${JSON.stringify(count)}`);
  expect(seen.size).toBeGreaterThan(4);
  expect(count.now.lost).toBe(0);
});

const totals: Record<string, Record<string, number>> = {};
it.each([20261226, 815, 4711])('random saves with the steps of the phone, seed %i', (seed0) => {
  let last = seed0;
  const r = () => (last = (last * 48271) % 2147483647) / 2147483647;
  const pick = <X>(from: readonly X[]): X => from[Math.floor(r() * from.length)];
  const NAMES = ['seed:legs-001', 'back-squat', 'seed:legs-002', 'press', 'row', 'dip', 'curl', 'plank'];
  const key = (x: any) => keyOf(x.exercise_external_id);
  const load = () => (r() < 0.3 ? null : r() < 0.1 ? 0 : 20 + 5 * Math.floor(r() * 45));
  const random = (): any[] => {
    const out: any[] = [];
    let g = 0;
    while (out.length < 3 + Math.floor(r() * 4)) {
      const size = r() < 0.35 ? (r() < 0.4 ? 3 : 2) : 1;
      const sets = pick([2, 3, 4, 5]);
      const group = size > 1 ? `g${g++}` : null;
      for (let i = 0; i < size; i++)
        out.push({ exercise_external_id: pick(NAMES), sets, reps_or_duration_seconds: pick([3, 5, 6, 8, 10, 12, 15]), unit: r() < 0.1 ? 'seconds' : 'reps', weight_lbs: load(), rest_seconds: pick([null, 60, 90]), superset_group_id: group, notes: pick([null, null, 'Slow']), alternative_external_ids: ['own'] });
    }
    return out.map((x, i) => ({ ...x, order: i + 1 }));
  };
  const renumber = (rows: any[]) => rows.map((x, i) => ({ ...x, order: i + 1 }));
  const FIELDS = ['sets', 'reps_or_duration_seconds', 'unit', 'weight_lbs', 'rest_seconds', 'notes'];
  const same = (a: any, b: any, fields = FIELDS) => fields.every((f) => (a[f] ?? null) === (b[f] ?? null));
  const fits = (g: any, c: any) => g.unit === c.unit && c.reps_or_duration_seconds <= g.reps_or_duration_seconds * 1.25;
  const n: Record<string, Record<string, number>> = Object.fromEntries(Object.keys(CODES).map((c) => [c, {}]));
  const up = (code: string, what: string) => (n[code][what] = (n[code][what] ?? 0) + 1);
  const examples: string[] = [];
  let saves = 0;
  while (saves < 8000) {
    const here = random();
    let draft = phone.openDraft({ id: 'd', version: 'v', note: null, removed: [], exercises: here.map((x) => ({ ...x, key: key(x), alternatives: 1, was: null, added: false })) });
    for (let s = 1 + Math.floor(r() * 3); s > 0; s--) {
      const row: any = pick(draft.rows);
      const what = r();
      if (what < 0.25) {
        draft = phone.swapRow(draft, row.key, key({ exercise_external_id: pick(NAMES) }));
        if (r() < 0.6) draft = phone.changeRow(draft, row.key, { weight_lbs: load() });
        if (r() < 0.2) draft = phone.changeRow(draft, row.key, { unit: pick(['reps', 'seconds']), reps_or_duration_seconds: pick([8, 30]) });
      } else if (what < 0.4) draft = phone.changeRow(draft, row.key, { reps_or_duration_seconds: pick([3, 5, 8, 10, 12, 15]) });
      else if (what < 0.5) draft = phone.changeRow(draft, row.key, { reps_or_duration_seconds: pick([3, 5, 8, 10, 12, 15]), weight_lbs: load() });
      else if (what < 0.58) draft = phone.changeRow(draft, row.key, { weight_lbs: load() });
      else if (what < 0.66) draft = phone.changeRow(draft, row.key, { sets: pick([2, 3, 4, 5, 6]) });
      else if (what < 0.7) draft = phone.changeRow(draft, row.key, { rest_seconds: pick([30, 120]), notes: pick([null, 'Deep']) });
      else if (what < 0.76) draft = phone.moveRow(draft, row.key, pick(['up', 'down'] as const));
      else if (what < 0.82) draft = phone.removeRow(draft, row.key);
      else if (what < 0.87) draft = phone.addRow(draft, key({ exercise_external_id: pick(NAMES) }));
      else {
        if (!phone.canRemove(draft)) continue;
        const two: any = r() < 0.3 ? pick(draft.rows) : row;
        draft = phone.removeRow(draft, row.key);
        if (two !== row && r() < 0.5) draft = phone.removeRow(draft, two.key);
        draft = phone.addRow(draft, key(row));
        const made = draft.rows[draft.rows.length - 1].key;
        if (r() < 0.5) draft = phone.changeRow(draft, made, { sets: row.sets, reps_or_duration_seconds: row.reps_or_duration_seconds, weight_lbs: pick([row.weight_lbs, load()]) });
        if (r() < 0.3) draft = phone.moveRow(draft, made, 'up');
      }
    }
    const body = phone.saveBody(draft);
    if (!body?.exercises) continue;
    saves++;
    const after: any[] = placedRows(here, body.exercises)!;
    // Four later days: the very same; heavier with other reps; lighter with the same reps; other exercises about it.
    const build = here.map((x) => ({ ...x, weight_lbs: x.weight_lbs && x.weight_lbs + 5, reps_or_duration_seconds: x.reps_or_duration_seconds + pick([0, 0, 1, 2]) }));
    const deload = here.map((x) => ({ ...x, weight_lbs: x.weight_lbs && Math.round(x.weight_lbs * 0.7) }));
    const other = renumber([...random().slice(0, 2).map((x) => ({ ...x, superset_group_id: null })), ...here.filter(() => r() > 0.25)]);
    // What the very same day must read: one taken off and added again is the first taken off; one ADDED that stands already does not come (settled).
    const off = here.filter((x) => !after.some((a) => a.from === x.order));
    const matched = after.map((a) => {
      if (a.from !== null) return a;
      const at = off.findIndex((o) => key(o) === key(a));
      return at < 0 ? { ...a, real: true } : { ...a, from: off.splice(at, 1)[0].order, alternative_external_ids: ['own'] };
    });
    const own = matched.filter((a, i) => !a.real || (!matched.some((m) => !m.real && key(m) === key(a)) && !matched.slice(0, i).some((m) => key(m) === key(a))));
    const read = (rows: any[]) => JSON.stringify(aloneIsNormal(rows).map((x: any) => [key(x), ...FIELDS.map((f) => x[f] ?? null), x.superset_group_id, x.from, x.alternative_external_ids]));
    for (const [name, code] of Object.entries(CODES)) {
      const carry = code.changeFor(here, after);
      const twin = carry(here) ?? here.map((x) => ({ ...x, from: x.order }));
      const full = own.length === after.length;
      up(name, read(twin) === read(own) ? (full ? 'twin the same' : 'twin the same but for an added one') : 'TWIN OTHER');
      if (name === 'now' && read(twin) !== read(own) && examples.length < 5) examples.push(`${read(here)} LIST ${JSON.stringify(body.exercises)} GOT ${read(twin)} WANT ${read(own)}`);
      for (const later of [here, build, deload, other]) {
        const rows = carry(later);
        if (!rows) { up(name, 'day stays'); continue; }
        up(name, 'day changed');
        if (!rows.length) up(name, 'EMPTY');
        for (const x of rows) {
          const was = later.find((l) => l.order === x.from);
          if (!was) continue;
          const swapped = key(was) !== key(x);
          if (x.weight_lbs) {
            const given = [...after.filter((a) => key(a) === key(x)), ...(swapped ? [] : [was])];
            const ok = given.some((g) => g.weight_lbs === x.weight_lbs && fits(g, x));
            const lighter = !swapped && was.weight_lbs === x.weight_lbs && given.some((g) => g.weight_lbs >= x.weight_lbs && fits(g, x));
            if (!ok) up(name, lighter ? 'own weight, lighter than one given for the count' : 'WEIGHT FOR A COUNT IT WAS NOT GIVEN FOR');
            if (swapped) {
              up(name, 'swap with a weight');
              const pairs = matched.filter((a) => a.from !== null && key(a) === key(x)).map((a) => here.find((h) => h.order === a.from)).filter((h) => h && key(h) === key(was));
              if (!pairs.some((h) => (!h.weight_lbs && !was.weight_lbs) || (h.weight_lbs !== null && was.weight_lbs !== null && was.weight_lbs >= h.weight_lbs))) up(name, 'SWAP: LIGHTER OR UNKNOWN THERE');
            } else if (was.weight_lbs && x.weight_lbs > was.weight_lbs && here.filter((h) => key(h) === key(was)).every((h) => h.weight_lbs > was.weight_lbs)) {
              up(name, 'NO SWAP: A LIGHTER DAY GOT A HEAVIER WEIGHT');
              if (here.some((h) => h.weight_lbs === x.weight_lbs && key(h) === key(x))) up(name, 'of these: the coach did not touch the weight');
            }
          } else if (swapped) up(name, 'swap without a weight');
          else if (was.weight_lbs) up(name, matched.some((a) => key(a) === key(x) && !a.weight_lbs) ? 'weight gone, gone here too' : 'weight gone, not gone here');
        }
        // What the coach did not touch: the same numbers, and it still stands there.
        for (const k of new Set(later.map(key))) {
          const hs = here.filter((h) => key(h) === k);
          const quiet = hs.every((h) => after.some((a) => a.from === h.order && key(a) === k && same(a, h))) && after.filter((a) => key(a) === k).length === hs.length;
          if (!quiet) continue;
          const [a, b] = [later.filter((l) => key(l) === k), rows.filter((x: any) => key(x) === k)];
          const fields = a.some((l) => l.superset_group_id) ? FIELDS.slice(1) : FIELDS;
          if (a.length !== b.length || !a.every((l) => b.some((x: any) => x.from === l.order && same(x, l, fields)))) up(name, 'UNTOUCHED ONE MOVED');
          else up(name, 'untouched and the same');
        }
      }
    }
  }
  for (const [name, seen] of Object.entries(n)) {
    say(`random | ${seed0} | ${name} | ${JSON.stringify(seen)}`);
    totals[name] ??= {};
    for (const [k, v] of Object.entries(seen)) totals[name][k] = (totals[name][k] ?? 0) + v;
  }
  examples.forEach((e) => say(`other | ${e}`));
  if (seed0 === 4711) say(`total | ${JSON.stringify(totals)}`);
  expect(n.now['TWIN OTHER'] ?? 0).toBe(0);
  expect(n.now['WEIGHT FOR A COUNT IT WAS NOT GIVEN FOR'] ?? 0).toBe(0);
  expect(n.now['SWAP: LIGHTER OR UNKNOWN THERE'] ?? 0).toBe(0);
  expect(n.now['UNTOUCHED ONE MOVED'] ?? 0).toBe(0);
});
