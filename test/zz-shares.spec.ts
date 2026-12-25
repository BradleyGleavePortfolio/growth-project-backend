// Throwaway, never merged: what a longer day pushes out: main, the first head, the head before the short rows, now.
import 'reflect-metadata';
import { RomanClientContextService } from '../src/roman/context/roman-client-context.service';
import { renderClientContext as after } from '../src/roman/context/roman-client-context.renderer';
import { renderClientContext as before } from '../src/roman/context/zz-before.renderer';
import { renderClientContext as long } from '../src/roman/context/zz-long.renderer';
import { renderClientContext as eleven } from '../src/roman/context/zz-eleven.renderer';
import { renderClientContext as main, serializeClientDataJson } from '../src/roman/context/zz-main.renderer';
import { SCREEN_LABELS } from '../src/onboarding/consultation-definitions';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';
import { grantAllEgress } from './ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource, makePersonaDb, NOW, P1 } from './roman/fixtures/roman-personas';

type Any = any;
const out: string[] = [];
const say = (s: string) => out.push(s);
afterAll(() => process.stdout.write('\n' + out.map((s) => `● OUT| ${s}`).join('\n') + '\n'));
const NAMES = ['Barbell Bench Press','Incline Dumbbell Press','Romanian Deadlift','Bulgarian Split Squat','Seated Cable Row','Lat Pulldown','Overhead Press','Leg Curl','Face Pull','Plank','Hanging Knee Raise','Cable Fly','Hammer Curl','Rope Pushdown','Walking Lunge','Goblet Squat','Hip Thrust','Calf Raise','Pallof Press','Farmer Carry','Rear Delt Fly','Chest Supported Row','Leg Extension','Dead Bug','Treadmill Walk'];
const P = (n: number) => 'lorem ipsum dolor sit amet consectetur '.repeat(60).slice(0, n);
let seed = 7;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const many = (a: number, b: number, f: (i: number) => Any) => Array.from({ length: int(a, b) }, (_, i) => f(i));
const FOOD = ['Greek yogurt with berries', 'Oatmeal, cooked', 'Grilled chicken breast', 'Brown rice', 'Protein shake, vanilla', 'Scrambled eggs', 'Banana', 'Turkey sandwich on wheat', 'Salmon fillet', 'Mixed salad with olive oil'];
const TALK = ['Great work this week, keep the squat depth where it is and add five pounds on Friday if it feels easy.', 'My left knee was a bit sore after the lunges yesterday.', 'Swap lunges for step ups until your knee feels right again.', 'Thanks, that helps a lot.', 'How did you sleep this week? Your check-in looked tired.', 'Better, about seven hours most nights.', 'Send me a short clip of your deadlift when you can.', 'Will do on Thursday.'];
/** An active client: real consultation questions with real answers, a week of logs. */
function active(c: Any) {
  const pick = (xs: readonly string[]) => xs[int(0, xs.length - 1)];
  const d = (i: number) => `2026-09-2${i}`;
  c.consultation = { completed: true, completed_at: '2026-08-01T00:00:00.000Z', answers: SCREEN_LABELS.filter((s) => !/^P/.test(s.key) && (s.key !== 'S3b' || rnd() < 0.4)).map((s) => ({ question: s.question.length > 80 ? s.question.slice(0, 80) + '…' : s.question, answer: s.options ? (['T2', 'N2', 'N5', 'S3b'].includes(s.key) ? s.options.slice(0, int(1, 3)).map((o) => o.label).join(', ') : pick(s.options.map((o) => o.label))) : '5 ft 6 in (168 cm), 160 lb' })) };
  c.safety_intake = { completed: true, clearance_recommended: false, screen_answers: SCREEN_LABELS.filter((s) => /^P[1-7]$/.test(s.key)).map((s) => ({ question: s.question.length > 80 ? s.question.slice(0, 80) + '…' : s.question, answer: 'No' })) };
  c.wearables.days = rnd() < 0.5 ? Array.from({ length: 7 }, (_, i) => ({ date: d(i), steps: 8000, active_kcal: 400, resting_hr_bpm: 58, hrv_ms: 44, sleep_hours: 7.1, sleep_efficiency_pct: 88, recovery_score: 70, readiness_score: 72 })) : [];
  c.community_posts = many(0, 3, (i) => ({ date: d(i), scope: 'cohort', title: rnd() < 0.5 ? P(25) : null, excerpt: P(int(30, 160)) }));
  c.today.entries = many(2, 10, (i) => ({ meal: 'lunch', name: pick(FOOD), kcal: 310, protein_g: 22, logged_at: `2026-09-30T1${i % 10}:00:00.000Z` }));
  c.logged_workouts = many(3, 8, (i) => ({ date: d(i), name: 'Upper Body A', type: 'strength', duration_minutes: 45, intensity: 'moderate', exercise_count: 8 }));
  c.check_ins = many(2, 7, (i) => ({ date: d(i), type: 'morning', mood: 4, energy: 3, sleep_hours: 7, notes: rnd() < 0.4 ? P(int(20, 100)) : null }));
  c.meal_plan = rnd() < 0.5 ? { title: 'Lean 1,900', items: many(4, 6, () => 'Lunch: Chicken, rice and greens (520 kcal, 42 g protein)') } : null;
  c.coach.recent_messages = many(3, 8, (i) => ({ date: d(i), from: i % 2 ? 'client' : 'coach', excerpt: TALK[i] }));
  c.last_7_days.days = many(4, 6, (i) => ({ date: d(i), kcal: 1850, protein_g: 132, carbs_g: 180, fat_g: 61, meals_logged: 4 }));
  c.plan.recent_completions = many(3, 8, (i) => ({ date: d(i), name: 'Upper Body A', post_rpe: 7, has_notes: false, notes: null }));
  c.coach.guidelines = rnd() < 0.7 ? P(int(80, 600)) : null;
  c.profile.injuries = rnd() < 0.3 ? ['Left knee, old meniscus tear'] : [];
  c.weight_trend.points = many(4, 14, (i) => ({ date: `2026-09-${10 + i}`, weight_lbs: 160.5 }));
  for (const s of [c.plan.today_session, c.plan.next_session]) for (const [i, e] of (s?.exercises ?? []).entries()) if (e.cue !== null) e.cue = i % 2 ? null : 'Pause one second, control the way down';
}

