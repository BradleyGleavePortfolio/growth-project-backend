// @ts-nocheck
/** LS lens round 2 on #1423: numbers of its own, the code before the fix round beside the code of the head. Never merge. */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { materialiseClientPlans, parseFixture } from '../src/onboarding/consultation-programs';
import { findSeedByName } from '../src/exercise-library/seed-catalog';
import { aloneIsNormal, dayText, keyOf, placedRows, withNewNumbers } from '../src/workout-builder/plan-day-edits';
import { changeFor as nowFor } from '../src/workout-builder/plan-day-later';
import { parseAssignmentRows } from '../src/workout-builder/plan-exercise-fields';
import { changeFor as oldFor } from './ls2-1423-old-later';

const say = (...parts: unknown[]) =>
  process.stdout.write(`LS2 ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`);
type R = any;
type Day = { rows: R[]; note: null; edits: any; roman: never[] };
const fresh = (rows: R[]): Day => ({ rows, note: null, edits: null, roman: [] });
let made = 0;
/** One save as saveDay does it. */
function save(carryOf: typeof nowFor, edited: Day, later: Day[], sent: object[]): { edited: Day; later: Day[]; changed: boolean[] } {
  const change = { id: `k${++made}`, by: 'coach', at: '2026-12-25T00:00:00.000Z', note: null };
  const list = placedRows(edited.rows, sent as any)!;
  const put = (d: Day, l: any): Day => {
    const out = l && withNewNumbers(d as any, l, change);
    return out ? { ...d, ...out } : d;
  };
  const carry = carryOf(edited.rows, list);
  const next = later.map((d) => put(d, carry(d.rows)));
  return { edited: put(edited, aloneIsNormal(list)), later: next, changed: next.map((d, i) => d !== later[i]) };
}
const text = (r: R, notes = false) =>
  [
    keyOf(r.exercise_external_id),
    `${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}`,
    r.rest_seconds === null ? '' : `/${r.rest_seconds}`,
    r.weight_lbs === null ? '' : `@${r.weight_lbs}`,
    r.superset_group_id ? `(${r.superset_group_id})` : '',
    notes ? JSON.stringify(r.notes?.trim() || null) : '',
  ].filter(Boolean).join(' ');
const read = (d: Day, notes = false) => aloneIsNormal(d.rows).map((r) => text(r, notes));
const same = (a: Day, b: Day, notes = false) => JSON.stringify(read(a, notes)) === JSON.stringify(read(b, notes));
const keep = (d: Day) => d.rows.map((r) => ({ from: r.order }) as any);

const fx = parseFixture(readFileSync(join(__dirname, '..', 'seed', 'clinic-programs.v1.json'), 'utf8'));
const programs: { name: string; days: R[][] }[] = [];
for (const p of fx.programs)
  for (const v of p.frequency_variants)
    for (const equipment of ['gym', 'home-dumbbells', 'supported-unloaded'] as const)
      for (const overlay of [null, 'extra-care'] as const) {
        try {
          const plans = materialiseClientPlans(p.plans, p.fixture_key as any, { selected_days: v.days_per_week, equipment_variant: equipment, overlay } as any, fx.materialisation);
          const days = plans.map((x) => parseAssignmentRows(x.exercises));
          const key = JSON.stringify(days);
          if (!programs.some((o) => JSON.stringify(o.days) === key)) programs.push({ name: `${p.fixture_key}/${v.days_per_week}/${equipment}/${overlay}`, days });
        } catch { /* a mix the app does not give */ }
      }

const both = [['before', oldFor as typeof nowFor], ['now', nowFor]] as const;

