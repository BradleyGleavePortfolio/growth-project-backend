// @ts-nocheck
// ROMAN-WHICH-DAY-BE: Roman, the Copilot and the proposals to the coach name the same day for a workout as the client's
// own Train page. The expected day is the phone's rule, written out by hand here; it never comes from the server's own.
import 'reflect-metadata';
import { ConsentScope, type ConsentService } from '../src/consent/consent.service';
import { CopilotTurnService, copilotChange, copilotSection } from '../src/copilot/copilot-turn';
import { CopilotService } from '../src/copilot/copilot.service';
import { RomanClientContextService } from '../src/roman/context/roman-client-context.service';
import type { RomanClientContext } from '../src/roman/context/roman-client-context.types';
import { RomanTimelineReader } from '../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../src/roman/tools/roman-read-tools';
import { RomanAdjustService } from '../src/roman-adjust/roman-adjust.service';
import type { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from './ai-egress/ai-egress.fakes';
import { ClientPathChangeMaterializer } from '../src/ai/gateway/materialisers/client-path-change.materialiser';
import * as personas from './roman/fixtures/roman-personas';

jest.mock('../src/roman/context/roman-client-context.service', () => jest.requireActual('../src/roman/context/roman-client-context.service.old'));
jest.mock('../src/roman/memory/roman-timeline.reader', () => jest.requireActual('../src/roman/memory/roman-timeline.reader.old'));
jest.mock('../src/roman/tools/roman-read-tools', () => jest.requireActual('../src/roman/tools/roman-read-tools.old'));
jest.mock('../src/roman-adjust/roman-adjust.service', () => jest.requireActual('../src/roman-adjust/roman-adjust.service.old'));
jest.mock('../src/copilot/copilot.service', () => jest.requireActual('../src/copilot/copilot.service.old'));
jest.mock('../src/copilot/copilot-turn', () => jest.requireActual('../src/copilot/copilot-turn.old'));
jest.setTimeout(60_000);
const { P1: ME, matches } = personas;
const DAY = 86_400_000;
const [LA, NY, TOKYO] = ['America/Los_Angeles', 'America/New_York', 'Asia/Tokyo'];
const ZONES = [LA, NY, 'Europe/London', 'Asia/Kolkata', TOKYO, 'Pacific/Auckland'];
const [MON, TUE, WED] = ['2026-10-12', '2026-10-13', '2026-10-14'];
/** The Sundays the clock changes in 2026: in the US, in London, in Auckland. */
const CHANGES = '2026-03-08 2026-11-01 2026-03-29 2026-10-25 2026-04-05 2026-09-27'.split(' ');

// The phone, by hand. A formatter is dear, so each is made once; `shown` reads "2026-10-13 09:00:00".
const STYLE = { dateStyle: 'short', timeStyle: 'medium' } as const;
const FORMAT = ZONES.map((timeZone) => new Intl.DateTimeFormat('sv-SE', { ...STYLE, timeZone }));
const shown = (at: Date, tz: string) => FORMAT[ZONES.indexOf(tz)].format(at);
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
const GB = { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' } as const;
const SHORT = new Intl.DateTimeFormat('en-GB', GB);
const label = (day: string) => SHORT.format(new Date(day)); // "Tue 13 Oct"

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

const WHICH = 'BEFORE';

const NAME: Record<string, string> = { '2026-10-12': 'Mon workout', '2026-10-13': 'Tue workout', '2026-10-14': 'Wed workout', '2026-10-16': 'Fri workout', '2026-10-19': 'next Mon workout' };
it('story', async () => {
  const days = Object.keys(NAME);
  const lines: string[] = [];
  for (const time of ['00:10', '09:00', '16:30', '19:30', '23:50']) {
    const now = clock(TUE, time, NY);
    const rows = days.map((day) => workout(NAME[day], new Date(day), day === MON ? clock(MON, '18:00', NY) : null));
    const open = byDay(rows, NY).filter((r) => !r.completed_at);
    const train = open.filter((r) => r.day === TUE).map((r) => r.id).join();
    const { plan } = await romanView(rows, NY, now);
    const s = (x: any) => (x ? `${x.name}, ${x.date}` : 'none');
    const { events } = await timeline(rows, NY).read({ from: clock('2026-10-10', '00:00', NY), to: clock('2026-10-15', '00:00', NY), now });
    const missed = events.filter((e) => e.kind === 'workout_missed').map((e) => `${e.facts.plan_name} on ${e.local_date}`).join() || 'none';
    const p = await proposals(rows.filter((r) => !r.completed_at), NY, now);
    lines.push(`STORY | ${time} | ${train} | ${s(plan?.today_session)} | ${s(plan?.next_session)} | ${missed} | ${p.next || 'none'} ; closed ${p.closed.join() || 'none'} | ${await week(rows, NY, now)} |`);
  }
  for (const [saved, at] of [['plain date', new Date(TUE)], ['real 18:30', clock(TUE, '18:30', NY)], ['12:00 UTC', new Date(`${TUE}T12:00Z`)]] as const) {
    const now = clock(TUE, '09:00', NY);
    const row: any = { ...workout('Legs', at), id: '33333333-3333-4333-8333-333333333333' };
    const { listed, move } = await copilot([workout('Legs', at)], NY, now);
    const to = move(1, WED);
    const db = dbOf([], NY, {
      aiActionDraft: { updateMany: async () => ({ count: 1 }), update: async () => ({}) },
      clientWorkoutAssignment: { updateMany: async ({ where, data }: any) => (matches(row, where) ? Object.assign(row, data) && { count: 1 } : { count: 0 }) },
    });
    const real = jest.spyOn(Date, 'now').mockReturnValue(+now);
    const payload = { kind: 'move_session', assignment_id: row.id, workout: 'Legs', from_at: at.toISOString(), to_at: to!.toISOString(), sources: [] };
    const draft: any = { id: 'd', requester_id: ME, subject_user_id: ME, tenant_coach_id: 'coach-A', payload };
    await new ClientPathChangeMaterializer(db as any, grantAllEgress(), {} as any).materialize(draft);
    real.mockRestore();
    lines.push(`MOVE | ${saved} | listed ${listed.join()} | asked ${WED} | card ${label(dateIn(to!, NY))} | stored ${row.scheduled_for.toISOString()} | plan ${trainDay(row.scheduled_for, NY)} |`);
  }
  // A follow-up of the order: a workout the client left out is still named as today's.
  const skipped = { ...workout('Left out', new Date(TUE)), skipped_at: clock(TUE, '08:00', NY) };
  const { plan } = await romanView([skipped], NY, clock(TUE, '09:00', NY));
  lines.push(`SKIPPED | today is ${plan?.today_session?.name ?? 'none'}`);
  process.stdout.write('\n' + lines.map((l) => `${WHICH} ${l}`).join('\n') + '\n');
});
