// @ts-nocheck
// SORENESS-UNASKED-BE: the app never asks a client about soreness, but CheckIn.soreness is a required
// column, so every row the app writes holds 0. No reader may tell that 0 as a fact: a model does not
// get the field at all, the app gets null. A stored 1 to 5 is an answer and stays.
// The real writer and the real readers run here over one in-memory store.

import 'reflect-metadata';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import * as ts from 'typescript';
import type { FinanceAdminClient } from '../src/admin/federation/finance-admin.client';
import { rowsToCsv } from '../src/admin/reports/csv';
import { TransformationScorecardService } from '../src/admin/reports/transformation-scorecard.service';
import { AnthropicHandle, type AnthropicMessagesClient } from '../src/ai-egress/ai-egress.service';
import { ClientAIContextService } from '../src/ai/client-ai-context.service';
import { ClientContextService } from '../src/ai/context/client-context.service';
import { WorkoutContextService } from '../src/ai/context/workout-context.service';
import { ClientInsightPrompt } from '../src/ai/prompts/client-insight.prompt';
import { WorkoutProgramPrompt } from '../src/ai/prompts/workout-program.prompt';
import type { AuditService } from '../src/audit/audit.service';
import type { CreateCheckInDto } from '../src/check-ins/check-ins.dto';
import { CheckInsService } from '../src/check-ins/check-ins.service';
import { CoachService } from '../src/coach/coach.service';
import { ChurnInterventionService } from '../src/coach/command-center/churn-intervention.service';
import { DataExportService } from '../src/data-export/data-export.service';
import type { FinanceInsightsClient } from '../src/insights/finance-insights.client';
import { HolisticInsightsService } from '../src/insights/holistic-insights.service';
import type { PrismaService } from '../src/prisma.service';
import type { PtmService } from '../src/ptm/ptm.service';
import { renderClientContext } from '../src/roman/context/roman-client-context.renderer';
import { RomanClientContextService } from '../src/roman/context/roman-client-context.service';
import { RomanTimelineReader } from '../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../src/roman/tools/roman-read-tools';
import { AccountService } from '../src/users/account.service';
import { fakeOf, grantAllEgress, withTx } from './ai-egress/ai-egress.fakes';
import { ValidationPipe } from '@nestjs/common';
import { CreateCheckInDto as Body, ListCheckInsQueryDto } from '../src/check-ins/check-ins.dto';
import { checkInSent } from '../src/ai/gateway/private-context.service';
import { AiService } from '../src/ai/ai.service';
import { CoachAIService } from '../src/ai/coach/coach-ai.service';
import { RomanContextController } from '../src/roman/context/roman-context.controller';
import { ClientCheckInsController } from '../src/check-ins/client-check-ins.controller';
import { FakeSafetyIntakeSource, matches } from './roman/fixtures/roman-personas';

type Row = Record<string, unknown> & { date: Date; soreness: number };
type Fields = Record<string, unknown>;
interface Query {
  where?: Fields;
  orderBy?: Fields;
  take?: number;
  select?: Fields;
}

const NOW = new Date('2026-10-06T19:00:00.000Z');
const TODAY = '2026-10-06';
const OLD = '2026-08-20';
const [CLIENT, COACH] = ['client-1', 'coach-1'];
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

beforeAll(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'],
  });
});
afterAll(() => jest.useRealTimers());

// ─── one store, one writer, every reader ─────────────────────────────────────

const coach = { id: COACH, name: 'Sasha Lin', role: 'coach', deleted_at: null, email: 'c@x.test' };
const PEOPLE: Record<string, Fields> = {
  [COACH]: { ...coach, coach_id: null, coach_profile: null },
  [CLIENT]: {
    id: CLIENT,
    name: 'Robin Field',
    email: 'r@x.test',
    role: 'student',
    coach_id: COACH,
    coach,
    profile: null,
    notification_prefs: { timezone: 'UTC' },
    wearable_metric_preferences: [],
    created_at: new Date('2026-01-05T00:00:00.000Z'),
    archived_at: null,
    deleted_at: null,
  },
};

/** Every table a test does not fill is empty. */
const EMPTY = {
  findMany: async () => [],
  findFirst: async () => null,
  findUnique: async () => null,
  count: async () => 0,
  create: async ({ data }: { data: Fields }) => ({ id: 'new-1', created_at: NOW, ...data }),
  update: async ({ data }: { data: Fields }) => ({ id: 'new-1', created_at: NOW, ...data }),
};

