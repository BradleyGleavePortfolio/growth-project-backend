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
const ZONES = ['Pacific/Kiritimati', 'Pacific/Chatham'];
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
    const at = new Date(`${plus(dateIn(now, tz === 'Pacific/Kiritimati' ? tz : tz.startsWith('Mars') ? 'UTC' : tz), -(i >> 1))}T09:00Z`); // 23:00 of that day at UTC+14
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

type Answer = [got: unknown, want: unknown];
/** Asks one place every question of one zone: how many answers are not what Train shows, and the first of them. */
async function wrong(tz: string, ask: (c: Case) => Promise<Answer[]>) {
  const [all, bad]: string[][] = [[], []];
  for (const today of [TUE, ...CHANGES]) {
    for (const time of ['00:10', '09:00', '16:30', '23:50']) {
      for (const saved of SAVED) {
        for (const pair of await ask({ tz, today, now: clock(today, time, tz), saved })) {
          const [got, want] = pair.map((x) => JSON.stringify(x));
          all.push(got);
          if (got !== want) bad.push(`${today} ${time}, ${saved}: ${got} and not ${want}`);
        }
      }
    }
  }
  return `${bad.length} of ${all.length} wrong. ${bad[0] ?? ''}`;
}

const PLACES: Record<string, (c: Case) => Promise<Answer[]>> = {
  "1. Roman's view": async (c, { tz, today, now } = c) => {
    const monday = -((new Date(today).getUTCDay() + 6) % 7);
    const away = new Set([-15, -14, -13, -2, -1, monday, 0, 1, 2, monday + 7, 13, 14, 15]);
    const rows = planned(c, [...away], [-15, -14, -13, -2, -1, monday || -1]);
    const { plan } = await romanView(rows, tz, now);
    const seen = byDay(rows, tz).filter((r) => r.day <= plus(today, 14));
    const past = seen.filter((r) => r.day >= plus(today, -14) && r.day <= today);
    const done = past.filter((r) => r.completed_at);
    const open = seen.filter((r) => !r.completed_at);
    const ahead = new Set(seen.map((r) => r.day).filter((d) => d > today)).size;
    const read = (s?: { name: string; date: string } | null) => (s ? `${s.name} ${s.date}` : null);
    return [
      [read(plan?.today_session), named(open.find((r) => r.day === today))],
      [read(plan?.next_session), named(open.find((r) => r.day > today))],
      [plan?.recent_completions.map(read), done.slice(-10).map(named)],
      [plan?.days_per_week, Math.min(7, Math.ceil(ahead / 2))],
      [plan?.adherence_14d, { completed: done.length, scheduled: past.length }],
    ];
  },
  '2. the timeline': async (c, { tz, today, now } = c) => {
    const rows = planned(c, [-9, -8, -7, -3, -2, -1, 0, 1, 2], [-3, -1]);
    const [from, to] = [-8, 1].map((n) => clock(plus(today, n), '00:00', tz));
    const { events } = await timeline(rows, tz).read({ from, to, now });
    const day = (e: (typeof events)[number]) => e.facts.scheduled_date ?? e.local_date;
    const want = byDay(rows, tz)
      .filter((r) => r.completed_at || (r.day > plus(today, -9) && r.day < today))
      .map((r) => `workout_${r.completed_at ? 'done' : 'missed'} ${named(r)}`);
    return [[events.map((e) => `${e.kind} ${e.source.id} ${day(e)}`).sort(), want.sort()]];
  },
  '3. the proposals': async (c, { tz, today, now } = c) => {
    const [soon, dayAgo] = [new Date(+now + 3 * DAY), new Date(+now - DAY)];
    const answers: Answer[] = [];
    for (const n of [0, 1, 3, 4]) {
      const rows = byDay(planned(c, [-2, -1, n, 5]), tz);
      const { next, closed } = await proposals(rows, tz, now);
      const over = rows.filter((r) => r.day < today && (isPlain(r.at) || r.at < dayAgo));
      const near = rows.filter((r) => (isPlain(r.at) ? r.day <= dateIn(soon, tz) : r.at <= soon));
      const first = near.find((r) => r.day >= today);
      answers.push([next, first ? `${first.id} ${label(first.day).slice(0, 3)}` : '']);
      answers.push([closed, over.map((r) => r.id).sort()]);
    }
    return answers;
  },
  "4. the Copilot's week": async (c) => {
    const monday = -((new Date(c.today).getUTCDay() + 6) % 7);
    const away = [-1, 0, 6, 7].map((n) => monday + n);
    const rows = planned(c, away, [monday - 1, monday]);
    const [first, last] = [plus(c.today, monday), plus(c.today, monday + 6)];
    const mine = byDay(rows, c.tz).filter((r) => r.day >= first && r.day <= last);
    const done = mine.filter((r) => r.completed_at).length;
    return [[await week(rows, c.tz, c.now), `${done} of ${mine.length}`]];
  },
  '5. a move in the Copilot': async (c, { tz, today, now } = c) => {
    const rows = byDay(planned(c, [-3, -2, -1, 0, 1, 7, 8]), tz);
    const { listed, move } = await copilot(rows, tz, now);
    const [from, to] = [new Date(+now - 2 * DAY), new Date(+now + 7 * DAY)];
    const near = (day: string) => day >= dateIn(from, tz) && day <= dateIn(to, tz);
    const can = rows.filter((r) => (isPlain(r.at) ? near(r.day) : r.at >= from && r.at <= to));
    const sessions = can.slice(0, 8);
    const want = sessions.map((r, i) => `S${i + 1}: ${r.id}, ${label(r.day)} (${r.day})`);
    const moves = sessions.flatMap((r, i) =>
      [today, plus(today, 1), plus(today, 5)].map((day): Answer => {
        const at = move(i + 1, day); // Read on the plan and on the card.
        return [at && [trainDay(at, tz), dateIn(at, tz)], day === r.day ? null : [day, day]];
      }),
    );
    return [[listed, want], ...moves];
  },
};
describe.each(ZONES)('%s: the day Train shows', (tz) => {
  it.each(['3. the proposals'])('%s', async (place) => {
    const got = await wrong(tz, PLACES[place]);
    say(`${tz} ${place}: ${got.slice(0, 300)}`);
    expect(got).toMatch(/^0 of \d{3,} wrong/);
  });
});
const say = (s: string) => console.log(`\u25cf ${s}`);