const CUES = ['Chest tall, knees track over the toes', 'Two seconds down, no bounce at the bottom', 'Elbows close, squeeze at the top for one second', 'Stop two reps short of failure on every set', 'Slow on the way down, breathe out on the way up'];
const SHORT = SEED_EXERCISES.map((e) => e.name).filter((n) => n.length < 40);
/** The two days of a client, by the real builder; `ten` takes the names and cues of the ten clients. */
async function days(a: number, b: number, ten: boolean) {
  const row = (n: number) => ({ exercise_external_id: `m-${n}`, order: n, sets: 3, reps_or_duration_seconds: ten && n % 10 === 0 ? 40 : 10, unit: n % 10 ? 'reps' : 'seconds', notes: ten ? `${CUES[n % 5]} CUE${n}` : `Cue ${n}` });
  const day = (name: string, at: string, n: number, from: number) => ({ id: name, client_id: P1, assigned_by_coach_id: 'coach-A', scheduled_for: new Date(at), completed_at: null, skipped_at: null, post_rpe: null, post_notes: null, snapshot: { plan_name: name, plan_type: 'strength', exercises_json: Array.from({ length: n }, (_, i) => row(from + i)) }, workout_plan: { name, type: 'strength', program: null, exercises: [] } });
  const db = makePersonaDb();
  db.raw.assignments = (ten ? [day('Today', '2026-09-30T20:00:00Z', a, 1), day('Next', '2026-10-03T14:00:00Z', b, 41)] : [day('Push Day', '2026-09-30T20:00:00Z', a, 1), day('Pull Day', '2026-10-01T14:00:00Z', Math.max(b, 0), 40)]).slice(0, b < 0 ? 1 : 2);
  db.raw.catalog = Array.from({ length: 200 }, (_, i) => ({ id: `m-${i + 1}`, slug: `s-${i + 1}`, name: ten ? SHORT[((i + 1) * 7) % SHORT.length] : NAMES[i % NAMES.length] }));
  const h: Any = (await new RomanClientContextService(db.prisma, new FakeSafetyIntakeSource(), grantAllEgress()).build({ id: P1, role: 'student' }, NOW)).context;
  const o = inLong(h);
  return { h, o, m: asMain(o) };
}
/** The rows in the long words of the heads before. */
function inLong(c: Any) {
  const o = structuredClone(c);
  for (const s of [o.plan.today_session, o.plan.next_session]) if (s) s.exercises = s.exercises.map((e: Any) => ({ name: e.name, sets: e.sets, reps_or_duration_seconds: e.seconds ?? e.reps, unit: 'seconds' in e ? 'seconds' : 'reps', cue: e.cue }));
  return o;
}
/** As main's builder gives it: eight a day, no count. */
function asMain(c: Any) {
  const m = structuredClone(c);
  for (const s of [m.plan.today_session, m.plan.next_session]) if (s) { delete s.exercise_count; s.exercises = s.exercises.slice(0, 8); }
  return m;
}
const cuts = (f: Any, c: Any): string[] => { try { return f(c).context.data_quality.truncated; } catch { return ['THROWS']; } };
/** The older parts this renderer leaves out and main does not. */
const less = (f: Any, h: Any, on: string[]) => cuts(f, h).filter((x) => !on.includes(x) && !/exercises/.test(x));

