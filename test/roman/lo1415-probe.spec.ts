// @ts-nocheck
// LO lens probe for #1415. Throwaway: prints what Roman reads, on main and at the head, side by side.
import 'reflect-metadata';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { RomanClientContextService as Head } from '../../src/roman/context/roman-client-context.service';
import * as headR from '../../src/roman/context/roman-client-context.renderer';
import { RomanClientContextService as Main } from '../../src/roman/context/lo-main.service';
import * as mainR from '../../src/roman/context/lo-main.renderer';
import { SEED_EXERCISES } from '../../src/exercise-library/seed-catalog';
import { FakeConsentReader } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource, makePersonaDb, NOW, P1 } from './fixtures/roman-personas';

const say = (s) => process.stdout.write(`LO| ${s}\n`);
const NAMES = SEED_EXERCISES.map((e) => e.name).filter((n) => n.length < 40);
const CUES = [
  'Chest tall, knees track over the toes',
  'Two seconds down, no bounce at the bottom',
  'Elbows close, squeeze at the top for one second',
  'Stop two reps short of failure on every set',
  'Slow on the way down, breathe out on the way up',
];
const move = (n, over = {}) => ({
  exercise_external_id: `mv-${n}`, order: n, sets: 3, reps_or_duration_seconds: n % 10 ? 10 : 40,
  unit: n % 10 ? 'reps' : 'seconds', notes: `${CUES[n % 5]} CUE${n}`, archived_at: null, ...over,
});
const moves = (count, from = 1) => Array.from({ length: count }, (_, i) => move(from + i));
const nameOf = (n) => NAMES[(n * 7) % NAMES.length];
const day = (id, at, rows, copy, over = {}) => ({
  id, client_id: P1, assigned_by_coach_id: 'coach-A', scheduled_for: new Date(at),
  completed_at: null, skipped_at: null, post_rpe: null, post_notes: null,
  snapshot: copy === 'live' ? null : { plan_name: id, plan_type: 'strength', exercises_json: rows },
  workout_plan: { name: id, type: 'strength', program: null, exercises: copy === 'live' ? rows : moves(5, 900) },
  ...over,
});
async function read(Service, assignments, { without = [], tz, now = NOW, tweak } = {}) {
  const db = makePersonaDb();
  db.raw.assignments = assignments;
  db.raw.catalog = Array.from({ length: 200 }, (_, i) => ({ id: `mv-${i + 1}`, slug: `s-${i + 1}`, name: nameOf(i + 1) }));
  if (tz) db.raw.users.find((u) => u.id === P1).notification_prefs = { timezone: tz };
  tweak?.(db.raw);
  const reader = new FakeConsentReader();
  reader.grantAll = true;
  without.forEach((id) => reader.coachesWithout.add(id));
  const svc = new Service(db.prisma, new FakeSafetyIntakeSource(), new AiEgressService(reader));
  const built = await svc.build({ id: P1, role: 'student' }, now);
  return { ...built, db };
}
const body = (r) => JSON.parse(r.rendered.split('\n').find((l) => l.startsWith('{')));
const line = (r) => r.rendered.split('\n').find((l) => l.startsWith('Not every exercise')) ?? null;
const TODAY = '2026-09-30T20:00:00Z';
const SAT = '2026-10-03T14:00:00Z';

