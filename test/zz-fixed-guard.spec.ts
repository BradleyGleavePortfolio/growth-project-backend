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
import { fakeOf, grantAllEgress } from './ai-egress/ai-egress.fakes';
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

const seen = (row: Fields) => ('soreness' in row ? row.soreness : 'left out');
const READERS: Array<
  [string, 'left out' | null, (app: App) => Promise<{ text: string; checkIns: Fields[] }>]
> = [
  ...Object.entries(TOLD).map(([name, read]) => [name, 'left out', read] as (typeof READERS)[0]),
  ...Object.entries(ANSWERED).map(
    ([name, read]) =>
      [
        name,
        null,
        async (app) => {
          const checkIns = json(await read(app)) as Fields[];
          return { text: JSON.stringify(checkIns), checkIns };
        },
      ] as (typeof READERS)[0],
  ),
];

describe.each(READERS)('%s', (name, unasked, read) => {
  it('a check-in the app sent says nothing about soreness', async () => {
    const app = setup();
    await app.send(TODAY, FULL);
    const out = await read(app);
    expect(out.checkIns.map(seen)).toEqual([unasked]);
    if (unasked === 'left out') expect(out.text).not.toMatch(/soreness/i);
  });

  it.each([1, 3, 5])('a stored %i is an answer and stays', async (stored) => {
    const app = setup();
    await app.send(TODAY, FULL);
    app.rows[0].soreness = stored;
    expect((await read(app)).checkIns.map(seen)).toEqual([stored]);
  });

  it.each([0, 6, -1, 2.5])('a stored %d was not asked, on an old row and a new one', async (n) => {
    const app = setup();
    await app.send(OLD, FULL);
    await app.send(TODAY, FULL);
    for (const row of app.rows) row.soreness = n;
    expect((await read(app)).checkIns.map(seen)).toEqual([unasked, unasked]);
  });

  it('of three check-ins with 0, 4 and 0 only the middle one has it', async () => {
    const app = setup();
    for (const day of ['2026-10-04', '2026-10-05', TODAY]) await app.send(day, FULL);
    app.rows[1].soreness = 4;
    const all = [unasked, 4, unasked];
    // The workout program reads the two newest.
    const expected = name === 'the workout program' ? all.slice(0, 2) : all;
    expect((await read(app)).checkIns.map(seen)).toEqual(expected);
  });
});

describe('the writer', () => {
  it('stores 0, answers null, and an edit of the day keeps a stored answer', async () => {
    const app = setup();
    expect(json(await app.send(TODAY, FULL))).toMatchObject({ mood: 4, soreness: null });
    expect(app.rows[0].soreness).toBe(0);
    app.rows[0].soreness = 4;
    expect(await app.send(TODAY, { mood: 5 })).toMatchObject({ mood: 5, soreness: 4 });
    expect(app.rows[0].soreness).toBe(4);
  });
});

it('what Roman reads about three check-ins of one client, word for word', async () => {
  const app = setup();
  await app.send('2026-10-04', { mood: 3, energy: 2, sleep_hours: 6, notes: 'Long week.' });
  await app.send('2026-10-05', { mood: 4, energy: 4, sleep_hours: 8 });
  await app.send(TODAY, { mood: 5, notes: 'Ready for leg day.' });
  app.rows[1].soreness = 4;
  const { text } = await TOLD["Roman's facts"](app);
  expect(listIn(text, 'check_ins')).toBe(
    '[{"date":"2026-10-06","type":"morning","mood":5,"energy":null,"sleep_hours":null,"notes":"Ready for leg day."},' +
      '{"date":"2026-10-05","type":"morning","mood":4,"energy":4,"soreness":4,"sleep_hours":8,"notes":null},' +
      '{"date":"2026-10-04","type":"morning","mood":3,"energy":2,"sleep_hours":6,"notes":"Long week."}]',
  );
});

// ─── a check-in without mood, energy or sleep ────────────────────────────────

