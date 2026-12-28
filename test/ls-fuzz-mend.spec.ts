// Review probe LS-SKIPPED-SEEN-BE-1: the phone's own functions make the workout and the save, the server's reader tells of it.
import { againstPlan, workoutsOfDay } from '../src/coach/not-done.mend';
import { findSeedByName } from '../src/exercise-library/seed-catalog';
import { rowOf } from '../src/workout/same-exercise';
import { assignedWork } from './ls-phone/src/screens/client/active-workout/assignedWork';
import * as neu from './ls-phone/src/screens/client/active-workout/sessionQuality';
import * as old from './ls-phone/src/screens/client/active-workout/sessionQualityOld';
import { supersetsIn, withoutLone } from './ls-phone/src/screens/client/active-workout/supersetRounds';
import { withoutSet } from './ls-phone/src/screens/client/active-workout/carriedWeight';
import { EXERCISE_LIST } from './ls-phone/src/data/exerciseList';

let seed = 1;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const int = (n: number) => Math.floor(rnd() * n);
const POOL = EXERCISE_LIST.slice(0, 14);
const pick = () => { const r = POOL[int(POOL.length)]; return { id: r.id, name: r.name, muscle: r.bodyPart } as any; };

function session(app: 'new' | 'old', rows: any[], opened: any[], ops: number) {
  let ex: any[] = opened.map((e) => ({ ...e, _l: e.planOrder }));
  const label = (l: number | null) => { ex = ex.map((e) => ('_l' in e ? e : { ...e, _l: e.planOrder ?? l })); };
  for (let k = 0; k < ops; k += 1) {
    const i = int(ex.length || 1); const e = ex[i]; const r = rnd();
    if (!e || r < 0.08) { const p = pick(); ex = app === 'new' ? neu.addExercise(ex, p, opened as any) : [...ex, old.newSessionExercise(p)]; label(null); }
    else if (r < 0.62) { const s = int(e.sets.length || 1); if (e.sets[s]) ex = ex.map((x, n) => (n === i ? { ...x, sets: x.sets.map((y: any, m: number) => (m === s ? { ...y, completed: !y.completed || rnd() < 0.8 } : y)) } : x)); }
    else if (r < 0.7) ex = ex.map((x, n) => (n === i ? { ...x, sets: [...x.sets, { reps: 8, weight: 0, completed: false }] } : x));
    else if (r < 0.78 && e.sets.length) { const s = int(e.sets.length); ex = withoutLone(ex.map((x, n) => (n === i ? withoutSet(x, s) : x))) as any[]; }
    else if (r < 0.84) ex = withoutLone(ex.filter((_, n) => n !== i)) as any[];
    else if (r < 0.88) ex = neu.moveExercise(ex, i, rnd() < 0.5 ? -1 : 1) as any[];
    else { const back = rnd() < 0.25 && rows.find((x) => x.order === e._l); const p = back ? { id: back.exercise_external_id, name: back.name, muscle: 'legs' } as any : pick(); const l = e._l;
      ex = (app === 'new' ? neu.swapExercise(ex, i, p, opened as any) : old.swapExercise(ex, i, p)) as any[]; label(l); }
  }
  return ex;
}
const post = (ex: any[], day: string) => {
  const done = ex.filter((e) => e.sets.some((s: any) => s.completed));
  return { done, sets: done.map((e) => neu.completedExercisePayload(e, day)).map((e: any, i) => ({ ...e, plan_assignment_id: e.plan_assignment_id ?? null, plan_order: e.plan_order ?? null, _l: done[i]._l })) };
};
const oldSave = (ex: any[]) => ex.map((e) => ({ exerciseName: e.exerciseName, workoutPlanExerciseId: null, sets: e.sets.map((s: any, i: number) => ({ set_index: i + 1, status: s.completed ? 'completed' : 'skipped', actual_reps: s.reps, actual_weight_lbs: s.weight })) }));

