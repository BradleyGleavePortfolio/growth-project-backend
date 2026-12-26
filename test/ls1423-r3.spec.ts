/* LS lens round 3, throwaway probe: own cases, own random saves, the sign-up programs, plans of a coach, breaks. */
import { execFileSync, spawnSync } from 'child_process';
import { readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { materialiseClientPlans, parseFixture } from '../src/onboarding/consultation-programs';
import { aloneIsNormal, keyOf, placedRows, withNewNumbers } from '../src/workout-builder/plan-day-edits';
import { parseAssignmentRows } from '../src/workout-builder/plan-exercise-fields';
import { changeFor as head } from '../src/workout-builder/plan-day-later';
import { changeFor as old } from '../src/workout-builder/ls-r2-later';
import { changeFor as cure } from '../src/workout-builder/ls-cure-later';

jest.setTimeout(20 * 60_000);
const out = (...t: any[]) => process.stdout.write('LS| ' + t.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n');
const CODE: Record<string, any> = { round2: old, head, cure };

const FORM = /^(\S+)(?: (\d+)x(\d+)(s?))?(?: @([\d.]+))?(?: "([^"]*)")?(?: \((\w)\))?$/;
const day = (...rows: string[]): any[] =>
  rows.map((t, i) => {
    const [, id, sets, count, s, w, notes, g] = FORM.exec(t)!;
    return {
      exercise_external_id: id, order: i + 1, sets: Number(sets ?? 3), reps_or_duration_seconds: Number(count ?? 10), unit: s ? 'seconds' : 'reps',
      rest_seconds: 90, weight_lbs: w ? Number(w) : null, notes: notes ?? null, superset_group_id: g ?? null, alternative_external_ids: [`alt-${id}-${i}`],
    };
  });
const txt = (r: any) =>
  `${r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}${r.weight_lbs === null ? '' : ` @${r.weight_lbs}`}${r.notes ? ` "${r.notes}"` : ''}${r.superset_group_id ? ` (${r.superset_group_id})` : ''}`;
const change = { id: 'k', by: 'c', at: 'now', note: null };
const num = (rows: any[], next: any[] | null): any[] => (next ? withNewNumbers({ rows, note: null, edits: null, roman: [] }, next, change)!.rows : rows);
/** One save: the edited day and the later days after it, renumbered as saveDay does. */
const save = (code: any, here: any[], list: any[], later: any[][]) => {
  const placed = placedRows(here, list)!;
  const carry = code(here, placed);
  return { here: num(here, aloneIsNormal(placed)), later: later.map((d) => num(d, carry(d))) };
};
const add = (id: string, over: object = {}) => ({ exercise_external_id: id, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60, ...over });

it('A cases', () => {
  const show = (name: string, here: string[], list: any[], ...later: string[][]) => {
    for (const v of ['round2', 'head', 'cure']) {
      const r = save(CODE[v], day(...here), list, later.map((d) => day(...d)));
      out('A', name, v, '| here', r.here.map(txt).join('; '), '| later', r.later.map((d) => d.map(txt).join('; ')).join('  ||  '));
    }
  };
  show('reps only 8 to 12, light 95, warm-up 45, heavier 165', ['squat 3x8 @155'], [{ from: 1, reps_or_duration_seconds: 12 }], ['squat 3x8 @95'], ['squat 1x8 @45', 'squat 3x8 @165'], ['squat 3x8 @165'], ['squat 3x8']);
  show('5x3@225 to 3x10@155', ['squat 5x3 @225'], [{ from: 1, sets: 3, reps_or_duration_seconds: 10, weight_lbs: 155 }], ['squat 5x3 @235'], ['squat 5x3 @135'], ['squat 5x3 @225'], ['squat 5x3'], ['squat 5x5 @185']);
  show('seconds 30 to 45', ['plank 3x30s @25'], [{ from: 1, reps_or_duration_seconds: 45 }], ['plank 3x30s @10'], ['plank 3x30s @35']);
  show('off and on 3x10@155', ['squat 5x3 @225', 'row'], [{ from: 2 }, add('squat', { weight_lbs: 155 })], ['squat 5x3 @135', 'row'], ['row', 'squat 5x3 @245']);
  show('unit reps to seconds same weight', ['squat 3x10 @100'], [{ from: 1, reps_or_duration_seconds: 30, unit: 'seconds' }], ['squat 3x10 @50'], ['squat 3x10 @120']);
  // Swap on all days without a weight, then back: the phone sends the first weight and note (planDraft.ts ownOf, rowToSend).
  for (const v of ['round2', 'head', 'cure']) {
    const later = [['squat 3x10 @95 "Light"'], ['squat 1x5 @45 "Warm up"', 'squat 4x8 @160'], ['squat 4x9 @160']];
    const one = save(CODE[v], day('squat 4x8 @155 "Heavy"'), [{ from: 1, exercise_external_id: 'legpress' }], later.map((d) => day(...d)));
    const two = save(CODE[v], one.here, [{ from: one.here[0].order, exercise_external_id: 'squat', weight_lbs: 155, notes: 'Heavy' }], one.later);
    out('A swap without weight and back', v, later, '->', one.later.map((d) => d.map(txt)), '->', two.later.map((d) => d.map(txt)));
  }
  show('superset A,B off, A added', ['a 4x8 (g)', 'b 4x8 (g)', 'c 3x12'], [{ from: 3 }, add('a')], ['a 4x8 (g)', 'b 4x8 (g)', 'c 3x12'], ['x', 'a 4x9 (h)', 'b 4x9 (h)', 'c 3x12'], ['b 4x9 (h)', 'a 4x9 (h)', 'd 4x9 (h)']);
  show('superset A,B off, B then A added', ['a 4x8 (g)', 'b 4x8 (g)', 'c 3x12'], [{ from: 3 }, add('b'), add('a')], ['a 4x8 (g)', 'b 4x8 (g)', 'c 3x12'], ['x', 'a 4x9 (h)', 'b 4x9 (h)', 'c 3x12']);
  show('superset of 3, A,B off, B added', ['a 4x8 (g)', 'b 4x8 (g)', 'c 4x12 (g)', 'd'], [{ from: 3 }, { from: 4 }, add('b')], ['a 4x8 (g)', 'b 4x8 (g)', 'c 4x12 (g)', 'd'], ['x', 'a 4x9 (h)', 'b 4x9 (h)', 'c 4x9 (h)', 'd']);
  show('superset of 3, B off, A swapped, B added', ['a 4x8 (g)', 'b 4x8 (g)', 'c 4x12 (g)', 'd'], [{ from: 1, exercise_external_id: 'n' }, { from: 3 }, { from: 4 }, add('b')], ['a 4x8 (g)', 'b 4x8 (g)', 'c 4x12 (g)', 'd'], ['x', 'a 4x9 (h)', 'b 4x9 (h)', 'c 4x9 (h)', 'd']);
  show('superset of 4, B,C off, C,B added, 5 rounds', ['a 4x8 (g)', 'b 4x8 (g)', 'c 4x8 (g)', 'd 4x8 (g)'], [{ from: 1, sets: 5 }, { from: 4, sets: 5 }, add('c'), add('b')], ['a 4x8 (g)', 'b 4x8 (g)', 'c 4x8 (g)', 'd 4x8 (g)'], ['x', 'a 4x9 (h)', 'b 4x9 (h)', 'c 4x9 (h)', 'd 4x9 (h)', 'y']);
  show('twice, one in a superset, that one off and on', ['a 1x3 @45', 'a 4x8 @155 (g)', 'b 4x8 (g)'], [{ from: 1 }, { from: 3 }, add('a')], ['a 1x3 @45', 'a 4x8 @155 (g)', 'b 4x8 (g)'], ['a 1x3 @45', 'b 4x8 (h)', 'a 4x9 @165 (h)'], ['a 4x8 @155 (h)', 'b 4x8 (h)']);
  show('twice, first off and on, second swapped', ['a 1x3 @45', 'b', 'a 4x8 @155'], [{ from: 2 }, { from: 3, exercise_external_id: 'n', weight_lbs: 200 }, add('a')], ['a 1x3 @45', 'b', 'a 4x8 @155'], ['a 1x3 @45', 'a 4x9 @165', 'b'], ['a 1x3 @45', 'a 4x9 @165', 'a 1x15 @95', 'b']);
  show('one swapped to the partner of its superset', ['a 4x8 (g)', 'b 4x8 (g)', 'c'], [{ from: 1, exercise_external_id: 'b' }, { from: 2 }, { from: 3 }], ['a 4x8 (h)', 'b 4x8 (h)'], ['b 4x8 (h)', 'b 1x20', 'a 4x8 (h)']);
});

/* ---- random saves with the steps of the phone's draft ---- */
type Tally = Record<string, number>;
const blocks = (rows: any[]) => {
  const b: any[][] = [];
  for (const r of rows) {
    const l = b[b.length - 1];
    if (l && r.g && l[0].g === r.g) l.push(r);
    else b.push([r]);
  }
  return b;
};
it.each([90210, 31337, 5150])('B random saves, seed %i', (seed) => {
  let x = seed;
  const r = () => ((x = (x * 16807) % 2147483647), x / 2147483647);
  const pick = <T,>(...a: T[]): T => a[Math.floor(r() * a.length)];
  const NAMES = ['back-squat', 'seed:legs-001', 'bench-press', 'plank', 'curl', 'dip', 'row', 'lunge', 'leg-press'];
  const W = () => pick<any>(null, null, 0, 45, 95, 135, 155, 185, 225);
  const C = () => pick(1, 3, 5, 6, 8, 10, 12, 15, 20);
  const random = (): any[] => {
    const rows: any[] = [];
    const n = 1 + Math.floor(r() * 7);
    let g = 0;
    while (rows.length < n) {
      const size = r() < 0.35 ? pick(2, 2, 3) : 1;
      const sets = pick(1, 2, 3, 4, 5);
      const id = size > 1 ? `g${g++}` : null;
      for (let i = 0; i < size; i++)
        rows.push({ exercise_external_id: pick(...NAMES), sets, reps_or_duration_seconds: C(), unit: r() < 0.12 ? 'seconds' : 'reps', weight_lbs: W(), rest_seconds: pick(null, 60, 90), notes: pick(null, null, 'Slow', 'Warm up'), superset_group_id: id });
    }
    return rows.map((q, i) => ({ ...q, order: i + 1, alternative_external_ids: [`own-${i}-${Math.floor(r() * 1e6)}`] }));
  };
  const near = (d: any[]): any[] => {
    let rows = d.map((q) => ({ ...q }));
    for (const q of rows) {
      if (r() < 0.35) q.weight_lbs = W();
      if (r() < 0.35) q.reps_or_duration_seconds = C();
      if (r() < 0.1) q.unit = q.unit === 'reps' ? 'seconds' : 'reps';
      if (r() < 0.15) q.notes = pick(null, 'Deep');
    }
    if (r() < 0.3) { const s = pick(1, 2, 3, 4, 5); const g = pick(...rows).superset_group_id; rows.forEach((q) => { if (q.superset_group_id === g && g) q.sets = s; }); }
    if (rows.length > 1 && r() < 0.35) rows.splice(Math.floor(r() * rows.length), 1);
    if (r() < 0.35) rows.splice(pick(0, rows.length), 0, { ...random()[0], superset_group_id: null, exercise_external_id: pick(...rows).exercise_external_id });
    rows = aloneIsNormal(rows as any) as any[];
    return rows.map((q, i) => ({ ...q, order: i + 11, alternative_external_ids: [`there-${i}-${Math.floor(r() * 1e6)}`] }));
  };
  const T: Record<string, Tally> = { round2: {}, head: {}, cure: {} };
  const ex: Record<string, string[]> = {};
  const hit = (v: string, what: string, sample?: () => string) => {
    T[v][what] = (T[v][what] ?? 0) + 1;
    const k = `${v} ${what}`;
    if (sample && (ex[k] ??= []).length < 2) ex[k].push(sample());
  };
  let made = 0;
  for (let n = 0; n < 12000; n++) {
    const here = random();
    let rows: any[] = here.map((q) => ({ from: q.order, g: q.superset_group_id, was: q, now: { ...q } }));
    for (let steps = 1 + Math.floor(r() * 4); steps > 0; steps--) {
      const q = pick(...rows);
      const s = r();
      const bs = blocks(rows);
      const b = bs.find((o) => o.includes(q))!;
      if (s < 0.22) { const id = pick(...NAMES); if (keyOf(id) !== keyOf(q.now.exercise_external_id)) Object.assign(q.now, { exercise_external_id: id, weight_lbs: null, notes: null }); if (r() < 0.5) q.now.weight_lbs = W(); if (r() < 0.3) { q.now.unit = pick('reps', 'seconds'); q.now.reps_or_duration_seconds = C(); } }
      else if (s < 0.36) q.now.reps_or_duration_seconds = C();
      else if (s < 0.5) q.now.weight_lbs = W();
      else if (s < 0.6) { const k = pick(1, 2, 3, 4, 5, 6); b.forEach((o) => (o.now.sets = k)); }
      else if (s < 0.66) q.now.notes = pick(null, 'New');
      else if (s < 0.74) { const at = bs.indexOf(b); const to = at + pick(-1, 1); if (bs[to]) { [bs[at], bs[to]] = [bs[to], bs[at]]; rows = bs.flat(); } }
      else if (s < 0.82 && rows.length > 1) rows = rows.filter((o) => o !== q);
      else if (s < 0.92) { if (rows.length > 1) rows = rows.filter((o) => o !== q); const w = W(); rows.push({ from: null, g: null, now: { exercise_external_id: q.now.exercise_external_id, sets: 3, reps_or_duration_seconds: pick(10, C()), unit: 'reps', rest_seconds: 60, ...(w === null ? {} : { weight_lbs: w }) } }); }
      else rows.push({ from: null, g: null, now: { exercise_external_id: pick(...NAMES), sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60 } });
    }
    const F = ['exercise_external_id', 'sets', 'reps_or_duration_seconds', 'unit', 'weight_lbs', 'rest_seconds', 'notes'];
    const list = rows.map((o) => {
      if (o.from === null) return o.now;
      const swapped = keyOf(o.now.exercise_external_id) !== keyOf(o.was.exercise_external_id);
      const base = swapped ? { ...o.was, weight_lbs: null, notes: null } : o.was;
      return { from: o.from, ...Object.fromEntries(F.filter((f) => o.now[f] !== base[f]).map((f) => [f, o.now[f]])) };
    });
    const placed: any[] = placedRows(here, list)!;
    // The edited day read by hand: a removed row and an added one of the same key are one, in order.
    const off = here.filter((q) => !placed.some((p) => p.from === q.order));
    const moved = placed.map((p) => {
      if (p.from !== null) return { ...p };
      const i = off.findIndex((q) => keyOf(q.exercise_external_id) === keyOf(p.exercise_external_id));
      return i < 0 ? { ...p } : { ...p, from: off.splice(i, 1)[0].order, back: true };
    });
    const guideOf = (from: number) => moved.find((p) => p.from === from);
    const key = (q: any) => keyOf(q.exercise_external_id);
    const days = [here, near(here), near(here), random().map((q) => ({ ...q, order: q.order + 50 }))];
    made++;
    for (const v of Object.keys(CODE)) {
      const carry = CODE[v](here, placed);
      days.forEach((there, di) => {
        const got: any[] | null = carry(there);
        const end = got ?? there.map((q) => ({ ...q, from: q.order }));
        hit(v, got ? 'changed' : 'stayed');
        if (end.length === 0) hit(v, 'EMPTY');
        const froms = end.flatMap((q) => q.from ?? []);
        if (new Set(froms).size !== froms.length) hit(v, 'number twice');
        for (const q of end) {
          const own = there.find((o) => o.order === q.from);
          if (!own) { if (q.from !== null) hit(v, 'unknown number'); continue; }
          const swapped = key(own) !== key(q);
          const same = here.filter((h) => key(h) === key(own));
          const ways = same.map((h) => ({ h, a: guideOf(h.order) }));
          const ctx = () => `here ${here.map(txt).join('; ')} -> ${placed.map(txt).join('; ')} | there ${there.map(txt).join('; ')} -> ${end.map(txt).join('; ')}`;
          // swap choices
          if (JSON.stringify(q.alternative_external_ids) !== JSON.stringify(swapped ? [] : own.alternative_external_ids)) hit(v, 'swap choices wrong', ctx);
          if (swapped && !ways.some((w) => w.a && key(w.a) === key(q))) hit(v, 'became another without that swap', ctx);
          if (q.weight_lbs) {
            const src = [...placed, own].filter((s) => key(s) === key(q) && s.weight_lbs === q.weight_lbs && s.unit === q.unit && s.reps_or_duration_seconds * 1.25 >= q.reps_or_duration_seconds);
            if (!src.length) hit(v, 'weight beside a count it does not fit', ctx);
            if (swapped && !ways.some((w) => w.a && key(w.a) === key(q) && w.a.weight_lbs === q.weight_lbs && ((!own.weight_lbs && !w.h.weight_lbs) || (own.weight_lbs !== null && w.h.weight_lbs !== null && own.weight_lbs >= w.h.weight_lbs)))) hit(v, 'swap: old one lighter or not known', ctx);
            if (swapped && !own.weight_lbs) hit(v, 'swap: weight where none was known on either day');
            if (!swapped) {
              const had = same.some((h) => h.weight_lbs === own.weight_lbs);
              if (!had && !own.weight_lbs) hit(v, 'no swap: a weight where that day had none of its own', ctx);
              if (!had && own.weight_lbs && q.weight_lbs > own.weight_lbs) { hit(v, 'no swap: OWN WEIGHT RAISED', ctx); if (q.reps_or_duration_seconds > own.reps_or_duration_seconds) hit(v, 'no swap: OWN WEIGHT RAISED and more reps'); if (!ways.some((w) => w.a && w.a.weight_lbs !== w.h.weight_lbs)) hit(v, 'no swap: OWN WEIGHT RAISED, coach changed no weight of it', ctx); }
              if (!had && own.weight_lbs && q.weight_lbs < own.weight_lbs) hit(v, 'no swap: own weight lowered to the one of the edited day');
              hit(v, 'no swap: row with a weight');
            }
          } else if (!swapped && own.weight_lbs) {
            const fitsOwn = own.unit === q.unit && q.reps_or_duration_seconds <= own.reps_or_duration_seconds * 1.25;
            const taken = ways.some((w) => w.a && !w.a.weight_lbs && w.h.weight_lbs === own.weight_lbs);
            hit(v, taken ? 'no swap: weight gone, the coach took it off' : fitsOwn ? 'no swap: WEIGHT LOST THOUGH IT FITS' : 'no swap: weight gone, does not fit the new count', ctx);
          }
          // an exercise the coach did not touch
          const touched = ways.some((w) => !w.a || F.some((f) => w.a[f] !== w.h[f]) || w.a.back);
          if (!swapped && !touched) {
            for (const f of ['reps_or_duration_seconds', 'unit', 'weight_lbs', 'rest_seconds', 'notes']) if (q[f] !== own[f]) hit(v, `untouched exercise: ${f} changed`, ctx);
            if (q.sets !== own.sets) { const g = own.superset_group_id; const mates = there.filter((m) => g && m.superset_group_id === g); const touchedMate = mates.some((m) => here.some((h) => key(h) === key(m) && guideOf(h.order) && guideOf(h.order).sets !== h.sets && !guideOf(h.order).back)); if (!touchedMate) hit(v, 'untouched exercise: sets changed', ctx); }
          }
        }
        // an exercise nobody took off or swapped is still there
        for (const o of there) {
          if (end.some((q) => q.from === o.order)) continue;
          const same = here.filter((h) => key(h) === key(o));
          if (same.length === 0 || same.every((h) => guideOf(h.order) && key(guideOf(h.order)) === key(o))) hit(v, 'an untouched exercise LOST', () => `here ${here.map(txt).join('; ')} -> ${placed.map(txt).join('; ')} | there ${there.map(txt).join('; ')} -> ${end.map(txt).join('; ')}`);
        }
        if (di === 0) {
          const want: any[] = [];
          let drop = 0;
          const stays = moved.filter((p) => p.from !== null);
          for (const p of moved) {
            if (p.from === null && [...stays, ...want].some((o) => key(o) === key(p))) { drop++; continue; }
            want.push(p);
          }
          const line = (l: any[]) => aloneIsNormal(l).map((q: any) => [key(q), txt({ ...q, notes: q.notes?.trim() || null }).replace(/^\S+/, ''), q.rest_seconds, q.from]);
          const ok = JSON.stringify(line(end)) === JSON.stringify(line(want));
          hit(v, ok ? (drop ? 'twin: same but for an added one that stands here' : 'twin: the very same') : 'twin: OTHERWISE', ok ? undefined : () => `here ${here.map(txt).join('; ')} -> ${placed.map(txt).join('; ')} | got ${end.map(txt).join('; ')}`);
          if (here.some((h) => h.superset_group_id)) hit(v, 'twin with a superset');
          if (moved.some((p: any) => p.back && here.find((h) => h.order === p.from)!.superset_group_id)) hit(v, 'twin: one taken out of a superset');
        }
      });
    }
  }
  out('B seed', String(seed), 'saves', String(made));
  const all = [...new Set(Object.values(T).flatMap((t) => Object.keys(t)))].sort();
  for (const w of all) out('B', String(seed), w, '|', ...Object.keys(CODE).map((v) => `${v}=${T[v][w] ?? 0}`));
  for (const [k, s] of Object.entries(ex)) if (!k.startsWith('round2') && /[A-Z]{4}|untouched|wrong|lighter|does not fit|without that/.test(k) && !/gone/.test(k)) s.forEach((t) => out('B ex', String(seed), k, '|', t));
});

it('C sign-up programs: swapped on all days and back; swapped with a weight', () => {
  const seedDir = join(__dirname, '..', 'seed');
  const file = readdirSync(seedDir).find((n) => n.endsWith('-programs.v1.json')) as string;
  const fx: any = parseFixture(readFileSync(join(seedDir, file), 'utf8'));
  const T: Record<string, Tally> = { round2: {}, head: {}, cure: {} };
  const hit = (v: string, w: string, n = 1) => (T[v][w] = (T[v][w] ?? 0) + n);
  const phase = (n: string | null) => /WARM-UP|WORK|COOLDOWN/.exec(n ?? '')?.[0] ?? 'none';
  let mixes = 0;
  const seen: string[] = [];
  for (const p of fx.programs) for (const days of [2, 3, 4, 5]) for (const eq of ['gym', 'home']) for (const overlay of [null, 'extra-care']) {
    let plans: any[];
    try { plans = materialiseClientPlans(p.plans, p.fixture_key, { selected_days: days, equipment_variant: eq, overlay } as any, fx.materialisation); } catch { continue; }
    const text = JSON.stringify(plans.map((q) => q.exercises));
    if (seen.includes(text)) continue;
    seen.push(text);
    mixes++;
    const all = plans.map((q) => parseAssignmentRows(q.exercises));
    all.forEach((here, d) => here.forEach((row, i) => {
      const later = all.filter((_, o) => o !== d);
      for (const v of Object.keys(CODE)) {
        const sent = (rows: any[], over: object) => rows.map((q, k) => ({ from: q.order, ...(k === i ? over : {}) }));
        const one = save(CODE[v], here, sent(here, { exercise_external_id: 'rowing-machine-x' }), later);
        const two = save(CODE[v], one.here, sent(one.here, { exercise_external_id: row.exercise_external_id, notes: row.notes, ...(row.weight_lbs === null ? {} : { weight_lbs: row.weight_lbs }) }), one.later);
        two.later.forEach((r, k) => {
          hit(v, 'swap and back: days read');
          if (r.length !== later[k].length) hit(v, 'swap and back: LOST an exercise');
          if (r.some((q: any, m: number) => !q.alternative_external_ids && later[k][m])) hit(v, 'x');
          if (r.map((q: any) => `${keyOf(q.exercise_external_id)} ${q.sets}x${q.reps_or_duration_seconds}${q.unit}`).join() !== later[k].map((q) => `${keyOf(q.exercise_external_id)} ${q.sets}x${q.reps_or_duration_seconds}${q.unit}`).join()) hit(v, 'swap and back: exercise, sets or count differ');
        });
        if (row.unit === 'reps') {
          const w = save(CODE[v], here, sent(here, { exercise_external_id: 'machine-x', weight_lbs: 100 }), later);
          w.later.forEach((r, k) => r.forEach((q: any) => {
            if (q.exercise_external_id !== 'machine-x') return;
            const was = later[k].find((o) => keyOf(o.exercise_external_id) === keyOf(row.exercise_external_id) && o.sets === q.sets && o.reps_or_duration_seconds === q.reps_or_duration_seconds);
            const same = phase(row.notes) === phase(was?.notes ?? null);
            hit(v, `swap with a weight: a later row of ${same ? 'the same kind' : 'ANOTHER kind (warm-up or work)'} ${q.weight_lbs ? 'has it' : 'has none'}`);
            if (q.weight_lbs && q.reps_or_duration_seconds > row.reps_or_duration_seconds * 1.25) hit(v, 'swap with a weight: DOES NOT FIT');
          }));
        }
      }
    }));
  }
  out('C mixes', String(mixes));
  for (const w of [...new Set(Object.values(T).flatMap((t) => Object.keys(t)))].sort()) out('C', w, '|', ...Object.keys(CODE).map((v) => `${v}=${T[v][w] ?? 0}`));
});

it('D plans of a coach: does a weight that plainly fits get lost', () => {
  const plans: Record<string, string[]> = {
    'linear, 8 weeks 3x5 +5 lb': [185, 190, 195, 200, 205, 210, 215, 220].map((w) => `squat 3x5 @${w}`),
    'double progression 8, 9, 10, 8': ['3x8 @135', '3x9 @135', '3x10 @135', '3x8 @140', '3x9 @140', '3x10 @140'].map((s) => `squat ${s}`),
    'waves 5, 3, 1, light': ['3x5 @185', '3x3 @200', '3x1 @215', '3x5 @130', '3x5 @190', '3x3 @205', '3x1 @220', '3x5 @135'].map((s) => `squat ${s}`),
    'heavy Tue, light Fri, same reps': ['3x8 @155', '3x8 @95', '3x8 @160', '3x8 @100', '3x8 @165', '3x8 @105'].map((s) => `squat ${s}`),
    'heavy Tue 5x3, light Fri 5x3': ['5x3 @225', '5x3 @135', '5x3 @230', '5x3 @140'].map((s) => `squat ${s}`),
  };
  const saves: Record<string, (r: any) => object> = {
    'swap with a weight': (r) => ({ exercise_external_id: 'legpress', weight_lbs: 200 }),
    'reps half as many more, weight as it was': (r) => ({ reps_or_duration_seconds: Math.ceil(r.reps_or_duration_seconds * 1.5) }),
    'reps half as many more, a fifth less weight': (r) => ({ reps_or_duration_seconds: Math.ceil(r.reps_or_duration_seconds * 1.5), weight_lbs: Math.round((r.weight_lbs * 0.8) / 5) * 5 }),
    'a new weight, 10 more': (r) => ({ weight_lbs: r.weight_lbs + 10 }),
  };
  for (const [name, weeks] of Object.entries(plans)) for (const [what, over] of Object.entries(saves)) for (const v of ['round2', 'head', 'cure']) {
    const here = day(weeks[0]);
    const r = save(CODE[v], here, [{ from: 1, ...over(here[0]) }], weeks.slice(1).map((w) => day(w)));
    out('D', name, '|', what, '|', v, '|', txt(here[0]), '->', txt(r.here[0]), '|', r.later.map((d, i) => `${weeks[i + 1].replace('squat ', '')} -> ${txt(d[0]).replace('squat ', '')}`).join(' ; '));
  }
});

it('E breaks, each alone, against the three files', () => {
  const root = join(__dirname, '..');
  const path = join(root, 'src/workout-builder/plan-day-later.ts');
  const clean = readFileSync(path, 'utf8');
  const FILES = ['test/plan-day-later.spec.ts', 'test/plan-day-later-swap-back.spec.ts', 'test/plan-day-later-swap-back-more.spec.ts'];
  const run = (files: string[]) => {
    const p = spawnSync('npx', ['jest', '--ci', '--runInBand', '--json', ...files], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
    const at = p.stdout.indexOf('{"num');
    const j = JSON.parse(p.stdout.slice(at));
    const red = j.testResults.flatMap((t: any) => t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title.slice(0, 70)));
    return { pass: j.numPassedTests, fail: j.numFailedTests, broken: j.numRuntimeErrorTestSuites, red };
  };
  const B: [string, string, string][] = [
    ['1 more -> 0', 'same.length < onThisDay + more', 'same.length < onThisDay'],
    ['1 more also when the edited day had none', 'const more = before && Math.max', 'const more = Math.max'],
    ['1 more below 0', 'Math.max(0, keys.filter((key) => key === now).length - before)', '(keys.filter((key) => key === now).length - before)'],
    ['1 more counts the whole number', 'keys.filter((key) => key === now).length - before)', 'keys.filter((key) => key === now).length)'],
    ['1 the old one did so before', ' || same.every((other) => other.was === was)', ''],
    ['2 a quarter -> a half', '* 1.25', '* 1.5'],
    ['2 a quarter -> a fifth', '* 1.25', '* 1.2'],
    ['2 no unit', 'given.unit === count.unit &&', ''],
    ['2 a weight fits all', '!given.weight_lbs ||\n', 'true ||\n'],
    ['2 no-weight must fit too', '!given.weight_lbs ||\n', ''],
    ['2 lighter is fine', 'there >= here)', 'there >= 0)'],
    ['2 only the same or more, > for >=', 'there >= here)', 'there > here)'],
    ['2 none on both is not known', '(!there && !here) || ', ''],
    ['2 none beside a load', 'there !== null && here !== null && there >= here', '(there ?? 0) >= (here ?? 0)'],
    ['2 swap: always comes', 'weights = comes ? [after] : []', 'weights = [after]'],
    ['2 swap: never comes', 'weights = comes ? [after] : []', 'weights = []'],
    ['2 swap: own one as second', 'weights = comes ? [after] : []', 'weights = comes ? [after, row] : [row]'],
    ['2 no swap: no second one for the own', ': [row, after];', ': [row];'],
    ['2 no swap: no second one for the edited', '? [after, row]', '? [after]'],
    ['2 no swap: edited first', ': [row, after];', ': [after, row];'],
    ['2 count of the row always', 'const count = newCount ? after : row;', 'const count = row;'],
    ['2 count of the edited always', 'const count = newCount ? after : row;', 'const count = after;'],
    ['3 superset of one here', 'const here = aloneIsNormal(standing).map', 'const here = [...standing].map'],
    ['3 out though it stood in none', ' && h.before.superset_group_id !== null', ''],
    ['3 never out', 'h.after?.superset_group_id === null && h.before', 'false && h.before'],
    ['3 left where it stood in none there', ' && later[i].superset_group_id !== null);', ');'],
    ['3 rounds before it leaves', 'roundsOf(day, guide)', 'roundsOf(later, guide)'],
    ['3 stays between two', 'last + 0.5 : i', 'i : i'],
    ['3 always behind', 'left[i] && first < i && i < last', 'left[i] && i < last'],
    ['3 not sorted', 'rows.sort((a, b) => a.place - b.place);', ''],
    ['3 only the superset is gone: stays', ' && !left.includes(true)', ''],
    ['4 last off is first added', 'off.findIndex(', 'off.findLastIndex('],
    ['swap choices kept after a swap', 'alternative_external_ids: [], notes }', 'notes }'],
  ];
  const own = 'test/plan-day-later-own-weight.spec.ts';
  try {
    out('E clean', run(FILES));
    out('E own case at the head', run([own]));
    let red = 0;
    for (const [name, a, b] of B) {
      if (clean.split(a).length !== 2) { out('E NOT ONCE', name, String(clean.split(a).length - 1)); continue; }
      writeFileSync(path, clean.replace(a, b));
      const r = run(FILES);
      if (r.fail) red++;
      out('E', name, '|', r.fail ? 'red' : 'GREEN', String(r.fail), '|', r.broken ? 'BROKEN' : '', r.red.slice(0, 4).join(' ;; '));
    }
    out('E red', String(red), 'of', String(B.length));
    writeFileSync(path, readFileSync(join(root, 'src/workout-builder/ls-cure-later.ts'), 'utf8'));
    out('E with the cure: the three files', run(FILES));
    out('E with the cure: own case and the guard', run([own, 'test/c1v2-c1-workout-day.spec.ts']));
    out('E with the cure: tell, holds, edits', run(['test/plan-days-tell-be.spec.ts', 'test/plan-days-tell-holds.spec.ts', 'test/plan-day-edits.spec.ts']));
  } finally {
    writeFileSync(path, clean);
  }
  void execFileSync;
});
