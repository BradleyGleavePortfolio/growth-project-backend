/** LS-1411 round 2: attack on the ending of a long wait. Main's adapter runs beside the one of this head. */
import { Logger } from '@nestjs/common';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { AnthropicAdapter as MainAdapter } from './ls1411r2-main.adapter';
import { createAnthropicClient } from '../../src/ai-egress/provider-clients';
import type { WorkoutProgramPayload } from '../../src/ai/prompts/workout-program.prompt';
import type { CoachAIBudgetService } from '../../src/ai-credits/coach-ai-budget.service';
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
  main?: boolean;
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

function world(answers: Array<string | Fault>, opts: Asker = {}) {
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
  const callLog: Array<Record<string, unknown>> = [];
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
  const adapter = new (opts.main ? fakeOf<typeof AnthropicAdapter>(MainAdapter) : AnthropicAdapter)(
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


/** The clock the adapter reads, moved on by hand: a fault that takes minutes costs no minutes here. */
let ahead = 0;
const after = (seconds: number, fault: Fault): Fault => {
  return () => {
    ahead += seconds * 1000;
    return fault();
  };
};
const status = (code: number, type: string, headers: Record<string, string> = {}): Fault => {
  return () =>
    new Response(JSON.stringify({ type: 'error', error: { type, message: 'no' } }), {
      status: code,
      headers: { 'content-type': 'application/json', ...headers },
    });
};
const noConnection = failed(
  'ConnectTimeoutError',
  'Connect Timeout Error (attempted address: api.example.com:443, timeout: 10000ms)',
  'UND_ERR_CONNECT_TIMEOUT',
);
const deadSocket = failed('Error', 'read ETIMEDOUT', 'ETIMEDOUT');
const bodyStalls: Fault = () => {
  const cause = Object.assign(new Error('Body Timeout Error'), {
    name: 'BodyTimeoutError',
    code: 'UND_ERR_BODY_TIMEOUT',
  });
  const body = new ReadableStream({
    start: (c) => c.error(Object.assign(new TypeError('terminated'), { cause })),
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
};

const lines: string[] = [];
const real = Date.now.bind(Date);
beforeEach(() => {
  ahead = 0;
  lines.length = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest
      .spyOn(Logger.prototype, level)
      .mockImplementation((...said: unknown[]) => void lines.push(said.map(String).join(' ')));
  }
});
afterEach(() => jest.restoreAllMocks());

type World = ReturnType<typeof world>;
const seen = async (w: World, call: Promise<unknown>) => {
  const outcome = await refusal(call);
  return {
    outcome,
    calls: w.sent.length,
    sent: w.sent,
    drafts: w.drafts.map((d) => d.generatedPayload),
    debits: w.recordUsage.mock.calls.map(([d]) => d),
    rows: w.callLog.map(({ latencyMs: _ms, ...row }) => row),
  };
};
const say = (name: string, what: object) =>
  process.stdout.write(`LS1411R2 ${name} ${JSON.stringify(what)}\n`);

const MEAL = JSON.stringify({
  summary: 'Week',
  days: [{ day: 1, meals: [], daily_totals: { calories: 2000, protein_g: 150, carbs_g: 200, fat_g: 60 } }],
  coach_notes: '',
});
const INSIGHT = JSON.stringify({
  summary: 'Good week',
  wins: ['a'],
  concerns: [],
  suggested_actions: ['b'],
  questions_for_coach: [],
});
const LONG_JUNK = 'x'.repeat(90_000);
const busy = status(429, 'rate_limit_error');

type Answers = Array<string | Fault>;
const SEQUENCES: Array<[string, (good: string) => Answers]> = [
  ['the wait runs out every time', () => [waitRanOut]],
  ['the wait runs out once, then an answer', (good) => [waitRanOut, good]],
  ['no connection in 10 s, then an answer', (good) => [noConnection, good]],
  ['429, then an answer', (good) => [busy, good]],
  ['529 twice, then an answer', (good) => [overloaded, overloaded, good]],
  ['500, wait runs out, connection lost, then an answer', (good) => [status(500, 'api_error'), waitRanOut, connectionLost, good]],
  ['504 every time', () => [status(504, 'timeout_error')]],
  ['400', () => [status(400, 'invalid_request_error')]],
  ['a fault the provider says not to try again', () => [status(529, 'overloaded_error', { 'x-should-retry': 'false' })]],
  ['broken, wait runs out, then an answer', (good) => ['Here it is', waitRanOut, good]],
  ['broken twice', () => ['Here it is', 'and again']],
  ['cut off twice', () => [LONG_JUNK]],
  ['cut off, then an answer', (good) => [LONG_JUNK, good]],
  ['the body stops after its headers', () => [bodyStalls]],
];

describe('the two callers without cutOffError: this head beside main, in every fault', () => {
  it.each(SEQUENCES)(
    '%s',
    async (name, answers) => {
      const pair = async (main: boolean) => {
        const meal = world(answers(MEAL), { main });
        const insight = world(answers(INSIGHT), { main });
        return Promise.all([
          seen(meal, meal.service.generateMealPlan('coach-1', { clientId: 'client-1', days: 14 })),
          seen(insight, insight.service.generateClientInsight('coach-1', { clientId: 'client-1' })),
        ]);
      };
      const [here, onMain] = await Promise.all([pair(false), pair(true)]);
      expect(here).toEqual(onMain);
      say(`pair | ${name}`, here.map(({ outcome, calls, rows, drafts, debits }) => ({ status: outcome.status, calls, rows: rows.length, drafts: drafts.length, debits: debits.length })));
    },
    40_000,
  );
});

describe('the program: which faults still get their second try', () => {
  const quick: Array<[string, Fault]> = [
    ['429', busy],
    ['529', overloaded],
    ['500', status(500, 'api_error')],
    ['connection reset', connectionLost],
  ];
  it.each(quick)('%s, then an answer: a draft, two calls, as on main', async (_n, fault) => {
    for (const main of [false, true]) {
      const w = world([fault, program(1, 1, 5)], { main });
      const got = await seen(w, w.generate(1, 1));
      expect([got.outcome.status, got.calls, got.drafts.length]).toEqual([200, 2, 1]);
    }
  });

  // C1: red on purpose. A fault that passes within seconds, and main brings the draft.
  it.each([
    ['no connection within 10 seconds', noConnection, 10],
    ['a kept connection that is dead', deadSocket, 5],
  ])('C1 %s, then an answer: a draft, as on main', async (name, fault, seconds) => {
    const onMain = world([after(seconds, fault), program(1, 1, 5)], { main: true });
    const there = await seen(onMain, onMain.generate(1, 1));
    expect([there.outcome.status, there.calls]).toEqual([200, 2]);
    lines.length = 0;
    const w = world([after(seconds, fault), program(1, 1, 5)]);
    const here = await seen(w, w.generate(1, 1));
    say(`C1 | ${name}`, { outcome: here.outcome, calls: here.calls, lines });
    expect([here.outcome.status, here.calls]).toEqual([200, 2]);
  });

  it('faults that take minutes and are no time-out of the package: how often it is asked', async () => {
    const slow: Array<[string, Fault]> = [
      ['cut connection after 290 s', connectionLost],
      ['504 after 290 s', status(504, 'timeout_error')],
      ['529 after 290 s', overloaded],
      ['the body stops after its headers', bodyStalls],
    ];
    const got = await Promise.all(
      slow.map(async ([name, fault]) => {
        const [here, there] = [world([fault]), world([fault], { main: true })];
        const [a, b] = await Promise.all([seen(here, here.generate(8, 7)), seen(there, there.generate(8, 7))]);
        return [name, a.outcome.status, a.calls, b.outcome.status, b.calls];
      }),
    );
    say('slow faults, status and calls here, then on main', got);
    for (const [, s, c, ms, mc] of got) expect([s, c]).toEqual([ms, mc]);
  }, 40_000);
});

describe('the wait runs out', () => {
  it.each([
    ['at once', [after(300, waitRanOut), program(8, 7, 5)], 1],
    ['after three quick faults', [busy, overloaded, connectionLost, after(300, waitRanOut), program(8, 7, 5)], 4],
    ['after one quick fault', [busy, after(300, waitRanOut), program(8, 7, 5)], 2],
    ['on the second try of a broken answer', ['Here it is', after(300, waitRanOut), program(8, 7, 5)], 2],
    ['a quick fault, then on the second try of a broken answer', ['Here it is', busy, after(300, waitRanOut), program(8, 7, 5)], 3],
  ] as Array<[string, Answers, number]>)(
    '%s: no further call, the 422, no draft, no debit, one line of numbers',
    async (name, answers, calls) => {
      const w = world(answers);
      const got = await seen(w, w.generate(8, 7, 'Secretword ankle'));
      expect(got.outcome).toEqual({ status: 422, body: TOO_LONG });
      expect([got.calls, got.drafts.length, got.debits.length]).toEqual([calls, 0, 0]);
      const about = lines.filter((l) => l.startsWith('Program not whole'));
      say(`wait | ${name}`, { about, rows: got.rows.map((r) => [r.success, r.tokensOut, r.errorMessage]) });
      expect(about).toHaveLength(1);
      expect(about[0]).toMatch(/^Program not whole: wait ran out, training_days=56 tokens=unknown ms=30\d{4}$/);
      expect(lines.join('\n') + JSON.stringify(got.rows.map((r) => r.errorMessage))).not.toMatch(
        /Secretword|ankle|client-1|coach-1|Squat|strength/,
      );
    },
    40_000,
  );

  it('two coaches at once: each line has its own days, one ending does not touch the other', async () => {
    const [a, b] = [world([after(300, waitRanOut)]), world([program(4, 4, 5)])];
    const [x, y] = await Promise.all([seen(a, a.generate(8, 7)), seen(b, b.generate(4, 4))]);
    expect([x.outcome.status, y.outcome.status]).toEqual([422, 200]);
    expect(lines.filter((l) => l.startsWith('Program not whole'))).toHaveLength(1);
  });
});
