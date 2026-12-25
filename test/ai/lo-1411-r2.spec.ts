/**
 * AI-LONG-ANSWER-BE: a coach gets the AI program at the size the form opens on (4 weeks of 4 days).
 *
 * The real service, adapter, consent gate and client package run here. Only the network is a stand-in: it writes the
 * program it is told to, counts 4 characters as one token, and stops at the limit the request gave it, as the provider does.
 */
import { Logger } from '@nestjs/common';
import { COACH_AI_MODEL } from '../../src/ai/coach/coach-ai.constants';
import { CoachAIController } from '../../src/ai/coach/coach-ai.controller';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { AnthropicAdapter as MainAdapter } from './lo-1411-r2-main-adapter';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { createAnthropicClient } from '../../src/ai-egress/provider-clients';
import { ClientInsightPrompt } from '../../src/ai/prompts/client-insight.prompt';
import { MealPlanPrompt } from '../../src/ai/prompts/meal-plan.prompt';
import {
  programAnswerTokens,
  WorkoutProgramPrompt,
  type WorkoutProgramPayload,
} from '../../src/ai/prompts/workout-program.prompt';
import type { CoachAIBudgetService } from '../../src/ai-credits/coach-ai-budget.service';
import { CoachGuard } from '../../src/auth/coach.guard';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { egressWithGrants, fakeOf, withTx } from '../ai-egress/ai-egress.fakes';

const CHARS_PER_TOKEN = 4;
const TOO_LONG = {
  code: 'ai_program_too_long',
  message:
    'This program is too long to write in one go. Choose fewer weeks or fewer days a week, then generate again.',
};

const exercise = (order: number, more: object = {}) => ({
  exercise_external_id: 'barbell-back-squat',
  name: 'Barbell Back Squat',
  order,
  sets: 4,
  reps_or_duration_seconds: 8,
  unit: 'reps',
  weight_lbs: null,
  rest_seconds: 120,
  superset_group_id: null,
  notes: 'Stay tall',
  ...more,
});
/** A whole program as the prompt asks for it: every day of every week in full rows. */
const program = (weeks: number, daysPerWeek: number, rows: number) =>
  JSON.stringify({
    summary: 'A block that builds strength.',
    weeks,
    days_per_week: daysPerWeek,
    days: Array.from({ length: weeks * daysPerWeek }, (_, i) => ({
      week: Math.floor(i / daysPerWeek) + 1,
      day: (i % daysPerWeek) + 1,
      name: 'Lower A',
      type: 'strength',
      duration_estimate_minutes: 60,
      exercises: Array.from({ length: rows }, (_row, j) => exercise(j + 1)),
    })),
    coach_notes: 'Add weight when every set is done.',
  });
const oneDay = (...rows: object[]) =>
  JSON.stringify({
    weeks: 1,
    days_per_week: 1,
    days: [{ week: 1, day: 1, name: 'Lower', type: 'strength', exercises: rows }],
    coach_notes: 'Go.',
  });

interface Sent {
  model: string;
  max_tokens: number;
  thinking: unknown;
  output_config: unknown;
  system: string;
  messages: Array<{ role: string; content: string }>;
}

interface Asker {
  injuries?: string[];
  engineOff?: boolean;
  notTheirClient?: boolean;
  noConsent?: boolean;
  noCredits?: boolean;
}
/** What the network does in place of an answer. */
type Fault = () => Response;
const failed = (name: string, message: string, code: string): Fault => {
  return () => {
    const cause = Object.assign(new Error(message), { name, code });
    throw Object.assign(new TypeError('fetch failed'), { cause });
  };
};
/** Node's fetch after 300 seconds without a first byte; an answer that is not streamed sends it when it is whole. */
const waitRanOut = failed(
  'HeadersTimeoutError',
  'Headers Timeout Error',
  'UND_ERR_HEADERS_TIMEOUT',
);
const connectionLost = failed('Error', 'read ECONNRESET', 'ECONNRESET');
const overloaded: Fault = () =>
  new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error' } }), {
    status: 529,
    headers: { 'content-type': 'application/json' },
  });

