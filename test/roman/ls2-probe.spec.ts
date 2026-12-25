// @ts-nocheck
// LS seat, round 2: probes only, never merged. Main here is main with #1420 on top (05b88989), its own service and renderer.
import 'reflect-metadata';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { RomanClientContextService as Here } from '../../src/roman/context/roman-client-context.service';
import { RomanClientContextService as Main } from '../../src/roman/context/lsmain.service';
import { renderClientContext as rHere } from '../../src/roman/context/roman-client-context.renderer';
import { renderClientContext as rMain, serializeClientDataJson } from '../../src/roman/context/lsmain.renderer';
import { TRUNCATION_ORDER, wrap, serializeClientDataJson as ser } from '../../src/roman/context/lshere.renderer';
import { SCREEN_LABELS } from '../../src/onboarding/consultation-definitions';
import { EXERCISE_LIST } from '../../src/exercise-library/exercise-list.data';
import { FakeConsentReader } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource, makePersonaDb, NOW, P1 } from './fixtures/roman-personas';

const out = [];
const say = (s) => out.push(s);
afterAll(() => process.stdout.write('\nLS2| ' + out.join('\nLS2| ') + '\n'));

const EVERYDAY = ['Barbell Bench Press','Incline Dumbbell Press','Romanian Deadlift','Bulgarian Split Squat','Seated Cable Row','Lat Pulldown','Overhead Press','Leg Curl','Face Pull','Plank','Hanging Knee Raise','Cable Fly','Hammer Curl','Rope Pushdown','Walking Lunge','Goblet Squat','Hip Thrust','Calf Raise','Pallof Press','Farmer Carry','Rear Delt Fly','Chest Supported Row','Leg Extension','Dead Bug','Treadmill Walk'];
const OWN = EXERCISE_LIST.map((e) => e.name);
const LONG = OWN.filter((n) => n.length >= 22);
const T = '2026-09-30T20:00:00Z', N = '2026-10-01T14:00:00Z';
const cue = (n) => `CUE-${n}-CANARY`;
const ex = (n, over = {}) => ({ exercise_external_id: `mv-${n}`, order: n, sets: 1 + (n % 5), reps_or_duration_seconds: 5 + (n % 20), unit: n % 7 ? 'reps' : 'seconds', notes: cue(n), archived_at: null, weight_lbs: 777777, superset_group_id: 'SG-CANARY', ...over });
const list = (n, from = 1, over = {}) => Array.from({ length: Math.max(0, n) }, (_, i) => ex(from + i, over));
const day = (name, at, rows, copy, over = {}) => ({ id: name + at, client_id: P1, assigned_by_coach_id: 'coach-A', scheduled_for: new Date(at), completed_at: null, skipped_at: null, post_rpe: null, post_notes: null,
  snapshot: copy === 'live' ? null : { plan_name: name, plan_type: 'strength', exercises_json: [null, 'x', { sets: 3 }, ...rows, 7] },
  workout_plan: { name, type: 'strength', program: null, exercises: copy === 'live' ? [ex(-1, { archived_at: NOW }), ...rows, ex(500, { archived_at: NOW })] : list(3, 900) }, ...over });
