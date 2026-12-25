// ROMAN-WHICH-DAY-BE: Roman, the Copilot and the proposals to the coach name the same day for a workout as the client's
// own Train page. The expected day is the phone's rule, written out by hand here; it never comes from the server's own.
import 'reflect-metadata';
jest.mock('../src/roman/memory/roman-timeline.types', () => {
  const real = jest.requireActual('../src/roman/memory/roman-timeline.types');
  return { ...real, ROMAN_TIMELINE_LIMITS: { ...real.ROMAN_TIMELINE_LIMITS, rows_per_source: 24 } };
});
import { ConsentScope, type ConsentService } from '../src/consent/consent.service';
import { CopilotTurnService, copilotChange, copilotSection } from '../src/copilot/copilot-turn';
import { CopilotService } from '../src/copilot/copilot.service';
import { localDayStart, RomanClientContextService } from '../src/roman/context/roman-client-context.service';
import { RomanTimelineReader as ReaderMain } from '../src/roman/memory/roman-timeline.reader-main';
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
const ALL = [...ZONES, 'Pacific/Chatham', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Etc/GMT+12', 'America/St_Johns', 'Pacific/Norfolk', 'Australia/Lord_Howe', 'Asia/Kathmandu'];
const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
type Reader = { read: RomanTimelineReader['read'] };
async function walk(reader: Reader, from: Date, to: Date, now: Date, limit: number) {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page: Awaited<ReturnType<RomanTimelineReader['read']>> = await reader.read(ME, { from, to, now, limit, cursor, kinds: ['workout_done', 'workout_missed'] });
    ids.push(...page.events.map((e) => e.source.id));
    cursor = page.next_cursor;
    if (++pages > 400) throw new Error('no end');
  } while (cursor);
  return ids;
}
it.each(ALL)('LS C: %s, 24 rows a read: every event once, page by page and window by window', async (tz) => {
  const r = rng(tz.length * 104729 + 7);
  const bad: string[] = [];
  let [events, mainLost] = [0, 0];
  for (let i = 0; i < 40; i++) {
    const today = [TUE, ...CHANGES][i % 7];
    const now = new Date(+localDayStart(today, tz) + Math.floor(r() * 96) * 900_000 - (i % 3 === 0 ? 1 : 0));
    const first = plus(today, -29);
    const rows: Workout[] = [];
    for (let n = -31; n <= 2; n++) {
      for (let k = 0; k < 3; k++) {
        if (r() < 0.2) continue;
        const day = plus(today, n);
        const kinds = [new Date(day), new Date(`${day}T12:00Z`), clock(day, '19:00', tz), clock(day, '23:59', tz), new Date(Date.parse(day) + 1), new Date(Date.parse(day) - 1), localDayStart(day, tz)];
        const at = kinds[Math.floor(r() * 7)];
        // Done at any time from the start of its own day (a plain date) or later than its moment.
        const own = isPlain(at) ? +localDayStart(trainDay(at, tz), tz) : +at;
        const end = r() < 0.35 ? new Date(own + Math.floor(r() * 3 * DAY)) : null;
        rows.push(workout(`${day}-${k}-${rows.length}`, at, end && end < now ? end : null));
      }
    }
    const [from, to] = [localDayStart(first, tz), localDayStart(plus(today, 1), tz)];
    const where = (x: Workout) => x.completed_at ?? (isPlain(x.scheduled_for) ? localDayStart(ymd(x.scheduled_for), tz) : x.scheduled_for);
    const want = rows
      .filter((x) => x.completed_at || trainDay(x.scheduled_for, tz) < dateIn(now, tz))
      .filter((x) => where(x) >= from && where(x) < to)
      .map((x) => x.id)
      .sort();
    events += want.length;
    const db = dbOf(rows, tz);
    const reader = new RomanTimelineReader(db, grantAllEgress());
    const main = new ReaderMain(db, grantAllEgress());
    const limit = 1 + Math.floor(r() * 9);
    const got = await walk(reader, from, to, now, limit);
    const mid = new Date(+from + Math.floor(r() * 29 * 96) * 900_000);
    const two = [...(await walk(reader, from, mid, now, limit)), ...(await walk(reader, mid, to, now, limit))];
    for (const [what, ids] of [['pages', got], ['two windows', two]] as const) {
      const [a, b] = [[...ids].sort().join(), want.join()];
      if (a !== b) bad.push(`#${i} ${what}: got ${ids.length} (${new Set(ids).size} once) want ${want.length}; missing ${want.filter((x) => !ids.includes(x)).slice(0, 3)}; extra ${ids.filter((x) => !want.includes(x)).slice(0, 3)}`);
    }
    const old = await walk(main, from, to, now, limit);
    mainLost += rows.filter((x) => x.completed_at && where(x) >= from && where(x) < to && !old.includes(x.id)).length;
  }
  say(`${tz} timeline: ${events} events, wrong walks ${bad.length} of 80, done ones lost on main ${mainLost}. ${bad[0] ?? ''}`);
  expect(bad).toEqual([]);
});