function setup() {
  const rows: Row[] = [];
  const find = async ({ where, orderBy, take, select }: Query) =>
    rows
      .filter((r) => matches(r, where))
      .sort((a, b) => (orderBy?.date === 'asc' ? 1 : -1) * (a.date.getTime() - b.date.getTime()))
      .slice(0, take)
      .map((r) =>
        select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : { ...r },
      );
  const checkIn = {
    findMany: find,
    findFirst: async (q: Query) => (await find(q))[0] ?? null,
    upsert: async (q: {
      where: { CheckIn_user_id_date_key: { user_id: string; date: Date } };
      create: Row;
      update: Fields;
    }) => {
      const key = q.where.CheckIn_user_id_date_key;
      let row = rows.find((r) => r.user_id === key.user_id && +r.date === +key.date);
      if (row) Object.assign(row, q.update);
      else {
        // Int, required: the database refuses a row without it.
        if (!Number.isInteger(q.create.soreness)) throw new Error('soreness is a required number');
        row = { id: `ci-${rows.length + 1}`, type: 'morning', logged_at: NOW, ...q.create };
        rows.push(row);
      }
      return { ...row };
    },
  };
  const user = {
    findUnique: async ({ where }: { where: { id: string } }) => PEOPLE[where.id] ?? null,
    findFirst: async () => PEOPLE[CLIENT],
    findMany: async () => [PEOPLE[CLIENT]],
  };
  const own: Fields = {
    checkIn,
    user,
    $queryRaw: async () => [PEOPLE[CLIENT]],
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  const prisma: object = new Proxy(own, { get: (t, table) => Reflect.get(t, table) ?? EMPTY });
  const db = fakeOf<PrismaService>(prisma);
  const checkIns = new CheckInsService(db, fakeOf<PtmService>({ emit: () => undefined }));
  /** What the app sends for one day, through the real writer. */
  const send = (date: string, given: Omit<CreateCheckInDto, 'date'> = {}) =>
    checkIns.upsertForClient(CLIENT, { date, ...given });
  return { rows, db, checkIns, send };
}
type App = ReturnType<typeof setup>;

const FULL = { mood: 4, energy: 3, sleep_hours: 7.5, notes: 'Good day' };
const STUDENT = { id: CLIENT, role: 'student' };
const SINCE = { from: '2026-08-01' };
const audit = fakeOf<AuditService>({ write: async () => undefined });

/** The list `key` as it stands in the text a model gets. */
function listIn(text: string, key: string): string {
  const found = new RegExp(`"${key}":\\s*(\\[[^\\]]*\\])`).exec(text);
  if (!found) throw new Error(`no ${key} in the text`);
  return found[1];
}

/** Readers that tell a model: the whole text, and the check-ins in it, newest first. */
const TOLD: Record<string, (app: App) => Promise<{ text: string; checkIns: Fields[] }>> = {
  "Roman's facts": async ({ db }) => {
    const service = new RomanClientContextService(
      db,
      new FakeSafetyIntakeSource(),
      grantAllEgress(),
    );
    const text = renderClientContext((await service.build(STUDENT, NOW)).context).rendered;
    return { text, checkIns: JSON.parse(listIn(text, 'check_ins')) as Fields[] };
  },
  "Roman's tool read_history": async ({ db, rows }) => {
    const tools = new RomanReadToolbox(db, new RomanTimelineReader(db, grantAllEgress()));
    const days = [...new Set(rows.map((r) => ymd(r.date)))].sort().reverse();
    const answers = await Promise.all(
      days.map((d) =>
        tools.run(STUDENT, 'read_history', { from: d, to: d, kinds: ['check_in'] }, { now: NOW }),
      ),
    );
    const text = answers.map((a) => a.content).join('\n');
    const checkIns = answers.flatMap((a) => (JSON.parse(a.content) as { events: Fields[] }).events);
    return { text, checkIns };
  },
  'the weekly insight': async ({ db }) => {
    const text = ClientInsightPrompt.buildUser(
      await new ClientContextService(db).build(CLIENT),
      {},
    );
    return { text, checkIns: JSON.parse(listIn(text, 'recent_check_ins')) as Fields[] };
  },
  'the workout program': async ({ db }) => {
    const text = WorkoutProgramPrompt.buildUser(await new ClientContextService(db).build(CLIENT), {
      weeks: 4,
      daysPerWeek: 3,
      workoutContext: await new WorkoutContextService(db).build({
        coachId: COACH,
        clientId: CLIENT,
        now: NOW,
      }),
    });
    return { text, checkIns: JSON.parse(listIn(text, 'check_ins')) as Fields[] };
  },
};

const timeline = async ({ db }: App) => {
  const out = await new CoachService(db, audit).getClientTimeline(COACH, CLIENT);
  if ('error' in out) throw new Error(out.error);
  return out;
};
const newestFirst = (rows: Row[]) => [...rows].sort((a, b) => +b.date - +a.date);

/** Readers that answer the app: the check-ins of the answer, newest first. */
const ANSWERED: Record<string, (app: App) => Promise<unknown[]>> = {
  'GET /ai/structured-context': async ({ db }) =>
    (await new ClientAIContextService(db).build(CLIENT)).recent_check_ins,
  'GET /check-ins': ({ checkIns }) => checkIns.listForClient(CLIENT, SINCE),
  'GET /check-ins of one day': async ({ checkIns, rows }) => {
    const days = newestFirst(rows).map((r) => ymd(r.date));
    const lists = days.map((d) => checkIns.listForClient(CLIENT, { from: d, to: d }));
    return (await Promise.all(lists)).flat();
  },
  'GET /check-ins/:id': ({ checkIns, rows }) =>
    Promise.all(newestFirst(rows).map((r) => checkIns.getOneForClient(CLIENT, String(r.id)))),
  'GET /coach/clients/:clientId/check-ins': ({ checkIns }) =>
    checkIns.listForClientByCoach(COACH, CLIENT, SINCE),
  "the coach's timeline, checkIns": async (app) => (await timeline(app)).checkIns,
  "the coach's timeline, events": async (app) => (await timeline(app)).events.map((e) => e.ref),
};


// LS attack, throwaway.
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const asBody = (v: unknown) => pipe.transform(v, { type: 'body', metatype: Body });

describe('soreness in a body', () => {
  it.each([4, '4', 0, null, [4], { v: 4 }])('soreness %j is refused', async (soreness) => {
    await expect(asBody({ date: TODAY, mood: 4, soreness })).rejects.toMatchObject({ status: 400 });
  });
  it.each(['Soreness', 'reviewed_by_coach', 'type', 'coach_id', 'user_id'])('%s is refused', async (k) => {
    await expect(asBody({ date: TODAY, [k]: 1 })).rejects.toMatchObject({ status: 400 });
  });
  it('soreness as a query word is refused', async () => {
    await expect(pipe.transform({ soreness: '4' }, { type: 'query', metatype: ListCheckInsQueryDto })).rejects.toMatchObject({ status: 400 });
  });
  it('the prototype road: __proto__ with soreness stores 0', async () => {
    const app = setup();
    const dto = (await asBody(JSON.parse(`{"date":"${TODAY}","mood":4,"__proto__":{"soreness":4}}`)).catch(() => null)) as never;
    if (dto) { await app.checkIns.upsertForClient(CLIENT, dto); expect(app.rows[0].soreness).toBe(0); }
    else expect(app.rows).toEqual([]);
  });
  it('past the body rules the service still stores 0 and an edit does not write it', async () => {
    const app = setup();
    const ctl = new ClientCheckInsController(app.checkIns);
    const req = { user: { id: CLIENT } } as never;
    const first = await ctl.upsert(req, { date: TODAY, soreness: 5 } as never);
    expect(app.rows[0].soreness).toBe(0);
    expect(first.soreness).toBeNull();
    app.rows[0].soreness = 3;
    const again = await ctl.upsert(req, { date: TODAY, soreness: 5, mood: 2 } as never);
    expect(app.rows[0].soreness).toBe(3);
    expect(again.soreness).toBe(3);
  });
});

function coachAi(app: App) {
  const completeStructured = jest.fn(async (_p: { system: string; user: string }) => ({
    data: { summary: 's', wins: [], concerns: [], suggested_actions: [], questions_for_coach: [], days: [], coach_notes: '' },
    tokensIn: 1, tokensOut: 1, modelUsed: 'm', latencyMs: 1,
  }));
  const create = jest.fn(async ({ data }: { data: { inputContext: unknown } }) => ({ id: 'draft-1', ...data }));
  const svc = new CoachAIService(
    fakeOf(withTx({ aIDraft: { create }, user: { findUnique: jest.fn(async () => ({ role: 'coach' })) } })),
    fakeOf({ isReady: () => true }), fakeOf({ completeStructured }), new ClientContextService(app.db), fakeOf({}),
    fakeOf({ assertCanAccessClient: jest.fn(async () => undefined) }), undefined, new WorkoutContextService(app.db), undefined,
  );
  return { svc, all: () => JSON.stringify(completeStructured.mock.calls) , stored: () => JSON.stringify(create.mock.calls[0][0].data.inputContext) };
}

describe.each([[0, false], [6, false], [3, true]] as Array<[number, boolean]>)('the coach AI from end to end, stored %i', (n, there) => {
  it.each(['generateClientInsight', 'generateWorkoutProgram', 'generateMealPlan'] as const)('%s', async (name) => {
    const app = setup();
    for (const d of ['2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', TODAY]) await app.send(d, FULL);
    for (const r of app.rows) r.soreness = n;
    const { svc, all, stored } = coachAi(app);
    await svc[name](COACH, { clientId: CLIENT, weeks: 4, daysPerWeek: 3, days: 7 } as never);
    if (name === 'generateMealPlan') expect(all()).not.toMatch(/soreness/i);
    else expect(/soreness/i.test(all())).toBe(there);
    expect(/soreness/i.test(stored())).toBe(there);
    expect(all()).not.toMatch(/soreness\W+(0|null|6)/i);
  });
});

it('GET /roman/context/me and the whole block Roman reads', async () => {
  const app = setup();
  for (const d of ['2026-10-02', '2026-10-03', TODAY]) await app.send(d, FULL);
  const svc = new RomanClientContextService(app.db, new FakeSafetyIntakeSource(), grantAllEgress());
  const bundle = await svc.getBundle?.(STUDENT, NOW) ?? await svc.buildFresh(STUDENT, NOW);
  expect(JSON.stringify(bundle)).not.toMatch(/soreness/i);
  const ctl = new RomanContextController(svc);
  const out = await (ctl as any).me({ user: { ...STUDENT, coach_id: COACH } });
  expect(JSON.stringify(out)).not.toMatch(/soreness/i);
  expect(JSON.stringify(out)).toMatch(/check_ins/);
});

it('the older chat: the whole system prompt has no soreness, 0 or 3', async () => {
  const app = setup();
  await app.send(TODAY, FULL);
  for (const n of [0, 3]) {
    app.rows[0].soreness = n;
    const ctxSvc = new ClientAIContextService(app.db);
    const ctx = await ctxSvc.build(CLIENT);
    const text = AiService.prototype.buildSystemPrompt.call({ contextSvc: ctxSvc, getWordBudget: () => 100 }, ctx, 'legs today');
    expect(text).not.toMatch(/soreness/i);
    expect(text).toContain('mood=4, energy=3, sleep_h=7.5');
  }
});

it('a coach who took over: rows made under another coach say the same', async () => {
  const app = setup();
  await app.send(TODAY, FULL);
  app.rows[0].coach_id = 'coach-before';
  const [a] = await app.checkIns.listForClientByCoach(COACH, CLIENT, SINCE);
  const t = await timeline(app);
  expect([a.soreness, t.checkIns[0].soreness, (t.events[0].ref as any).soreness]).toEqual([null, null, null]);
});

it('no other field of a check-in row is lost or changed on its way to the app', async () => {
  const app = setup();
  await app.send(TODAY, { ...FULL, weight_kg: 80 });
  Object.assign(app.rows[0], { reviewed_by_coach: true, coach_reviewed_at: NOW });
  const want = { ...app.rows[0], soreness: null };
  const one = await app.checkIns.getOneForClient(CLIENT, 'ci-1');
  expect(one).toEqual(want);
  expect((await app.checkIns.listForClient(CLIENT, {}))[0]).toEqual(want);
  expect((await app.checkIns.listForClientByCoach(COACH, CLIENT, {}))[0]).toEqual(want);
  expect((await timeline(app)).checkIns[0]).toEqual(want);
  expect(app.rows[0].soreness).toBe(0);
});

it('the reply draft: a given sleep of 0 stays, nothing missing is made up', () => {
  expect(checkInSent({ notes: null, mood: null, energy: null, sleep_hours: 0 } as never).sent).toEqual({ sleep_hours: 0 });
  expect(checkInSent({ notes: null, mood: null, energy: null, sleep_hours: null } as never).sent).toEqual({});
});