async function build(Svc, assignments, without = []) {
  const db = makePersonaDb();
  db.raw.assignments = assignments;
  db.raw.catalog = Array.from({ length: 200 }, (_, i) => ({ id: `mv-${i + 1}`, slug: `s-${i + 1}`, name: `${EVERYDAY[i % 25]} ${i + 1}` }));
  const reader = new FakeConsentReader(); reader.grantAll = true; without.forEach((id) => reader.coachesWithout.add(id));
  const svc = new Svc(db.prisma, new FakeSafetyIntakeSource(), new AiEgressService(reader));
  const b = await svc.buildFresh({ id: P1, role: 'student' }, NOW);
  const raw = (await svc.build({ id: P1, role: 'student' }, NOW)).context;
  return { ...b, raw };
}
const days = (a, b, copyA = 'frozen', copyB = 'live') => [a < 0 ? null : day('Push Day', T, list(a), copyA), b < 0 ? null : day('Pull Day', N, list(b, 101), copyB)].filter(Boolean);
const cache = new Map();
/** The same client's two days, read by main's own service and by the one here. */
async function pair(a, b) {
  const k = `${a}/${b}`;
  if (!cache.has(k)) cache.set(k, { h: (await build(Here, days(a, b))).raw, m: (await build(Main, days(a, b))).raw });
  const p = cache.get(k);
  return { h: structuredClone(p.h), m: structuredClone(p.m) };
}
const safe = (f, c) => { try { const r = f(c); return { cut: r.context.data_quality.truncated, tok: r.estimated_tokens, r, len: r.rendered.length }; } catch (e) { if (!e.estimated_tokens) throw e; return { cut: ['THROWS'], tok: e.estimated_tokens, r: null }; } };
const NEW = ['plan.next_session.exercises.short', 'plan.today_session.exercises.short', 'plan.session_exercises.short'];
const extra = (h, m) => h.filter((x) => !m.includes(x) && !NEW.includes(x));
const lineOf = (r) => /^Not every exercise.*$/m.exec(r)?.[0] ?? null;
/** The one line there may be, built from the days themselves. */
const want = (plan) => {
  const parts = ['today_session', 'next_session'].filter((d) => plan?.[d] && plan[d].exercises.length < plan[d].exercise_count).map((d) => `plan.${d} has ${plan[d].exercise_count} exercises, ${plan[d].exercises.length ? `only the first ${plan[d].exercises.length}` : 'none'} are listed`);
  return parts.length ? `Not every exercise is listed: ${parts.join('; ')}. You know only the listed ones. Asked about the rest, say that you see only part of that workout and that Train shows all of it; never guess.` : null;
};
const row = (n, i) => ({ name: `${EVERYDAY[(n - 1) % 25]} ${n}`, sets: 1 + (n % 5), ...(n % 7 ? { reps: 5 + (n % 20) } : { seconds: 5 + (n % 20) }), cue: i < 8 ? cue(n) : null });
const SIZES = [0, 1, 8, 9, 12, 13, 14, 24, 25, 60];

it.skip('A sizes with room, both copies, either day and both', async () => {
  let seen = 0;
  for (const copy of ['frozen', 'live']) for (const n of SIZES) for (const side of ['today', 'next', 'both']) {
    const [a, b] = [side === 'next' ? -1 : n, side === 'today' ? -1 : n];
    const as = () => days(a, b, copy, copy);
    const h = await build(Here, as()), m = await build(Main, as());
    const p = h.context.plan;
    for (const [d, from, on] of [['today_session', 1, a >= 0], ['next_session', 101, b >= 0]]) {
      if (!on) { expect(p?.[d] ?? null).toBeNull(); continue; }
      const listed = Array.from({ length: Math.min(n, 24) }, (_, i) => row(from + i, i));
      expect(JSON.stringify(p[d].exercises)).toBe(JSON.stringify(listed));
      expect(p[d].exercise_count).toBe(n);
      // the rows main gives are the same first eight, in other words
      expect(m.context.plan[d].exercises.map((e) => ({ name: e.name, sets: e.sets, [e.unit]: e.reps_or_duration_seconds, cue: e.cue }))).toEqual(p[d].exercises.slice(0, 8));
    }
    expect(lineOf(h.rendered)).toBe(want(p)); expect(lineOf(h.rendered) === null).toBe(n <= 24);
    expect(h.query_count).toBeLessThanOrEqual(17); expect(h.query_count).toBe(m.query_count);
    expect(h.rendered).toContain('version="ctx-v3"'); expect(h.rendered).not.toMatch(/SG-CANARY|777777|reps_or_duration/);
    // everything else of the block is main's, #1416's and #1420's words with it
    const rest = (c) => JSON.stringify({ ...c, plan: { ...c.plan, today_session: 0, next_session: 0 } });
    expect(rest(h.context)).toBe(rest(m.context)); expect(h.context.macro_method).toEqual(m.context.macro_method);
    seen++;
  }
  say(`A ${seen} cases right`);
  const plain = await build(Here, makePersonaDb().raw.assignments);
  const fresh = new Here(makePersonaDb().prisma, new FakeSafetyIntakeSource(), new AiEgressService(Object.assign(new FakeConsentReader(), { grantAll: true })));
  say(`A pin ${(await fresh.buildFresh({ id: P1, role: 'student' }, NOW)).hash} ${plain.estimated_tokens}`);
});

