// ROMAN-WHICH-DAY-BE: Roman, the Copilot and the proposals to the coach name the same day for a workout as the client's
// own Train page. The expected day is the phone's rule, written out by hand here; it never comes from the server's own.
import 'reflect-metadata';
import type { AiActionDraft } from '@prisma/client';
import { ClientPathChangeMaterializer } from '../src/ai/gateway/materialisers/client-path-change.materialiser';
import { ConsentScope, type ConsentService } from '../src/consent/consent.service';
import { CopilotTurnService, copilotChange, copilotSection } from '../src/copilot/copilot-turn';
import { CopilotService } from '../src/copilot/copilot.service';
import type { MacrosService } from '../src/macros/macros.service';
import { RomanClientContextService } from '../src/roman/context/roman-client-context.service';
import type { RomanClientContext } from '../src/roman/context/roman-client-context.types';
import { RomanTimelineReader } from '../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../src/roman/tools/roman-read-tools';
import { RomanAdjustService } from '../src/roman-adjust/roman-adjust.service';
import type { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';
import { fakeOf, grantAllEgress } from './ai-egress/ai-egress.fakes';
import * as personas from './roman/fixtures/roman-personas';

jest.setTimeout(60_000);
const { P1: ME, matches } = personas;
const COACH = 'coach-A';
const DAY = 86_400_000;
const [LA, NY, TOKYO] = ['America/Los_Angeles', 'America/New_York', 'Asia/Tokyo'];
const ZONES = [LA, NY, 'Europe/London', 'Asia/Kolkata', TOKYO, 'Pacific/Auckland'];
const TUESDAY = '2026-10-13';
/** An ordinary Tuesday and the weeks of both clock changes of 2026: the zone's own, or the US ones where it has none. */
const CHANGES: Record<string, string[]> = {
  'Europe/London': ['2026-03-29', '2026-10-25'],
  'Pacific/Auckland': ['2026-04-05', '2026-09-27'],
};
const datesIn = (tz: string) =>
  (CHANGES[tz] ?? ['2026-03-08', '2026-11-01'])
    .flatMap((sunday) => [plus(sunday, -3), sunday, plus(sunday, 1)])
    .concat(TUESDAY);

// ─── the phone, by hand ──────────────────────────────────────────────────────

const plus = (day: string, n: number) =>
  new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);
const dateIn = (at: Date, tz: string) => at.toLocaleDateString('sv-SE', { timeZone: tz });
const isPlain = (at: Date) => at.toISOString().endsWith('T00:00:00.000Z');
/** assignmentDay (the phone's src/utils/workout/workoutDay.ts at its main 25db9a8d): the day Train shows. */
const trainDay = (at: Date, tz: string) =>
  isPlain(at) ? at.toISOString().slice(0, 10) : dateIn(at, tz);
/** The moment the client's clock shows this day and time. */
function clock(day: string, time: string, tz: string): Date {
  const want = Date.parse(`${day}T${time}:00Z`);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const shown = new Date(t).toLocaleString('sv-SE', { timeZone: tz }).replace(' ', 'T');
    t += want - Date.parse(`${shown}Z`);
  }
  return new Date(t);
}
const weekday = (day: string) =>
  new Date(day).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
/** "Tue 13 Oct" */
const label = (day: string) =>
  new Date(day).toUTCString().replace(/^(\w+), 0?(\d+ \w+) .*$/, '$1 $2');
/** How a workout of a day is saved: a coach's plain date, a program's 12:00 UTC, a real evening; and all three. */
const SAVED: Record<string, (day: string, tz: string) => Date[]> = {
  'plain date': (day) => [new Date(day)],
  '12:00 UTC': (day) => [new Date(`${day}T12:00Z`)],
  'real evening': (day, tz) => [clock(day, '19:00', tz)],
  'all three': (day, tz) => [
    clock(day, '19:00', tz),
    ...[`${day}T12:00Z`, day, day].map((x) => new Date(x)),
  ],
};

// ─── the client's rows and the five places ───────────────────────────────────

