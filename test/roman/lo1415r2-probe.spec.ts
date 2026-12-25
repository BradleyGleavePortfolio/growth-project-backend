// @ts-nocheck
// LO lens, round 2 of #1415. Throwaway: main (with #1420) and the head side by side, both through their own real builder.
import 'reflect-metadata';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { RomanClientContextService as Head } from '../../src/roman/context/roman-client-context.service';
import { ROMAN_CONTEXT_VERSION as headVersion } from '../../src/roman/context/roman-client-context.types';
import * as headR from '../../src/roman/context/roman-client-context.renderer';
import { RomanClientContextService as Base } from '../../src/roman/context-base/roman-client-context.service';
import { ROMAN_CONTEXT_VERSION as baseVersion } from '../../src/roman/context-base/roman-client-context.types';
import * as baseR from '../../src/roman/context-base/roman-client-context.renderer';
import { SCREEN_LABELS } from '../../src/onboarding/consultation-definitions';
import { SEED_EXERCISES } from '../../src/exercise-library/seed-catalog';
import { FakeConsentReader } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource, makePersonaDb, NOW, P1 } from './fixtures/roman-personas';

jest.setTimeout(900_000);
const said = [];
const say = (s) => said.push(s);
afterAll(() => process.stdout.write(`\n${said.map((s) => `LO2| ${s}`).join('\n')}\n`));
let seed = 1415;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (xs) => xs[int(0, xs.length - 1)];
const many = (a, b, f) => Array.from({ length: int(a, b) }, (_, i) => f(i));
const some = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const TODAY = '2026-09-30T20:00:00Z', NEXT = '2026-10-01T14:00:00Z';
const EVERYDAY = ['Barbell Bench Press','Incline Dumbbell Press','Romanian Deadlift','Bulgarian Split Squat','Seated Cable Row','Lat Pulldown','Overhead Press','Leg Curl','Face Pull','Plank','Hanging Knee Raise','Cable Fly','Hammer Curl','Rope Pushdown','Walking Lunge','Goblet Squat','Hip Thrust','Calf Raise','Pallof Press','Farmer Carry','Rear Delt Fly','Chest Supported Row','Leg Extension','Dead Bug','Treadmill Walk'];
const CUES = ['Chest tall, knees track over the toes', 'Two seconds down, no bounce at the bottom', 'Elbows close, squeeze at the top for one second', 'Stop two reps short of failure on every set', 'Slow on the way down, breathe out on the way up'];