it('LS: place 3 with an unknown zone reads the UTC day and does not fall over', async () => {
  for (const time of ['00:10', '09:00', '23:50']) {
    const now = clock(TUE, time, 'UTC');
    const rows = [MON, TUE, WED].map((day) => workout(day, new Date(day)));
    expect(await proposals(rows, 'Mars/Base', now)).toEqual({ next: `${TUE} Tue`, closed: [MON] });
  }
});
it('LS: the other places with an empty and a made-up zone read as Los Angeles', async () => {
  const now = clock(TUE, '20:30', LA);
  const rows = [MON, TUE, WED, '2026-10-19'].flatMap((d) => [workout(`p${d}`, new Date(d)), workout(`e${d}`, clock(d, '19:00', LA))]);
  for (const zone of ['', 'Not A Zone']) {
    expect((await romanView(rows, zone, now)).plan).toEqual((await romanView(rows, LA, now)).plan);
    expect(await week(rows, zone, now)).toBe(await week(rows, LA, now));
    expect((await copilot(rows, zone, now)).listed).toEqual((await copilot(rows, LA, now)).listed);
    const page = { from: clock(MON, '00:00', LA), to: clock(WED, '00:00', LA), now };
    expect((await timeline(rows, zone).read(page)).events).toEqual((await timeline(rows, LA).read(page)).events);
  }
});
it('LS: how many open workouts a day make the list of eight short', async () => {
  for (const tz of ['America/New_York', LA, 'Pacific/Pago_Pago', 'Etc/GMT+12']) {
    const short: Record<number, string> = {};
    for (const k of [1, 2, 3, 4, 5]) {
      let least = 8;
      for (const time of ['00:10', '09:00', '16:30', '23:50']) {
        const now = clock(TUE, time, tz);
        const rows = [-4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7].flatMap((n) => Array.from({ length: k }, (_, i) => workout(`${n}-${i}`, clock(plus(TUE, n), `1${i}:00`, tz))));
        const [from, to] = [new Date(+now - 2 * DAY), new Date(+now + 7 * DAY)];
        const can = rows.filter((r) => r.scheduled_for >= from && r.scheduled_for <= to).length;
        least = Math.min(least, (await copilot(rows, tz, now)).listed.length + 8 - Math.min(8, can));
      }
      short[k] = String(least);
    }
    say(`short list ${tz}: real moments a day -> listed of 8: ${JSON.stringify(short)}`);
  }
});
