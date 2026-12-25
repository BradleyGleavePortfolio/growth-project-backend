// @ts-nocheck
/** LO lens, round 2 of growth-project-backend#1423: own numbers. Never merged. */
import { readdirSync, readFileSync, writeSync } from 'fs';
import { join } from 'path';
jest.mock('../src/workout/same-exercise', () => {
  const real = jest.requireActual('../src/workout/same-exercise');
  const seen = new Map();
  return {
    ...real,
    rowOf: (id, name) => {
      if (name !== undefined) return real.rowOf(id, name);
      if (!seen.has(id)) seen.set(id, real.rowOf(id, undefined));
      return seen.get(id);
    },
  };
});
import { materialiseClientPlans, parseFixture } from '../src/onboarding/consultation-programs';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';
import {
  aloneIsNormal, changesOf, keyOf, leavesAll, placedRows, versionText, withNewNumbers,
} from '../src/workout-builder/plan-day-edits';
import { changeFor } from '../src/workout-builder/plan-day-later';
import { parseAssignmentRows } from '../src/workout-builder/plan-exercise-fields';
import { changeFor as changeForR1 } from './lo1423-r1-later';
import * as phone from './lo1423-phone-draft';

jest.setTimeout(600000);
const say = (...parts) => writeSync(1, `LO2| ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`);
const NEW = changeFor;
const R1 = changeForR1;

/** A stored day, the read of it as presentDay gives it, and one save as saveDay does it. */
const state = (rows) => ({ rows, note: null, edits: null, roman: [] });
const read = (s) => {
  const marks = changesOf(s.rows, s.edits, []);
  return {
    id: 'd', version: versionText(s.rows, s.note), note: null, removed: marks.removed,
    exercises: s.rows.map((r, i) => ({ ...r, key: keyOf(r.exercise_external_id), alternatives: 0, ...marks.rows[i] })),
  };
};
let n = 0;
function save(edited, later, body, how = NEW) {
  const change = { id: `k${++n}`, by: 'coach', at: 'now', note: null };
  const list = placedRows(edited.rows, body.exercises);
  if (!list || leavesAll(edited.rows, list)) return { edited, later, changed: [] };
  const next = { ...edited, ...withNewNumbers(edited, aloneIsNormal(list), change) };
  const carry = how(edited.rows, list);
  const changed = [];
  const after = later.map((s, i) => {
    const its = carry(s.rows);
    const out = its && withNewNumbers(s, its, change);
    if (!out) return s;
    changed.push(i);
    return { ...s, ...out };
  });
  return { edited: next, later: after, changed };
}
/** One visit of the coach: steps on the phone's own draft, then Send. */
function visit(edited, later, steps, how = NEW) {
  let draft = phone.openDraft(read(edited));
  for (const step of steps) draft = step(draft);
  const body = phone.saveBody(draft);
  return body?.exercises ? save(edited, later, body, how) : { edited, later, changed: [] };
}
const nth = (d, i) => d.rows[i].key;
const swap = (i, id) => (d) => phone.swapRow(d, nth(d, i), id);
const set = (i, change) => (d) => phone.changeRow(d, nth(d, i), change);
const off = (i) => (d) => phone.removeRow(d, nth(d, i));
const add = (id, change = null) => (d) => {
  const next = phone.addRow(d, id);
  return change ? phone.changeRow(next, next.rows[next.rows.length - 1].key, change) : next;
};
const move = (i, way) => (d) => phone.moveRow(d, nth(d, i), way);

const short = (r) => keyOf(r.exercise_external_id);
const line = (r, withWeight = true) =>
  `${short(r)} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}/${r.rest_seconds ?? '-'}` +
  (withWeight ? `@${r.weight_lbs ?? '-'}${r.notes ? ` "${r.notes}"` : ''}` : '');
/** As a person reads the day: supersets by neighbours, their ids left out. */
const day = (s, withWeight = true) =>
  aloneIsNormal(s.rows).map((r, i, all) => {
    const joined = r.superset_group_id && all[i - 1]?.superset_group_id === r.superset_group_id;
    return `${r.superset_group_id ? (joined ? '+' : '(') : ''}${line(r, withWeight)}`;
  });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- 1. the sign-up programs