describe('LO probe', () => {
  it('1 the client with eleven today and thirty on Saturday', async () => {
    for (const [copyA, copyB] of [['live', 'frozen'], ['frozen', 'live']]) {
      const rows = [day('Full Body', TODAY, moves(11), copyA), day('Long Saturday', SAT, moves(30, 41), copyB)];
      const h = headR.renderClientContext((await read(Head, rows)).context);
      const m = mainR.renderClientContext((await read(Main, rows)).context);
      if (copyA === 'live') { say('HEAD BLOCK'); h.rendered.split('\n').forEach(say); say('MAIN PLAN'); say(JSON.stringify(body(m).plan)); }
      const p = body(h).plan;
      expect(p.today_session.exercise_count).toBe(11);
      expect(p.today_session.exercises.map((e) => e.name)).toEqual(moves(11).map((r) => nameOf(r.order)));
      expect(p.next_session).toMatchObject({ date: '2026-10-03', exercise_count: 30 });
      expect(p.next_session.exercises.map((e) => e.name)).toEqual(moves(24, 41).map((r) => nameOf(r.order)));
      expect(line(h)).toBe('Not every exercise is listed: plan.next_session has 30 exercises, only the first 24 are listed. You know only the listed ones. Asked about the rest, say that you see only part of that workout and that Train shows all of it; never guess.');
    }
  });

  it('2 sizes from both copies: list, count, sentence', async () => {
    const broken = [null, 'x', { sets: 2 }, { exercise_external_id: 4 }];
    for (const copy of ['frozen', 'live']) for (const n of [0, 1, 8, 9, 11, 24, 25, 60]) {
      const rows = copy === 'frozen' ? [...broken, ...moves(n), ...broken] : [...[...moves(n)].reverse(), move(-1, { archived_at: NOW }), move(500, { archived_at: NOW })];
      const r = await read(Head, [day('Today', TODAY, rows, copy)]);
      const h = headR.renderClientContext(r.context);
      const t = body(h).plan.today_session;
      say(`SIZE ${copy} ${n}: count ${t.exercise_count}, listed ${t.exercises.length}, cues ${t.exercises.filter((e) => e.cue).length}, last listed ${t.exercises.at(-1)?.name ?? '-'}, tokens ${h.estimated_tokens}, queries ${r.query_count}, line ${line(h) ? 'yes' : 'no'}`);
      expect(t.exercise_count).toBe(n);
      expect(t.exercises.map((e) => [e.name, e.sets, e.reps_or_duration_seconds, e.unit])).toEqual(moves(Math.min(n, 24)).map((x) => [nameOf(x.order), x.sets, x.reps_or_duration_seconds, x.unit]));
      expect(t.exercises.map((e) => e.cue !== null)).toEqual(moves(Math.min(n, 24)).map((_, i) => i < 8));
      expect(!!line(h)).toBe(n > 24);
      expect(r.query_count).toBeLessThanOrEqual(17);
    }
  });

  it('3 tokens', async () => {
    const tok = async (S, R, a, b) => R.renderClientContext((await read(S, [day('Today', TODAY, moves(a), 'frozen'), day('Next', SAT, moves(b, 41), 'live')])).context).estimated_tokens;
    for (const n of [6, 8, 12, 16, 24, 30]) {
      const small = Math.min(n, 8);
      say(`TOKENS ${n}: main ${await tok(Main, mainR, n, small)}, head next ${small} ${await tok(Head, headR, n, small)}; both ${n}: main ${await tok(Main, mainR, n, n)}, head ${await tok(Head, headR, n, n)}`);
    }
  });

  const text = (n, seed) => 'the client slept well and the knee was fine after a long walk with the dog today '.repeat(4).slice(seed % 9, (seed % 9) + n);
  /** A busy client; `k` changes what this one has most of. */
  const fill = (ctx, k) => {
    const c = structuredClone(ctx);
    const some = (n, f) => Array.from({ length: n }, (_, i) => f(i));
    c.wearables = { ...c.wearables, connected: true, days: some(7, (i) => ({ date: `2026-09-2${i + 3}`, steps: 8000 + i, active_kcal: 400, resting_hr_bpm: 58, hrv_ms: 44, sleep_hours: 7.1, sleep_efficiency_pct: 88, recovery_score: null, readiness_score: null })) };
    c.community_posts = some(k % 5, (i) => ({ date: '2026-09-28', scope: 'cohort', title: text(40, i), excerpt: text(120, i) }));
    c.today.entries = some(3 + (k % 6), (i) => ({ meal: 'lunch', name: text(24, i), kcal: 300, protein_g: 20, logged_at: '2026-09-30T19:00:00.000Z' }));
    c.consultation.answers = some(6 + (k % 7), (i) => ({ question: text(50, i), answer: text(60, i) }));
    c.logged_workouts = some(k % 8, (i) => ({ date: '2026-09-26', name: text(20, i), type: 'strength', duration_minutes: 40, intensity: 'light', exercise_count: 5 }));
    c.check_ins = some(k % 7, (i) => ({ date: '2026-09-28', type: 'morning', mood: 3, energy: 3, soreness: 3, sleep_hours: 7, notes: text(80, i) }));
    c.meal_plan = { title: 'Plan', items: some(4 + (k % 3), (i) => `Lunch: ${text(30, i)} (520 kcal, 40 g protein)`) };
    c.coach.recent_messages = some(2 + (k % 6), (i) => ({ date: '2026-09-29', from: i % 2 ? 'client' : 'coach', excerpt: text(110, i) }));
    return c;
  };
  const size = (R, ctx) => {
    // the whole block before anything is left out
    const probe = R.renderClientContext({ ...ctx, community_posts: [], today: { ...ctx.today, entries: [] }, consultation: { ...ctx.consultation, answers: [] }, coach: { ...ctx.coach, recent_messages: [], guidelines: null }, logged_workouts: [], check_ins: [], wearables: { ...ctx.wearables, days: [] }, meal_plan: null });
    const head = probe.rendered.length - R.serializeClientDataJson(probe.context).length;
    return Math.ceil((R.serializeClientDataJson(ctx).length + head) / 4);
  };
  const NEW = ['plan.next_session.exercises.short', 'plan.session_exercises.short'];

  it('4 ten clients near the cap, main and head side by side', async () => {
    const targets = [3300, 3400, 3430, 3460, 3485, 3495, 3600, 3900, 4400, 5200];
    const pairs = [[8, 8], [11, 8], [8, 9], [8, 10], [8, 11], [8, 12], [12, 8], [12, 12], [24, 24], [11, 30], [30, 30]];
    const both = {};
    for (const [a, b] of pairs) {
      const rows = [day('Today', TODAY, moves(a), 'frozen'), day('Next', SAT, moves(b, 41), 'live')];
      both[`${a},${b}`] = [(await read(Main, rows)).context, (await read(Head, rows)).context];
    }
    for (const [k, target] of targets.entries()) {
      const base = fill(both['8,8'][0], k);
      base.coach.guidelines = '';
      const room = (target - size(mainR, base)) * 4;
      const pad = (c) => { const f = fill(c, k); f.coach.guidelines = text(400, k).repeat(8).slice(0, Math.max(0, Math.min(1500, room))); f.profile.bio = 'b'.repeat(Math.max(0, room - 1500)); return f; };
      say(`CLIENT ${k + 1} whole on main ${size(mainR, pad(both['8,8'][0]))}`);
      for (const [a, b] of pairs) {
        const [mc, hc] = both[`${a},${b}`].map(pad);
        const m = mainR.renderClientContext(mc);
        const h = headR.renderClientContext(hc);
        const more = h.context.data_quality.truncated.filter((x) => !m.context.data_quality.truncated.includes(x) && !NEW.includes(x));
        say(`  ${a}/${b}: main ${m.estimated_tokens} out ${m.context.data_quality.truncated.length}; head ${h.estimated_tokens} out ${h.context.data_quality.truncated.length}; listed ${body(h).plan.today_session.exercises.length}/${body(h).plan.next_session.exercises.length}; more than main: ${more.join(', ') || 'nothing'}`);
        expect(h.estimated_tokens).toBeLessThanOrEqual(3500);
      }
    }
  });

  it('5 what the first step saves, by the length of the next day', async () => {
    for (const n of [9, 10, 11, 12, 13, 16, 24, 30]) {
      const ctx = (await read(Head, [day('Today', TODAY, moves(8), 'frozen'), day('Next', SAT, moves(n, 41), 'live')])).context;
      const whole = headR.renderClientContext(ctx).rendered.length;
      const cut = structuredClone(ctx);
      cut.plan.next_session.exercises = cut.plan.next_session.exercises.slice(0, 8);
      cut.data_quality.truncated.push('plan.next_session.exercises.short');
      const after = headR.renderClientContext(cut).rendered.length;
      say(`FIRST STEP next day ${n}: ${whole} -> ${after} characters, ${Math.round((after - whole) / 4)} tokens`);
    }
  });

  it('6 the sentence in 4,000 made-up blocks, and what is lost against main', async () => {
    let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const cache = new Map();
    const get = async (a, b) => { const key = `${a},${b}`; if (!cache.has(key)) { const rows = [a < 0 ? null : day('Today', TODAY, moves(a), 'frozen'), b < 0 ? null : day('Next', SAT, moves(b, 41), 'live')].filter(Boolean); cache.set(key, [(await read(Main, rows)).context, (await read(Head, rows)).context]); } return cache.get(key); };
    const lost = {}; let lines = 0, late = 0, worst = 0;
    const SZ = [-1, 0, 1, 5, 8, 9, 11, 16, 24, 25, 30, 60];
    for (let i = 0; i < 4000; i++) {
      const a = SZ[rnd(SZ.length)], b = SZ[rnd(SZ.length)], k = rnd(40);
      const [mc, hc] = await get(a, b);
      const heavy = rnd(4) === 0 ? 1200 + rnd(6500) : 0, g = rnd(1500), bio = rnd(3000);
      const dress = (c) => { const f = fill(c, k); f.coach.guidelines = 'g'.repeat(g); f.profile.bio = 'b'.repeat(bio); if (heavy) f.profile.injuries = ['z'.repeat(heavy)]; return f; };
      const m = mainR.renderClientContext(dress(mc)), h = headR.renderClientContext(dress(hc));
      expect(h.estimated_tokens).toBeLessThanOrEqual(3500);
      const p = body(h).plan, said = line(h);
      const missing = ['today_session', 'next_session'].filter((d) => p?.[d] && p[d].exercises.length < p[d].exercise_count);
      expect(!!said).toBe(missing.length > 0);
      for (const d of ['today_session', 'next_session']) {
        const want = p?.[d] && `plan.${d} has ${p[d].exercise_count} exercises, ${p[d].exercises.length ? `only the first ${p[d].exercises.length}` : 'none'} are listed`;
        expect(said?.includes(`plan.${d} has`) ?? false).toBe(missing.includes(d));
        if (missing.includes(d)) expect(said).toContain(want);
      }
      if (a >= 0) expect(p.today_session.exercise_count).toBe(a);
      if (b >= 0) expect(p.next_session.exercise_count).toBe(b);
      if (said) lines++;
      if (h.context.data_quality.truncated.includes(NEW[1])) late++;
      worst = Math.max(worst, h.estimated_tokens);
      // never fewer exercises of a day than on main
      const mp = body(m).plan;
      for (const d of ['today_session', 'next_session']) if (p?.[d]) {
        if (p[d].exercises.length < mp[d].exercises.length) { const key = `fewer ${d}`; lost[key] = (lost[key] ?? 0) + 1; }
      }
      const more = h.context.data_quality.truncated.filter((x) => !m.context.data_quality.truncated.includes(x) && !NEW.includes(x)).length;
      const group = `${a <= 8 ? 'today 0-8' : a <= 11 ? 'today 9-11' : 'today 12+'}, ${b <= 8 ? 'next 0-8' : b <= 11 ? 'next 9-11' : 'next 12+'}`;
      const g2 = (lost[group] ??= { blocks: 0, more: 0, parts: 0 }); g2.blocks++; if (more) g2.more++; g2.parts += more;
    }
    say(`FUZZ 4000 blocks, ${lines} with the line, ${late} at the late step, largest ${worst}`);
    Object.entries(lost).forEach(([key, v]) => say(`FUZZ ${key}: ${JSON.stringify(v)}`));
  });

  it('7 the lowest a block can go: main and head', async () => {
    const wide = (raw, ch) => { const p = raw.users.find((u) => u.id === P1).profile; const s = (n) => ch.repeat(n); p.equipment_access = Array.from({ length: 12 }, () => s(40)); p.dietary_restrictions = Array.from({ length: 12 }, () => s(40)); p.injuries = Array.from({ length: 5 }, () => s(200)); p.dietary_pattern = s(40); p.preferred_training_time = s(30); raw.users.find((u) => u.id === P1).name = s(40); };
    for (const ch of ['a', '&']) {
      const rows = [day('T'.repeat(80), TODAY, moves(60), 'frozen'), day('N'.repeat(80), SAT, moves(60, 41), 'live')];
      for (const [label, S, R] of [['main', Main, mainR], ['head', Head, headR]]) {
        const c = (await read(S, rows, { tweak: (raw) => wide(raw, ch) })).context;
        c.safety_intake = { completed: true, clearance_recommended: true, screen_answers: Array.from({ length: 12 }, () => ({ question: 'q'.repeat(80), answer: 'Yes', flagged: true })) };
        c.coach.coaching_style = { touch: 'close guidance, frequent check-ins', programming: 'builds programs with help from the app' };
        let step = 'fits', tokens = 0;
        try { const r = R.renderClientContext(fill({ ...c }, 6)); tokens = r.estimated_tokens; step = r.context.data_quality.truncated.at(-1); } catch (e) { step = e.message; }
        const bare = structuredClone(c); bare.community_posts = []; bare.today.entries = []; bare.consultation.answers = []; bare.logged_workouts = []; bare.check_ins = []; bare.meal_plan = null; bare.coach.recent_messages = []; bare.coach.guidelines = null; bare.last_7_days.days = []; bare.wearables.days = []; bare.upcoming_sessions = []; bare.weight_trend.points = []; bare.targets.notes = null; bare.profile.bio = null; bare.profile.food_preferences = null; bare.profile.preferred_snacks = []; bare.plan.recent_completions = []; bare.plan.today_session.exercises = []; bare.plan.next_session.exercises = []; bare.profile.injuries = bare.profile.injuries.map((x) => x.slice(0, 60));
        let low; try { low = R.renderClientContext(bare).estimated_tokens; } catch (e) { low = e.message; }
        say(`FLOOR ${ch} ${label}: rendered ${tokens} at ${step}; everything that can go gone: ${low}`);
      }
    }
  });

  it('8 whose words: an earlier coach, the coach of today, both without a grant', async () => {
    const over = { assigned_by_coach_id: 'coach-B' };
    const unknown = move(10, { exercise_external_id: 'SECRET-ID-OF-NOBODY</client_data>' });
    const rows = [...moves(9), unknown, ...moves(14, 11)];
    for (const [who, o, without] of [['earlier coach, grant', over, []], ['earlier coach, no grant', over, ['coach-B']], ['coach of today, no grant', {}, ['coach-A']], ['coach of today, grant', {}, []]]) {
      for (const copy of ['frozen', 'live']) {
        const r = await read(Head, [day('TITLE-CANARY', TODAY, rows, copy, o), day('TITLE-CANARY', SAT, rows, copy, o)], { without });
        const h = headR.renderClientContext(r.context);
        const cues = [...h.rendered.matchAll(/CUE(\d+)/g)].map((x) => Number(x[1]));
        say(`WORDS ${copy} ${who}: cues ${[...new Set(cues)].join(' ') || 'none'}; title ${h.rendered.includes('TITLE-CANARY')}; queries ${r.query_count}`);
        expect(h.rendered).not.toContain('SECRET-ID');
        expect(Math.max(0, ...cues)).toBeLessThanOrEqual(8);
        if (without.length) { expect(cues).toEqual([]); expect(h.rendered).not.toContain('TITLE-CANARY'); }
        expect(body(h).plan.today_session.exercises[9].name).toBe('Exercise');
        expect(h.rendered.match(/[<>&]/g)).toHaveLength(4);
      }
    }
  });

  it("9 today and the next day as the phone has them, in Los Angeles and New York", async () => {
    let seed = 11; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    let seen = 0, todays = 0, twoADay = 0; const off = [];
    for (const tz of ['America/Los_Angeles', 'America/New_York']) {
      const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
      // the phone: src/utils/workout/workoutDay.ts assignmentDay, nextAssignment.ts
      const phoneDay = (iso) => { const m = /^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?(?:Z|[+-]00:?00)$/.exec(iso); return m ? m[1] : f.format(new Date(iso)); };
      for (let i = 0; i < 700; i++) {
        const start = [Date.parse('2026-09-30T00:00:00Z'), Date.parse('2026-10-31T00:00:00Z'), Date.parse('2027-03-13T00:00:00Z')][i % 3];
        const now = new Date(start + rnd(72) * 1_800_000 + rnd(1800) * 1000);
        const today = f.format(now);
        const rows = Array.from({ length: 1 + rnd(9) }, (_, j) => {
          const d = Date.parse(`${today}T00:00:00Z`) + (rnd(8) - 3) * 86_400_000;
          const at = new Date(d + [0, 0, 12 * 3600e3, 5 * 3600e3, 3 * 3600e3, 23.5 * 3600e3, 7 * 3600e3 + 60e3][rnd(7)]);
          const s = rnd(5);
          return day(`w${j}`, at, moves(1 + rnd(30)), rnd(2) ? 'live' : 'frozen', { completed_at: s === 0 ? now : null, skipped_at: s === 1 ? now : null });
        });
        const sorted = [...rows].sort((x, y) => x.scheduled_for - y.scheduled_for || (x.id < y.id ? -1 : 1)).map((r) => ({ ...r, d: phoneDay(r.scheduled_for.toISOString()) }));
        const open = sorted.filter((r) => !r.completed_at && !r.skipped_at).sort((x, y) => x.d.localeCompare(y.d));
        const featured = open.find((r) => r.d >= today) ?? null;
        const p = (await read(Head, rows, { tz, now })).context.plan;
        const wantToday = featured?.d === today ? featured.id : null;
        const wantNext = open.find((r) => r.d > today)?.id ?? null;
        seen++; if (wantToday) todays++;
        if (open.filter((r) => r.d === today).length > 1) twoADay++;
        if ((p?.today_session?.name ?? null) !== wantToday || (p?.next_session?.name ?? null) !== wantNext) off.push(`${tz} ${now.toISOString()} want ${wantToday}/${wantNext} got ${p?.today_session?.name}/${p?.next_session?.name}`);
        const n = (r) => rows.find((x) => x.id === r)?.snapshot?.exercises_json.length ?? rows.find((x) => x.id === r)?.workout_plan.exercises.length;
        if (wantToday && p.today_session.exercise_count !== n(wantToday)) off.push('count');
      }
    }
    say(`DAYS ${seen} clients, ${todays} with a workout today, ${twoADay} with two open today, ${off.length} off`);
    off.slice(0, 5).forEach(say);
    expect(off).toEqual([]);
  });
});