type Out = { runs: number; known: number; wrongDone: any[]; wrongSwap: any[]; falseSkip: any[]; none: number };
function run(app: 'new' | 'old', runs: number, opt: { edit?: 'remove' | 'add' | 'both'; second?: boolean }): Out {
  const out: Out = { runs: 0, known: 0, wrongDone: [], wrongSwap: [], falseSkip: [], none: 0 };
  for (let n = 0; n < runs; n += 1) {
    const count = 1 + int(6);
    const rows: any[] = Array.from({ length: count }, (_, i) => { const p = pick(); return { exercise_external_id: p.id, name: p.name, order: i + int(2) * 0, sets: 1 + int(4), reps_or_duration_seconds: 8, superset_group_id: rnd() < 0.3 ? 's' + int(2) : null, weight_lbs: null, rest_seconds: 60, notes: null }; });
    const supers = supersetsIn(rows.map((r) => ({ supersetGroupId: r.superset_group_id ?? undefined, restSec: 60 })) as any);
    const opened = rows.map((r, i) => ({ exerciseId: r.exercise_external_id, exerciseName: r.name, planOrder: r.order, sets: Array.from({ length: r.sets }, () => ({ reps: 8, weight: 0, completed: false })), restSec: 60, ...supers[i] }));
    const ex = session(app, rows, opened, 3 + int(18));
    if (!ex.some((e) => e.sets.some((s: any) => s.completed))) continue;
    const w1 = post(ex, 'd');
    const payload = { exercises: app === 'new' ? assignedWork(ex, opened as any) : oldSave(ex) };
    const all = [w1.sets];
    if (opt.second) { const e2 = session(app, rows, opened, 3 + int(12)); all.push(post(e2, 'd').sets); }
    if (opt.edit) for (const w of all) for (const s of w) {
      if ((opt.edit === 'remove' || opt.edit === 'both') && rnd() < 0.25) s.sets_completed = Math.max(0, s.sets_completed - 1 - int(3));
      if ((opt.edit === 'add' || opt.edit === 'both') && rnd() < 0.25) s.sets_completed += 1 + int(2);
    }
    const ws = all.map((exercises) => ({ exercises: exercises.map(({ plan_assignment_id, plan_order, sets_completed, exercise_name }: any) => ({ plan_assignment_id, plan_order, sets_completed, exercise_name })) }));
    if (!ws.some((w) => w.exercises.some((e: any) => e.plan_assignment_id))) { out.none += 1; continue; }
    out.runs += 1;
    const day: any = { id: 'd', completion_payload: payload, snapshot: { exercises_json: rows }, adjustment_proposals: [] };
    // A second workout that names no day is not read with it.
    const got = againstPlan(day, workoutsOfDay(ws)('d'));
    if (!got.not_done) continue;
    out.known += 1;
    const flat = all.filter((_, i) => ws[i].exercises.some((e: any) => e.plan_assignment_id)).flat();
    const doneOf = (o: number) => flat.filter((s) => s._l === o).reduce((a, s) => a + s.sets_completed, 0);
    const want = rows.map((r) => ({ plan_order: r.order, exercise_external_id: r.exercise_external_id, asked_sets: r.sets, done_sets: doneOf(r.order) })).filter((r) => r.done_sets < r.asked_sets);
    const note = { rows: rows.map((r) => [r.order, r.name, r.sets]), sets: all.map((a) => a.map((s: any) => [s.exercise_name, s.plan_order, s.sets_completed, 'for', s._l])), save: payload.exercises.map((e: any) => [e.exerciseName, e.plan_order, e.instead_of, e.sets.filter((s: any) => s.status === 'completed').length]), got: got.not_done, want };
    if (JSON.stringify(got.not_done) !== JSON.stringify(want)) out.wrongDone.push(note);
    if (got.not_done.some((g) => g.done_sets === 0 && doneOf(g.plan_order) > 0)) out.falseSkip.push(note);
    const swaps = rows.flatMap((r) => flat.filter((s) => s._l === r.order && s.plan_order === null && s.sets_completed > 0).map((s) => findSeedByName(s.exercise_name)?.id ?? null).filter((id) => id !== rowOf(r.exercise_external_id, undefined)?.id).map((id) => `${r.order}:${id}`)).sort();
    const told = (got.swapped ?? []).map((s) => `${s.plan_order}:${s.done_exercise_external_id}`).sort();
    if (JSON.stringify(swaps) !== JSON.stringify(told)) out.wrongSwap.push({ ...note, swaps, told });
  }
  return out;
}
const say = (name: string, o: Out) => {
  process.stdout.write(`\nPROBE ${name}: runs ${o.runs}, known ${o.known}, wrong done ${o.wrongDone.length}, false skip ${o.falseSkip.length}, wrong swap ${o.wrongSwap.length}, names no day ${o.none}\n`);
  for (const [k, l] of [['done', o.wrongDone], ['skip', o.falseSkip], ['swap', o.wrongSwap]] as const) { const s = [...l].sort((a, b) => JSON.stringify(a).length - JSON.stringify(b).length)[0]; if (s) process.stdout.write(`  smallest ${k}: ${JSON.stringify(s)}\n`); }
};
const N = Number(process.env.N ?? 20000);
it.each<[string, 'new' | 'old', any]>([
  ['new app', 'new', {}], ['old app', 'old', {}],
  ['new app, sets removed later', 'new', { edit: 'remove' }], ['new app, sets added later', 'new', { edit: 'add' }],
  ['old app, both', 'old', { edit: 'both' }],
  ['new app, two workouts', 'new', { second: true }], ['old app, two workouts', 'old', { second: true }],
  ['new app, two workouts, both edits', 'new', { second: true, edit: 'both' }],
])('%s', (name, app, opt) => { say(name, run(app, N, opt)); }, 300000);