it('A: every exercise of every sign-up program swapped on all days, and back', () => {
  say('programs', programs.map((p) => `${p.name}:${p.days.length}`));
  for (const [what, carry] of both)
    for (const target of ['outside', 'inside'] as const) {
      const n = { swaps: 0, dayReads: 0, notAsGiven: 0, notes: 0, lostExercise: 0, editedOff: 0, tap1Lost: 0 };
      const ex: string[] = [];
      for (const { name, days } of programs) {
        const all = [...new Set(days.flat().map((r) => r.exercise_external_id))];
        days.forEach((_, d) => {
          const rest = days.filter((_x, i) => i !== d);
          const keys = days[d].map((r) => keyOf(r.exercise_external_id));
          const groups = [...days[d].map((_r, i) => [i]), ...keys.flatMap((k, i) => (keys.indexOf(k) === i && keys.lastIndexOf(k) > i ? [keys.flatMap((x, j) => (x === k ? [j] : []))] : []))];
          for (const g of groups)
            for (const to of target === 'outside' ? ['ls-outside'] : all.filter((x) => keyOf(x) !== keys[g[0]])) {
              n.swaps++;
              const [e0, l0] = [fresh(days[d]), rest.map(fresh)];
              const one = save(carry, e0, l0, keep(e0).map((s, i) => (g.includes(i) ? { ...s, exercise_external_id: to } : s)));
              one.later.forEach((x, i) => { if (x.rows.length < l0[i].rows.length) n.tap1Lost++; });
              // Back as the phone does it: the first exercise with its first weight and note.
              const two = save(carry, one.edited, one.later, keep(one.edited).map((s, i) => {
                if (!g.includes(i)) return s;
                const f = days[d][i];
                return { ...s, exercise_external_id: f.exercise_external_id, ...(f.weight_lbs === null ? {} : { weight_lbs: f.weight_lbs }), ...(f.notes ? { notes: f.notes } : {}) };
              }));
              if (!same(two.edited, e0, true)) n.editedOff++;
              two.later.forEach((x, i) => {
                n.dayReads++;
                if (!same(x, l0[i])) {
                  n.notAsGiven++;
                  if (x.rows.length < l0[i].rows.length) n.lostExercise++;
                  if (ex.length < 3) ex.push(`${name} day ${d} row ${g} -> ${to}: ${read(l0[i])} => ${read(x)}`);
                } else if (!same(x, l0[i], true)) n.notes++;
              });
            }
        });
      }
      say('A', what, target, n);
      if (what === 'now') ex.forEach((x) => say('A example', target, x));
    }
});

it('B: a swap to the other unit and back; the counts of the later days', () => {
  for (const [what, carry] of both) {
    const n = { dayReads: 0, wrongUnitAfterSwap: 0, countNotAsGivenAfterBack: 0 };
    for (const { days } of programs)
      days.forEach((_, d) => days[d].forEach((row, g) => {
        const rest = days.filter((_x, i) => i !== d);
        const [e0, l0] = [fresh(days[d]), rest.map(fresh)];
        const [unit, count] = row.unit === 'seconds' ? ['reps', 12] : ['seconds', 30];
        const one = save(carry, e0, l0, keep(e0).map((s, i) => (i === g ? { ...s, exercise_external_id: 'ls-outside', unit, reps_or_duration_seconds: count } : s)));
        const two = save(carry, one.edited, one.later, keep(one.edited).map((s, i) => (i === g ? { ...s, exercise_external_id: row.exercise_external_id, unit: row.unit, reps_or_duration_seconds: row.reps_or_duration_seconds, weight_lbs: row.weight_lbs, notes: row.notes } : s)));
        one.later.forEach((x, i) => {
          n.dayReads++;
          if (x.rows.some((r) => r.exercise_external_id === 'ls-outside' && (r.unit !== unit || r.reps_or_duration_seconds !== count))) n.wrongUnitAfterSwap++;
          if (!same(two.later[i], l0[i])) n.countNotAsGivenAfterBack++;
        });
      }));
    say('B', what, n);
  }
});

const FORM = /^(\S+)(?: (\d+)x(\d+)(s?))?(?: \/(\d+))?(?: @([\d.]+))?(?: "([^"]*)")?(?: \((\w)\))?$/;
const day = (...rows: string[]): Day =>
  fresh(rows.map((t, i) => {
    const [, id, sets, count, s, rest, w, notes, g] = FORM.exec(t)!;
    return { exercise_external_id: id, order: i + 1, sets: Number(sets ?? 3), reps_or_duration_seconds: Number(count ?? 10), unit: s ? 'seconds' : 'reps', rest_seconds: Number(rest ?? 90), weight_lbs: w ? Number(w) : null, notes: notes ?? null, superset_group_id: g ?? null, alternative_external_ids: [] };
  }));
const add = (id: string, over: object = {}) => ({ exercise_external_id: id, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60, ...over });
const show = (title: string, here: string[], list: object[], ...days: string[][]) => {
  for (const [what, carry] of both) {
    const out = save(carry, day(...here), days.map((d) => day(...d)), list);
    say('C', title, what, 'edited', read(out.edited));
    out.later.forEach((x, i) => say('C', title, what, `later ${days[i].join(', ')}`, out.changed[i] ? read(x) : 'stays'));
  }
};