it.skip('B the same sizes in a block around the cap, every fill', async () => {
  let blocks = 0, both = 0; const lost = {}, tight = {};
  for (const n of SIZES) for (const side of ['today', 'next', 'both']) for (const o of [-1, 8]) {
    if (side === 'both' && o === 8) continue;
    const [a, b] = side === 'today' ? [n, o] : side === 'next' ? [o, n] : [n, n];
    const p = await pair(a, b);
    p.h.coach.guidelines = p.m.coach.guidelines = 'g';
    const at = safe(rMain, p.m).len;
    for (let to = 13500; to <= 14700; to += 13) {
      const g = 'g'.repeat(Math.max(1, to - at)); p.h.coach.guidelines = p.m.coach.guidelines = g;
      const x = safe(rMain, p.m), y = safe(rHere, p.h); blocks++;
      const pl = y.r.context.plan; const e = extra(y.cut, x.cut);
      expect(lineOf(y.r.rendered)).toBe(want(pl)); expect(y.tok).toBeLessThanOrEqual(3500);
      for (const [d, k] of [['today_session', a], ['next_session', b]]) if (k >= 0) {
        expect(pl[d].exercise_count).toBe(k);
        expect(pl[d].exercises).toEqual(p.h.plan[d].exercises.slice(0, pl[d].exercises.length));
        expect(pl[d].exercises.length).toBeGreaterThanOrEqual(x.r.context.plan[d].exercises.length);
        if (y.cut.some((c) => !NEW.includes(c))) expect(pl[d].exercises.length).toBeLessThanOrEqual(13);
        if (k <= 13) expect(pl[d].exercises.length).toBe(k);
      }
      if (e.length) { const k = `${a}/${b}`; (lost[k] ??= []).push(to); tight[k] = e; both++; }
    }
  }
  say(`B ${blocks} blocks, line, count and names right in all; an older part goes only here in ${both}: ${Object.entries(lost).map(([k, v]) => `${k} ${v.length} fills (${tight[k]})`).join('; ')}`);
});

