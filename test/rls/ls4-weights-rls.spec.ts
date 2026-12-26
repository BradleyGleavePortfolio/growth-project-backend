/* LS lens round 3, throwaway probe: own cases, own random saves, the sign-up programs, plans of a coach, breaks. */
import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { aloneIsNormal, keyOf, placedRows, withNewNumbers } from '../../src/workout-builder/plan-day-edits';
import { changeFor as head } from '../../src/workout-builder/plan-day-later';
import { changeFor as old } from '../../src/workout-builder/ls4-old';

jest.setTimeout(20 * 60_000);
const out = (...t: any[]) => process.stdout.write('LS| ' + t.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n');
const CODE: Record<string, any> = { round3: old, head };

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
    for (const v of ['round3', 'head']) {
      const r = save(CODE[v], day(...here), list, later.map((d) => day(...d)));
      out('A', name, v, '| here', r.here.map(txt).join('; '), '| later', r.later.map((d) => d.map(txt).join('; ')).join('  ||  '));
    }
  };
  const reps = (n: number, over = {}) => [{ from: 1, reps_or_duration_seconds: n, ...over }];
  show('5x5@200 to 8 reps', ['squat 5x5 @200'], reps(8), ['squat 3x5 @150'], ['squat 1x5 @45', 'squat 5x5 @205'], ['squat 5x5 @220'], ['squat 5x5'], ['squat 5x5 @0'], ['squat 5x5 @200'], ['squat 3x8 @150'], ['squat 3x12 @120']);
  show('5x3@225 to 3x10@155', ['squat 5x3 @225'], reps(10, { sets: 3, weight_lbs: 155 }), ['squat 5x3 @135'], ['squat 5x3 @235'], ['squat 5x3 @200'], ['squat 5x3 @155'], ['squat 5x3']);
  show('no weight here, 8 to 12', ['squat 3x8'], reps(12), ['squat 3x8 @95'], ['squat 3x8'], ['squat 3x8 @0']);
  show('body weight here, 8 to 12', ['squat 3x8 @0'], reps(12), ['squat 3x8 @95'], ['squat 3x8']);
  show('weight taken off and 12 reps', ['squat 3x8 @155'], reps(12, { weight_lbs: null }), ['squat 3x8 @95'], ['squat 3x8 @155']);
  show('reps to seconds', ['squat 3x10 @100'], reps(30, { unit: 'seconds' }), ['squat 3x10 @50'], ['squat 3x10 @120']);
  show('the weight goes up with the reps', ['squat 3x5 @150'], reps(8, { weight_lbs: 170 }), ['squat 3x5 @160'], ['squat 3x5 @150'], ['squat 3x5 @180'], ['squat 3x6 @150'], ['squat 3x12 @150']);
  show('fewer reps', ['squat 3x10 @155'], reps(5, { weight_lbs: 185 }), ['squat 3x10 @100'], ['squat 3x10 @160'], ['squat 3x10 @155']);
  show('off and on again as 3x10@155', ['squat 5x3 @225', 'row'], [{ from: 2 }, add('squat', { weight_lbs: 155 })], ['squat 5x3 @135', 'row'], ['row', 'squat 5x3 @245']);
  show('a swap keeps no old weight', ['squat 5x5 @200'], [{ from: 1, exercise_external_id: 'legpress', weight_lbs: 300, reps_or_duration_seconds: 8 }], ['squat 3x5 @150'], ['squat 5x5 @220'], ['squat 3x15 @220']);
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
it.each([404, 86421, 777001])('B random saves, seed %i', (seed) => {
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
  const T: Record<string, Tally> = { round3: {}, head: {} };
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
    const scaled = (by: number) => here.map((q) => ({ ...q, order: q.order + 200, weight_lbs: q.weight_lbs && Math.round(q.weight_lbs * by) }));
    const days = [here, near(here), near(here), random().map((q) => ({ ...q, order: q.order + 50 })), scaled(0.6), scaled(1.1)];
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
          if (!swapped) {
            const up = (q.weight_lbs ?? 0) > (own.weight_lbs ?? 0);
            const raised = ways.some((w) => w.a && w.h.weight_lbs === own.weight_lbs && w.a.weight_lbs === q.weight_lbs && (w.a.weight_lbs ?? 0) > (w.h.weight_lbs ?? 0));
            if (up) hit(v, raised ? 'R1 up: the coach raised it and that day had the old one' : 'R1 UP THOUGH THE COACH DID NOT RAISE IT THERE', raised ? undefined : ctx);
            if (!own.weight_lbs && q.weight_lbs && !raised) hit(v, 'R1 A DAY WITHOUT A WEIGHT GOT ONE', ctx);
            // One of it on both days: the rule of the DECISION by hand, to the letter.
            if (same.length === 1 && there.filter((o) => key(o) === key(own)).length === 1 && ways[0].a && key(ways[0].a) === key(own)) {
              const { h, a } = ways[0];
              const ok = (g: any) => !g.weight_lbs || (g.unit === q.unit && q.reps_or_duration_seconds <= g.reps_or_duration_seconds * 1.25);
              let want: any;
              if (own.weight_lbs === h.weight_lbs) want = ok(a) ? a.weight_lbs : ok(own) ? own.weight_lbs : null;
              else if (ok(own)) want = own.weight_lbs;
              else if (ok(a)) want = (a.weight_lbs ?? 0) < own.weight_lbs ? a.weight_lbs : own.weight_lbs;
              else want = null;
              hit(v, (want ?? null) === (q.weight_lbs ?? null) ? 'R1 by hand: as the DECISION says' : 'R1 BY HAND: OTHER THAN THE DECISION SAYS', (want ?? null) === (q.weight_lbs ?? null) ? undefined : () => `want ${want} ${ctx()}`);
              if (!ok(own) && own.weight_lbs !== h.weight_lbs && own.weight_lbs) hit(v, `R1 by hand: own weight does not fit, ${(a.weight_lbs ?? 0) < own.weight_lbs ? 'the edited one is lighter' : 'the own one is lighter or the same'}`);
            }
          }
          if (q.weight_lbs) {
            const src = [...placed, own].filter((s) => key(s) === key(q) && s.weight_lbs === q.weight_lbs && s.unit === q.unit && s.reps_or_duration_seconds * 1.25 >= q.reps_or_duration_seconds);
            if (!src.length) { const lighter = !swapped && q.weight_lbs === own.weight_lbs && placed.some((s) => key(s) === key(q) && s.unit === q.unit && s.weight_lbs >= q.weight_lbs && s.reps_or_duration_seconds * 1.25 >= q.reps_or_duration_seconds); hit(v, lighter ? 'own weight kept as it is lighter than one that fits' : 'WEIGHT BESIDE A COUNT IT DOES NOT FIT', ctx); }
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
  for (const [k, s] of Object.entries(ex)) if (!k.startsWith('round3') && /[A-Z]{4}|untouched|wrong|lighter|does not fit|without that/.test(k) && !/gone|kept as|lowered/.test(k)) s.forEach((t) => out('B ex', String(seed), k, '|', t));
});


it('E the new lines undone, each alone, against the five files; and the taken over cases on the code before', () => {
  const root = join(__dirname, '..', '..');
  const clean = readFileSync(join(root, 'src/workout-builder/plan-day-later.ts'), 'utf8');
  const path = join(root, 'src/workout-builder/plan-day-later.ts');
  const FILES = ['plan-day-later', 'plan-day-later-light-day', 'plan-day-later-own-weight', 'plan-day-later-swap-back', 'plan-day-later-swap-back-more'].map((f) => `test/${f}.spec.ts`);
  const run = (code: string, files: string[]) => {
    writeFileSync(path, code);
    const p = spawnSync('npx', ['jest', '--config', 'jest.config.js', '--ci', '--runInBand', '--json', ...files], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
    const j = JSON.parse(p.stdout.slice(p.stdout.indexOf('{"num')));
    const red = j.testResults.flatMap((t: any) => t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => `${t.name.split('/').pop().replace('.spec.ts', '')}: ${a.title.slice(0, 80)}`));
    return { pass: j.numPassedTests, fail: j.numFailedTests, broken: j.numRuntimeErrorTestSuites, red };
  };
  const K = '(given === row && stays)';
  const M: [string, string, string][] = [
    ['not at all', ` || ${K}`, ''],
    ['for the new weight too', K, 'stays'],
    ['the own one always', K, 'given === row'],
    ['the own one only where it is heavier', '(row.weight_lbs ?? 0) <= (after', '(row.weight_lbs ?? 0) >= (after'],
    ['< for <= (the same number either way)', '(row.weight_lbs ?? 0) <= (after', '(row.weight_lbs ?? 0) < (after'],
    ['no weight here counts as a heavy one', '(after.weight_lbs ?? 0);', '(after.weight_lbs ?? Infinity);'],
    ['no weight there counts as a heavy one (none fits anyway)', '(row.weight_lbs ?? 0) <= (after', '(row.weight_lbs ?? Infinity) <= (after'],
    ['compared with the old weight here, not the new one', '(after.weight_lbs ?? 0);', '(before.weight_lbs ?? 0);'],
    ['both must hold', `|| ${K}`, `&& ${K}`],
  ];
  out('E clean', run(clean, FILES));
  const before = readFileSync(join(root, 'src/workout-builder/ls4-old.ts'), 'utf8');
  out('E the code of d3b56beb: own-weight and light-day', run(before, [FILES[1], FILES[2]]));
  out('E the code of d3b56beb: plan-day-later', run(before, [FILES[0]]));
  for (const [name, a, b] of M) {
    if (clean.split(a).length !== 2) { out('E NOT ONCE', name, String(clean.split(a).length - 1)); continue; }
    const r = run(clean.replace(a, b), FILES);
    out('E', name, '|', r.fail ? 'red' : 'GREEN', String(r.fail), '|', r.broken ? 'BROKEN' : '', r.red.join(' ;; '));
  }
  writeFileSync(path, clean);
  out('E put back', String(readFileSync(path, 'utf8') === clean));
});