describe.each([
  ['nothing but a date', {}],
  ['only a line', { notes: 'Good day' }],
  ['only a sleep of 0', { sleep_hours: 0 }],
] as Array<[string, { notes?: string; sleep_hours?: number }]>)('%s', (_name, given) => {
  const sleep = given.sleep_hours ?? null;
  const notes = given.notes ?? null;
  const row = { date: TODAY, type: 'morning', mood: null, energy: null, sleep_hours: sleep, notes };
  const event = {
    date: TODAY,
    kind: 'check_in',
    type: 'morning',
    ...(sleep === null ? {} : { sleep_hours: sleep }),
    ...(notes === null ? {} : { text: notes }),
  };
  const sent = async () => {
    const app = setup();
    await app.send(TODAY, given);
    return app;
  };

  it.each([
    ["Roman's facts", row],
    ["Roman's tool read_history", event],
    ['the weekly insight', row],
    ['the workout program', { energy: null, sleep_hours: sleep }],
  ])('%s: what was given and no made-up number', async (reader, expected) => {
    const { text, checkIns } = await TOLD[reader](await sent());
    expect(checkIns).toEqual([expected]);
    expect(text).not.toMatch(/null hours|undefined|NaN/);
  });

  it('the older context: null in the answer, a question mark in the text', async () => {
    const service = new ClientAIContextService((await sent()).db);
    const ctx = await service.build(CLIENT);
    expect(json(ctx.recent_check_ins)).toEqual([{ ...row, soreness: null }]);
    expect(service.renderForPrompt(ctx)).toContain(
      `- last_check_in: ${TODAY} (morning) mood=?, energy=?, sleep_h=${sleep ?? '?'}\n`,
    );
  });

  it("the report on a client's change: empty, not 0", async () => {
    const finance = fakeOf<FinanceAdminClient>({ isConfigured: () => false, hasAuth: () => false });
    const { data } = await new TransformationScorecardService((await sent()).db, finance).build();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      latest_mood: null,
      latest_energy: null,
      latest_sleep_hrs: sleep,
    });
    const csv = rowsToCsv(['latest_mood', 'latest_energy', 'latest_sleep_hrs'], data);
    expect(csv.split('\r\n')[1]).toBe(`,,${sleep ?? ''}`);
  });

  it('the message for a client at risk: not rated', async () => {
    const create = jest.fn(async (_request: { system: string }) => ({
      content: [{ type: 'text', text: 'Hi Robin' }],
      usage: { input_tokens: 5, output_tokens: 3 },
    }));
    const ptm = { getLatestPrediction: async () => ({ risk_score: 0.7, factors: [] }) };
    const service = new ChurnInterventionService(
      (await sent()).db,
      fakeOf<PtmService>(ptm),
      fakeOf({ get: () => 'test' }),
      grantAllEgress(),
      undefined,
      AnthropicHandle.bind(fakeOf<AnthropicMessagesClient>({ messages: { create } })),
    );
    await service.generateChurnDraft(COACH, CLIENT, {
      idempotency_key: '11111111-1111-4111-8111-111111111111',
    });
    expect(create.mock.calls[0][0].system).toContain('Mood: not rated. Energy: not rated.');
  });
});

it('the sleep insight: one night of 8 hours in a week of seven check-ins is 8, a given 0 stays 0', async () => {
  const app = setup();
  // Monday 2026-09-28 to Sunday 2026-10-04, then Monday 2026-10-05.
  for (const day of ['09-28', '09-29', '10-01', '10-02', '10-03', '10-04'])
    await app.send(`2026-${day}`, { mood: 4 });
  await app.send('2026-09-30', { sleep_hours: 8 });
  await app.send('2026-10-05', { sleep_hours: 0 });
  const service = new HolisticInsightsService(app.db, fakeOf<FinanceInsightsClient>({}));
  const { sleep } = await service['collectFitnessSeries'](CLIENT, 90);
  expect(sleep.map((week) => [week.value, week.sampleCount])).toEqual([
    [8, 1],
    [0, 1],
  ]);
});