/** One row: what the coach saved, and the name the catalog gives it. */
const row = (id, order, name, over = {}) => ({ name, row: { exercise_external_id: id, order, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', notes: `${CUES[order % 5]}`, archived_at: null, ...over } });
const day = (name, at, rows, copy, over = {}) => ({ id: name, client_id: P1, assigned_by_coach_id: 'coach-A', scheduled_for: new Date(at), completed_at: null, skipped_at: null, post_rpe: null, post_notes: null, snapshot: copy === 'live' ? null : { plan_name: name, plan_type: 'strength', exercises_json: rows.map((r) => r?.row ?? r) }, workout_plan: { name, type: 'strength', program: null, exercises: copy === 'live' ? rows.map((r) => r.row) : [] }, ...over });
async function read(Service, assignments, catalog) {
  const db = makePersonaDb();
  db.raw.assignments = assignments;
  db.raw.catalog = [...catalog].map(([id, name], i) => ({ id, slug: `s-${i}`, name }));
  const reader = new FakeConsentReader(); reader.grantAll = true;
  return new Service(db.prisma, new FakeSafetyIntakeSource(), new AiEgressService(reader)).build({ id: P1, role: 'student' }, NOW);
}
/** The same two days (-1: none) through both builders. */
async function pair(a, b, make, copies = ['frozen', 'live']) {
  const rowsA = a < 0 ? [] : some(a, (i) => make(i, 'a')), rowsB = b < 0 ? [] : some(b, (i) => make(i, 'b'));
  const as = [a < 0 ? null : day('Push Day', TODAY, rowsA, copies[0]), b < 0 ? null : day('Pull Day', NEXT, rowsB, copies[1])].filter(Boolean);
  const catalog = new Map([...rowsA, ...rowsB].map((r) => [r.row.exercise_external_id, r.name]));
  const [h, m] = [await read(Head, structuredClone(as), catalog), await read(Base, structuredClone(as), catalog)];
  return { h: h.context, m: m.context, qh: h.query_count, qm: m.query_count, rowsA, rowsB };
}
const everyday = (i, d) => row(`${d}-${i}`, i, EVERYDAY[(i + (d === 'b' ? 14 : 0)) % 25], (i + 1) % 10 ? {} : { unit: 'seconds', reps_or_duration_seconds: 40 });
/** A plan out of the app's own list, drawn anew each time, in the list's own unit. */
const ownList = () => (i, d) => { const e = pick(SEED_EXERCISES); return row(`${d}-${i}`, i, e.name, { unit: e.unit, reps_or_duration_seconds: e.unit === 'seconds' ? 40 : 10, notes: rnd() < 0.6 ? CUES[i % 5] : null }); };
const LONG = SEED_EXERCISES.map((e) => e.name).sort((x, y) => y.length - x.length).slice(0, 40);
const longNames = (i, d) => row(`${d}-${i}`, i, LONG[(i * 3 + (d === 'b' ? 17 : 0)) % 40]);
const sixty = (i, d) => row(`${d}-${i}`, i, `${'Single Arm Half Kneeling Landmine Press With A Slow Return X'.slice(0, 57)}${d}${i}`);

const body = (r) => JSON.parse(r.rendered.split('\n').find((l) => l.startsWith('{')));
const line = (r) => r.rendered.split('\n').find((l) => l.startsWith('Not every exercise')) ?? null;
const STEPS = /exercises/;
const older = (cut) => cut.filter((x) => !STEPS.test(x));
const safe = (R, c) => { try { const r = R.renderClientContext(c); return { r, cut: r.context.data_quality.truncated, tok: r.estimated_tokens }; } catch (e) { return { r: null, cut: ['THROWS'], tok: e.estimated_tokens }; } };
const missed = (h, m) => older(h.cut).filter((x) => !m.cut.includes(x));
const whole = (R, c) => { const p = R.renderClientContext({ ...c, community_posts: [], today: { ...c.today, entries: [] }, consultation: { ...c.consultation, answers: [] }, coach: { ...c.coach, recent_messages: [], guidelines: null }, logged_workouts: [], check_ins: [], wearables: { ...c.wearables, days: [] }, meal_plan: null, profile: { ...c.profile, bio: null } }); return R.serializeClientDataJson(c).length + p.rendered.length - R.serializeClientDataJson(p.context).length; };

it('1 sizes on either day and on both: list, count, line', async () => {
  const SIZES = [-1, 0, 1, 8, 9, 12, 13, 14, 24, 25, 60];
  let n = 0, worst = 0; const bad = [];
  for (const a of SIZES) for (const b of SIZES) for (const copies of [['frozen', 'live'], ['live', 'frozen']]) {
    const p = await pair(a, b, everyday, copies); worst = Math.max(worst, p.qh); if (p.qh !== p.qm) bad.push(`queries ${a}/${b} ${p.qh} ${p.qm}`);
    const free = safe(headR, p.h).r, plain = safe(baseR, p.m).r;
    const full = structuredClone(p.h); full.coach.guidelines = 'g'.repeat(14_000 - free.rendered.length + (free.context.coach.guidelines?.length ?? 0) + 30); full.wearables.days = some(7, (i) => ({ date: `2026-09-2${i}`, steps: 8000 }));
    const cut = safe(headR, full).r;
    for (const [state, r] of [['free', free], ['full', cut]]) for (const [key, count, rows] of [['today_session', a, p.rowsA], ['next_session', b, p.rowsB]]) {
      const d = body(r).plan?.[key] ?? null; n++;
      if (count < 0) { if (d !== null) bad.push(`${state} ${key} ${a}/${b} not null`); continue; }
      if (d.exercise_count !== count) bad.push(`${state} ${key} ${a}/${b} count ${d.exercise_count}`);
      const top = Math.min(count, 24);
      const may = state === 'free' ? [top] : count > 13 ? [top, 8] : [top];
      if (!may.includes(d.exercises.length)) bad.push(`${state} ${key} ${a}/${b} lists ${d.exercises.length}`);
      const want = rows.slice(0, d.exercises.length).map((x, i) => ({ name: x.name, sets: 3, ...(x.row.unit === 'seconds' ? { seconds: x.row.reps_or_duration_seconds } : { reps: x.row.reps_or_duration_seconds }), cue: i < 8 ? x.row.notes : null }));
      if (JSON.stringify(d.exercises) !== JSON.stringify(want)) bad.push(`${state} ${key} ${a}/${b} rows`);
      const told = line(r)?.includes(`plan.${key} has ${count} exercises, only the first ${d.exercises.length} are listed`) ?? false;
      if (told !== d.exercises.length < count) bad.push(`${state} ${key} ${a}/${b} line ${line(r)}`);
      if (!line(r) === false && line(r).includes(`plan.${key}`) !== told) bad.push(`${state} ${key} ${a}/${b} line names it`);
      if (state === 'free') { // the first eight are main's, word for word but for the two fields
        const mine = d.exercises.slice(0, 8).map(({ reps, seconds, ...x }) => ({ name: x.name, sets: x.sets, reps_or_duration_seconds: seconds ?? reps, unit: seconds === undefined ? 'reps' : 'seconds', cue: x.cue }));
        if (JSON.stringify(mine) !== JSON.stringify(body(plain).plan[key].exercises)) bad.push(`first eight ${key} ${a}/${b}`);
      }
    }
  }
  say(`1 SIZES days read ${n}, most queries ${worst}, wrong ${bad.length}: ${bad.slice(0, 6).join(' ;; ')}; version ${baseVersion} -> ${headVersion}`);
  expect(bad).toEqual([]); expect(worst).toBeLessThanOrEqual(17); expect(headVersion).toBe(baseVersion);
});

const text = (n, s) => 'the client slept well and the knee was fine after a long walk with the dog today '.repeat(4).slice(s % 9, (s % 9) + n);
/** One of the ten of round 1, made as that seat made them. */
function busy(ctx, k) {
  const c = structuredClone(ctx);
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
it('2 the ten clients of round 1, and what each hears', async () => {
  const PAIRS = [[8, 8], [11, 8], [8, 9], [8, 12], [12, 12], [24, 24], [11, 30], [13, 8], [8, 13], [12, 13], [13, 13], [14, 14], [13, -1]];
  for (const [label, make] of [['names of round 1', (i, d) => { const n = i + (d === 'b' ? 41 : 1); const S = SEED_EXERCISES.map((e) => e.name).filter((x) => x.length < 40); return row(`${d}-${i}`, i, S[(n * 7) % S.length], n % 10 ? {} : { unit: 'seconds', reps_or_duration_seconds: 40 }); }], ['the longest names of the list', longNames]]) {
    const all = {}; for (const [a, b] of PAIRS) all[`${a}/${b}`] = await pair(a, b, make);
    for (const [k, to] of [3300, 3400, 3430, 3460, 3485, 3495, 3600, 3900, 4400, 5200].entries()) {
      const base = busy(all['8/8'].m, k); base.coach.guidelines = '';
      const room = to * 4 - whole(baseR, base);
      const dress = (c) => { const f = busy(c, k); f.coach.guidelines = text(400, k).repeat(8).slice(0, Math.max(0, Math.min(1500, room))); f.profile.bio = 'b'.repeat(Math.max(0, room - 1500)); return f; };
      const cells = PAIRS.map(([a, b]) => { const p = all[`${a}/${b}`]; const h = safe(headR, dress(p.h)), m = safe(baseR, dress(p.m)); return `${a}/${b} ${missed(h, m).join('+') || '-'}`; });
      say(`2 TEN ${label} client ${k + 1} (${Math.ceil(whole(baseR, dress(all['8/8'].m)) / 4)}): ${cells.join(' | ')}`);
    }
  }
  // The five questions, answered from the block alone, for ten clients with little and with much.
  const TEN = [[3, -1, 0], [8, 8, 3300], [9, 8, 3490], [12, 5, 3490], [13, 13, 3490], [14, 6, 3490], [24, 24, 3490], [30, 11, 3900], [60, 60, 4400], [-1, 12, 5200]];
  for (const [k, [a, b, to]] of TEN.entries()) {
    const p = await pair(a, b, everyday);
    const base = busy(p.m, k); base.coach.guidelines = ''; const room = to ? Math.max(0, to * 4 - whole(baseR, base)) : 0;
    const dress = (c) => { if (!to) { const f = structuredClone(c); f.coach.guidelines = 'Keep it easy.'; return f; } const f = busy(c, k); f.coach.guidelines = text(400, k).repeat(8).slice(0, Math.min(1500, room)); f.profile.bio = 'b'.repeat(Math.max(0, room - 1500)); return f; };
    const ask = (r) => { const c = body(r), t = c.plan?.today_session; const says = line(r); return { today: t ? t.name : 'none', many: t ? (t.exercise_count ?? `${t.exercises.length} listed`) : '-', last: !t ? '-' : says?.includes('today_session') ? `part: ${t.exercises.length} of ${t.exercise_count}, Train` : t.exercises.at(-1)?.name, ate: `${c.today.entries.length} foods`, coach: c.coach.recent_messages.filter((x) => x.from === 'coach').at(-1)?.excerpt?.slice(0, 18) ?? 'none' }; };
    const h = safe(headR, dress(p.h)), m = safe(baseR, dress(p.m));
    say(`2 ASK client ${k + 1} plan ${a}/${b} last ${p.rowsA.at(-1)?.name ?? '-'}: main ${m.tok} ${JSON.stringify(ask(m.r))} cut ${m.cut.join('+') || '-'} || here ${h.tok} ${JSON.stringify(ask(h.r))} cut ${h.cut.join('+') || '-'}`);
    expect(ask(h.r).ate).toBe(ask(m.r).ate); expect(ask(h.r).coach).toBe(ask(m.r).coach);
  }
});

const P = (n) => 'lorem ipsum dolor sit amet consectetur '.repeat(60).slice(0, n);
const FOOD = ['Greek yogurt with berries', 'Oatmeal, cooked', 'Grilled chicken breast', 'Brown rice', 'Protein shake, vanilla', 'Scrambled eggs', 'Banana', 'Turkey sandwich on wheat', 'Salmon fillet', 'Mixed salad with olive oil'];
const TALK = ['Great work this week, keep the squat depth where it is and add five pounds on Friday if it feels easy.', 'My left knee was a bit sore after the lunges yesterday.', 'Swap lunges for step ups until your knee feels right again.', 'Thanks, that helps a lot.', 'How did you sleep this week? Your check-in looked tired.', 'Better, about seven hours most nights.', 'Send me a short clip of your deadlift when you can.', 'Will do on Thursday.'];
/** The active client of the other seat's round 1 model; the cues of the rows stay as the plan has them. */
function active(c) {
  const d = (i) => `2026-09-2${i}`, q = (s) => (s.question.length > 80 ? `${s.question.slice(0, 80)}\u2026` : s.question);
  c.consultation = { completed: true, completed_at: '2026-08-01T00:00:00.000Z', answers: SCREEN_LABELS.filter((s) => !/^P/.test(s.key) && (s.key !== 'S3b' || rnd() < 0.4)).map((s) => ({ question: q(s), answer: s.options ? (['T2', 'N2', 'N5', 'S3b'].includes(s.key) ? s.options.slice(0, int(1, 3)).map((o) => o.label).join(', ') : pick(s.options.map((o) => o.label))) : '5 ft 6 in (168 cm), 160 lb' })) };
  c.safety_intake = { completed: true, clearance_recommended: false, screen_answers: SCREEN_LABELS.filter((s) => /^P[1-7]$/.test(s.key)).map((s) => ({ question: q(s), answer: 'No' })) };
  c.wearables.days = rnd() < 0.5 ? some(7, (i) => ({ date: d(i), steps: 8000, active_kcal: 400, resting_hr_bpm: 58, hrv_ms: 44, sleep_hours: 7.1, sleep_efficiency_pct: 88, recovery_score: 70, readiness_score: 72 })) : [];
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
}
it('3 the shares', async () => {
  const ROWS = [[6, 6], [8, 8], [9, 8], [8, 9], [11, 8], [8, 11], [11, 11], [8, 12], [12, 8], [12, 12], [16, 16], [24, 8], [24, 24], [30, 30], [13, 8], [8, 13], [12, 13], [13, 12], [13, 13], [14, 14], [13, -1]];
  for (const [label, plans, make] of [['everyday names', 1, () => everyday], ["the app's own list", 50, ownList], ['the 40 longest names of the list', 1, () => longNames], ['names of 60 characters', 1, () => sixty]]) for (const [a, b] of ROWS) {
    let n = 0, over = 0, lost = 0, all = 0, kept = 0; const parts = {}; const grown = [];
    for (let j = 0; j < plans; j++) {
      const p = await pair(a, b, make());
      grown.push(baseR.serializeClientDataJson(p.h).length - baseR.serializeClientDataJson(p.m).length);
      for (let i = 0; i < 2000 / plans; i++) {
        const at = seed; const hc = structuredClone(p.h); active(hc); seed = at; const mc = structuredClone(p.m); active(mc);
        const h = safe(headR, hc), m = safe(baseR, mc); n++;
        if (m.cut.length) over++; if (!h.cut.length) all++;
        const x = missed(h, m); if (x.length) lost++; x.forEach((q) => (parts[q] = (parts[q] ?? 0) + 1));
        if (older(m.cut).some((q) => !h.cut.includes(q))) kept++;
      }
    }
    const pct = (v) => `${Math.round((v / n) * 1000) / 10}%`; grown.sort((x, y) => x - y);
    say(`3 SHARE ${label} ${a}/${b}: over on main ${pct(over)}, an older part goes only here ${pct(lost)} ${JSON.stringify(Object.fromEntries(Object.entries(parts).map(([q, v]) => [q, pct(v)])))}, stays only here ${pct(kept)}, whole block here ${pct(all)}; plan part against main in characters ${grown[0]} to ${grown.at(-1)}, middle ${grown[grown.length >> 1]}`);
  }
});

it('4 the line, the count and the order in 6,000 blocks, down to the last steps', async () => {
  const names = (R) => { const src = require('node:fs').readFileSync(R, 'utf8'); return [...src.matchAll(/^ {4}name: '([^']+)'/gm)].map((x) => x[1]); };
  const [hn, bn] = [names('src/roman/context/roman-client-context.renderer.ts'), names('src/roman/context-base/roman-client-context.renderer.ts')];
  expect(hn.filter((x) => x !== 'plan.session_exercises.short')).toEqual(bn);
  const SZ = [-1, 0, 1, 8, 9, 12, 13, 14, 24, 25, 60]; const cache = new Map(); const bad = []; const seen = {}; let lines = 0, lostMore = 0, n = 0, throwsH = 0, throwsM = 0, fewer = 0;
  for (let i = 0; i < 6000; i++) {
    const a = pick(SZ), b = pick(SZ), k = int(0, 40), key = `${a}/${b}`; if (!cache.has(key)) cache.set(key, await pair(a, b, everyday)); const p = cache.get(key);
    const g = int(0, 1500), bio = int(0, 3000), heavy = rnd() < 0.5 ? int(3000, 11_000) : 0;
    const dress = (c) => { const f = busy(c, k); f.coach.guidelines = 'g'.repeat(g); f.profile.bio = 'b'.repeat(bio); if (heavy) f.profile.dietary_pattern = 'z'.repeat(heavy); return f; };
    const h = safe(headR, dress(p.h)), m = safe(baseR, dress(p.m)); if (!m.r) throwsM++; if (!h.r) { throwsH++; continue; } n++;
    h.cut.forEach((q) => (seen[q] = (seen[q] ?? 0) + 1));
    const c = body(h.r).plan, l = line(h.r); if (l) lines++;
    const o = older(h.cut).map((q) => bn.indexOf(q)); if (o.some((x, j) => x < 0 || (j && x < o[j - 1]))) bad.push(`order ${h.cut}`);
    const late = h.cut.includes('plan.session_exercises.short') || h.cut.includes('plan.session_exercises');
    for (const [q, count] of [['today_session', a], ['next_session', b]]) {
      const d = c?.[q]; if (count < 0) { if (d) bad.push('a day out of nothing'); continue; }
      if (d.exercise_count !== count) bad.push(`count ${key}`);
      const got = d.exercises.length, short = h.cut.includes(`plan.${q}.exercises.short`);
      if (got < count !== !!l?.includes(`plan.${q} has ${count} exercises, ${got ? `only the first ${got}` : 'none'} are listed`)) bad.push(`line ${key} ${got} ${l}`);
      if (short && count <= 13) bad.push(`cut at ${count}`);
      if (!late && got !== (short ? 8 : Math.min(24, count))) bad.push(`listed ${key} ${got}`);
      if (older(h.cut).length && got > 13) bad.push(`an older part before the day ${key} ${got}`);
      const was = m.r && body(m.r).plan?.[q]; if (was && got < was.exercises.length) fewer++;
    }
    if (h.cut.includes('plan.today_session.exercises.short') && b > 13 && !h.cut.includes('plan.next_session.exercises.short')) bad.push('today before the next day');
    if (m.r && missed(h, m).length) lostMore++;
    if (h.tok > 3500) bad.push('over the cap');
  }
  say(`4 BLOCKS ${n} rendered here, ${lines} with the line, throws main ${throwsM} here ${throwsH}, an older part goes only here in ${lostMore}, a day lists fewer than main ${fewer}, wrong ${bad.length}: ${bad.slice(0, 5).join(' ;; ')}`);
  say(`4 STEPS met ${JSON.stringify(seen)}`);
  expect(bad).toEqual([]);
});