it('C: named days', () => {
  const press = { exercise_external_id: 'leg-press' };
  show('W1 heavy five, light fifteen', ['back-squat 3x5 @185'], [{ from: 1, ...press, weight_lbs: 360 }], ['back-squat 3x5 @185'], ['back-squat 3x15 @95'], ['back-squat 1x5 @225']);
  show('W2 one here, warm-up and work there', ['back-squat 4x6 @155'], [{ from: 1, ...press, weight_lbs: 300 }], ['back-squat 1x10 @45 "Warm up"', 'back-squat 4x6 @155']);
  show('W3 warm-up and work here, one there', ['back-squat 1x10 @45', 'back-squat 4x6 @155'], [{ from: 1, ...press, weight_lbs: 90 }, { from: 2, ...press, weight_lbs: 300 }], ['back-squat 3x12 @95']);
  show('W4 off and added again, no weight', ['back-squat 5x3 @225', 'push-up'], [{ from: 2 }, add('back-squat')], ['back-squat 5x3 @225', 'push-up'], ['back-squat 5x3 @235', 'push-up']);
  show('W5 swap without a weight', ['back-squat 5x3 @225'], [{ from: 1, ...press }], ['back-squat 5x3 @235']);
  show('S1 out of a superset: off and added again', ['back-squat 4x10 (g)', 'push-up 4x10 (g)', 'plank 3x30s'], [{ from: 2 }, { from: 3 }, add('back-squat')], ['back-squat 4x10 (g)', 'push-up 4x10 (g)', 'plank 3x30s'], ['back-squat 4x8 (g)', 'push-up 4x8 (g)', 'plank 3x30s'], ['back-squat 4x10 (g)', 'push-up 4x10 (g)']);
  show('S2 out of a superset of three', ['back-squat 4x10 (g)', 'push-up 4x10 (g)', 'leg-curl 4x10 (g)', 'plank 3x30s'], [{ from: 2 }, { from: 3 }, { from: 4 }, add('back-squat')], ['back-squat 4x10 (g)', 'push-up 4x10 (g)', 'leg-curl 4x10 (g)', 'plank 3x30s']);
  show('S3 the same, the old sets typed again', ['back-squat 4x10 (g)', 'push-up 4x10 (g)', 'plank 3x30s'], [{ from: 2 }, { from: 3 }, add('back-squat', { sets: 4, rest_seconds: 90 })], ['back-squat 4x10 (g)', 'push-up 4x10 (g)', 'plank 3x30s']);
  show('S4 only removed', ['back-squat 4x10 (g)', 'push-up 4x10 (g)', 'plank 3x30s'], [{ from: 2 }, { from: 3 }], ['back-squat 4x10 (g)', 'push-up 4x10 (g)', 'plank 3x30s']);
  show('M1 one put in place of another, that one off', ['leg-press', 'back-squat 5x5'], [{ from: 1, exercise_external_id: 'back-squat' }], ['back-squat 5x5', 'plank 3x30s'], ['leg-press', 'back-squat 5x5']);
  show('M2 both of two off, one added', ['back-squat 1x3', 'back-squat 2x6', 'plank 3x30s'], [add('back-squat', { sets: 2, reps_or_duration_seconds: 6, rest_seconds: 90 }), { from: 3 }], ['back-squat 1x3', 'back-squat 2x6', 'plank 3x30s'], ['back-squat 1x3', 'back-squat 2x8', 'plank 3x30s']);
  show('M3 off, another one added', ['back-squat 5x5 @185', 'plank 3x30s'], [add('front-squat', { sets: 5, reps_or_duration_seconds: 5 }), { from: 2 }], ['back-squat 5x6 @195', 'plank 3x30s']);
  show('M4 swapped, and the old one added anew', ['back-squat 5x5 @185', 'plank 3x30s'], [{ from: 1, ...press }, { from: 2 }, add('back-squat')], ['back-squat 5x6 @195', 'plank 3x30s']);
});