let seed = 1415;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (xs) => xs[int(0, xs.length - 1)];
const many = (a, b, f) => Array.from({ length: int(a, b) }, (_, i) => f(i));
const P = (n) => 'lorem ipsum dolor sit amet consectetur '.repeat(60).slice(0, n);
const FOOD = ['Greek yogurt with berries', 'Oatmeal, cooked', 'Grilled chicken breast', 'Brown rice', 'Protein shake, vanilla', 'Scrambled eggs', 'Banana', 'Turkey sandwich on wheat', 'Salmon fillet', 'Mixed salad with olive oil'];
const TALK = ['Great work this week, keep the squat depth where it is and add five pounds on Friday if it feels easy.', 'My left knee was a bit sore after the lunges yesterday.', 'Swap lunges for step ups until your knee feels right again.', 'Thanks, that helps a lot.', 'How did you sleep this week? Your check-in looked tired.', 'Better, about seven hours most nights.', 'Send me a short clip of your deadlift when you can.', 'Will do on Thursday.'];
/** The names and cues of this client's two days, the same draw for main and for here. */
function dressDays(c, names) {
  const drawn = Array.from({ length: 48 }, (_, i) => (names ? pick(names) : EVERYDAY[i % 25]));
  for (const [k, s] of [c.plan?.today_session, c.plan?.next_session].entries()) for (const [i, e] of (s?.exercises ?? []).entries()) {
    e.name = drawn[k * 24 + i]; if (e.cue !== null) e.cue = i % 2 ? null : 'Pause one second, control the way down';
  }
}
/** LS's active client of round 1. */
function active(c, names) {
  const d = (i) => `2026-09-2${i}`; const q = (s) => (s.question.length > 80 ? s.question.slice(0, 80) + '…' : s.question);
  c.consultation = { completed: true, completed_at: '2026-08-01T00:00:00.000Z', answers: SCREEN_LABELS.filter((s) => !/^P/.test(s.key) && (s.key !== 'S3b' || rnd() < 0.4)).map((s) => ({ question: q(s), answer: s.options ? (['T2', 'N2', 'N5', 'S3b'].includes(s.key) ? s.options.slice(0, int(1, 3)).map((o) => o.label).join(', ') : pick(s.options.map((o) => o.label))) : '5 ft 6 in (168 cm), 160 lb' })) };
  c.safety_intake = { completed: true, clearance_recommended: false, screen_answers: SCREEN_LABELS.filter((s) => /^P[1-7]$/.test(s.key)).map((s) => ({ question: q(s), answer: 'No' })) };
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
  dressDays(c, names);
}
const NAMES_OF = { everyday: null, 'our own list': OWN, 'its long names (22 and more)': LONG };
it('C2 the shares of an active client', async () => {
  const rows = [[13, 14], [13, 16], [13, 24], [24, 13], [12, 24], [24, 12], [11, 24], [24, 11], [10, 24], [9, 24], [24, 9], [13, 30], [30, 13]];
  for (const [label, names] of Object.entries(NAMES_OF)) for (const [a, b] of rows) {
    if (label.startsWith('its') && !(a + b >= 20)) continue;
    const p = await pair(a, b); const r = { n: 0, over: 0, more: 0, less: 0, whole: 0, bad: 0 }, parts = {};
    for (let i = 0; i < 2000; i++) {
      const s0 = seed; const h = structuredClone(p.h); active(h, names); seed = s0; const m = structuredClone(p.m); active(m, names);
      const x = safe(rMain, m), y = safe(rHere, h), e = extra(y.cut, x.cut);
      r.n++; if (x.cut.length) r.over++; if (!y.cut.length) r.whole++; if (e.length) r.more++; if (x.cut.some((c) => !y.cut.includes(c))) r.less++;
      e.forEach((q) => (parts[q] = (parts[q] ?? 0) + 1));
      if (e.length && [y.r.context.plan.today_session, y.r.context.plan.next_session].some((s) => s && s.exercises.length > 13)) r.bad++;
      expect(lineOf(y.r.rendered)).toBe(want(y.r.context.plan));
    }
    const pct = (v) => `${Math.round((v / r.n) * 1000) / 10}%`;
    say(`C ${label} ${a}/${b}: over on main ${pct(r.over)} | an older part only here ${pct(r.more)} ${Object.entries(parts).map(([k, v]) => `${k} ${pct(v)}`)} | a part main cuts stays here ${pct(r.less)} | whole ${pct(r.whole)} | with a day over 13 ${r.bad}`);
  }
}, 900000);

