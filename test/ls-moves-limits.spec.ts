// ROMAN-WHICH-DAY-BE: Roman, the Copilot and the proposals to the coach name the same day for a workout as the client's
// own Train page. The expected day is the phone's rule, written out by hand here; it never comes from the server's own.
import 'reflect-metadata';
import { ConsentScope, type ConsentService } from '../src/consent/consent.service';
import { CopilotTurnService, copilotChange, copilotSection } from '../src/copilot/copilot-turn';
import { CopilotService } from '../src/copilot/copilot.service';
import { localDayStart, RomanClientContextService } from '../src/roman/context/roman-client-context.service';
import { copilotChange as changeMain, CopilotTurnService as TurnMain } from '../src/copilot/copilot-turn-main';
import type { RomanClientContext } from '../src/roman/context/roman-client-context.types';
import { RomanTimelineReader } from '../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../src/roman/tools/roman-read-tools';
import { RomanAdjustService } from '../src/roman-adjust/roman-adjust.service';
import type { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from './ai-egress/ai-egress.fakes';
import * as personas from './roman/fixtures/roman-personas';

/** The server makes a formatter a call, and each holds 28 KB outside the heap: here each is made once. */
const { DateTimeFormat } = Intl;
const made: Record<string, Intl.DateTimeFormat> = {};
function once(...how: ConstructorParameters<typeof DateTimeFormat>) {
  return (made[JSON.stringify(how)] ??= new DateTimeFormat(...how));
}
Object.assign(Intl, { DateTimeFormat: once });
const { P1: ME, matches } = personas;
const DAY = 86_400_000;
const [LA, NY, TOKYO] = ['America/Los_Angeles', 'America/New_York', 'Asia/Tokyo'];
const ZONES = [LA, NY, 'Europe/London', 'Asia/Kolkata', TOKYO, 'Pacific/Auckland'];
const [MON, TUE, WED] = ['2026-10-12', '2026-10-13', '2026-10-14'];
const CHANGES = '2026-03-08 2026-11-01 2026-03-29 2026-10-25 2026-04-05 2026-09-27'.split(' '); // US, London, Auckland

const STYLE = { dateStyle: 'short', timeStyle: 'medium' } as const; // "2026-10-13 09:00:00"
const shown = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat('sv-SE', { ...STYLE, timeZone }).format(at);
const ymd = (at: Date) => at.toISOString().slice(0, 10);
const plus = (day: string, n: number) => ymd(new Date(Date.parse(day) + n * DAY));
const dateIn = (at: Date, tz: string) => shown(at, tz).slice(0, 10);
const isPlain = (at: Date) => at.toISOString().endsWith('T00:00:00.000Z');
/** assignmentDay (the phone's src/utils/workout/workoutDay.ts at its main 25db9a8d): the day Train shows. */
const trainDay = (at: Date, tz: string) => (isPlain(at) ? ymd(at) : dateIn(at, tz));
/** The moment the client's clock shows this day and time. */
function clock(day: string, time: string, tz: string): Date {
  const want = Date.parse(`${day}T${time}:00Z`);
  let t = want;
  for (const _ of [1, 2, 3]) t += want - Date.parse(`${shown(new Date(t), tz).replace(' ', 'T')}Z`);
  return new Date(t);
}
const GB = { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' } as const; // "Tue 13 Oct"
const label = (day: string) => new Intl.DateTimeFormat('en-GB', GB).format(new Date(day));

type Row = Record<string, unknown>;
type Workout = Row & { id: string; scheduled_for: Date; completed_at: Date | null };
const workout = (id: string, scheduled_for: Date, completed_at: Date | null = null): Workout => ({
  ...{ id, client_id: ME, assigned_by_coach_id: 'coach-A', scheduled_for, completed_at },
  ...{ started_at: null, skipped_at: null, post_rpe: null, post_notes: null },
  snapshot: { plan_name: id, plan_type: 'strength', exercises_json: [] },
  workout_plan: { name: id, type: 'strength', program: null, exercises: [] },
});
/** How a workout is saved: a coach's plain date, a program's 12:00 UTC, a real evening; or all of these, one plain date more. */
const SAVED = ['plain date', '12:00 UTC', 'real evening', 'all'];
type Case = { tz: string; today: string; now: Date; saved: string };
/** Workouts for the days so many away from today, each named by the day meant and a letter. */
const planned = ({ tz, today, saved }: Omit<Case, 'now'>, away: number[], done: number[] = []) =>
  away.flatMap((n) => {
    const day = plus(today, n);
    const all = [new Date(day), new Date(`${day}T12:00Z`), clock(day, '19:00', tz), new Date(day)];
    const end = done.includes(n) ? clock(day, '20:00', tz) : null;
    const saves = saved === 'all' ? all : [all[SAVED.indexOf(saved)]];
    return saves.map((at, i) => workout(`${day}${'abcd'[i]}`, at, end));
  });
/** What Train shows: the workouts by day, then moment, then id. */
const byDay = (rows: Workout[], tz: string) =>
  rows
    .map((r) => ({ ...r, at: r.scheduled_for, day: trainDay(r.scheduled_for, tz) }))
    .sort((a, b) => a.day.localeCompare(b.day) || +a.at - +b.at || a.id.localeCompare(b.id));
const named = (r?: { id: string; day: string }) => (r ? `${r.id} ${r.day}` : null);

type Find = { where?: Row; orderBy?: object | object[]; take?: number };
/** A table that keeps the where, the order and the cap it is asked for; what no order tells apart comes the wrong way round. */
const table = (rows: Row[]) => ({
  findMany: async ({ where, orderBy, take }: Find) => {
    const text = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    const order = [orderBy ?? []].flat().flatMap(Object.entries);
    const found = rows.filter((r) => matches(r, where));
    if (order[0]?.[1] === 'asc') found.reverse();
    for (const [key, way] of order.reverse()) {
      found.sort((x, y) => text(x[key]).localeCompare(text(y[key])) * (way === 'asc' ? 1 : -1));
    }
    return found.slice(0, take ?? found.length);
  },
});
function dbOf(rows: Workout[], tz: string, more: object = {}) {
  const db = personas.makePersonaDb();
  db.raw.users = db.raw.users.map((u) => ({ ...u, notification_prefs: { timezone: tz } }));
  db.raw.workoutSessions = [];
  return Object.assign(db.prisma, { clientWorkoutAssignment: table(rows), ...more });
}

/** 1. Roman's view of the client. */
async function romanView(rows: Workout[], tz: string, now: Date) {
  const intake = new personas.FakeSafetyIntakeSource();
  const view = new RomanClientContextService(dbOf(rows, tz), intake, grantAllEgress());
  const { context } = await view.build({ id: ME, role: 'student' }, now);
  return { plan: context.plan, truncated: context.data_quality.truncated };
}
/** 2. Roman's timeline, with the water and the food a test adds. */
function timeline(rows: Workout[], tz: string, water: Row[] = [], food: Row[] = []) {
  const db = dbOf(rows, tz, { waterLog: table(water), loggedFoodEntry: table(food) });
  const reader = new RomanTimelineReader(db, grantAllEgress());
  const kinds = ['workout_done', 'workout_missed', 'water', 'food_day'] as const;
  type Page = { from: Date; to: Date; now: Date; limit?: number; cursor?: string | null };
  const read = (page: Page) => reader.read(ME, { ...page, kinds });
  /** The ids from a cursor to the end, page by page. */
  const rest = async (page: Page): Promise<string[]> => {
    const { events, next_cursor: cursor } = await read(page);
    const ids = events.map((e) => e.source.id);
    return cursor ? [...ids, ...(await rest({ ...page, cursor }))] : ids;
  };
  return { read, rest, tools: new RomanReadToolbox(db, reader) };
}
/** 3. The workout a proposal is made for, and the waiting ones that are closed, for a client whose recovery dipped. */
async function proposals(rows: Workout[], tz: string, now: Date) {
  const [made, closed]: string[][] = [[], []];
  const samples = Array.from({ length: 24 }, (_, i) => {
    const at = new Date(`${plus(dateIn(now, tz), -(i >> 1))}T10:00Z`); // that day in every zone here
    const [metric, dipped, usual] = i % 2 ? ['HRV_MS', 46, 60] : ['RESTING_HEART_RATE_BPM', 61, 55];
    return { user_id: ME, metric, value: i < 6 ? dipped : usual, start_at: at, end_at: at };
  });
  const client = { id: ME, name: 'Maya Lopez', notification_prefs: { timezone: tz } };
  const waiting = rows.map((r) => ({ id: r.id, assignment: { ...r, client } }));
  const db = dbOf(rows, tz, {
    user: { findMany: async () => [client] },
    wearableSample: table(samples),
    workoutAdjustmentProposal: {
      findUnique: async () => null,
      findMany: async ({ where }: { where: Row }) => (where.OR ? [] : waiting),
      create: async ({ data }: { data: Record<string, string> }) => {
        made.push(`${data.assignment_id} ${/trimming (\w{3})\w*day's/.exec(data.roman_text)?.[1]}`);
        return { id: 'new' };
      },
      updateMany: async ({ where }: { where: Row }) => ({ count: closed.push(String(where.id)) }),
    },
    workoutAdjustmentEvent: { create: async () => ({}) },
  });
  const read = async (_tx: object, id: string) => ({
    ...{ ok: true, exercises: [{ exercise_external_id: 'ex-1', order: 0, sets: 10 }] },
    ...{ plan_name: 'Legs', scheduled_for: rows.find((r) => r.id === id)?.scheduled_for },
  });
  const builder = fakeOf<WorkoutBuilderService>({ readAssignmentPrescription: read });
  await new RomanAdjustService(db, builder, grantAllEgress()).listForCoach('coach-A', now);
  return { next: made.join(), closed: closed.sort() };
}
/** 4. The Copilot's "done of planned" this week. */
async function week(rows: Workout[], tz: string, now: Date) {
  const db = dbOf(rows, tz, { checkIn: { findFirst: async () => null } });
  const { workouts } = await new CopilotService(db, grantAllEgress()).week(ME, now);
  return `${workouts.done} of ${workouts.total}`;
}
/** 5. The sessions the Copilot lists as "can move", and the moment a move of one of them is saved with. */
async function copilot(rows: Workout[], tz: string, now: Date) {
  const shares = new Map([[ME, new Set([ConsentScope.FITNESS_WORKOUTS])]]);
  const consent = fakeOf<ConsentService>({ grantedScopesByClient: async () => shares });
  const ctx = fakeOf<RomanClientContext>({
    ...{ identity: { timezone: tz }, coach: {}, weight_trend: { points: [] }, plan: null },
    ...{ last_7_days: { days_logged: 0 }, macro_method: {} },
  });
  const turn = new CopilotTurnService(dbOf(rows, tz), consent, grantAllEgress());
  const facts = await turn.facts(ME, ctx, now);
  const id = '33333333-3333-4333-8333-333333333333';
  const sessions = facts.sessions.map((s) => ({ ...s, assignment_id: id }));
  const move = (n: number, to: string) => {
    const asked = { kind: 'move_session', session: `S${n}`, to, reason: 'Busy that day.' };
    const change = copilotChange(asked, { ...facts, sessions }, now)?.change;
    return change?.kind === 'move_session' ? new Date(change.to_at) : null;
  };
  return { listed: copilotSection(facts).match(/^S\d: .*$/gm) ?? [], move };
}


const say = (s: string) => console.log(`\u25cf ${s}`);
const ALL = [...ZONES, 'Pacific/Chatham', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Etc/GMT+12', 'America/St_Johns', 'Pacific/Norfolk', 'Australia/Sydney', 'America/Chicago', 'America/Denver'];
async function both(rows: Workout[], tz: string, now: Date) {
  const shares = new Map([[ME, new Set([ConsentScope.FITNESS_WORKOUTS])]]);
  const consent = fakeOf<ConsentService>({ grantedScopesByClient: async () => shares });
  const ctx = fakeOf<RomanClientContext>({
    ...{ identity: { timezone: tz }, coach: {}, weight_trend: { points: [] }, plan: null },
    ...{ last_7_days: { days_logged: 0 }, macro_method: {} },
  });
  const id = '33333333-3333-4333-8333-333333333333';
  const one = async (Turn: typeof CopilotTurnService | typeof TurnMain, change: typeof copilotChange) => {
    const facts = await new Turn(dbOf(rows, tz), consent, grantAllEgress()).facts(ME, ctx, now);
    const sessions = facts.sessions.map((s) => ({ ...s, assignment_id: id }));
    return (to: string) => {
      const c = change({ kind: 'move_session', session: 'S1', to, reason: 'r' }, { ...facts, sessions }, now)?.change;
      return c?.kind === 'move_session' ? new Date(c.to_at) : null;
    };
  };
  return { now_: await one(CopilotTurnService, copilotChange), main: await one(TurnMain, changeMain) };
}

describe('LS B: where a move lands', () => {
  it.each(ALL)('%s: every day from yesterday to a week ahead, from every hour', async (tz) => {
    const bad: string[] = [];
    const lost: Record<string, string[]> = {};
    let asked = 0;
    for (const today of [TUE, ...CHANGES]) {
      for (let h = 0; h < 24; h++) {
        const now = new Date(+localDayStart(today, tz) + h * 3_600_000);
        if (dateIn(now, tz) !== today) continue;
        for (const [saved, at] of [['plain', new Date(today)], ['noon', new Date(`${today}T12:00Z`)], ['19:00', clock(today, '19:00', tz)], ['23:30', clock(today, '23:30', tz)]] as const) {
          const { now_, main } = await both([workout('w', at)], tz, now);
          const from = trainDay(at, tz);
          for (let n = -1; n <= 7; n++) {
            const to = plus(today, n);
            if (to === from) continue;
            asked++;
            const [a, m] = [now_(to), main(to)];
            if (a && (trainDay(a, tz) !== to || dateIn(a, tz) !== to)) bad.push(`${saved} ${today} ${h}h to ${to}: plan ${trainDay(a, tz)} card ${dateIn(a, tz)}`);
            if (!a) (lost[`${saved} +${n}${m ? (trainDay(m, tz) === to ? ' (main: a card, right day)' : ' (main: a card, wrong day)') : ' (main: none)'}`] ??= []).push(`${today.slice(5)}@${h}`);
          }
        }
      }
    }
    say(`${tz} asked ${asked}, landed on another day ${bad.length}: ${bad[0] ?? ''} ${bad[bad.length - 1] ?? ''}`);
    for (const [k, v] of Object.entries(lost)) {
      const hours = v.filter((x) => x.startsWith('10-13')).map((x) => x.split('@')[1]);
      say(`${tz} no card: ${k}: ${v.length}, on Oct 13 at hours ${hours.join(',')}`);
    }
    expect(bad.filter((x) => x.startsWith('plain') || x.startsWith('19:00'))).toEqual([]);
  });

  it('LS C1: Tokyo and London, 09:00: "move it to the same day next week" gets its card, as on main', async () => {
    for (const tz of [TOKYO, 'Europe/London']) {
      const { now_, main } = await both([workout('w', new Date(TUE))], tz, clock(TUE, '09:00', tz));
      const want = main('2026-10-20');
      expect([tz, want && trainDay(want, tz)]).toEqual([tz, '2026-10-20']);
      const got = now_('2026-10-20');
      expect([tz, got && trainDay(got, tz)]).toEqual([tz, '2026-10-20']);
    }
  });
});

const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

describe('LS D: limits', () => {
  it.each(ALL)('%s: whole is said only when it is, and today and next are always right', async (tz) => {
    const r = rng(tz.length * 7919 + 13);
    let [cut, whole] = [0, 0];
    const bad: string[] = [];
    for (let i = 0; i < 120; i++) {
      const now = new Date(Date.parse(TUE) + Math.floor(r() * 48) * 1_800_000);
      const today = dateIn(now, tz);
      const perDay = 1 + Math.floor(r() * 5);
      const rows: Workout[] = [];
      for (let n = -17; n <= 17; n++) {
        for (let k = 0; k < perDay; k++) {
          if (r() < 0.25) continue;
          const day = plus(today, n);
          const kinds = [new Date(day), new Date(`${day}T12:00Z`), clock(day, '19:00', tz), clock(day, '23:30', tz), clock(day, '00:15', tz)];
          rows.push(workout(`${day}-${k}-${rows.length}`, kinds[Math.floor(r() * 5)], r() < 0.5 && n <= 0 ? new Date(+now - 1000) : null));
        }
      }
      const seen = byDay(rows, tz);
      const past = seen.filter((x) => x.day >= plus(today, -14) && x.day <= today);
      const coming = seen.filter((x) => x.day >= today && x.day <= plus(today, 14));
      const { plan, truncated } = await romanView(rows, tz, now);
      const read = (s?: { name: string; date: string } | null) => (s ? `${s.name} ${s.date}` : null);
      const open = coming.filter((x) => !x.completed_at);
      const note = (what: string, got: unknown, want: unknown) => {
        if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`#${i} per day ${perDay} ${what}: ${JSON.stringify(got)} not ${JSON.stringify(want)}`);
      };
      note('history cut', truncated.includes('plan.history'), past.length > 40);
      note('upcoming cut', truncated.includes('plan.upcoming'), coming.length > 30);
      note('today', read(plan?.today_session), named(open.find((x) => x.day === today)));
      note('next', read(plan?.next_session), named(open.find((x) => x.day > today)));
      note('done', plan?.recent_completions.map(read), past.filter((x) => x.completed_at).slice(-10).map(named));
      if (past.length > 40) cut++;
      else {
        whole++;
        note('adherence', plan?.adherence_14d, { completed: past.filter((x) => x.completed_at).length, scheduled: past.length });
      }
    }
    say(`${tz} limits: whole ${whole}, cut ${cut}, wrong ${bad.length}. ${bad[0] ?? ''}`);
    expect(bad).toEqual([]);
  });
});

describe('LS E, F, G', () => {
  it('an unknown zone reads as Los Angeles in the four places that fall back to it', async () => {
    const now = clock(TUE, '20:30', LA);
    const rows = [MON, TUE, WED, '2026-10-19'].flatMap((d) => [workout(`p${d}`, new Date(d)), workout(`e${d}`, clock(d, '19:00', LA))]);
    for (const zone of ['Mars/Base', '', 'EST5EDT4']) {
      expect((await romanView(rows, zone, now)).plan).toEqual((await romanView(rows, LA, now)).plan);
      expect(await week(rows, zone, now)).toBe(await week(rows, LA, now));
      expect((await copilot(rows, zone, now)).listed).toEqual((await copilot(rows, LA, now)).listed);
      const page = { from: clock(MON, '00:00', LA), to: clock(WED, '00:00', LA), now };
      expect((await timeline(rows, zone).read(page)).events).toEqual((await timeline(rows, LA).read(page)).events);
      expect(typeof (await proposals(rows, zone, now)).next).toBe('string');
    }
  });

  it("another client's rows never come through the wider read", async () => {
    const now = clock(TUE, '09:00', NY);
    const other = [MON, TUE, WED].map((d) => ({ ...workout(`other ${d}`, new Date(d)), client_id: 'someone-else' }));
    expect((await romanView(other, NY, now)).plan).toBeNull();
    expect(await week(other, NY, now)).toBe('0 of 0');
    expect((await copilot(other, NY, now)).listed).toEqual([]);
    const page = { from: clock(MON, '00:00', NY), to: clock(WED, '00:00', NY), now };
    expect((await timeline(other, NY).read(page)).events).toEqual([]);
    expect((await proposals(other, NY, now)).next).toBe('');
  });

  it('G: a workout the client left out today, beside main (follow-up 1)', async () => {
    const now = clock(TUE, '09:00', NY);
    const rows = [workout('left out', new Date(TUE)), workout('Wednesday', new Date(WED))];
    Object.assign(rows[0], { skipped_at: clock(TUE, '08:00', NY) });
    const { plan } = await romanView(rows, NY, now);
    say(`left out: today ${plan?.today_session?.name}, next ${plan?.next_session?.name}`);
    const { listed } = await copilot(rows, NY, now);
    say(`left out: can move ${JSON.stringify(listed)}`);
    say(`left out: proposal ${JSON.stringify(await proposals(rows, NY, now))}`);
  });
  afterAll(() => say(`rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`));
});
