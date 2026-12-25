// LO lens, throwaway: one Tuesday of a client in New York, asked of main's sources and of this change side by side.
// The phone's own rules (its main f5f93caa) are copied here by hand: assignmentDay, nextAssignment, missedDayThisWeek.
import 'reflect-metadata';
import * as personas from './roman/fixtures/roman-personas';
import { fakeOf, grantAllEgress } from './ai-egress/ai-egress.fakes';
import { ConsentScope } from '../src/consent/consent.service';
import { ClientPathChangeMaterializer } from '../src/ai/gateway/materialisers/client-path-change.materialiser';

jest.setTimeout(180000);
const { DateTimeFormat } = Intl;
const made: Record<string, Intl.DateTimeFormat> = {};
Object.assign(Intl, { DateTimeFormat: function once(...how: any[]) { return (made[JSON.stringify(how)] ??= new (DateTimeFormat as any)(...how)); } });

const at = (x: string) => (x === 'main' ? '.lomain' : '');
const SRC = (x: string): any => ({
  ...require(`../src/copilot/copilot-turn${at(x)}`),
  ...require(`../src/copilot/copilot.service${at(x)}`),
  ...require(`../src/roman-adjust/roman-adjust.service${at(x)}`),
  ...require(`../src/roman/context/roman-client-context.service${at(x)}`),
  ...require(`../src/roman/memory/roman-timeline.reader${at(x)}`),
  ...require(`../src/roman/tools/roman-read-tools${at(x)}`),
});
const S: Record<string, any> = { main: SRC('main'), head: SRC('head') };
const { P1: ME, matches } = personas as any;
const DAY = 86_400_000;
const out: string[] = [];
const say = (s: string) => out.push(`LO| ${s}`);
afterAll(() => process.stdout.write(`\n${out.join('\n')}\n`));

const shown = (d: Date, tz: string) => new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'medium', timeZone: tz } as any).format(d);
const dateIn = (d: Date, tz: string) => shown(d, tz).slice(0, 10);
const plus = (day: string, n: number) => new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);
function clock(day: string, time: string, tz: string): Date {
  const want = Date.parse(`${day}T${time}:00Z`);
  let t = want;
  for (let i = 0; i < 3; i++) t += want - Date.parse(`${shown(new Date(t), tz).replace(' ', 'T')}Z`);
  return new Date(t);
}
const shortDay = (d: Date | string, tz: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(d)).replace(',', '');

// ── the phone ──
const UTC_MIDNIGHT = /^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?(?:Z|[+-]00:?00)$/;
const assignmentDay = (a: any, tz: string) => { const m = UTC_MIDNIGHT.exec(a.scheduled_for.toISOString()); return m ? m[1] : dateIn(a.scheduled_for, tz); };
const isOpen = (a: any) => !a.completed_at && !a.skipped_at;
function train(rows: any[], tz: string, now: Date) {
  const today = dateIn(now, tz);
  const sorted = [...rows].sort((a, b) => +a.scheduled_for - +b.scheduled_for || a.id.localeCompare(b.id));
  const open = sorted.filter(isOpen).map((a) => ({ a, d: assignmentDay(a, tz) })).sort((x, y) => x.d.localeCompare(y.d));
  const featured = open.find((x) => x.d >= today) ?? open[open.length - 1] ?? null;
  const monday = plus(today, -((new Date(today).getUTCDay() + 6) % 7));
  const missed = open.filter((x) => x.d >= monday && x.d < today);
  const week = sorted.filter((a) => { const d = assignmentDay(a, tz); return d >= monday && d <= plus(monday, 6); });
  return {
    featured: featured ? `${featured.a.name} ${featured.d === today ? 'Today' : featured.d}` : 'none',
    today: open.find((x) => x.d === today)?.a.name ?? 'none',
    next: open.find((x) => x.d > today)?.a.name ?? 'none',
    missed: missed.map((x) => `${x.a.name} ${x.d}`).join() || 'none',
    week: `${week.filter((a) => a.completed_at).length} of ${week.length}`,
  };
}