it.skip('D the ten clients', async () => {
  const text = (n, s) => 'the client slept well and the knee was fine after a long walk with the dog today '.repeat(4).slice(s % 9, (s % 9) + n);
  const some = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const CUES = ['Chest tall, knees track over the toes', 'Two seconds down, no bounce at the bottom', 'Elbows close, squeeze at the top for one second', 'Stop two reps short of failure on every set', 'Slow on the way down, breathe out on the way up'];
  const SHORT = OWN.filter((n) => n.length < 40);
  const fill = (c0, k) => {
    const c = structuredClone(c0);
    for (const [s, from] of [[c.plan.today_session, 1], [c.plan.next_session, 41]]) for (const [i, e] of s.exercises.entries()) { const n = from + i; e.name = SHORT[(n * 7) % SHORT.length]; e.sets = 3; if ('unit' in e) { e.unit = n % 10 ? 'reps' : 'seconds'; e.reps_or_duration_seconds = n % 10 ? 10 : 40; } else { const cue1 = e.cue; delete e.cue; delete e.reps; delete e.seconds; Object.assign(e, n % 10 ? { reps: 10 } : { seconds: 40 }, { cue: cue1 }); } if (e.cue !== null) e.cue = `${CUES[n % 5]} CUE${n}`; }
    c.wearables = { ...c.wearables, connected: true, days: some(7, (i) => ({ date: `2026-09-2${i + 3}`, steps: 8000 + i, active_kcal: 400, resting_hr_bpm: 58, hrv_ms: 44, sleep_hours: 7.1, sleep_efficiency_pct: 88, recovery_score: null, readiness_score: null })) };
    c.community_posts = some(k % 5, (i) => ({ date: '2026-09-28', scope: 'cohort', title: text(40, i), excerpt: text(120, i) }));
    c.today.entries = some(3 + (k % 6), (i) => ({ meal: 'lunch', name: text(24, i), kcal: 300, protein_g: 20, logged_at: '2026-09-30T19:00:00.000Z' }));
    c.consultation.answers = some(6 + (k % 7), (i) => ({ question: text(50, i), answer: text(60, i) }));
    c.logged_workouts = some(k % 8, () => ({ date: '2026-09-26', name: text(20, 0), type: 'strength', duration_minutes: 40, intensity: 'light', exercise_count: 5 }));
    c.check_ins = some(k % 7, (i) => ({ date: '2026-09-28', type: 'morning', mood: 3, energy: 3, soreness: 3, sleep_hours: 7, notes: text(80, i) }));
    c.meal_plan = { title: 'Plan', items: some(4 + (k % 3), (i) => `Lunch: ${text(30, i)} (520 kcal, 40 g protein)`) };
    c.coach.recent_messages = some(2 + (k % 6), (i) => ({ date: '2026-09-29', from: i % 2 ? 'client' : 'coach', excerpt: text(110, i) }));
    return c;
  };
  const size = (c) => { const p = rMain({ ...c, community_posts: [], today: { ...c.today, entries: [] }, consultation: { ...c.consultation, answers: [] }, coach: { ...c.coach, recent_messages: [], guidelines: null }, logged_workouts: [], check_ins: [], wearables: { ...c.wearables, days: [] }, meal_plan: null }); return Math.ceil((serializeClientDataJson(c).length + p.rendered.length - serializeClientDataJson(p.context).length) / 4); };
  const pairs = [[8, 8], [11, 8], [8, 9], [8, 12], [12, 12], [24, 24], [11, 30], [13, 13], [24, 8], [8, 24]];
  const p88 = await pair(8, 8);
  for (const [k, to] of [3300, 3400, 3430, 3460, 3485, 3495, 3600, 3900, 4400, 5200].entries()) {
    const base = fill(p88.m, k); base.coach.guidelines = ''; base.profile.bio = ''; const room = (to - size(base)) * 4;
    const dress = (c) => { const f = fill(c, k); f.coach.guidelines = text(400, k).repeat(8).slice(0, Math.max(0, Math.min(1500, room))); f.profile.bio = 'b'.repeat(Math.max(0, room - 1500)); return f; };
    const cells = [];
    for (const [a, b] of pairs) { const q = await pair(a, b); const x = safe(rMain, dress(q.m)), y = safe(rHere, dress(q.h)); cells.push(`${a}/${b} ${extra(y.cut, x.cut).join('+') || '-'}`); }
    say(`D client ${k + 1}, ${size(dress(p88.m))} on main: ${cells.join(' | ')}`);
  }
});

it.skip('E how much longer than main once the two steps are done, and which step lengthens', async () => {
  const bare = (c, name, cues) => { for (const s of [c.plan.today_session, c.plan.next_session]) for (const e of s?.exercises ?? []) { e.name = name; if (!cues) e.cue = null; } return c; };
  const R = [-1, 0, 1, 2, 3, 5, 8, 9, 10, 11, 12, 13, 14, 16, 24, 60];
  for (const [label, name] of [['3 letters', 'Dip'], ['15 letters', 'Barbell Row Xyz'], ['33 letters', 'Smith Machine Incline Bench Press'], ['60 letters', 'n'.repeat(60)]]) {
    const plus = []; const len = [];
    for (const a of R) for (const b of R) {
      if (a < 0 && b < 0) continue;
      const p = await pair(a, b); bare(p.h, name, true); bare(p.m, name, true);
      const m = rMain(p.m).rendered.length; const h = p.h; let was = wrap(h, ser(h)).length;
      for (const s of TRUNCATION_ORDER.slice(0, 2)) if (s.apply(h)) { h.data_quality.truncated.push(s.name); const now = wrap(h, ser(h)).length; if (now > was) len.push(`${s.name.split('.')[1]} ${a}/${b} +${now - was}`); was = now; }
      if (was > m) plus.push([a, b, was - m]);
    }
    plus.sort((x, y) => y[2] - x[2]);
    say(`E ${label}: longer than main (signs) in ${plus.length} of 255: ${plus.slice(0, 14).map(([a, b, d]) => `${a}/${b} +${d}`).join(', ')} | a short step that lengthens: ${len.length} ${len.slice(0, 8).join(', ')}`);
  }
});