const seed = join(__dirname, '..', 'seed');
const file = readdirSync(seed).find((name) => name.endsWith('-programs.v1.json'));
const fx = parseFixture(readFileSync(join(seed, file), 'utf8'));
const programs = () => {
  const out = [];
  const seen = new Set();
  for (const p of fx.programs)
    for (const v of fx.materialisation.frequency_variants[p.fixture_key] ?? [])
      for (const equipment_variant of ['supported-unloaded', 'gym', 'home-dumbbells'])
        for (const overlay of [null, 'extra-care']) {
          let plans;
          try {
            plans = materialiseClientPlans(p.plans, p.fixture_key, { selected_days: v.days_per_week, equipment_variant, overlay }, fx.materialisation);
          } catch { continue; }
          const days = plans.map((x) =>
            parseAssignmentRows(x.exercises.map((e) => ({ ...e, unit: e.unit ?? (/^SECONDS\./.test(e.notes ?? '') ? 'seconds' : 'reps') }))));
          const text = JSON.stringify(days);
          if (seen.has(text)) continue;
          seen.add(text);
          out.push({ name: `${p.fixture_key}/${v.days_per_week}/${equipment_variant}/${overlay ?? '-'}`, days });
        }
  return out;
};

it('1. every exercise of the sign-up programs swapped and swapped back, on the phone, all other days along', () => {
  const all = programs();
  say('programs', all.length, 'days', all.reduce((a, p) => a + p.days.length, 0));
  const foreign = 'seed:legs-030';
  const total = {};
  const examples = {};
  let base = '';
  for (const p of all) {
    const first = !base.includes(`|${p.name.split('/')[0]}|`);
    if (first) base += `|${p.name.split('/')[0]}|`;
    const inProgram = new Set(p.days.flat().map(short));
    expect(inProgram.has(foreign)).toBe(false);
    for (let e = 0; e < p.days.length; e++) {
      const here = p.days[e];
      const keysHere = [...new Set(here.map(short))];
      const others = p.days.filter((_, i) => i !== e);
      const targets = [['foreign', foreign]];
      if (first) {
        targets.push(...keysHere.map((k) => ['stands on this day', k]));
        targets.push(...[...inProgram].filter((k) => !keysHere.includes(k)).map((k) => ['stands on other days only', k]));
      }
      for (let i = 0; i < here.length; i++)
        for (const [kind, target] of targets) {
          if (target === short(here[i])) continue;
          for (const [tag, how] of [['r1', R1], ['now', NEW]]) {
            const start = state(here);
            const one = visit(start, others.map(state), [swap(i, target)], how);
            const back = visit(one.edited, one.later, [swap(i, short(here[i]))], how);
            const t = (total[kind] ??= { r1: { read: 0, lost: 0, other: 0, edited: 0 }, now: { read: 0, lost: 0, other: 0, edited: 0 } })[tag];
            if (!same(day(back.edited, false), day(start, false))) t.edited++;
            back.later.forEach((s, d) => {
              t.read++;
              if (same(day(s, false), day(state(others[d]), false))) return;
              if (s.rows.length < others[d].length) t.lost++; else t.other++;
              examples[`${kind} ${tag}`] ??= [p.name, short(here[i]), '->', target, day(state(others[d]), false), day(one.later[d], false), day(s, false)];
            });
          }
        }
    }
  }
  say('swap and back', total);
  for (const [k, v] of Object.entries(examples)) say('  example', k, v);
  expect(total.foreign.now).toMatchObject({ lost: 0, other: 0, edited: 0 });
  expect(total['stands on this day'].now).toMatchObject({ lost: 0, other: 0, edited: 0 });
});