type Row = Record<string, unknown>;
type Workout = Row & { id: string; scheduled_for: Date; completed_at: Date | null };
const workout = (id: string, scheduled_for: Date, completed_at: Date | null = null): Workout => ({
  ...{ id, client_id: ME, assigned_by_coach_id: COACH, scheduled_for, completed_at },
  ...{ started_at: null, skipped_at: null, post_rpe: null, post_notes: null },
  snapshot: { plan_name: id, plan_type: 'strength', exercises_json: [] },
  workout_plan: { name: id, type: 'strength', program: null, exercises: [] },
});
/** Workouts for these days, saved one way, each named by the day meant and a letter. */
const planned = (days: string[], saved: string, tz: string, done = (_day: string) => false) =>
  days.flatMap((day) =>
    SAVED[saved](day, tz).map((at, i) =>
      workout(`${day}${'abcd'[i]}`, at, done(day) ? clock(day, '20:00', tz) : null),
    ),
  );
/** What Train shows: the workouts by day, then moment, then id. */
const byDay = (rows: Workout[], tz: string) =>
  rows
    .map((r) => ({ ...r, at: +r.scheduled_for, day: trainDay(r.scheduled_for, tz) }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.at - b.at || a.id.localeCompare(b.id));
const named = (r?: { id: string; day: string }) => (r ? `${r.id} ${r.day}` : null);

type Order = Record<string, 'asc' | 'desc'>;
type Find = { where?: Row; orderBy?: Order | Order[]; take?: number };
/** A table that keeps the where, the order and the cap it is asked for; what no order tells apart comes last first. */
function table(rows: Row[]) {
  const value = (v: unknown) => (v instanceof Date ? v.getTime() : String(v));
  const findMany = jest.fn(async ({ where, orderBy, take }: Find) => {
    const found = [...rows].reverse().filter((r) => matches(r, where));
    for (const [key, way] of [orderBy ?? []].flat().flatMap(Object.entries).reverse()) {
      const sign = way === 'asc' ? 1 : -1;
      found.sort((x, y) => {
        const [p, q] = [value(x[key]), value(y[key])];
        return p === q ? 0 : p < q ? -sign : sign;
      });
    }
    return found.slice(0, take ?? found.length);
  });
  return { findMany };
}
/** The client's database: these workouts, this zone, and what a test adds. */
function dbOf(rows: Workout[], tz: string, more: object = {}) {
  const db = personas.makePersonaDb();
  db.raw.users = db.raw.users.map((u) => ({ ...u, notification_prefs: { timezone: tz } }));
  db.raw.workoutSessions = [];
  return Object.assign(db.prisma, { clientWorkoutAssignment: table(rows), ...more });
}

/** 1. Roman's view of the client. */
async function romanView(rows: Workout[], tz: string, now: Date) {
  const db = dbOf(rows, tz);
  const intake = new personas.FakeSafetyIntakeSource();
  const { context, query_count } = await new RomanClientContextService(
    db,
    intake,
    grantAllEgress(),
  ).build({ id: ME, role: 'student' }, now);
  const reads = db.clientWorkoutAssignment.findMany.mock.calls.length;
  return { plan: context.plan, truncated: context.data_quality.truncated, query_count, reads };
}
/** 2. Roman's timeline, with the water and the food a test adds. */
function timeline(rows: Workout[], tz: string, water: Row[] = [], food: Row[] = []) {
  const db = dbOf(rows, tz, { waterLog: table(water), loggedFoodEntry: table(food) });
  const reader = new RomanTimelineReader(db, grantAllEgress());
  const kinds = ['workout_done', 'workout_missed', 'water', 'food_day'] as const;
  type Page = { from: Date; to: Date; now: Date; limit?: number; cursor?: string | null };
  const read = (page: Page) => reader.read(ME, { ...page, kinds });
  /** The ids from a cursor to the end, page by page. */
  const rest = async (page: Page) => {
    const seen: string[] = [];
    let cursor = page.cursor ?? null;
    do {
      const { events, next_cursor } = await read({ ...page, cursor });
      seen.push(...events.map((e) => e.source.id));
      cursor = next_cursor;
    } while (cursor && seen.length < 5000);
    return seen;
  };
  return { read, rest, tools: new RomanReadToolbox(db, reader) };
}
/** 3. The workout a proposal is made for, and the waiting ones that are closed, for a client whose recovery dipped. */
async function proposals(rows: Workout[], tz: string, now: Date) {
  const made: string[] = [];
  const closed: string[] = [];
  const samples = Array.from({ length: 60 }, (_, i) => {
    const at = new Date(+now - (i >> 1) * DAY);
    const [metric, dipped, usual] = i % 2 ? ['HRV_MS', 46, 60] : ['RESTING_HEART_RATE_BPM', 61, 55];
    return { user_id: ME, metric, value: i < 6 ? dipped : usual, start_at: at, end_at: at };
  });
  const client = { id: ME, name: 'Maya Lopez', notification_prefs: { timezone: tz } };
  type Data = { assignment_id: string; roman_text: string };
  const db = dbOf(rows, tz, {
    user: { findMany: async () => [client] },
    wearableSample: table(samples),
    workoutAdjustmentProposal: {
      findUnique: async () => null,
      findMany: async ({ where }: { where: Row }) =>
        where.OR ? [] : rows.map((r) => ({ id: r.id, assignment: { ...r, client } })),
      create: async ({ data }: { data: Data }) => {
        made.push(`${data.assignment_id} ${/trimming (\w+)'s/.exec(data.roman_text)?.[1]}`);
        return { id: 'new' };
      },
      updateMany: async ({ where }: { where: { id: string } }) => ({
        count: closed.push(where.id),
      }),
    },
    workoutAdjustmentEvent: { create: async () => ({}) },
  });
  const builder = fakeOf<WorkoutBuilderService>({
    readAssignmentPrescription: async (_tx: object, id: string) => ({
      ok: true,
      plan_name: 'Legs',
      scheduled_for: rows.find((r) => r.id === id)?.scheduled_for,
      exercises: [{ exercise_external_id: 'ex-1', order: 0, sets: 10 }],
    }),
  });
  await new RomanAdjustService(db, builder, grantAllEgress()).listForCoach(COACH, now);
  return { next: made.join(), closed: closed.sort() };
}
/** 4. The Copilot's "done of planned" this week. */
async function week(rows: Workout[], tz: string, now: Date) {
  const { workouts } = await new CopilotService(dbOf(rows, tz), grantAllEgress()).week(ME, now);
  return `${workouts.done} of ${workouts.total}`;
}
/** 5. The sessions the Copilot lists as "can move", and a move of one of them. */
async function copilot(rows: Workout[], tz: string, now: Date) {
  const shares = new Map([[ME, new Set([ConsentScope.FITNESS_WORKOUTS])]]);
  const consent = fakeOf<ConsentService>({ grantedScopesByClient: async () => shares });
  const ctx = fakeOf<RomanClientContext>({
    ...{ identity: { timezone: tz }, coach: {}, weight_trend: { points: [] }, plan: null },
    ...{ last_7_days: { days_logged: 0 }, macro_method: {} },
  });
  const turn = new CopilotTurnService(dbOf(rows, tz), consent, grantAllEgress());
  const facts = await turn.facts(ME, ctx, now);
  const sessions = facts.sessions.map((s) => ({ ...s, assignment_id: GUID }));
  const move = (n: number, to: string) => {
    const asked = { kind: 'move_session', session: `S${n}`, to, reason: 'Busy that day.' };
    const change = copilotChange(asked, { ...facts, sessions }, now)?.change;
    return change?.kind === 'move_session' ? change : null;
  };
  return { listed: copilotSection(facts).match(/^S\d: .*$/gm) ?? [], move };
}
const GUID = '33333333-3333-4333-8333-333333333333';

// ─── red on main: one case for each place ────────────────────────────────────

describe('workouts saved as plain dates, for a client in the US', () => {
  const now = clock(TUESDAY, '09:00', LA);
  const plain = (day: string) => workout(weekday(day), new Date(day));
  const [monday, tuesday, wednesday, next] = [
    plus(TUESDAY, -1),
    TUESDAY,
    '2026-10-14',
    '2026-10-19',
  ];
  const rows = [monday, tuesday, wednesday].map(plain);

  it("1. Tuesday 09:00: Roman names Tuesday's workout as today's and Wednesday's as the next", async () => {
    const { plan } = await romanView(rows.slice(1), LA, now);
    expect(plan?.today_session).toMatchObject({ date: tuesday, name: 'Tuesday' });
    expect(plan?.next_session).toMatchObject({ date: wednesday, name: 'Wednesday' });
  });

  it("2. Tuesday 09:00: the timeline has Monday's workout as missed on Monday, and Tuesday's not", async () => {
    const [from, to] = [clock('2026-10-10', '00:00', LA), clock(wednesday, '00:00', LA)];
    const { events } = await timeline(rows, LA).read({ from, to, now });
    expect(events.map((e) => [e.kind, e.source.id, e.local_date, e.at])).toEqual([
      ['workout_missed', 'Monday', monday, `${monday}T07:00:00.000Z`],
    ]);
  });

  it("3. the coach is offered Tuesday's workout all Tuesday, and a waiting proposal lives until the day is over", async () => {
    for (const time of ['09:00', '18:00', '23:50']) {
      const got = await proposals(rows, LA, clock(tuesday, time, LA));
      expect([time, got]).toEqual([time, { next: 'Tuesday Tuesday', closed: ['Monday'] }]);
    }
    const { closed } = await proposals(rows, LA, clock(wednesday, '00:10', LA));
    expect(closed).toEqual(['Monday', 'Tuesday']);
  });

  it("4. the Copilot's week counts this Monday and leaves the next one out", async () => {
    const done = { ...rows[0], completed_at: clock(monday, '18:00', LA) };
    expect(await week([done, ...rows.slice(1), plain(next)], LA, now)).toBe('1 of 3');
  });

  it('5. New York: Tuesday\'s moved "to Wednesday 14": the day asked, on the card and on the plan', async () => {
    const at = clock(tuesday, '09:00', NY);
    const { listed, move } = await copilot([rows[1]], NY, at);
    expect(listed).toEqual(['S1: Tuesday, Tue 13 Oct (2026-10-13)']);
    const payload = move(1, wednesday);
    // The card writes a suggestion's day in the client's own zone (the phone's shortDay).
    expect(label(dateIn(new Date(payload?.to_at ?? 0), NY))).toBe('Wed 14 Oct');
    // The coach's yes: the real apply handler moves the row.
    const row = { ...rows[1], id: GUID };
    const db = dbOf([], NY, {
      aiActionDraft: { updateMany: async () => ({ count: 1 }), update: async () => ({}) },
      clientWorkoutAssignment: {
        updateMany: async ({ where, data }: { where: Row; data: Row }) =>
          matches(row, where) ? Object.assign(row, data) && { count: 1 } : { count: 0 },
      },
    });
    const draft = {
      id: 'd',
      requester_id: ME,
      subject_user_id: ME,
      tenant_coach_id: COACH,
      payload,
    };
    const real = jest.spyOn(Date, 'now').mockReturnValue(+at);
    const macros = fakeOf<MacrosService>({});
    const apply = new ClientPathChangeMaterializer(db, grantAllEgress(), macros);
    await apply.materialize(fakeOf<AiActionDraft>(draft)).finally(() => real.mockRestore());
    expect(trainDay(row.scheduled_for, NY)).toBe(wednesday);
  });
});

// ─── the table: every place, zone, clock, way of saving, and the weeks of both clock changes ─────

type Case = { tz: string; today: string; now: Date; saved: string };
type Answer = [got: unknown, want: unknown];
/** Asks one place every question of one zone: how many answers are not what Train shows, and the first of them. */
async function wrong(tz: string, ask: (c: Case) => Promise<Answer[]>) {
  const [answers, bad]: [Answer[], string[]] = [[], []];
  for (const today of datesIn(tz)) {
    for (const time of ['00:10', '09:00', '16:30', '23:50']) {
      for (const saved of Object.keys(SAVED)) {
        const got = await ask({ tz, today, now: clock(today, time, tz), saved });
        answers.push(...got);
        for (const [g, w] of got.map((pair) => pair.map((x) => JSON.stringify(x)))) {
          if (g !== w) bad.push(`${today} ${time}, ${saved}: ${g} and not ${w}`);
        }
      }
    }
  }
  return `${bad.length} of ${answers.length} wrong. ${bad[0] ?? ''}`;
}
const NONE = /^0 of \d{3,} wrong/;
const mondayOf = (day: string) => plus(day, -((new Date(day).getUTCDay() + 6) % 7));

describe.each(ZONES)('%s: the day Train shows', (zone) => {
  it("1. in Roman's view: today, next, last done, days a week, the last 14 days", async () => {
    const ask = async ({ tz, today, now, saved }: Case) => {
      const near = [-16, -15, -14, -13, -2, -1, 0, 1, 2, 13, 14, 15, 16].map((n) => plus(today, n));
      const days = [...new Set([...near, mondayOf(today), plus(mondayOf(today), 7)])];
      const answers: Answer[] = [];
      for (const doneUntil of [today, plus(today, 1)]) {
        const rows = planned(days, saved, tz, (d) => d < doneUntil);
        const { plan } = await romanView(rows, tz, now);
        const seen = byDay(rows, tz).filter((r) => r.day <= plus(today, 14));
        const past = seen.filter((r) => r.day >= plus(today, -14) && r.day <= today);
        const done = past.filter((r) => r.completed_at);
        const open = seen.filter((r) => !r.completed_at);
        const ahead = new Set(seen.map((r) => r.day).filter((d) => d > today)).size;
        const read = (s?: { name: string; date: string } | null) =>
          s ? `${s.name} ${s.date}` : null;
        answers.push(
          [read(plan?.today_session), named(open.find((r) => r.day === today))],
          [read(plan?.next_session), named(open.find((r) => r.day > today))],
          [plan?.recent_completions.map(read), done.slice(-10).map(named)],
          [plan?.days_per_week, Math.min(7, Math.ceil(ahead / 2))],
          [plan?.adherence_14d, { completed: done.length, scheduled: past.length }],
        );
      }
      return answers;
    };
    expect(await wrong(zone, ask)).toMatch(NONE);
  });

  it('2. in the timeline: missed or not and on which day, and the day a finished one was planned for', async () => {
    const ask = async ({ tz, today, now, saved }: Case): Promise<Answer[]> => {
      const days = [-9, -8, -7, -3, -2, -1, 0, 1, 2].map((n) => plus(today, n));
      const rows = planned(days, saved, tz, (d) => d === plus(today, -3) || d === plus(today, -1));
      const [first, to] = [plus(today, -8), clock(plus(today, 1), '00:00', tz)];
      const { events } = await timeline(rows, tz).read({
        from: clock(first, '00:00', tz),
        to,
        now,
      });
      const got = events.map(
        (e) => `${e.kind} ${e.source.id} ${e.facts.scheduled_date ?? e.local_date}`,
      );
      const want = byDay(rows, tz).flatMap((r) => {
        if (r.completed_at) return [`workout_done ${named(r)}`];
        return r.day >= first && r.day < today ? [`workout_missed ${named(r)}`] : [];
      });
      return [[got.sort(), want.sort()]];
    };
    expect(await wrong(zone, ask)).toMatch(NONE);
  });

  it('3. in the proposals: which workout, which weekday, which waiting ones are over', async () => {
    const ask = async ({ tz, today, now, saved }: Case) => {
      const answers: Answer[] = [];
      for (const ahead of [[0, 1], [1, 2], [3, 4], [4]]) {
        const rows = planned(
          [-2, -1, ...ahead].map((n) => plus(today, n)),
          saved,
          tz,
        );
        const { next, closed } = await proposals(rows, tz, now);
        const [soon, dayAgo] = [new Date(+now + 3 * DAY), +now - DAY];
        const first = byDay(rows, tz).find(
          ({ scheduled_for: at, day }) =>
            day >= today && (isPlain(at) ? day <= dateIn(soon, tz) : at <= soon),
        );
        const over = byDay(rows, tz).filter(
          ({ scheduled_for: at, day }) => day < today && (isPlain(at) || +at < dayAgo),
        );
        answers.push([next, first ? `${first.id} ${weekday(first.day)}` : '']);
        answers.push([closed, over.map((r) => r.id).sort()]);
      }
      return answers;
    };
    expect(await wrong(zone, ask)).toMatch(NONE);
  });

  it("4. in the Copilot's week: Monday to Sunday, done of planned", async () => {
    const ask = async ({ tz, today, now, saved }: Case) => {
      const monday = mondayOf(today);
      const answers: Answer[] = [];
      for (const only of [[-1, 0, 6, 7], [-1], [0], [6], [7]]) {
        const rows = planned(
          only.map((n) => plus(monday, n)),
          saved,
          tz,
          (d) => d <= today,
        );
        const mine = byDay(rows, tz).filter((r) => r.day >= monday && r.day < plus(monday, 7));
        const want = `${mine.filter((r) => r.completed_at).length} of ${mine.length}`;
        answers.push([await week(rows, tz, now), want]);
      }
      return answers;
    };
    expect(await wrong(zone, ask)).toMatch(NONE);
  });

  it('5. in a move of the Copilot: the day listed, and the day asked for on the card and the plan', async () => {
    const ask = async ({ tz, today, now, saved }: Case) => {
      const rows = planned(
        [-3, -2, -1, 0, 1, 7, 8].map((n) => plus(today, n)),
        saved,
        tz,
      );
      const { listed, move } = await copilot(rows, tz, now);
      const [back, ahead] = [new Date(+now - 2 * DAY), new Date(+now + 7 * DAY)];
      const sessions = byDay(rows, tz)
        .filter(({ scheduled_for: at, day }) =>
          isPlain(at)
            ? day >= dateIn(back, tz) && day <= dateIn(ahead, tz)
            : at >= back && at <= ahead,
        )
        .slice(0, 8);
      const want = sessions.map((r, i) => `S${i + 1}: ${r.id}, ${label(r.day)} (${r.day})`);
      const moves = sessions.flatMap((r, i) =>
        [0, 1, 5].map((n): Answer => {
          const [asked, change] = [plus(today, n), move(i + 1, plus(today, n))];
          const to = change && new Date(change.to_at);
          return [
            to && [trainDay(to, tz), dateIn(to, tz)],
            asked === r.day ? null : [asked, asked],
          ];
        }),
      );
      return [[listed, want] satisfies Answer, ...moves];
    };
    expect(await wrong(zone, ask)).toMatch(NONE);
  });
});

// ─── what must hold beside the day ───────────────────────────────────────────

describe.each([LA, TOKYO])("%s: the limits count the window's own rows", (tz) => {
  const now = clock(TUESDAY, '09:00', tz);
  /** n workouts over the days from..to, plain dates and real ones in turn. */
  const spread = (n: number, from: number, to: number, done: Date | null = null) =>
    Array.from({ length: n }, (_, i) => {
      const day = plus(TUESDAY, from + (i % (to - from + 1)));
      return workout(`${day}-${i}`, i % 2 ? new Date(day) : clock(day, `1${i % 10}:15`, tz), done);
    });

  it('40 of the last 14 days are complete with ten more on each added day; 41 are not, and say so', async () => {
    const beside = [...spread(10, -15, -15), ...spread(10, 1, 1)];
    for (const n of [40, 41]) {
      const rows = [...spread(n, -14, 0, clock(TUESDAY, '08:00', tz)), ...beside];
      const { plan, truncated } = await romanView(rows, tz, now);
      expect(plan?.adherence_14d).toEqual(n === 40 ? { completed: 40, scheduled: 40 } : null);
      expect(truncated).toEqual(n === 40 ? [] : ['plan.history']);
      const done = byDay(rows, tz).filter((r) => r.completed_at);
      expect(plan?.recent_completions.map((c) => c.name)).toEqual(done.slice(-10).map((r) => r.id));
    }
  });

  it('30 coming ones are complete with ten more on each added day; 31 are not, and say so', async () => {
    const beside = [...spread(10, -1, -1), ...spread(10, 15, 15)];
    for (const n of [30, 31]) {
      const rows = [...spread(n, 0, 14), ...beside];
      const { plan, truncated, query_count, reads } = await romanView(rows, tz, now);
      expect(plan?.days_per_week).toBe(n === 30 ? 7 : null);
      expect(truncated).toEqual(n === 30 ? [] : ['plan.upcoming']);
      expect(plan?.next_session?.name).toBe(byDay(rows, tz).find((r) => r.day > TUESDAY)?.id);
      expect([reads, query_count <= 17]).toEqual([2, true]);
    }
  });

  it('a read cut by the rows of an added day is named as cut, never taken for the whole', async () => {
    const { plan, truncated } = await romanView(
      [...spread(80, 1, 1), ...spread(80, -1, -1)],
      tz,
      now,
    );
    expect(truncated).toEqual(['plan.history', 'plan.upcoming']);
    expect([plan?.adherence_14d, plan?.days_per_week]).toEqual([null, null]);
  });
});

describe('the timeline has every event once', () => {
  const water = (days: string[], tz: string) =>
    days.map((day) => ({ id: `w ${day}`, user_id: ME, logged_at: clock(day, '05:00', tz) }));

  it.each(ZONES)('%s: ten days in pages of two, forwards from every cursor', async (tz) => {
    const days = Array.from({ length: 11 }, (_, i) => plus(TUESDAY, i - 10));
    const rows = planned(days, 'all three', tz, (day) => days.indexOf(day) % 3 === 0);
    const food_item = { calories: 500, protein_g: 30, carbs_g: 50, fat_g: 15 };
    const food = days.map((d) => ({
      user_id: ME,
      date: new Date(d),
      quantity_multiplier: 1,
      food_item,
    }));
    const { read, rest } = timeline(rows, tz, water(days, tz), food);
    const [now, to] = [clock(TUESDAY, '23:50', tz), clock(TUESDAY, '23:59', tz)];
    const window = { from: clock(days[1], '00:00', tz), to, now };
    const all = (await read({ ...window, limit: 500 })).events.map((e) => e.source.id);
    const kept = byDay(rows, tz).filter((r) =>
      r.completed_at ? r.completed_at >= window.from : r.day >= days[1] && r.day < TUESDAY,
    );
    const others = days.slice(1).flatMap((day) => [day, `w ${day}`]);
    expect([...all].sort()).toEqual([...kept.map((r) => r.id), ...others].sort());
    expect(await rest({ ...window, limit: 2 })).toEqual(all);
    for (let n = 1; n < all.length; n++) {
      const { next_cursor: cursor } = await read({ ...window, limit: n });
      expect(await rest({ ...window, limit: 2, cursor })).toEqual(all.slice(n));
    }
  });

  it.each([LA, TOKYO])(
    '%s: a cut read stops before any moment an unread workout can have',
    async (tz) => {
      // 20 plain dates and 20 real mornings a day, 1,200 for a read of 1,001; in Tokyo a day's water at 05:00 lies after
      // the start of that day and before its midnight UTC.
      const days = Array.from({ length: 30 }, (_, i) => plus(TUESDAY, i - 30));
      const at = (day: string, i: number) => (i % 2 ? new Date(day) : clock(day, '08:00', tz));
      const rows = days.flatMap((d) =>
        Array.from({ length: 40 }, (_, i) => workout(`${d} ${i}`, at(d, i))),
      );
      const { read, rest } = timeline(rows, tz, water(days, tz));
      const [from, to] = [clock(days[0], '00:00', tz), clock(TUESDAY, '00:00', tz)];
      const window = { from, to, now: clock(TUESDAY, '09:00', tz), limit: 500 };
      expect((await read(window)).truncated).toContain('workout_missed');
      const seen = await rest(window);
      expect([seen.length, new Set(seen).size]).toEqual([1230, 1230]);
    },
  );

  it("Roman's history tool gives a missed plain date its day and no time of day", async () => {
    const day = '2026-10-12';
    const { tools } = timeline(
      [workout('B', clock(day, '18:30', LA)), workout('A', new Date(day))],
      LA,
    );
    const asked = { from: day, to: day, kinds: ['workout_missed'] };
    const now = clock(TUESDAY, '09:00', LA);
    const out = await tools.run({ id: ME, role: 'student' }, 'read_history', asked, { now });
    expect(JSON.parse(out.content).events).toEqual([
      { date: day, kind: 'workout_missed', plan_name: 'A' },
      { date: day, time: '18:30', kind: 'workout_missed', plan_name: 'B' },
    ]);
  });
});

describe('a real moment keeps what it had', () => {
  it('a proposal closes 24 hours after a real workout, and never on its own day, the 25 hour one either', async () => {
    const closed = async (day: string, from: string, until: string, on = day) => {
      const rows = [workout('Real', clock(day, from, LA))];
      return (await proposals(rows, LA, clock(on, until, LA))).closed;
    };
    expect(await closed('2026-10-12', '19:00', '18:50', TUESDAY)).toEqual([]);
    expect(await closed('2026-10-12', '19:00', '19:10', TUESDAY)).toEqual(['Real']);
    expect(await closed('2026-11-01', '00:10', '23:50')).toEqual([]);
  });

  it('any other workout keeps its time of day when it moves', async () => {
    const run = workout('Run', clock(TUESDAY, '18:30', NY));
    const { move } = await copilot([run], NY, clock(TUESDAY, '09:00', NY));
    expect(move(1, '2026-10-16')?.to_at).toBe(clock('2026-10-16', '18:30', NY).toISOString());
  });
});