/** LS's client of round 1 with everything drawn at random, up to the limits when heavy. */
function randomRest(c, heavy, odd) {
  const t = (a, b) => { const s = P(int(a, b)); return odd ? s.replace(/ /g, odd) : s; };
  c.wearables.days = rnd() < 0.5 ? Array.from({ length: 7 }, (_, i) => ({ date: `2026-09-2${i}`, steps: 8000, active_kcal: 400, resting_hr_bpm: 58, hrv_ms: 44, sleep_hours: 7.1, sleep_efficiency_pct: 88, recovery_score: 70, readiness_score: 72 })) : [];
  c.community_posts = many(0, 5, (i) => ({ date: `2026-09-2${i}`, scope: 'cohort', title: t(5, 80), excerpt: t(20, 200) }));
  c.today.entries = many(0, 16, (i) => ({ meal: 'lunch', name: t(5, 40), kcal: 300, protein_g: 20, logged_at: `2026-09-30T1${i % 10}:00:00.000Z` }));
  c.consultation.answers = many(5, 30, () => ({ question: t(20, 80), answer: t(3, 120) }));
  c.logged_workouts = many(0, 8, (i) => ({ date: `2026-09-2${i}`, name: t(5, 40), type: 'cardio', duration_minutes: 30, intensity: 'light', exercise_count: 3 }));
  c.check_ins = many(0, 7, (i) => ({ date: `2026-09-2${i}`, type: 'morning', mood: 3, energy: 3, sleep_hours: 7, notes: rnd() < 0.5 ? t(10, 140) : null }));
  c.meal_plan = rnd() < 0.5 ? { title: 'Plan', items: many(1, 12, () => t(30, 120)) } : null;
  c.coach.recent_messages = many(0, 8, (i) => ({ date: `2026-09-2${i}`, from: 'coach', excerpt: t(10, 200) }));
  c.last_7_days.days = many(0, 6, (i) => ({ date: `2026-09-2${i}`, kcal: 1500, protein_g: 100, carbs_g: 150, fat_g: 50, meals_logged: 3 }));
  c.plan.recent_completions = many(0, 10, (i) => ({ date: `2026-09-1${i}`, name: t(5, 40), post_rpe: 7, has_notes: true, notes: t(0, 140) }));
  c.coach.guidelines = t(heavy ? 1000 : 0, 1500);
  c.profile.bio = t(0, 240); c.profile.food_preferences = t(0, 400); c.profile.injuries = many(heavy ? 5 : 0, 5, () => t(heavy ? 150 : 10, 200));
  c.profile.equipment_access = many(heavy ? 12 : 1, 12, () => t(heavy ? 30 : 5, heavy ? 40 : 15)); c.profile.dietary_restrictions = many(heavy ? 12 : 0, heavy ? 12 : 3, () => t(heavy ? 30 : 5, heavy ? 40 : 15));
  c.safety_intake.screen_answers = many(heavy ? 12 : 7, heavy ? 12 : 7, () => ({ question: t(60, 80), answer: t(heavy ? 150 : 2, heavy ? 200 : 60), ...(heavy || rnd() < 0.15 ? { flagged: true } : {}) }));
  c.safety_intake.clearance_recommended = c.safety_intake.screen_answers.some((q) => q.flagged);
  c.weight_trend.points = many(0, 14, (i) => ({ date: `2026-09-${10 + i}`, weight_lbs: 180.5 }));
  c.coach.coaching_style = { touch: 'close guidance, frequent check-ins', programming: 'writes their own programs' };
  c.targets.notes = t(0, 200);
  dressDays(c, OWN);
}
it.skip('F clients with every field drawn at random', async () => {
  const S = [-1, 0, 1, 4, 8, 9, 12, 13, 14, 16, 24, 25, 60];
  for (const [label, heavy, odd] of [['ordinary', false, ''], ['heavy', true, ''], ['heavy, each blank a <', true, '<']]) {
    const r = { n: 0, main: 0, more: 0, less: 0, throwsMain: 0, throwsHere: 0, fewerToday: 0, fewerNext: 0, over13: 0 }, parts = {}, longer = {};
    for (let i = 0; i < 8000; i++) {
      let a = pick(S), b = pick(S); if (a < 0 && b < 0) a = 8;
      const p = await pair(a, b); const s0 = seed; randomRest(p.h, heavy, odd); seed = s0; randomRest(p.m, heavy, odd);
      const x = safe(rMain, p.m), y = safe(rHere, p.h), e = extra(y.cut, x.cut);
      r.n++; if (x.cut.length) r.main++; if (e.length) r.more++; if (x.cut.some((c) => !y.cut.includes(c))) r.less++;
      if (!x.r) r.throwsMain++; if (!y.r) r.throwsHere++; e.forEach((q) => (parts[q] = (parts[q] ?? 0) + 1));
      if (y.r) {
        const pl = y.r.context.plan; expect(lineOf(y.r.rendered)).toBe(want(pl)); expect(y.tok).toBeLessThanOrEqual(3500);
        for (const [d, k, key] of [['today_session', a, 'fewerToday'], ['next_session', b, 'fewerNext']]) if (k >= 0) {
          expect(pl[d].exercise_count).toBe(k);
          if (x.r && pl[d].exercises.length < x.r.context.plan[d].exercises.length) r[key]++;
          if (pl[d].exercises.length > 13 && y.cut.some((c) => !NEW.includes(c))) r.over13++;
        }
        const order = TRUNCATION_ORDER.map((s) => s.name); const idx = y.cut.map((c) => order.indexOf(c)); expect(idx).toEqual([...idx].sort((q, w) => q - w));
      }
      // each step by itself: does it lengthen the block
      const h = structuredClone(p.h); let was = wrap(h, ser(h)).length;
      for (const s of TRUNCATION_ORDER) { if (Math.ceil(was / 4) <= 3500) break; if (s.apply(h)) { h.data_quality.truncated.push(s.name); const now = wrap(h, ser(h)).length; if (now > was) { const l = (longer[s.name] ??= [0, 0, '']); l[0]++; if (now - was > l[1]) { l[1] = now - was; l[2] = `${a}/${b}`; } } was = now; } }
    }
    say(`F ${label}: ${JSON.stringify(r)} | gone only here ${JSON.stringify(parts)} | steps that lengthened [times, most signs, days] ${JSON.stringify(longer)}`);
  }
}, 900000);