it('1b. both squats (or any exercise that stands twice) swapped at once and back; and two visits with the days in between', () => {
  let count = 0;
  let wrong = 0;
  for (const p of programs())
    p.days.forEach((here, e) => {
      const others = p.days.filter((_, i) => i !== e);
      const twice = here.map(short).filter((k, i, all) => all.indexOf(k) !== i);
      for (const k of new Set(twice)) {
        const at = here.flatMap((r, i) => (short(r) === k ? [i] : []));
        const one = visit(state(here), others.map(state), at.map((i) => swap(i, 'seed:legs-030')));
        const back = visit(one.edited, one.later, at.map((i) => swap(i, k)));
        back.later.forEach((s, d) => {
          count++;
          if (!same(day(s, false), day(state(others[d]), false))) wrong++;
        });
      }
    });
  say('both at once and back: read', count, 'not as given', wrong);
  expect(wrong).toBe(0);
});

// ---------------------------------------------------------------- 2. hand examples
const r = (order, id, sets, count, over = {}) => ({
  exercise_external_id: id, order, sets, reps_or_duration_seconds: count, unit: 'reps', weight_lbs: null,
  rest_seconds: 90, superset_group_id: null, notes: null, alternative_external_ids: [], ...over,
});
const show = (title, edited, later, steps) => {
  say('##', title);
  say('   edited was', day(edited));
  later.forEach((s, i) => say(`   later ${i} was`, day(s)));
  for (const [tag, how] of [['r1 ', R1], ['now', NEW]]) {
    const out = visit(edited, later, steps, how);
    say(`   ${tag} edited`, day(out.edited), 'changed', out.changed);
    out.later.forEach((s, i) => say(`   ${tag} later ${i}`, day(s)));
  }
};
const SQ = 'seed:legs-001';
const FR = 'seed:legs-002';