// ─── the exports and the guard ───────────────────────────────────────────────

it('both exports stay a copy of what is stored', async () => {
  const app = setup();
  await app.send('2026-10-05', FULL);
  await app.send(TODAY, FULL);
  app.rows[0].soreness = 3;
  const { buffer } = await new DataExportService(app.db)['_buildArchive'](CLIENT, 'export-1');
  const file = JSON.parse(buffer.toString('utf8')) as { check_ins: Row[] };
  const account = await new AccountService(app.db, audit)['assembleExport'](CLIENT);
  const stored = [0, 3];
  expect(file.check_ins.map((r) => r.soreness).sort()).toEqual(stored);
  expect(account.check_ins.map((r) => r.soreness).sort()).toEqual(stored);
});

describe('a new reader has to decide', () => {
  const SRC = join(__dirname, '../src');
  const sources = (readdirSync(SRC, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .map((f) => ({ file: relative(SRC, join(SRC, f)).split(sep).join('/'), path: join(SRC, f) }))
    .map(({ file, path }) => ({ file, text: readFileSync(path, 'utf8') }))
    .filter(({ text }) => /soreness|checkIn\b|check_ins/.test(text))
    .map(({ file, text }) => ({
      file,
      tree: ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true),
    }));
  /** Files with a hit, and how many. */
  const count = (hit: (node: ts.Node) => boolean): Record<string, number> => {
    const found: Record<string, number> = {};
    for (const { file, tree } of sources) {
      const walk = (node: ts.Node): void => {
        if (hit(node)) found[file] = (found[file] ?? 0) + 1;
        ts.forEachChild(node, walk);
      };
      walk(tree);
    }
    return found;
  };

  it('the field soreness is named only by the rule, the writer and the readers above', () => {
    const named = count(
      (n) => (ts.isIdentifier(n) || ts.isStringLiteral(n)) && n.text === 'soreness',
    );
    // Not here yet: read src/check-ins/soreness.ts, use it, add a reader to this file, then the name.
    expect(Object.keys(named).sort()).toEqual([
      'ai/client-ai-context.service.ts',
      'ai/client-ai-context.types.ts',
      'ai/context/client-context.service.ts',
      'ai/context/client-context.types.ts',
      'ai/context/workout-context.service.ts',
      'check-ins/check-ins.service.ts',
      'check-ins/soreness.ts',
      'roman/context/roman-client-context.service.ts',
      'roman/context/roman-client-context.types.ts',
      'roman/memory/roman-timeline.reader.ts',
    ]);
  });

  it('whole check-in rows, soreness among them, are read only in these places', () => {
    const WHOLE = /\.checkIn\.(find(Many|First|Unique)(OrThrow)?|upsert|create|update|delete)$/;
    const property = (node: ts.Node, name: string) =>
      ts.isObjectLiteralExpression(node) && node.properties.some((p) => p.name?.getText() === name);
    const whole = count(
      (n) =>
        (ts.isCallExpression(n) &&
          WHOLE.test(n.expression.getText().replace(/\s+/g, '')) &&
          !n.arguments.some((a) => property(a, 'select'))) ||
        (ts.isPropertyAssignment(n) &&
          ['include', 'select'].includes(n.name.getText()) &&
          property(n.initializer, 'check_ins')),
    );
    expect(whole).toEqual({
      'ai/client-ai-context.service.ts': 1,
      'ai/context/client-context.service.ts': 1,
      'check-ins/check-ins.service.ts': 4, // the answer to POST and the three reads
      'coach/coach.service.ts': 1, // the timeline
      'community/plan-context/plan-context.repository.ts': 1, // its answer names no score
      'users/account.service.ts': 1, // the export: a copy of what is stored
    });
  });
});