// ── the doubles ──
let n = 0;
const workout = (name: string, scheduled_for: Date, more: object = {}): any => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, name, client_id: ME, assigned_by_coach_id: 'coach-A', scheduled_for,
  completed_at: null, started_at: null, skipped_at: null, post_rpe: null, post_notes: null,
  snapshot: { plan_name: name, plan_type: 'strength', exercises_json: [] },
  workout_plan: { name, type: 'strength', program: null, exercises: [] }, ...more,
});
const table = (rows: any[]) => ({
  findMany: async ({ where, orderBy, take }: any = {}) => {
    const order = [orderBy ?? []].flat().flatMap(Object.entries) as [string, string][];
    const v = (x: any) => (x instanceof Date ? x.getTime() : x);
    const found = rows.filter((r) => matches(r, where));
    found.sort((x, y) => { for (const [k, way] of order) { const a = v(x[k]); const b = v(y[k]); if (a !== b) return (a < b ? -1 : 1) * (way === 'asc' ? 1 : -1); } return 0; });
    return found.slice(0, take ?? found.length);
  },
});
function dbOf(rows: any[], tz: string, more: object = {}): any {
  const db: any = personas.makePersonaDb();
  db.raw.users = db.raw.users.map((u: any) => ({ ...u, notification_prefs: { timezone: tz } }));
  db.raw.workoutSessions = [];
  return Object.assign(db.prisma, { clientWorkoutAssignment: table(rows), ...more });
}