it('D: random days with loads and supersets, by the steps of the phone', () => {
  for (const seed of [1423, 2, 77]) {
    for (const [what, carry] of both) {
      let last = seed;
      const r = () => (last = (last * 48271) % 2147483647) / 2147483647;
      const pick = <X>(...from: X[]): X => from[Math.floor(r() * from.length)];
      const names = ['back-squat', 'front-squat', 'leg-press', 'push-up', 'plank', 'leg-curl', 'dead-bug', 'ls-own'];
      const n = { days: 0, moved: 0, twinOff: 0, twinOffMoved: 0, twinOffAddedStands: 0, twinOffOther: 0, untouchedSets: 0, untouchedSetsMoved: 0, lost: 0, weightFromNowhere: 0, oldWeightOnNew: 0, moreOften: 0, empty: 0, warmTookWork: 0, swaps: 0 };
      const ex: string[] = [];
      for (let t = 0; t < 12000; t++) {
        const make = (): Day => {
          const rows: R[] = [];
          const size = 2 + Math.floor(r() * 5);
          while (rows.length < size) {
            const block = r() < 0.3 ? 2 + Math.floor(r() * 2) : 1;
            const [sets, g] = [pick(2, 3, 4), block > 1 ? `g${rows.length}` : null];
            for (let b = 0; b < block; b++) rows.push({ exercise_external_id: pick(...names), order: rows.length + 1, sets, reps_or_duration_seconds: pick(5, 8, 10), unit: 'reps', weight_lbs: pick(null, 45, 95, 185), rest_seconds: pick(60, 90), superset_group_id: g, notes: null, alternative_external_ids: [] });
          }
          return fresh(rows);
        };
        const [here, there] = [make(), make()];
        let draft: any[] = here.rows.map((x) => ({ ...x, from: x.order }));
        const steps = 1 + Math.floor(r() * 3);
        for (let s = 0; s < steps; s++) {
          const i = Math.floor(r() * draft.length);
          const x = draft[i];
          const g = x.superset_group_id;
          const alone = !g || draft.filter((o) => o.superset_group_id === g).length < 2;
          const step = pick('sets', 'count', 'weight', 'swap', 'off', 'offon', 'offon2', 'add');
          if (step === 'sets') { const v = pick(2, 3, 4, 5); draft = draft.map((o) => (o === x || (!alone && o.superset_group_id === g) ? { ...o, sets: v } : o)); }
          if (step === 'count') draft[i] = { ...x, reps_or_duration_seconds: pick(6, 12) };
          if (step === 'weight') draft[i] = { ...x, weight_lbs: pick(100.5, 200.5, null) };
          if (step === 'swap') draft[i] = { ...x, exercise_external_id: pick(...names), weight_lbs: pick(null, 333.5) };
          if (step === 'off' && draft.length > 1) draft.splice(i, 1);
          if (step.startsWith('offon') && draft.length > 1) { draft.splice(i, 1); draft.push({ ...x, from: null, superset_group_id: null, ...(step === 'offon' ? { sets: 3, reps_or_duration_seconds: 10, rest_seconds: 60, weight_lbs: null } : {}) }); }
          if (step === 'add') draft.push({ exercise_external_id: pick(...names), sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60, weight_lbs: null, superset_group_id: null, from: null });
        }
        const sent = draft.map(({ from, order: _o, superset_group_id: _g, notes: _n, alternative_external_ids: _a, ...x }) => (from === null ? x : { from, ...x }));
        const list = placedRows(here.rows, sent as any)!;
        const off = here.rows.filter((x) => !list.some((l) => l.from === x.order));
        const isMoved = list.some((l) => l.from === null && off.some((o) => keyOf(o.exercise_external_id) === keyOf(l.exercise_external_id)));
        n.days++; if (isMoved) n.moved++;
        const out = save(carry, here, [here, there], sent);
        const [twin, other] = out.later;
        const count = (rows: R[], k: string) => rows.filter((x) => keyOf(x.exercise_external_id) === k).length;
        if (!same(twin, out.edited)) {
          n.twinOff++;
          const stands = list.some((l) => l.from === null && count(list, keyOf(l.exercise_external_id)) > 1);
          if (stands) n.twinOffAddedStands++; else if (isMoved) n.twinOffMoved++; else n.twinOffOther++;
          if (!stands && ex.length < 6) ex.push(`${isMoved ? 'moved' : 'other'}: ${read(here)} | edited ${read(out.edited)} | twin ${read(twin)}`);
        }
        // An exercise of this day that the coach did not touch, on the very same later day.
        const editsOf = (d: Day, order: number) => d.edits?.origins?.[order] ?? order;
        for (const x of here.rows) {
          const l = list.find((o) => o.from === x.order);
          if (!l || JSON.stringify(text({ ...l, superset_group_id: null })) !== JSON.stringify(text({ ...x, superset_group_id: null }))) continue;
          const there2 = twin.rows.find((o) => editsOf(twin, o.order) === x.order);
          if (!there2) { n.lost++; continue; }
          if (there2.sets !== x.sets) { n.untouchedSets++; if (isMoved) n.untouchedSetsMoved++; }
        }
        for (const [was, d] of [[here, twin], [there, other]] as const) {
          if (d.rows.length === 0) n.empty++;
          for (const x of d.rows) {
            const k = keyOf(x.exercise_external_id);
            const orig = was.rows.find((o) => o.order === editsOf(d, x.order));
            const swapped = orig && keyOf(orig.exercise_external_id) !== k;
            if (swapped) n.swaps++;
            if (x.weight_lbs === null) continue;
            const chosen = list.some((l) => keyOf(l.exercise_external_id) === k && l.weight_lbs === x.weight_lbs);
            const own = orig && !swapped && orig.weight_lbs === x.weight_lbs;
            if (!chosen && !own) n.weightFromNowhere++;
            if (swapped && !chosen) n.oldWeightOnNew++;
          }
          for (const k of new Set(d.rows.map((x) => keyOf(x.exercise_external_id)))) {
            const stoodFor = here.rows.filter((x) => list.some((l) => l.from === x.order && keyOf(l.exercise_external_id) === k)).map((x) => keyOf(x.exercise_external_id));
            if (count(d.rows, k) > Math.max(count(list, k), ...[k, ...stoodFor].map((y) => count(was.rows, y)))) n.moreOften++;
          }
        }
      }
      say('D', seed, what, n);
      if (seed === 1423) ex.forEach((x) => say('D example', what, x));
    }
  }
});