it('shares: 2,000 active clients a row', async () => {
  for (const [a, b] of [[6, 6], [8, 8], [9, 8], [8, 9], [11, 8], [8, 11], [11, 11], [8, 12], [12, 8], [12, 12], [16, 16], [24, 8], [24, 24], [30, 30], [13, 8], [8, 13], [12, 13], [13, 13], [14, 14], [12, -1], [13, -1], [14, -1], [24, -1]]) {
    const p = await days(a, b, false);
    const n: Any = { before: {}, long: {}, eleven: {}, after: {} }, any: Any = { before: 0, long: 0, eleven: 0, after: 0 }; let over = 0, whole = 0;
    for (let i = 0; i < 2000; i++) {
      const at = seed; const h = structuredClone(p.h); active(h); seed = at; const o = structuredClone(p.o); active(o); seed = at; const m = structuredClone(p.m); active(m);
      const on = cuts(main, m); if (on.length) over++;
      for (const [k, f, c] of [['before', before, o], ['long', long, o], ['eleven', eleven, h], ['after', after, h]] as const) { const x = less(f, c, on); if (x.length) any[k]++; x.forEach((q) => (n[k][q] = (n[k][q] ?? 0) + 1)); }
      if (!cuts(after, h).length) whole++;
    }
    const pct = (v: number) => `${Math.round(v / 2) / 10}%`;
    const say1 = (k: string) => `${pct(any[k])} ${Object.entries(n[k]).map(([q, v]) => `${q} ${pct(v as number)}`).join(', ')}`;
    say(`${a}/${b} over on main ${pct(over)} | AB4B ${say1('before')} | DEA1 ${say1('long')} | 2DEA ${say1('eleven')} | NOW ${say1('after')} | nothing left out ${pct(whole)}`);
  }
}, 900000);

const text = (n: number, s: number) => 'the client slept well and the knee was fine after a long walk with the dog today '.repeat(4).slice(s % 9, (s % 9) + n);
const some = (n: number, f: (i: number) => Any) => Array.from({ length: n }, (_, i) => f(i));
/** One of the ten: `k` says of what this one has most. */
function busy(c0: Any, k: number) {
  const c = structuredClone(c0);
  c.wearables = { ...c.wearables, connected: true, days: some(7, (i) => ({ date: `2026-09-2${i + 3}`, steps: 8000 + i, active_kcal: 400, resting_hr_bpm: 58, hrv_ms: 44, sleep_hours: 7.1, sleep_efficiency_pct: 88, recovery_score: null, readiness_score: null })) };
  c.community_posts = some(k % 5, (i) => ({ date: '2026-09-28', scope: 'cohort', title: text(40, i), excerpt: text(120, i) }));
  c.today.entries = some(3 + (k % 6), (i) => ({ meal: 'lunch', name: text(24, i), kcal: 300, protein_g: 20, logged_at: '2026-09-30T19:00:00.000Z' }));
  c.consultation.answers = some(6 + (k % 7), (i) => ({ question: text(50, i), answer: text(60, i) }));
  c.logged_workouts = some(k % 8, (i) => ({ date: '2026-09-26', name: text(20, i), type: 'strength', duration_minutes: 40, intensity: 'light', exercise_count: 5 }));
  c.check_ins = some(k % 7, (i) => ({ date: '2026-09-28', type: 'morning', mood: 3, energy: 3, soreness: 3, sleep_hours: 7, notes: text(80, i) }));
  c.meal_plan = { title: 'Plan', items: some(4 + (k % 3), (i) => `Lunch: ${text(30, i)} (520 kcal, 40 g protein)`) };
  c.coach.recent_messages = some(2 + (k % 6), (i) => ({ date: '2026-09-29', from: i % 2 ? 'client' : 'coach', excerpt: text(110, i) }));
  return c;
}
it('the ten clients', async () => {
  const L: Any = { 'wearables.days': 'W', community_posts: 'P', 'today.entries': 'F', 'consultation.answers': 'Q', logged_workouts: 'L', 'check_ins.notes': 'N', 'meal_plan.items': 'I', 'coach.recent_messages': 'M', 'last_7_days.days': 'D', 'safety_intake.screen_answers.unflagged': 'S', 'coach.guidelines.short': 'G' };
  const pairs = [[8, 8], [11, 8], [8, 9], [8, 12], [12, 12], [24, 24], [11, 30]];
  const d: Any = {}; for (const [a, b] of pairs) d[`${a}/${b}`] = await days(a, b, true);
  const size = (c: Any) => { const p = main({ ...c, community_posts: [], today: { ...c.today, entries: [] }, consultation: { ...c.consultation, answers: [] }, coach: { ...c.coach, recent_messages: [], guidelines: null }, logged_workouts: [], check_ins: [], wearables: { ...c.wearables, days: [] }, meal_plan: null }); return Math.ceil((serializeClientDataJson(c).length + p.rendered.length - serializeClientDataJson(p.context).length) / 4); };
  for (const [k, to] of [3300, 3400, 3430, 3460, 3485, 3495, 3600, 3900, 4400, 5200].entries()) {
    const base = busy(d['8/8'].m, k); base.coach.guidelines = ''; const room = (to - size(base)) * 4;
    const dress = (c: Any) => { const f = busy(c, k); f.coach.guidelines = text(400, k).repeat(8).slice(0, Math.max(0, Math.min(1500, room))); f.profile.bio = 'b'.repeat(Math.max(0, room - 1500)); return f; };
    const cells = pairs.map(([a, b]) => { const p = d[`${a}/${b}`], on = cuts(main, dress(p.m)); const cell = (f: Any, c: Any) => less(f, dress(c), on).map((x) => L[x] ?? x).join('') || '-'; return `${a}/${b} ${cell(before, p.o)}>${cell(long, p.o)}>${cell(eleven, p.h)}>${cell(after, p.h)}`; });
    say(`client ${k + 1} ${size(dress(d['8/8'].m))}: ${cells.join(' | ')}`);
  }
});