async function roman(src: any, rows: any[], tz: string, now: Date) {
  const view = new src.RomanClientContextService(dbOf(rows, tz), new (personas as any).FakeSafetyIntakeSource(), grantAllEgress());
  const { context } = await view.build({ id: ME, role: 'student' }, now);
  const p = context.plan;
  const s = (x: any) => (x ? `${x.name} ${x.date}` : 'none');
  return { today: s(p?.today_session), next: s(p?.next_session), done: (p?.recent_completions ?? []).map(s).join() || 'none',
    adherence: p?.adherence_14d ? `${p.adherence_14d.completed}/${p.adherence_14d.scheduled}` : 'none', perWeek: p?.days_per_week ?? null, cut: context.data_quality.truncated.join() };
}
async function history(src: any, rows: any[], tz: string, now: Date, from: string, to: string, more: object = {}, kinds = ['workout_done', 'workout_missed']) {
  const db = dbOf(rows, tz, more);
  const tools = new src.RomanReadToolbox(db, new src.RomanTimelineReader(db, grantAllEgress()));
  const got = await tools.run({ id: ME, role: 'student' }, 'read_history', { from, to, kinds }, { now });
  return JSON.parse(got.content).events as any[];
}
async function propose(src: any, rows: any[], tz: string, now: Date) {
  const texts: string[] = []; const closed: string[] = [];
  const samples = Array.from({ length: 24 }, (_, i) => {
    const d = new Date(`${plus(dateIn(now, tz), -(i >> 1))}T10:00Z`);
    const [metric, dipped, usual] = i % 2 ? ['HRV_MS', 46, 60] : ['RESTING_HEART_RATE_BPM', 61, 55];
    return { user_id: ME, metric, value: i < 6 ? dipped : usual, start_at: d, end_at: d };
  });
  const client = { id: ME, name: 'Maya Lopez', notification_prefs: { timezone: tz } };
  const db = dbOf(rows, tz, {
    user: { findMany: async () => [client] }, wearableSample: table(samples),
    workoutAdjustmentProposal: {
      findUnique: async () => null,
      findMany: async ({ where }: any) => (where.OR ? [] : rows.map((r) => ({ id: r.id, assignment: { ...r, client } }))),
      create: async ({ data }: any) => { texts.push(`${rows.find((r) => r.id === data.assignment_id).name}: ${/trimming (.*?) by/.exec(data.roman_text)?.[1]}`); return { id: 'new' }; },
      updateMany: async ({ where }: any) => ({ count: closed.push(rows.find((r) => r.id === where.id).name) && 1 }),
    },
    workoutAdjustmentEvent: { create: async () => ({}) },
  });
  const read = async (_t: any, id: string) => ({ ok: true, exercises: [{ exercise_external_id: 'ex-1', order: 0, sets: 10 }], plan_name: 'Legs', scheduled_for: rows.find((r) => r.id === id).scheduled_for });
  await new src.RomanAdjustService(db, fakeOf({ readAssignmentPrescription: read }), grantAllEgress()).listForCoach('coach-A', now);
  return { text: texts.join() || 'none', closed: closed.sort().join() || 'none' };
}
async function week(src: any, rows: any[], tz: string, now: Date) {
  const { workouts } = await new src.CopilotService(dbOf(rows, tz, { checkIn: { findFirst: async () => null } }), grantAllEgress()).week(ME, now);
  return `${workouts.done} of ${workouts.total}`;
}
async function copilot(src: any, rows: any[], tz: string, now: Date) {
  const consent = fakeOf<any>({ grantedScopesByClient: async () => new Map([[ME, new Set([ConsentScope.FITNESS_WORKOUTS])]]) });
  const ctx = { identity: { timezone: tz }, coach: {}, weight_trend: { points: [] }, plan: null, last_7_days: { days_logged: 0 }, macro_method: {} };
  const facts = await new src.CopilotTurnService(dbOf(rows, tz), consent, grantAllEgress()).facts(ME, ctx, now);
  return {
    list: (src.copilotSection(facts).match(/^S\d+: .*$/gm) ?? []) as string[],
    ask: (name: string, to: string) => {
      const i = facts.sessions.findIndex((s: any) => s.workout === name);
      if (i < 0) return null;
      return src.copilotChange({ kind: 'move_session', session: `S${i + 1}`, to, reason: 'Busy that day.' }, facts, now)?.change ?? null;
    },
  };
}
/** The coach's yes: the real apply handler on the client's own rows. */
async function yes(rows: any[], change: any, now: Date, editTo?: string) {
  const clock_ = jest.spyOn(Date, 'now').mockReturnValue(+now);
  try {
    const prisma = {
      user: { findUnique: async () => ({ role: 'student', coach_id: 'coach-A' }) },
      aiActionDraft: { updateMany: async () => ({ count: 1 }), update: async () => ({}), findUnique: async () => null },
      clientWorkoutAssignment: {
        findFirst: async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null,
        updateMany: async ({ where, data }: any) => { const hit = rows.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
      },
    };
    const m = new ClientPathChangeMaterializer(prisma as any, grantAllEgress(), {} as any);
    const draft: any = { id: 'd1', capability: 'client_path_change', subject_user_id: ME, requester_id: ME, tenant_coach_id: 'coach-A', payload: change };
    if (editTo) draft.payload = await m.edit(draft, { to_at: editTo });
    return (await m.materialize(draft)).status;
  } finally { clock_.mockRestore(); }
}

const [MON, TUE, WED, THU, FRI] = [12, 13, 14, 15, 16].map((d) => `2026-10-${d}`);
const NY = 'America/New_York';
const TIMES = ['00:10', '06:00', '09:00', '16:30', '19:59', '20:00', '20:01', '23:50'];
const days = (more: Record<string, object> = {}, save = (d: string) => new Date(d)) =>
  ([['Mon', MON], ['Tue', TUE], ['Wed', WED]] as const).map(([name, d]) => workout(name, save(d), more[name] ?? {}));

describe('one Tuesday in New York', () => {
  it.each([
    ['Monday done', { Mon: { completed_at: clock(MON, '18:00', NY) } }],
    ['Monday missed', {}],
    ['Monday and Tuesday done', { Mon: { completed_at: clock(MON, '18:00', NY) }, Tue: { completed_at: clock(TUE, '00:05', NY) } }],
  ])('%s: today, next, missed, the week, the proposal', async (how, more) => {
    const bad: string[] = [];
    for (const time of TIMES) {
      const now = clock(TUE, time, NY);
      const rows = days(more as any);
      const phone = train(rows, NY, now);
      for (const x of ['main', 'head']) {
        const r = await roman(S[x], rows, NY, now);
        const h = await history(S[x], rows, NY, now, MON, TUE);
        const p = await propose(S[x], rows, NY, now);
        const got = { today: r.today, next: r.next, missed: h.filter((e) => e.kind === 'workout_missed').map((e) => `${e.plan_name} ${e.date}${e.time ? ` ${e.time}` : ''}`).join() || 'none', week: await week(S[x], rows, NY, now), proposal: p.text, closed: p.closed, adherence: r.adherence };
        say(`NY ${how} ${time} ${x}: ${JSON.stringify(got)} | Train ${JSON.stringify(phone)}`);
        if (x === 'main') continue;
        const day: any = { Mon: MON, Tue: TUE, Wed: WED };
        const full: any = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday' };
        const want = { today: phone.today === 'none' ? 'none' : `${phone.today} ${day[phone.today]}`, next: phone.next === 'none' ? 'none' : `${phone.next} ${day[phone.next]}`, missed: phone.missed, week: phone.week };
        const first = phone.featured.split(' ')[0];
        if (JSON.stringify({ ...got, proposal: 0, closed: 0, adherence: 0 }) !== JSON.stringify({ ...want, proposal: 0, closed: 0, adherence: 0 })) bad.push(`${time} ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
        if (got.proposal !== `${first}: ${full[first]}'s Legs`) bad.push(`${time} proposal ${got.proposal}`);
        if (/Tue|Wed/.test(got.closed.replace(how === 'Monday and Tuesday done' ? 'Tue' : '-', ''))) bad.push(`${time} closed ${got.closed}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('Tuesday to Thursday, from the question to the plan, and Roman asked again on each day', async () => {
    const bad: string[] = [];
    for (const time of ['09:00', '19:30', '20:30', '23:50']) for (const x of ['main', 'head']) for (const edit of [false, true]) {
      const now = clock(TUE, time, NY);
      const rows = days({ Mon: { completed_at: clock(MON, '18:00', NY) } });
      const c = await copilot(S[x], rows, NY, now);
      const change = c.ask('Tue', THU);
      if (!change) { say(`MOVE ${time} ${x}: no change; list ${JSON.stringify(c.list)}`); if (x === 'head') bad.push(`${time} no change`); continue; }
      const later = new Date(Date.parse(change.to_at) + DAY).toISOString(); // the coach's "Later day" (PathChangeDraftCard: toAt + days * DAY)
      const status = await yes(rows, change, now, edit ? later : undefined);
      const moved = rows.find((r) => r.name === 'Tue');
      const plan = assignmentDay(moved, NY);
      const after = [] as string[];
      for (const d of [TUE, WED, THU, FRI]) { const t = clock(d, '09:00', NY); const r = await roman(S[x], rows, NY, t); after.push(`${d.slice(8)}: today ${r.today}, next ${r.next}, Train ${train(rows, NY, t).featured}`); }
      say(`MOVE ${time} ${x}${edit ? ' coach picks one day later' : ''}: list ${JSON.stringify(c.list)}; card from ${shortDay(change.from_at, NY)} to ${shortDay(edit ? later : change.to_at, NY)}; ${status}; saved ${moved.scheduled_for.toISOString()}; Train ${plan}; ${after.join(' / ')}`);
      const want = edit ? FRI : THU;
      if (x === 'head' && (plan !== want || shortDay(edit ? later : change.to_at, NY) !== shortDay(`${want}T12:00Z`, 'UTC'))) bad.push(`${time} ${edit} ${plan}`);
    }
    expect(bad).toEqual([]);
  });
});

const ZONES = ['America/Los_Angeles', NY, 'Europe/London', 'Asia/Kolkata', 'Asia/Tokyo', 'Pacific/Auckland'];
describe('main beside the change', () => {
  const answers = async (x: string, rows: any[], tz: string, now: Date, today: string) => {
    const c = await copilot(S[x], rows, tz, now);
    const moves = [1, 2, 4].map((d) => { const g = c.ask('d0', plus(today, d)); return g ? g.to_at : 'no'; });
    const h = await history(S[x], rows, tz, now, plus(today, -7), today);
    const p = await propose(S[x], rows, tz, now);
    return { roman: await roman(S[x], rows, tz, now), history: h.map((e) => JSON.stringify(e)), week: await week(S[x], rows, tz, now), proposal: p, list: c.list, moves } as Record<string, any>;
  };
  it.each(ZONES)('%s: program days (12:00 UTC) and real evenings answer the same; plain dates listed', async (tz) => {
    const same: string[] = []; let asked = 0; const plain = new Map<string, number>();
    for (const today of [TUE, '2026-11-01']) for (const time of ['00:10', '09:00', '16:30', '23:50']) for (const saved of ['12:00', 'evening', 'plain']) {
      const now = clock(today, time, tz);
      const save = (d: string) => (saved === '12:00' ? new Date(`${d}T12:00Z`) : saved === 'evening' ? clock(d, '19:00', tz) : new Date(d));
      const rows = [-9, -8, -6, -4, -3, -2, -1, 0, 1, 2, 3, 5, 7, 8, 14, 15].map((d) => workout(`d${d}`, save(plus(today, d)), [-9, -6, -3].includes(d) ? { completed_at: clock(plus(today, d), '20:00', tz) } : {}));
      const [a, b] = [await answers('main', rows, tz, now, today), await answers('head', rows, tz, now, today)];
      for (const k of Object.keys(a)) for (const kk of Array.isArray(a[k]) || typeof a[k] === 'string' ? [null] : Object.keys(a[k])) {
        asked++;
        const [u, v] = kk === null ? [a[k], b[k]] : [a[k][kk], b[k][kk]];
        if (JSON.stringify(u) === JSON.stringify(v)) continue;
        const key = `${saved} ${k}${kk ? `.${kk}` : ''}`;
        if (saved === 'plain') plain.set(key, (plain.get(key) ?? 0) + 1);
        else same.push(`${today} ${time} ${key}: ${JSON.stringify(u)} -> ${JSON.stringify(v)}`);
        if (saved === 'plain' && !/York|Angeles/.test(tz) && plain.get(key) === 1) say(`DIFF ${tz} ${today} ${time} ${key}: ${JSON.stringify(u).slice(0, 420)} -> ${JSON.stringify(v).slice(0, 420)}`);
      }
    }
    say(`SAME ${tz}: ${asked} asked, program days and evenings changed: ${same.length}; plain dates changed: ${JSON.stringify([...plain])}`);
    same.slice(0, 6).forEach((s) => say(`CHANGED ${tz} ${s.slice(0, 700)}`));
    expect(same.filter((s) => s.startsWith(TUE))).toEqual([]);
  });

  it('the days a move can go to: every hour of a Tuesday, two days back to seven ahead', async () => {
    for (const tz of ZONES) for (const saved of ['plain', '12:00']) for (const x of ['main', 'head']) {
      const right: Record<number, string> = {}; const wrong: Record<number, string> = {};
      for (let h = 0; h < 24; h++) {
        const now = clock(TUE, `${String(h).padStart(2, '0')}:30`, tz);
        const row = workout('Tue', saved === 'plain' ? new Date(TUE) : new Date(`${TUE}T12:00Z`));
        const c = await copilot(S[x], [row], tz, now);
        for (const d of [-2, -1, 1, 2, 5, 6, 7]) {
          const g = c.ask('Tue', plus(TUE, d));
          const on = g ? assignmentDay({ scheduled_for: new Date(g.to_at) }, tz) : null;
          const card = g ? dateIn(new Date(g.to_at), tz) : null;
          const ok = on === plus(TUE, d) && card === on;
          right[d] = (right[d] ?? '') + (ok ? 'x' : '.');
          wrong[d] = (wrong[d] ?? '') + (g && !ok ? 'w' : '.');
        }
      }
      for (const d of [-2, -1, 1, 6, 7]) say(`WINDOW ${tz} ${saved} ${x} ${d > 0 ? '+' : ''}${d}: right by hour ${right[d]} wrong ${wrong[d]}`);
    }
  });

  it('a workout the client left out this morning', async () => {
    const now = clock(TUE, '09:00', NY);
    for (const saved of ['plain', '12:00']) for (const x of ['main', 'head']) {
      const rows = days({ Mon: { completed_at: clock(MON, '18:00', NY) }, Tue: { skipped_at: clock(TUE, '08:00', NY) } }, (d) => new Date(saved === 'plain' ? d : `${d}T12:00Z`));
      const r = await roman(S[x], rows, NY, now);
      const c = await copilot(S[x], rows, NY, now);
      say(`LEFT OUT ${saved} ${x}: Roman today ${r.today}, next ${r.next}; Copilot ${JSON.stringify(c.list)}; proposal ${(await propose(S[x], rows, NY, now)).text}; Train ${JSON.stringify(train(rows, NY, now))}`);
    }
  });
});

describe('the timeline at the edges', () => {
  const EDGE: [string, string][] = [['Pacific/Kiritimati', TUE], ['Pacific/Chatham', TUE], ['Pacific/Pago_Pago', TUE], ['America/Santiago', '2026-09-08'], ['Asia/Kathmandu', TUE], ['Pacific/Auckland', '2026-07-14']];
  it.each(EDGE)('%s: a cut read, pages of three: every event once and none lost', async (tz, today) => {
    const list = Array.from({ length: 30 }, (_, i) => plus(today, i - 30));
    const open = list.map((d) => workout(d, new Date(d)));
    const noon = list.map((d) => workout(`n${d}`, new Date(`${d}T12:00Z`)));
    const done = Array.from({ length: 1100 }, (_, i) => workout(`x${i}`, clock(list[i % 30], '08:00', tz), { completed_at: new Date(0) }));
    const water = list.flatMap((d) => ['00:01', '05:00', '23:30'].map((t) => ({ id: `w ${d} ${t}`, user_id: ME, logged_at: clock(d, t, tz), amount_ml: 100, amount_oz: 3 })));
    const rows = [...open, ...noon, ...done];
    const db = dbOf(rows, tz, { waterLog: table(water) });
    const reader = new S.head.RomanTimelineReader(db, grantAllEgress());
    const [from, to] = [list[0], today].map((d) => clock(d, '00:00', tz));
    const now = clock(today, '00:05', tz);
    const seen: string[] = []; let cursor: any; let pages = 0; let cut = 0; const when: number[] = [];
    do {
      const page: any = await reader.read(ME, { from, to, now, limit: 3, cursor, kinds: ['workout_done', 'workout_missed', 'water'] });
      seen.push(...page.events.map((e: any) => e.source.id)); when.push(...page.events.map((e: any) => Date.parse(e.at)));
      cursor = page.next_cursor; pages++; if (page.truncated.length) cut++;
    } while (cursor && pages < 400);
    const want = [...open, ...noon].filter((r) => { const d = assignmentDay(r, tz); return d >= list[0] && d < today; }).map((r) => r.id).concat(water.map((w) => w.id));
    say(`EDGE ${tz}: ${pages} pages, ${cut} cut, ${seen.length} events, ${new Set(seen).size} different, wanted ${want.length}; in order ${when.every((t, i) => i === 0 || t >= when[i - 1])}`);
    expect([...seen].sort()).toEqual([...want].sort());
  });

  it('the time of day in the history tool', async () => {
    const show = async (tz: string, day: string, save: Date, more: object = {}, kinds = ['workout_missed']) => {
      for (const x of ['main', 'head']) say(`TIME ${tz} ${save.toISOString()} ${x}: ${JSON.stringify(await history(S[x], [workout('W', save)], tz, clock(plus(day, 3), '09:00', tz), plus(day, -1), plus(day, 2), more, kinds))}`);
    };
    await show('America/Santiago', '2026-09-06', new Date('2026-09-06'));
    await show('Asia/Tokyo', TUE, new Date(TUE));
    await show(NY, TUE, clock(TUE, '19:00', NY));
    await show('Pacific/Auckland', '2026-07-14', new Date('2026-07-14T12:00Z'));
    await show(NY, TUE, clock(TUE, '19:00', NY), { waterLog: table([{ id: 'w', user_id: ME, logged_at: clock(TUE, '00:00', NY), amount_ml: 100, amount_oz: 3 }]) }, ['water']);
  });
});