it('E: other names of one exercise that the list takes for one', () => {
  const src = readFileSync(join(__dirname, '..', 'src/exercise-library/seed-catalog.ts'), 'utf8');
  say('E', /BY_NAME[^\n]*\n?[^\n]*/.exec(src)?.[0] ?? '');
  for (const name of ['squat', 'barbell squat', 'goblet squat', 'front squat', 'box squat', 'pause squat', 'deadlift', 'rdl', 'romanian deadlift', 'sumo deadlift', 'bench', 'bench press', 'close grip bench press', 'incline bench press', 'row', 'curl', 'plank', 'side plank'])
    say('E', name, findSeedByName(name)?.name ?? null);
  expect(dayText([], null)).toBeTruthy();
});

const FILE = join(__dirname, '..', 'src/workout-builder/plan-day-later.ts');
const BREAKS: [string, string, string][] = [
  ['one more than here may stay', 'same.length < onThisDay', 'same.length <= onThisDay'],
  ['the ones that stand there anyway are not counted', 'rows.filter((r) => !r.swapped).map(', 'rows.filter(() => false).map('],
  ['one that goes off is counted too', 'if (stays) cameFrom.push', 'cameFrom.push'],
  ['some instead of every', 'same.every((other) => other.was === was)', 'same.some((other) => other.was === was)'],
  ['counted in the list before the change', 'const listed = list.map(keyOfRow)', 'const listed = standing.map(keyOfRow)'],
  ['count and unit come with every swap', '(swapped && unit !== before.unit)', '(swapped)'],
  ['count and unit come without a swap', '(swapped && unit !== before.unit)', '(unit !== before.unit)'],
  ['the unit of the later day decides', 'unit !== before.unit)', 'unit !== row.unit)'],
  ['weight only where the old one was the same', "swapped || had('weight_lbs')", "had('weight_lbs')"],
  ['weight always', "swapped || had('weight_lbs')", 'true'],
  ['moved without a look at the exercise', '(s) => keyOfRow(s) === keyOfRow(r)', '() => true'],
  ['moved from one that still stands', 'standing.filter((s) => !placed.some((r) => r.from === s.order))', '[...standing]'],
  ['one taken off stands for two added', 'off.splice(at, 1)[0]', 'off[at]'],
  ['the last one taken off first', 'off.findIndex(', 'off.findLastIndex('],
];
it('F: own breaks', () => {
  const src = readFileSync(FILE, 'utf8');
  try {
    for (const [what, from, to] of BREAKS) {
      if (src.split(from).length !== 2) { say('F', 'NOT FOUND ONCE', what); continue; }
      writeFileSync(FILE, src.replace(from, () => to));
      let red = 'GREEN';
      try {
        execSync('npx jest --ci --runInBand test/plan-day-later.spec.ts test/plan-day-later-swap-back.spec.ts test/plan-days-tell-be.spec.ts 2>&1', { encoding: 'utf8', maxBuffer: 1e8, timeout: 240000 });
      } catch (e: any) {
        red = [...new Set([...String(e.stdout).matchAll(/● (.*)/g)].map((m) => m[1].slice(0, 110)))].slice(0, 4).join(' | ') || `RED without a case: ${String(e.stdout).slice(0, 400)}`;
      }
      say('F', what, '=>', red);
    }
  } finally {
    writeFileSync(FILE, src);
  }
}, 1_200_000);