it('sizes, the cut and the pin', async () => {
  const NM = ['Barbell Back Squat', 'Romanian Deadlift', 'Dumbbell Bench Press', 'Seated Cable Row', 'Walking Lunge', 'Lat Pulldown', 'Overhead Press', 'Leg Curl', 'Face Pull', 'Plank', 'Hanging Knee Raise', 'Cable Fly', 'Hammer Curl', 'Rope Pushdown', 'Calf Raise', 'Side Plank', 'Goblet Squat', 'Push-Up', 'Hip Thrust', 'Reverse Lunge', 'Lateral Raise', 'Back Extension', 'Pallof Press', 'Farmer Carry'];
  const CU = ['Chest tall, knees track toes', 'Hinge, soft knees', 'Pause at the chest', 'Pull to the belly button', 'Long steps', 'Elbows to the ribs', 'Ribs down', 'Slow on the way back'];
  const svc = (db: Any) => new RomanClientContextService(db.prisma, new FakeSafetyIntakeSource(), grantAllEgress());
  const two = async (a: number, b: number) => {
    const row = (i: number) => ({ exercise_external_id: `m-${i + 1}`, order: i, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', notes: CU[i % 8] });
    const day = (name: string, at: string, n: number) => ({ id: name, client_id: P1, assigned_by_coach_id: 'coach-A', scheduled_for: new Date(at), completed_at: null, skipped_at: null, post_rpe: null, post_notes: null, snapshot: { plan_name: name, plan_type: 'strength', exercises_json: Array.from({ length: n }, (_, i) => row(i)) }, workout_plan: { name, type: 'strength', program: null, exercises: [] } });
    const db = makePersonaDb();
    db.raw.assignments = [day('Full Body B', '2026-09-30T20:00:00Z', a), day('Full Body C', '2026-10-01T14:00:00Z', b)];
    db.raw.catalog = Array.from({ length: 60 }, (_, i) => ({ id: `m-${i + 1}`, slug: `s-${i + 1}`, name: NM[i % 24] }));
    return (await svc(db).build({ id: P1, role: 'student' }, NOW)).context as Any;
  };
  for (const n of [6, 8, 12, 16, 24, 30]) {
    const f = async (b: number) => { const h = await two(n, b); return [main(asMain(inLong(h))).estimated_tokens, long(inLong(h)).estimated_tokens, after(h).estimated_tokens].join(' '); };
    say(`size ${n}: eight next, main dea1 now ${await f(8)} | as many next ${await f(n)}`);
  }
  for (const n of [11, 12, 13, 14, 15, 24]) {
    const h = await two(8, n); const c = structuredClone(h); c.plan.next_session.exercises = c.plan.next_session.exercises.slice(0, 8); c.data_quality.truncated.push('plan.next_session.exercises.short');
    say(`cut of a next day of ${n}: ${Math.round((after(c).rendered.length - after(h).rendered.length) / 4)} tokens`);
  }
  const b = await svc(makePersonaDb()).buildFresh({ id: P1, role: 'student' }, NOW);
  say(`pin whole ${b.hash}`);
  say(`row ${JSON.stringify((b.context as Any).plan.next_session.exercises[0])}`);
});
