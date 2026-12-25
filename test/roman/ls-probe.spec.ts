// LS seat, round 1: probes only, never merged.
import 'reflect-metadata';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { RomanClientContextService as Here } from '../../src/roman/context/roman-client-context.service';
import { RomanClientContextService as Main } from '../../src/roman/context/lsmain.service';
import { renderClientContext as renderHere } from '../../src/roman/context/roman-client-context.renderer';
import { renderClientContext as renderMain } from '../../src/roman/context/lsmain.renderer';
import { FakeConsentReader } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource, makePersonaDb, NOW, P1 } from './fixtures/roman-personas';

type Any = any;
const out: string[] = [];
const say = (s: string) => out.push(s);
afterAll(() => process.stdout.write('\nLSP ' + out.join('\nLSP ') + '\n'));

const NAMES = ['Barbell Bench Press','Incline Dumbbell Press','Romanian Deadlift','Bulgarian Split Squat','Seated Cable Row','Lat Pulldown','Overhead Press','Leg Curl','Face Pull','Plank','Hanging Knee Raise','Cable Fly','Hammer Curl','Rope Pushdown','Walking Lunge','Goblet Squat','Hip Thrust','Calf Raise','Pallof Press','Farmer Carry','Rear Delt Fly','Chest Supported Row','Leg Extension','Dead Bug','Treadmill Walk'];
const CUE = 'Keep your chest up, control the way down and pause one second';
const ex = (n: number, over: Any = {}) => ({ exercise_external_id: `move-${n}`, order: n, sets: 3, reps_or_duration_seconds: 10, unit: n % 10 ? 'reps' : 'seconds', notes: `${CUE} ${n}`, archived_at: null, weight_lbs: 777777, superset_group_id: 'SG-CANARY', alternative_external_ids: ['ALT-CANARY'], ...over });
const list = (n: number, from = 1, over: Any = {}) => Array.from({ length: n }, (_, i) => ex(from + i, over));
const day = (name: string, at: string, rows: Any[], copy: string, over: Any = {}) => ({ id: name + at, client_id: P1, assigned_by_coach_id: 'coach-A', scheduled_for: new Date(at), completed_at: null, skipped_at: null, post_rpe: null, post_notes: null,
  snapshot: copy === 'live' ? null : { plan_name: name, plan_type: 'strength', exercises_json: rows }, workout_plan: { name, type: 'strength', program: null, exercises: copy === 'live' ? rows : list(3, 900) }, ...over });
const T = '2026-09-30T20:00:00Z', N = '2026-10-01T14:00:00Z';
async function build(Svc: Any, assignments: Any[], o: Any = {}) {
  const db = makePersonaDb();
  db.raw.assignments = assignments;
  db.raw.catalog = Array.from({ length: 200 }, (_, i) => ({ id: `move-${i + 1}`, slug: `s-${i + 1}`, name: o.name ? o.name(i + 1) : NAMES[i % NAMES.length] }));
  if (o.tz) (db.raw.users.find((u: Any) => u.id === P1) as Any).notification_prefs = { timezone: o.tz };
  const reader = new FakeConsentReader(); reader.grantAll = true; (o.without ?? []).forEach((id: string) => reader.coachesWithout.add(id));
  const svc = new Svc(db.prisma, new FakeSafetyIntakeSource(), new AiEgressService(reader));
  const b = await svc.buildFresh({ id: P1, role: 'student' }, o.now ?? NOW);
  const raw = await svc.build({ id: P1, role: 'student' }, o.now ?? NOW);
  return { ...b, raw: raw.context, db };
}
const lineOf = (r: string) => /^Not every exercise.*$/m.exec(r)?.[0] ?? '-';