it.skip('G whose words', async () => {
  for (const copy of ['frozen', 'live']) for (const [who, without] of [['coach-A', []], ['coach-B', []], ['coach-B', ['coach-B']], ['coach-A', ['coach-A']]]) {
    const as = [day('T-TITLE', T, list(30), copy, { assigned_by_coach_id: who }), day('N-TITLE', N, list(30, 101), copy, { assigned_by_coach_id: 'coach-B' })];
    const h = await build(Here, as, without);
    const seen = [...h.rendered.matchAll(/CUE-(\d+)-CANARY/g)].map((x) => +x[1]);
    const ok = (w) => !without.includes(w);
    expect(seen).toEqual([...(ok(who) ? [1, 2, 3, 4, 5, 6, 7, 8] : []), ...(ok('coach-B') ? [101, 102, 103, 104, 105, 106, 107, 108] : [])]);
    const pl = h.context.plan; expect([pl.today_session.name, pl.next_session.name]).toEqual([ok(who) ? 'T-TITLE' : 'Workout', ok('coach-B') ? 'N-TITLE' : 'Workout']);
    for (const e of [...pl.today_session.exercises, ...pl.next_session.exercises]) expect(['name,sets,reps,cue', 'name,sets,seconds,cue']).toContain(Object.keys(e).join());
  }
  say('G no word without the grant, in 8 cases');
});

it('H characters nothing can cut that still fit, main and here', async () => {
  for (const [a, b] of [[8, 8], [24, 24], [60, 60], [13, 13], [1, 1], [0, 1], [1, -1], [0, 0]]) {
    const p = await pair(a, b);
    const at = (f, c, n) => { const d = structuredClone(c); d.profile.dietary_pattern = 'q'.repeat(n); return safe(f, d); };
    const edge = (f, c) => { let lo = 0, hi = 16000; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (at(f, c, mid).r) lo = mid; else hi = mid; } return lo; };
    const m = edge(rMain, p.m), h = edge(rHere, p.h);
    say(`H ${a}/${b}: main ${m}, here ${h}, ${Math.round((m - h) / 4)} tokens less here; steps ${at(rHere, p.h, h).cut.length}`);
  }
});
