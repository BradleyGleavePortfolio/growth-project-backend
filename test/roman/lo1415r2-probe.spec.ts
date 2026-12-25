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

const add = (o, k, v = 1) => (o[k] = (o[k] ?? 0) + v);
it('5 where a block of the random run loses more here, sorted', async () => {
  const SZ = [-1, 0, 1, 8, 9, 12, 13, 14, 24, 25, 60]; const cache = new Map();
  for (const [label, make] of [['everyday', everyday], ['own list', ownList()]]) for (const heavyShare of [0, 0.5]) {
    cache.clear();
    const lost = {}, parts = {}, fewer = {}, thrown = {}; let n = 0, more = 0, stays = 0, both = 0, method = 0; const grew = [];
    for (let i = 0; i < 6000; i++) {
      const a = pick(SZ), b = pick(SZ), k = int(0, 40), key = `${a}/${b}`; if (!cache.has(key)) cache.set(key, await pair(a, b, make)); const p = cache.get(key);
      const g = int(0, 1500), bio = int(0, 3000), heavy = rnd() < heavyShare ? int(3000, 11_000) : 0, held = pick([true, false, null]);
      const dress = (c) => { const f = busy(c, k); f.coach.guidelines = 'g'.repeat(g); f.profile.bio = 'b'.repeat(bio); f.macro_method.held = held; if (heavy) f.profile.dietary_pattern = 'z'.repeat(heavy); return f; };
      const h = safe(headR, dress(p.h)), m = safe(baseR, dress(p.m)); n++;
      if (!h.r && !m.r) { both++; continue; }
      if (!h.r) { add(thrown, `heavy ${Math.floor(heavy / 500) * 500}`); continue; }
      if (JSON.stringify(body(h.r).macro_method) !== JSON.stringify(p.h.macro_method && { ...p.h.macro_method, held })) method++;
      if (!m.r) continue;
      const x = missed(h, m); if (x.length) { more++; add(lost, key); add(parts, x.join('+')); grew.push(h.tok - m.tok); }
      if (older(m.cut).some((q) => !h.cut.includes(q))) stays++;
      for (const q of ['today_session', 'next_session']) { const [d, w] = [body(h.r).plan?.[q], body(m.r).plan?.[q]]; if (w && d.exercises.length < w.exercises.length) add(fewer, `${q} ${key} ${w.exercises.length}->${d.exercises.length} heavy ${heavy}`); }
    }
    say(`5 SORT ${label}, with a long text nothing can cut in ${heavyShare * 100}%: blocks ${n}, more goes only here ${more} ${JSON.stringify(lost)} ${JSON.stringify(parts)}; less goes here ${stays}; throws in both ${both}, only here ${JSON.stringify(thrown)}; lists fewer ${JSON.stringify(fewer)}; method moved ${method}`);
    expect(method).toBe(0);
  }
});
it('6 the corners in tokens', async () => {
  for (const [a, b] of [[0, -1], [0, 0], [1, 1], [8, 8], [9, 8], [12, -1], [13, -1], [14, -1], [24, -1], [60, -1], [-1, 14], [-1, 60], [12, 12], [13, 13], [14, 14], [60, 60]]) {
    const p = await pair(a, b, everyday);
    const free = headR.wrap ? 0 : null;
    const whole2 = (R, c) => whole(R, c);
    // The block after the two first steps alone, before any older part.
    const shorter = structuredClone(p.h); for (const [q, name] of [['next_session', 'plan.next_session.exercises.short'], ['today_session', 'plan.today_session.exercises.short']]) { const d = shorter.plan?.[q]; if (d && d.exercises.length > 13) { d.exercises = d.exercises.slice(0, 8); shorter.data_quality.truncated.push(name); } }
    // Everything taken out: what the thrown error says is left.
    const huge = (c) => { const f = busy(c, 7); f.profile.dietary_pattern = 'z'.repeat(20_000); return f; };
    const size = (R, c) => { const s = safe(R, c); return s.r ? s.r.rendered.length : null; };
    const least = (R, c) => { try { R.renderClientContext(huge(c)); return null; } catch (e) { return e.estimated_tokens; } };
    const [w, wm, cut] = [size(headR, p.h), size(baseR, p.m), size(headR, shorter)];
    say(`6 CORNER ${a}/${b}: whole ${(w - wm) / 4} tokens against main, after the two steps ${(cut - wm) / 4}, with everything taken out ${least(headR, p.h) - least(baseR, p.m)}`);
  }
});
it('7 how long a text nothing can cut may be before no block is made', async () => {
  for (const [a, b] of [[8, 8], [60, 60]]) { const p = await pair(a, b, everyday); const edge = (R, c) => { let lo = 0, hi = 20_000; while (hi - lo > 1) { const mid = (lo + hi) >> 1; const f = busy(c, 7); f.profile.dietary_pattern = 'z'.repeat(mid); safe(R, f).r ? (lo = mid) : (hi = mid); } return lo; };
    const names = (R, c) => { let lo = 0, hi = 20_000; while (hi - lo > 1) { const mid = (lo + hi) >> 1; const f = busy(c, 7); f.profile.dietary_pattern = 'z'.repeat(mid); const s = safe(R, f); (s.r?.context.plan?.today_session?.exercises.length ?? 0) >= 8 ? (lo = mid) : (hi = mid); } return lo; };
    say(`7 EDGE ${a}/${b}: a block is made up to ${edge(baseR, p.m)} signs on main, ${edge(headR, p.h)} here; today's names stay up to ${names(baseR, p.m)} on main, ${names(headR, p.h)} here`); }
});