it('2. examples', () => {
  show('unit: squat to a wall sit of 30 seconds', state([r(1, SQ, 3, 8, { weight_lbs: 135 }), r(2, 'press', 3, 10)]),
    [state([r(1, SQ, 3, 9, { weight_lbs: 145 }), r(2, 'press', 3, 10)]), state([r(1, SQ, 1, 8, { weight_lbs: 115, rest_seconds: 60 })])],
    [swap(0, 'wall-sit'), set(0, { reps_or_duration_seconds: 30, unit: 'seconds' })]);
  show('weight: heavy Tuesday 5x3 to front squat at 185, light Friday 3x12 along', state([r(1, SQ, 5, 3, { weight_lbs: 225 }), r(2, 'press', 3, 10)]),
    [state([r(1, SQ, 3, 12, { weight_lbs: 135 }), r(2, 'row', 3, 12)]), state([r(1, SQ, 5, 2, { weight_lbs: 245 })])],
    [swap(0, FR), set(0, { weight_lbs: 185 })]);
  show('weight: one work row here, a warm-up and a work row there, leg press at 200', state([r(1, SQ, 4, 8, { weight_lbs: 135 })]),
    [state([r(1, SQ, 1, 10, { weight_lbs: 45 }), r(2, SQ, 4, 8, { weight_lbs: 145 })])],
    [swap(0, 'leg-press'), set(0, { weight_lbs: 200 })]);
  show('a swap with no weight given', state([r(1, SQ, 4, 8, { weight_lbs: 135 })]), [state([r(1, SQ, 4, 8, { weight_lbs: 165 })])], [swap(0, FR)]);
  show('three there, two here: the second swapped', state([r(1, SQ, 1, 10), r(2, SQ, 4, 6)]),
    [state([r(1, SQ, 1, 10), r(2, SQ, 4, 5), r(3, SQ, 2, 12)])], [swap(1, 'leg-press')]);
  const three = visit(state([r(1, SQ, 1, 10), r(2, SQ, 4, 6)]), [state([r(1, SQ, 1, 10), r(2, SQ, 4, 5), r(3, SQ, 2, 12)])], [swap(1, 'leg-press')]);
  const threeBack = visit(three.edited, three.later, [swap(1, SQ)]);
  say('   and back: edited', day(threeBack.edited), 'later', day(threeBack.later[0]), 'changed', threeBack.changed);
  show('superset of 4 rounds, the row taken off and added again at the end (3x10, 1:00), a curl behind',
    state([r(1, SQ, 4, 8, { superset_group_id: 'g', weight_lbs: 135 }), r(2, 'row', 4, 10, { superset_group_id: 'g' }), r(3, 'curl', 3, 12)]),
    [state([r(1, SQ, 4, 8, { superset_group_id: 'g', weight_lbs: 135 }), r(2, 'row', 4, 10, { superset_group_id: 'g' }), r(3, 'curl', 3, 12)]),
      state([r(1, SQ, 4, 9, { superset_group_id: 'g', weight_lbs: 145 }), r(2, 'row', 4, 11, { superset_group_id: 'g' }), r(3, 'curl', 3, 12)])],
    [off(1), add('row')]);
  show('the same, nothing behind it', state([r(1, SQ, 4, 8, { superset_group_id: 'g' }), r(2, 'row', 4, 10, { superset_group_id: 'g' })]),
    [state([r(1, SQ, 4, 8, { superset_group_id: 'g' }), r(2, 'row', 4, 10, { superset_group_id: 'g' })])], [off(1), add('row')]);
  show('the same, added with its own numbers: the superset taken apart', state([r(1, SQ, 4, 8, { superset_group_id: 'g' }), r(2, 'row', 4, 10, { superset_group_id: 'g' })]),
    [state([r(1, SQ, 4, 8, { superset_group_id: 'g' }), r(2, 'row', 4, 10, { superset_group_id: 'g' })])],
    [off(1), add('row', { sets: 4, rest_seconds: 90 })]);
  show('a new curl twice in one save', state([r(1, SQ, 4, 8)]), [state([r(1, SQ, 4, 9)])],
    [add('curl', { sets: 1, reps_or_duration_seconds: 15 }), add('curl', { sets: 3, reps_or_duration_seconds: 8 })]);
  show('warm-up and work taken off, one added with the numbers of the work row', state([r(1, SQ, 1, 10, { weight_lbs: 45 }), r(2, SQ, 4, 6, { weight_lbs: 155 }), r(3, 'press', 3, 10)]),
    [state([r(1, SQ, 1, 10, { weight_lbs: 45 }), r(2, SQ, 4, 6, { weight_lbs: 175 }), r(3, 'press', 3, 10)])],
    [off(0), off(0), add(SQ, { sets: 4, reps_or_duration_seconds: 6, weight_lbs: 155, rest_seconds: 90 })]);
  show('squat off and front squat added: two different exercises', state([r(1, SQ, 4, 8, { weight_lbs: 135 }), r(2, 'press', 3, 10)]),
    [state([r(1, SQ, 4, 9, { weight_lbs: 145 }), r(2, 'press', 3, 10)])], [off(0), add(FR)]);
  show('squat off, press swapped for squat, and squat added', state([r(1, SQ, 4, 8), r(2, 'press', 3, 10)]),
    [state([r(1, SQ, 4, 9), r(2, 'press', 3, 11)])], [off(0), swap(0, SQ), add(SQ, { sets: 1 })]);
});

// ---------------------------------------------------------------- 3. which ids count as one exercise
it('3. two different exercises are never one key', () => {
  const own = fx.exercise_slugs;
  const by = new Map();
  for (const slug of own) by.set(keyOf(slug), [...(by.get(keyOf(slug)) ?? []), slug]);
  const shared = [...by.values()].filter((v) => v.length > 1);
  say('sign-up ids', own.length, 'keys', by.size, 'shared', shared);
  expect(shared).toEqual([]);
  expect(SEED_EXERCISES.filter((x) => keyOf(x.id) !== x.id)).toEqual([]);
  expect(SEED_EXERCISES.filter((x) => keyOf(x.name) !== x.id).map((x) => x.name)).toEqual([]);
  const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  say('list rows', SEED_EXERCISES.length, 'names as words that give another row', SEED_EXERCISES.filter((x) => keyOf(slug(x.name)) !== x.id).map((x) => x.name));
});