type Real = () => Promise<Response>;
function world(answers: Array<string | Fault | Real>, opts: Asker & { main?: boolean } = {}) {
  const { egress, reader } = egressWithGrants(opts.noConsent ? [] : ['client-1']);
  const sent: Sent[] = [];
  const transport = async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as Sent;
    const answer = answers[Math.min(sent.length, answers.length - 1)];
    sent.push(body);
    if (typeof answer !== 'string') return answer();
    const room = body.max_tokens * CHARS_PER_TOKEN;
    const cut = answer.length > room;
    return new Response(
      JSON.stringify({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: answer.slice(0, room) }],
        stop_reason: cut ? 'max_tokens' : 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5_000,
          output_tokens: Math.ceil(Math.min(answer.length, room) / CHARS_PER_TOKEN),
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const callLog: Array<{ success: boolean; tokensIn: number; tokensOut: number; errorMessage?: string | null; latencyMs?: number }> = [];
  const drafts: Array<{ generatedPayload: WorkoutProgramPayload }> = [];
  const db = fakeOf<never>(
    withTx({
      aICallLog: {
        create: jest.fn(async ({ data }: { data: (typeof callLog)[number] }) => callLog.push(data)),
      },
      aIDraft: {
        create: jest.fn(async ({ data }: { data: (typeof drafts)[number] }) => {
          drafts.push(data);
          return { id: 'draft-1' };
        }),
      },
    }),
  );
  const canCharge = jest.fn(async () => ({
    allowed: !opts.noCredits,
    budget: {
      actual_used_cents: opts.noCredits ? 4_000 : 0,
      total_actual_available_cents: 4_000,
    },
  }));
  const recordUsage = jest.fn(async (_debit: { actualCostCents: number }) => ({ recorded: true }));
  const Adapter = opts.main ? (MainAdapter as unknown as typeof AnthropicAdapter) : AnthropicAdapter;
  const adapter = new Adapter(
    fakeOf({ get: () => undefined }),
    db,
    egress,
    createAnthropicClient('test-key', { fetch: transport as typeof fetch }),
  );
  const context = {
    identity: {},
    profile: { injuries: opts.injuries ?? [], workout_experience: 'intermediate' },
    prescribed: { calories: null, protein_g: null },
    recent_workout_assignments: [],
    recent_check_ins: [],
    weight_trend_90d: [],
    today: {},
    food_log_totals_last_7d: {},
    coach: { has_coach: true },
  };
  const service = new CoachAIService(
    db,
    fakeOf({ isReady: () => !opts.engineOff }),
    adapter,
    fakeOf({ build: async () => context }),
    fakeOf({}),
    fakeOf({
      assertCanAccessClient: async () => {
        if (opts.notTheirClient) throw new Error('no access');
      },
    }),
    fakeOf<CoachAIBudgetService>({
      resolveHeadCoachId: async (id: string) => id,
      canCharge,
      getBudgetDto: async () => ({}),
      recordUsage,
    }),
  );
  const generate = (weeks: number, daysPerWeek: number, notes?: string) =>
    service.generateWorkoutProgram('coach-1', { clientId: 'client-1', weeks, daysPerWeek, notes });
  return { service, generate, sent, callLog, drafts, canCharge, recordUsage, reader };
}

/** What a coach reads when the call fails: the status and the body. */
const refusal = (call: Promise<unknown>) =>
  call.then(
    () => ({ status: 200, body: null }),
    (e: { getStatus?: () => number; getResponse?: () => unknown }) => ({
      status: e.getStatus?.() ?? 500,
      body: e.getResponse?.() ?? null,
    }),
  );


void [CoachAIController, ClientInsightPrompt, MealPlanPrompt, programAnswerTokens, WorkoutProgramPrompt, CoachGuard, JwtAuthGuard, COACH_AI_MODEL, oneDay];
jest.setTimeout(90_000);
const http = (status: number): Fault => () =>
  new Response(JSON.stringify({ type: 'error', error: { type: 'api_error' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const note = (s: string) => process.stdout.write(`LO2 ${s}\n`);
const lines: string[] = [];
beforeEach(() => {
  lines.length = 0;
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const)
    jest.spyOn(Logger.prototype, level).mockImplementation((...said: unknown[]) => void lines.push(said.map(String).join(' ')));
});
afterEach(() => jest.restoreAllMocks());
const about = () => lines.filter((l) => l.startsWith('Program not whole'));

/** Node's own fetch with its own Agent, only with shorter waits. */
type AgentLike = new (o: object) => object;
const agentClass = async (): Promise<AgentLike> => {
  await fetch('http://127.0.0.1:1/').catch(() => undefined);
  const d = (globalThis as unknown as Record<symbol, object>)[Symbol.for('undici.globalDispatcher.1')];
  return d.constructor as AgentLike;
};

describe('real errors of Node fetch', () => {
  let server: Server;
  let url = '';
  beforeAll(async () => {
    server = createServer(() => undefined);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => { server.closeAllConnections(); server.close(); });

  it('no first byte: one call, one row, 422, no draft, nothing from the pool, one line', async () => {
    const Agent = await agentClass();
    const dispatcher = new Agent({ headersTimeout: 1000 });
    const w = world([() => fetch(url, { method: 'POST', body: '{}', dispatcher } as RequestInit)]);
    const got = await refusal(w.generate(8, 5, 'Mind the left ankle.'));
    note(`headers wait: ${JSON.stringify({ got, calls: w.sent.length, rows: w.callLog, lines })}`);
    expect(got).toEqual({ status: 422, body: TOO_LONG });
    expect([w.sent.length, w.callLog.length, w.drafts.length]).toEqual([1, 1, 0]);
    expect(w.recordUsage).not.toHaveBeenCalled();
    expect(about()).toHaveLength(1);
  });

  it('no connection within the wait, then a good line: what the coach of 4 by 4 gets', async () => {
    const Agent = await agentClass();
    const dispatcher = new Agent({ connect: { timeout: 1000 } });
    const blackhole = () => fetch('http://10.255.255.1:81/', { method: 'POST', body: '{}', dispatcher } as RequestInit);
    const w = world([blackhole, program(4, 4, 5)]);
    const got = await refusal(w.generate(4, 4));
    const m = world([blackhole, program(4, 4, 5)], { main: true });
    const before = await refusal(m.generate(4, 4));
    note(`connect wait: ${JSON.stringify({ got, calls: w.sent.length, rows: w.callLog, lines: about(), main: before, mainCalls: m.sent.length })}`);
    expect(got).toEqual({ status: 422, body: TOO_LONG });
    expect(w.sent).toHaveLength(1);
  });
});

describe('with cutOffError', () => {
  it('two busy answers, then the wait runs out: three calls, one row, 422, one line', async () => {
    const w = world([overloaded, overloaded, waitRanOut]);
    expect(await refusal(w.generate(12, 4))).toEqual({ status: 422, body: TOO_LONG });
    expect([w.sent.length, w.callLog.length, w.drafts.length, about().length]).toEqual([3, 1, 0, 1]);
    expect(w.recordUsage).not.toHaveBeenCalled();
  });
  it.each<[string, Fault]>([
    ['408', http(408)], ['429', http(429)], ['500', http(500)], ['503', http(503)], ['529', overloaded],
    ['ECONNRESET', connectionLost],
    ['ECONNREFUSED', failed('Error', 'connect ECONNREFUSED 1.2.3.4:443', 'ECONNREFUSED')],
    ['other side closed', failed('SocketError', 'other side closed', 'UND_ERR_SOCKET')],
    ['EAI_AGAIN', failed('Error', 'getaddrinfo EAI_AGAIN api', 'EAI_AGAIN')],
  ])('%s, then an answer: the draft comes on the second call', async (_n, fault) => {
    const w = world([fault, program(4, 4, 5)]);
    await expect(w.generate(4, 4)).resolves.toMatchObject({ draftId: 'draft-1' });
    expect([w.sent.length, w.drafts.length, about().length]).toEqual([2, 1, 0]);
  });
  it('a fault that stays: four calls and no W1', async () => {
    const w = world([connectionLost]);
    expect(await refusal(w.generate(4, 4))).toEqual({ status: 500, body: null });
    expect([w.sent.length, w.callLog.length, about().length]).toEqual([4, 1, 0]);
  });
});

describe('without cutOffError: beside main', () => {
  const cases: Array<[string, Array<string | Fault>]> = [
    ['the wait runs out each time', [waitRanOut]],
    ['the wait runs out twice, then a broken answer, then the wait', [waitRanOut, waitRanOut, 'no', waitRanOut]],
    ['busy, then a broken answer', [overloaded, 'no']],
    ['a refused request', [http(400)]],
    ['cut off at the limit', ['{"a":"' + 'x'.repeat(200_000)]],
  ];
  it.each(cases)('%s: requests, rows, debits and outcome are the same', async (name, answers) => {
    const run = async (main: boolean) => {
      const one = async (kind: 'meal' | 'insight') => {
        const w = world(answers, { main });
        const call = kind === 'meal'
          ? w.service.generateMealPlan('coach-1', { clientId: 'client-1', days: 14 })
          : w.service.generateClientInsight('coach-1', { clientId: 'client-1' });
        const outcome = await call.then((v) => ({ ok: v }), (e: Error) => ({ name: e.constructor.name, message: e.message }));
        return { outcome, sent: w.sent, rows: w.callLog.map(({ latencyMs: _ms, ...r }) => r), debits: w.recordUsage.mock.calls.length };
      };
      return Promise.all([one('meal'), one('insight')]);
    };
    const [now, main] = await Promise.all([run(false), run(true)]);
    note(`${name}: ${now.map((r) => `${r.sent.length} calls ${r.rows.length} rows ${JSON.stringify(r.outcome).slice(0, 90)}`).join(' | ')}`);
    expect(now).toEqual(main);
    expect(about()).toEqual([]);
  });
});