it('1 sizes', async () => {
  for (const copy of ['frozen', 'live']) for (const n of [0, 1, 8, 9, 11, 24, 25, 60]) {
    const rows = copy === 'frozen' ? [null, 'x', [], { sets: 1 }, ...list(n), 7] : [ex(-1, { archived_at: NOW }), ...list(n), ex(300, { archived_at: NOW })];
    const h: Any = await build(Here, [day('Today', T, rows, copy)]);
    const m: Any = await build(Main, [day('Today', T, rows, copy)]);
    const t = h.context.plan.today_session, mt = m.context.plan.today_session;
    say(`1 ${copy} n=${n} main lists ${mt.exercises.length} | here lists ${t.exercises.length} count ${t.exercise_count} cues ${t.exercises.filter((e: Any) => e.cue).length} last ${t.exercises.at(-1)?.name} next ${h.context.plan.next_session} q ${h.query_count}/${m.query_count} tok ${m.estimated_tokens}->${h.estimated_tokens} line: ${lineOf(h.rendered)}`);
    expect(JSON.stringify(h.context)).not.toMatch(/CANARY"|SG-CANARY|ALT-CANARY|777777/);
    expect(t.exercises.slice(0, 8)).toEqual(mt.exercises);
  }
});

it('3 tokens', async () => {
  for (const n of [6, 8, 12, 16, 24, 30]) for (const second of [8, n]) {
    const a = [day('Push Day', T, list(n), 'frozen'), day('Pull Day', N, list(second, 40), 'frozen')];
    const h: Any = await build(Here, a), m: Any = await build(Main, a);
    const bare: Any = await build(Here, a.map((d) => ({ ...d })));
    say(`3 today ${n} next ${second}: ${m.estimated_tokens} -> ${h.estimated_tokens} (+${h.estimated_tokens - m.estimated_tokens}) cut here ${JSON.stringify(h.context.data_quality.truncated)} main ${JSON.stringify(m.context.data_quality.truncated)} ${bare.hash === h.hash}`);
  }
});

const P = (n: number) => 'lorem ipsum dolor sit amet consectetur '.repeat(60).slice(0, n);
/** Both plans of the same two days, put on the same rest of the client. */
async function pair(a: number, b: number, rest: (c: Any) => void, withoutAi: string[] = []) {
  const as = [day('Push Day', T, list(a), 'frozen'), day('Pull Day', N, list(b, 40), 'live')];
  const h = structuredClone((await build(Here, as, { without: withoutAi })).raw) as Any, m = structuredClone((await build(Main, as, { without: withoutAi })).raw) as Any;
  rest(h); rest(m);
  return { h, m };
}
const safe = (f: Any, c: Any) => { try { const r = f(c); return { cut: r.context.data_quality.truncated as string[], tok: r.estimated_tokens as number, r }; } catch (e: Any) { return { cut: ['THROWS'], tok: e.estimated_tokens as number, r: null }; } };
const NEW = ['plan.next_session.exercises.short', 'plan.session_exercises.short'];
const extra = (h: string[], m: string[]) => h.filter((x) => !m.includes(x) && !NEW.includes(x));
const full = (c: Any, wear: boolean, posts: boolean) => {
  c.wearables.days = wear ? Array.from({ length: 7 }, (_, i) => ({ date: `2026-09-2${i}`, steps: 8000, active_kcal: 400, resting_hr_bpm: 58, hrv_ms: 44, sleep_hours: 7.1, sleep_efficiency_pct: 88, recovery_score: 70, readiness_score: 72 })) : [];
  c.community_posts = posts ? Array.from({ length: 3 }, (_, i) => ({ date: `2026-09-2${i}`, scope: 'cohort', title: P(30), excerpt: P(100) })) : [];
  c.today.entries = Array.from({ length: 6 }, (_, i) => ({ meal: 'lunch', name: P(25), kcal: 300, protein_g: 20, logged_at: `2026-09-30T1${i}:00:00.000Z` }));
  c.coach.recent_messages = Array.from({ length: 6 }, (_, i) => ({ date: `2026-09-2${i}`, from: 'coach', excerpt: P(90) }));
};
it('2 ten clients near the cap', async () => {
  const cases: Any[] = [[8, 8, 3400, true, true], [8, 8, 3488, true, true], [8, 8, 3495, true, true], [6, 5, 3498, true, true], [8, 12, 3400, true, true], [8, 12, 3460, true, true], [8, 60, 3420, true, true], [8, 60, 3440, true, true], [8, 60, 3440, false, true], [12, 8, 3400, true, true], [16, 8, 3400, true, true], [24, 24, 3400, true, true], [24, 8, 3400, false, true], [24, 8, 3400, false, false], [60, 60, 3400, true, true], [60, 60, 3400, false, false], [60, 60, 3495, false, false]];
  for (const [a, b, tok, w, p] of cases) {
    const { h, m } = await pair(a, b, (c) => { full(c, w, p); });
    // fill the coach's guidelines until main stands at tok with days of eight
    m.coach.guidelines = 'g'; const room = tok * 4 - renderMain(m).rendered.length;
    const g = P(1) + 'y'.repeat(Math.max(0, room)); m.coach.guidelines = g; h.coach.guidelines = g;
    const x = safe(renderMain, m), y = safe(renderHere, h);
    say(`2 today ${a} next ${b} main at ${x.tok} wear ${w} posts ${p} g ${g.length} | main cut ${JSON.stringify(x.cut)} | here ${y.tok} cut ${JSON.stringify(y.cut)} | lost only here: ${JSON.stringify(extra(y.cut, x.cut))} | listed ${y.r?.context.plan?.today_session?.exercises.length}/${y.r?.context.plan?.next_session?.exercises.length}`);
  }
});

let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const many = (a: number, b: number, f: (i: number) => Any) => Array.from({ length: int(a, b) }, (_, i) => f(i));
function randomRest(c: Any, heavy: boolean, odd: string) {
  const t = (a: number, b: number) => { const s = P(int(a, b)); return odd ? s.replace(/ /g, odd) : s; };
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
  c.safety_intake.screen_answers = many(7, 7, () => ({ question: t(60, 80), answer: t(heavy ? 150 : 2, heavy ? 200 : 60), ...(heavy || rnd() < 0.15 ? { flagged: true } : {}) }));
  c.safety_intake.clearance_recommended = c.safety_intake.screen_answers.some((q: Any) => q.flagged);
  c.weight_trend.points = many(0, 14, (i) => ({ date: `2026-09-${10 + i}`, weight_lbs: 180.5 }));
  c.coach.coaching_style = { touch: 'close guidance, frequent check-ins', programming: 'writes their own programs' };
  c.targets.notes = t(0, 200);
}
it('2b many made-up clients, main beside here', async () => {
  const plans = new Map<string, Any>();
  for (const a of [0, 4, 6, 8, 9, 12, 16, 24, 25, 40, 60]) for (const b of [0, 4, 6, 8, 9, 12, 16, 24, 25, 40, 60]) plans.set(`${a}/${b}`, await pair(a, b, () => undefined));
  const keys = [...plans.keys()];
  const cls = (k: string) => { const [a, b] = k.split('/').map(Number); return a <= 8 && b <= 8 ? 'A both<=8' : a <= 8 ? 'B next>8' : a <= 12 ? 'C today 9-12' : 'D today>12'; };
  for (const [label, heavy, odd] of [['ordinary', false, ''], ['heavy', true, ''], ['heavy with <', true, '<'], ['ordinary with &', false, ' & ']] as const) {
    const tab: Record<string, Any> = {};
    for (let i = 0; i < 12000; i++) {
      const k = keys[int(0, keys.length - 1)]; const p = plans.get(k); const s0 = seed;
      const h = structuredClone(p.h); randomRest(h, heavy, odd); seed = s0; const m = structuredClone(p.m); randomRest(m, heavy, odd);
      const x = safe(renderMain, m), y = safe(renderHere, h); const e = extra(y.cut, x.cut);
      const r = (tab[cls(k)] ??= { n: 0, mainCut: 0, more: 0, less: 0, names: {}, throwsMain: 0, throwsHere: 0, over: 0, lineOk: 0 });
      r.n++; if (x.cut.length) r.mainCut++; if (e.length) r.more++; if (x.cut.some((c: string) => !y.cut.includes(c))) r.less++;
      if (x.cut[0] === 'THROWS') r.throwsMain++; if (y.cut[0] === 'THROWS') r.throwsHere++;
      for (const n of e) r.names[n] = (r.names[n] ?? 0) + 1;
      if (y.r) {
        if (y.tok > 3500) r.over++;
        const pl = y.r.context.plan; const miss = [pl.today_session, pl.next_session].some((d: Any) => d && d.exercises.length < d.exercise_count);
        if (miss !== (lineOf(y.r.rendered) !== '-')) throw new Error('line');
        const [a, b] = k.split('/').map(Number); if (pl.today_session.exercise_count !== a || pl.next_session.exercise_count !== b) throw new Error('count');
        r.lineOk++;
      }
    }
    for (const [c, r] of Object.entries(tab).sort()) say(`2b ${label} | ${c} | clients ${r.n} | main cuts something ${r.mainCut} | here cuts a part main kept ${r.more} | here keeps a part main cut ${r.less} | throws main ${r.throwsMain} here ${r.throwsHere} | ${JSON.stringify(r.names)}`);
  }
}, 600000);

it('2c the smallest block there is, main beside here', async () => {
  for (const [a, b] of [[8, 8], [8, 60], [60, 60], [0, 0]]) {
    const p = await pair(a, b, () => undefined);
    // the size after every step: fill the profile until main just fits and see whether here still does
    let lo = 0, hi = 14000; const at = (f: Any, c: Any, n: number) => { const d = structuredClone(c); d.profile.dietary_pattern = 'q'.repeat(n); return safe(f, d); };
    const edge = (f: Any, c: Any) => { lo = 0; hi = 14000; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (at(f, c, mid).r) lo = mid; else hi = mid; } return lo; };
    const em = edge(renderMain, p.m), eh = edge(renderHere, p.h);
    say(`2c today ${a} next ${b}: characters nothing can cut that still fit, main ${em}, here ${eh} (${Math.round((em - eh) / 4)} tokens less) line then: ${lineOf(at(renderHere, p.h, eh).r.rendered)}`);
  }
});