// ---------------------------------------------------------------- 4. random visits with the phone's own steps
it('4. random visits: twins, weeks that build, days of another kind', () => {
  let last = 1423;
  const rnd = () => (last = (last * 48271) % 2147483647) / 2147483647;
  const pick = (...from) => from[Math.floor(rnd() * from.length)];
  const names = [SQ, 'back-squat', FR, 'press', 'row', 'dip', 'curl', 'plank'];
  const groupsOf = (length) => {
    const g = [];
    while (g.length < length) {
      const size = rnd() < 0.3 ? 2 : 1;
      const id = size === 2 ? `g${g.length}` : null;
      for (let i = 0; i < size; i++) g.push(id);
    }
    return g.slice(0, length);
  };
  const random = () => {
    const g = groupsOf(1 + Math.floor(rnd() * 6));
    const rows = g.map((group, i) => r(i + 1, pick(...names), pick(3, 4), pick(8, 10), { weight_lbs: pick(null, 60, 100), superset_group_id: group, notes: pick(null, null, 'Slow') }));
    rows.forEach((x, i) => { if (i && x.superset_group_id && x.superset_group_id === rows[i - 1].superset_group_id) x.sets = rows[i - 1].sets; });
    return aloneIsNormal(rows);
  };
  const c = {
    visits: 0, noSwapNoAgain: 0, differFromR1: 0, plainSwap: 0, plainSwapDiffer: 0,
    twins: 0, r1: { same: 0, addedAlready: 0, supersetAgain: 0, other: 0 }, now: { same: 0, addedAlready: 0, supersetAgain: 0, other: 0 },
    exerciseChangedWithoutSwap: 0, weightOfTheOld: 0, weightRows: 0, higherReps: 0, untouchedMoved: { r1: 0, now: 0 }, untouchedInTwins: { r1: 0, now: 0 },
  };
  const ex = {};
  for (let v = 0; v < 30000; v++) {
    const here = random();
    const twin = here.map((x) => ({ ...x }));
    const build = here.map((x) => ({ ...x, reps_or_duration_seconds: x.reps_or_duration_seconds + 1, weight_lbs: x.weight_lbs === null ? null : x.weight_lbs + 10 }));
    const later = [state(twin), state(build), state(random()), state(random())];
    let draft = phone.openDraft(read(state(here)));
    const again = [];
    let swaps = 0;
    for (let k = 1 + Math.floor(rnd() * 3); k > 0; k--) {
      const i = Math.floor(rnd() * draft.rows.length);
      const what = rnd();
      if (what < 0.25) draft = set(i, pick({ sets: pick(3, 4, 5) }, { reps_or_duration_seconds: pick(5, 12) }, { weight_lbs: pick(null, 80) }, { rest_seconds: 120 }, { reps_or_duration_seconds: 30, unit: 'seconds' }))(draft);
      else if (what < 0.5) { draft = swap(i, pick(...names))(draft); swaps++; if (rnd() < 0.4) draft = set(i, { weight_lbs: pick(80, 200) })(draft); }
      else if (what < 0.62) draft = add(pick(...names), rnd() < 0.5 ? { sets: pick(1, 4) } : null)(draft);
      else if (what < 0.74) draft = off(i)(draft);
      else if (what < 0.86) draft = move(i, pick('up', 'down'))(draft);
      else if (draft.rows.length > 1) {
        const row = draft.rows[i];
        again.push(row);
        draft = add(row.exercise_external_id, rnd() < 0.5 ? { sets: row.sets, reps_or_duration_seconds: row.reps_or_duration_seconds, weight_lbs: row.weight_lbs, rest_seconds: row.rest_seconds, notes: row.notes } : null)(off(i)(draft));
      }
    }
    const body = phone.saveBody(draft);
    if (!body?.exercises) continue;
    c.visits++;
    const list = placedRows(here, body.exercises);
    const gone = here.filter((x) => !list.some((p) => p.from === x.order));
    const isAgain = list.some((p) => p.from === null && gone.some((x) => short(x) === short(p)));
    const swapped = here.flatMap((x) => { const p = list.find((q) => q.from === x.order); return p && short(p) !== short(x) ? [[x, p]] : []; });
    const out = { now: save(state(here), later, body, NEW), r1: save(state(here), later, body, R1) };
    const text = (o) => o.later.map((s) => day(s));
    if (!swapped.length && !isAgain) {
      c.noSwapNoAgain++;
      if (!same(text(out.now), text(out.r1))) { c.differFromR1++; ex.differFromR1 ??= [day(state(here)), day(out.now.edited), text(out.r1), text(out.now)]; }
    }
    if (swapped.length && !isAgain && swapped.every(([x, p]) => x.unit === p.unit && p.weight_lbs === null && list.filter((q) => short(q) === short(p)).length === 1)) {
      c.plainSwap++;
      if (!same(text(out.now), text(out.r1))) { c.plainSwapDiffer++; ex.plainSwapDiffer ??= [day(state(here)), day(out.now.edited), text(out.r1), text(out.now)]; }
    }
    c.twins++;
    for (const tag of ['r1', 'now']) {
      const [a, b] = [day(out[tag].edited), day(out[tag].later[0])];
      const addedAlready = list.some((p) => p.from === null && list.filter((q) => short(q) === short(p)).length > 1);
      const supersetAgain = isAgain && gone.some((x) => x.superset_group_id && list.some((p) => p.from === null && short(p) === short(x)));
      const kind = same(a, b) ? 'same' : addedAlready ? 'addedAlready' : supersetAgain ? 'supersetAgain' : 'other';
      c[tag][kind]++;
      if (kind !== 'same') ex[`${tag} ${kind}`] ??= ['before', day(state(here)), 'edited', a, 'twin', b];
      // Every exercise of this day (all rows with that key) that the coach left as it was and where it was in no superset change.
      const touched = new Set([
        ...here.filter((x) => { const p = list.find((q) => q.from === x.order); return !p || line(p) !== line(x); }).map(short),
        ...list.filter((p) => p.from === null || !here.some((x) => x.order === p.from && line(x) === line(p))).map(short),
      ]);
      out[tag].later.forEach((s, d) => {
        const was = later[d].rows;
        const before = was.filter((x) => !touched.has(short(x))).map((x) => line(x)).sort();
        const after = s.rows.filter((x) => !touched.has(short(x))).map((x) => line(x)).sort();
        if (!same(before, after)) {
          c.untouchedMoved[tag]++;
          if (d === 0) { c.untouchedInTwins[tag]++; ex[`${tag} untouched moved on a twin`] ??= ['before', day(state(here)), 'edited', a, 'twin', b]; }
          else if (tag === 'now') ex['now untouched moved elsewhere'] ??= ['before', day(state(here)), 'edited', a, 'later was', day(later[d]), 'is', day(s)];
        }
      });
    }
    // Rows by the number they came from.
    const carry = NEW(here, list);
    later.forEach((s) => {
      for (const p of carry(s.rows) ?? []) {
        const x = s.rows.find((q) => q.order === p.from);
        if (!x || short(x) === short(p)) continue;
        const by = swapped.filter(([a, b]) => short(a) === short(x) && short(b) === short(p));
        if (!by.length) { c.exerciseChangedWithoutSwap++; ex.exerciseChangedWithoutSwap ??= [day(state(here)), body.exercises, day(s)]; }
        else if (!by.some(([, b]) => b.weight_lbs === p.weight_lbs)) { c.weightOfTheOld++; ex.weightOfTheOld ??= [day(state(here)), body.exercises, day(s), line(p)]; }
        else if (p.weight_lbs !== null) { c.weightRows++; if (by.every(([, b]) => b.unit === p.unit && b.reps_or_duration_seconds < p.reps_or_duration_seconds)) c.higherReps++; }
      }
    });
  }
  say('random', c);
  for (const [k, v] of Object.entries(ex)) say('  example', k, v);
  expect(c.differFromR1).toBe(0);
  expect(c.plainSwapDiffer).toBe(0);
  expect(c.exerciseChangedWithoutSwap).toBe(0);
  expect(c.weightOfTheOld).toBe(0);
});

/** The case for the next job: the twin of the edited day keeps the squat's four sets. */
it('5. a superset row taken off and added again: the exercise beside it keeps its sets on the later day', () => {
  const rows = () => state([r(1, SQ, 4, 8, { superset_group_id: 'g' }), r(2, 'row', 4, 10, { superset_group_id: 'g' }), r(3, 'curl', 3, 12)]);
  const out = visit(rows(), [rows()], [off(1), add('row')]);
  expect(day(out.later[0])).toEqual(day(out.edited));
});