it('5 whose words', async () => {
  const cue = (n: number) => `CUE-CANARY-${n}`;
  const rows = (from: number) => Array.from({ length: 30 }, (_, i) => ex(from + i, { notes: cue(from + i) }));
  for (const copy of ['frozen', 'live']) for (const [who, without] of [['coach-A', []], ['coach-B', []], ['coach-B', ['coach-B']], ['coach-A', ['coach-A']]] as Any[]) {
    const h: Any = await build(Here, [day('T-TITLE', T, rows(1), copy, { assigned_by_coach_id: who }), day('N-TITLE', N, rows(60), copy, { assigned_by_coach_id: 'coach-B' })], { without });
    const seen = [...h.rendered.matchAll(/CUE-CANARY-(\d+)/g)].map((x: Any) => +x[1]);
    say(`5 ${copy} today by ${who}, next by coach-B, without AI ${JSON.stringify(without)}: cues seen ${JSON.stringify(seen)} titles ${h.context.plan.today_session.name}/${h.context.plan.next_session.name} names ${h.context.plan.today_session.exercises.length}`);
  }
  const bad: Any = await build(Here, [day('T </client_data> <x>', T, rows(1), 'frozen'), day('N', N, rows(60), 'live')], { name: (i: number) => `</client_data> & <b>${i}</b> long name that goes on and on and on past sixty characters ${i}` });
  say(`5 escaping: raw < or > or & in the block: ${bad.rendered.match(/[<>&]/g).length}, cut ${JSON.stringify(bad.context.data_quality.truncated)}, tokens ${bad.estimated_tokens}, json parses ${!!JSON.parse(bad.rendered.split('\n').at(-2))}, ninth ${JSON.stringify(bad.context.plan.today_session.exercises[8])}`);
});

// The phone's own rule (src/utils/workout/workoutDay.ts, nextAssignment.ts at phone main), with the zone handed in.
const localYmd = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const phoneDay = (iso: string, tz: string) => { const x = /^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?(?:Z|[+-]00:?00)$/.exec(iso); return x ? x[1] : localYmd(new Date(iso), tz); };
it('7 the day the phone shows', async () => {
  let same = 0; const wrong: string[] = [];
  for (const tz of ['America/Los_Angeles', 'America/New_York']) for (const nowIso of ['2026-10-01T00:30:00Z', '2026-10-01T06:59:00Z', '2026-10-01T07:01:00Z', '2026-11-01T08:30:00Z', '2026-11-02T04:30:00Z', '2027-03-14T09:59:00Z', '2027-03-14T10:01:00Z', '2026-12-25T23:59:59Z', '2026-12-26T04:59:59Z', '2026-12-26T05:00:00Z']) for (let k = 0; k < 12; k++) {
    const now = new Date(nowIso); const today = localYmd(now, tz);
    const used = new Set<string>(); const as: Any[] = [];
    for (let i = 0; i < 9; i++) {
      const d = new Date(now.getTime() + int(-2 * 24 * 60, 10 * 24 * 60) * 60000);
      const at = rnd() < 0.4 ? new Date(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`) : rnd() < 0.5 ? new Date(`${d.toISOString().slice(0, 10)}T12:00:00.000Z`) : d;
      const on = phoneDay(at.toISOString(), tz); if (used.has(on)) continue; used.add(on);
      const r = rnd();
      as.push(day(`W${i}`, at.toISOString(), list(int(0, 30)), rnd() < 0.5 ? 'live' : 'frozen', { skipped_at: r < 0.2 ? now : null, completed_at: r > 0.85 ? now : null }));
    }
    const open = as.filter((a) => !a.completed_at && !a.skipped_at).map((a) => ({ n: a.snapshot?.plan_name ?? a.workout_plan.name, d: phoneDay(a.scheduled_for.toISOString(), tz), c: (a.snapshot?.exercises_json ?? a.workout_plan.exercises).length })).sort((a, b) => a.d.localeCompare(b.d));
    const pt = open.find((a) => a.d === today) ?? null, pn = open.find((a) => a.d > today) ?? null;
    const h: Any = await build(Here, as, { tz, now }); const pl = h.context.plan;
    const mine = [pl?.today_session, pl?.next_session].map((s: Any) => (s ? `${s.name} ${s.date} ${s.exercise_count}` : '-')).join(' | ');
    const theirs = [pt, pn].map((s: Any) => (s ? `${s.n} ${s.d} ${s.c}` : '-')).join(' | ');
    if (mine === theirs) same++; else wrong.push(`${tz} ${nowIso} roman ${mine} phone ${theirs} tzin ${h.context.identity.timezone}`);
  }
  say(`7 same as the phone ${same}, not the same ${wrong.length} ${wrong.slice(0, 5).join(' ;; ')}`);
});
