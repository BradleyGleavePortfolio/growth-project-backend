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
  const callLog: Array<{ success: boolean; tokensIn: number; tokensOut: number }> = [];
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
  const adapter = new AnthropicAdapter(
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
    workouts_today: '2026-12-20',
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

describe('the limit follows the size', () => {
  it('4 weeks of 4 days with 5 exercises is about 19,000 characters', () => {
    expect(program(4, 4, 5).length).toBeGreaterThan(18_000);
    expect(program(4, 4, 5).length).toBeLessThan(20_500);
  });

  it.each([
    [1, 3, 5],
    [4, 4, 5],
    [4, 4, 6],
    [4, 4, 8],
    [8, 5, 5],
    [12, 4, 5],
    [9, 6, 5],
    [11, 5, 5],
    [8, 7, 5],
  ])('%i weeks of %i days with %i exercises a day: a draft in one call', async (w, d, rows) => {
    const { generate, sent, drafts, recordUsage } = world([program(w, d, rows)]);
    await expect(generate(w, d)).resolves.toMatchObject({ draftId: 'draft-1' });
    expect(sent).toHaveLength(1);
    expect(drafts).toHaveLength(1);
    expect(drafts[0].generatedPayload.days).toHaveLength(w * d);
    expect(drafts[0].generatedPayload.days.every((day) => day.exercises.length === rows)).toBe(
      true,
    );
    expect(recordUsage).toHaveBeenCalledTimes(1);
  });

  it('every size: from 4,096 to 21,000 tokens, never less for more days', () => {
    const sizes: Array<[number, number]> = [];
    for (let w = 1; w <= 12; w++) {
      for (let d = 1; d <= 7; d++) sizes.push([w * d, programAnswerTokens(w, d)]);
    }
    const limits = sizes.sort((a, b) => a[0] - b[0]).map(([, limit]) => limit);
    expect(limits).toHaveLength(84);
    expect(limits.every(Number.isInteger)).toBe(true);
    expect(limits).toEqual([...limits].sort((a, b) => a - b));
    expect(limits[0]).toBe(4_096);
    expect(limits[83]).toBe(21_000);
  });

  it('every size the form offers either goes to the client package, which takes its limit, or is refused before', async () => {
    const refused: string[] = [];
    for (let w = 1; w <= 12; w++) {
      for (let d = 1; d <= 7; d++) {
        const { generate, sent } = world([program(w, d, 1)]);
        const { status } = await refusal(generate(w, d)); // the installed package throws when the limit is too high for it
        if (status === 422) refused.push(`${w}x${d}`);
        else expect([w, d, status]).toEqual([w, d, 200]);
        expect(sent.map((x) => x.max_tokens)).toEqual(
          status === 422 ? [] : [programAnswerTokens(w, d)],
        );
      }
    }
    expect(refused).toEqual(['9x7', '10x6', '10x7', '11x6', '11x7', '12x5', '12x6', '12x7']);
  });

  it('the model is told to write no line breaks or spare blanks and short notes', () => {
    const system = WorkoutProgramPrompt.system.replace(/\s+/g, ' ');
    expect(system).toContain(
      'Write the JSON on one line, with no line breaks and no spaces between its parts.',
    );
    expect(system).toContain('Keep the notes of an exercise to 10 words or fewer, or null.');
  });
});

describe('more than 56 training days are refused before the call', () => {
  // The form reaches 55 (11 by 5) and 56 (8 by 7), then 60. 56 and 57 weeks of one day show the edge itself.
  it.each([
    [57, 1],
    [12, 5],
    [10, 6],
    [9, 7],
    [12, 7],
  ])(
    '%i weeks of %i days: the same 422, and nothing was called, charged or written',
    async (w, d) => {
      const { generate, sent, callLog, drafts, canCharge, recordUsage } = world([program(1, 1, 5)]);
      expect(await refusal(generate(w, d))).toEqual({ status: 422, body: TOO_LONG });
      expect(sent).toHaveLength(0);
      expect(callLog).toHaveLength(0);
      expect(drafts).toHaveLength(0);
      expect(canCharge).not.toHaveBeenCalled();
      expect(recordUsage).not.toHaveBeenCalled();
    },
  );

  it.each([
    [56, 1],
    [11, 5],
  ])('%i weeks of %i days go to the model', async (w, d) => {
    const { generate, sent } = world([program(w, d, 1)]);
    await expect(generate(w, d)).resolves.toMatchObject({ draftId: 'draft-1' });
    expect(sent).toHaveLength(1);
  });

  it('sign-in and the coach role stand before the service, for every size', () => {
    const guards = Reflect.getMetadata('__guards__', CoachAIController) as unknown[];
    expect(guards).toEqual([JwtAuthGuard, CoachGuard]);
  });

  // The first two say who may ask, so they come before the refusal. Credits and consent guard spending and sending:
  // a refused size does neither, so they are asked for a size that goes.
  it.each([
    ['the engine is off', { engineOff: true }, 503, 503],
    ['not a client of this coach', { notTheirClient: true }, 404, 404],
    ['no credits left', { noCredits: true }, 402, 422],
    ['the client has not allowed it', { noConsent: true }, 403, 422],
  ] as const)('%s: a size that goes answers as before', async (_who, asker, goes, tooLong) => {
    const small = world([program(4, 4, 5)], asker);
    expect((await refusal(small.generate(4, 4))).status).toBe(goes);
    expect(small.sent).toHaveLength(0);
    const large = world([program(4, 4, 5)], asker);
    expect((await refusal(large.generate(12, 5))).status).toBe(tooLong);
    expect(large.sent).toHaveLength(0);
    expect(large.reader.calls).toHaveLength(0);
    expect(large.canCharge).not.toHaveBeenCalled();
    expect(small.drafts.length + large.drafts.length).toBe(0);
  });
});

describe('an answer that was cut off is said', () => {
  it('a size that goes, with more exercises than fit: 422 with one sentence, one call, no draft, nothing from the pool, the call log keeps the tokens', async () => {
    const { generate, sent, callLog, drafts, recordUsage } = world([program(8, 7, 8)]);
    expect(await refusal(generate(8, 7))).toEqual({ status: 422, body: TOO_LONG });
    expect(sent).toHaveLength(1);
    expect(drafts).toHaveLength(0);
    expect(recordUsage).not.toHaveBeenCalled();
    expect(callLog).toHaveLength(1);
    expect(callLog[0]).toMatchObject({
      success: true,
      tokensIn: 5_000,
      tokensOut: sent[0].max_tokens,
    });
  });

  it('broken but not cut off: one second try, as today', async () => {
    const { generate, sent, drafts, recordUsage } = world(['Here is the plan', program(1, 2, 5)]);
    await expect(generate(1, 2)).resolves.toMatchObject({ draftId: 'draft-1' });
    expect(sent).toHaveLength(2);
    expect(sent[1].max_tokens).toBe(sent[0].max_tokens);
    expect(drafts).toHaveLength(1);
    expect(recordUsage).toHaveBeenCalledTimes(1);
  });

  it('broken first, cut off on the second try: the same 422', async () => {
    const { generate, sent, drafts, recordUsage } = world(['Here is the plan', program(8, 7, 8)]);
    expect(await refusal(generate(8, 7))).toEqual({ status: 422, body: TOO_LONG });
    expect(sent).toHaveLength(2);
    expect(drafts).toHaveLength(0);
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it('broken twice and never cut off: no second sentence is invented, the error stays what it was', async () => {
    const { generate, sent, drafts, recordUsage } = world(['Here is the plan']);
    expect(await refusal(generate(1, 2))).toEqual({ status: 500, body: null });
    expect(sent).toHaveLength(2);
    expect(drafts).toHaveLength(0);
    expect(recordUsage).not.toHaveBeenCalled();
  });
});

describe('the wait for a long answer runs out (LO-1411-r1, LS-1411-r1)', () => {
  it.each([
    [12, 4],
    [8, 7],
  ])(
    '%i weeks of %i days: not asked for again, the same 422, and the call log keeps its row',
    async (w, d) => {
      const { generate, sent, callLog, drafts, recordUsage } = world([waitRanOut]);
      expect(await refusal(generate(w, d))).toEqual({ status: 422, body: TOO_LONG });
      expect(sent).toHaveLength(1);
      expect(drafts).toHaveLength(0);
      expect(recordUsage).not.toHaveBeenCalled();
      expect(callLog).toHaveLength(1);
      expect(callLog[0]).toMatchObject({ success: false, tokensIn: 0, tokensOut: 0 });
    },
  );

  it('on the second try of a broken answer: no third, the same 422', async () => {
    const { generate, sent, drafts } = world(['Here is the plan', waitRanOut]);
    expect(await refusal(generate(4, 4))).toEqual({ status: 422, body: TOO_LONG });
    expect(sent).toHaveLength(2);
    expect(drafts).toHaveLength(0);
  });

  it.each([
    ['the provider is busy', overloaded],
    ['the connection is lost', connectionLost],
  ])('a quick fault that passes is still tried again: %s', async (_fault, fault) => {
    const { generate, sent, drafts } = world([fault, program(4, 4, 5)]);
    await expect(generate(4, 4)).resolves.toMatchObject({ draftId: 'draft-1' });
    expect(sent).toHaveLength(2);
    expect(drafts).toHaveLength(1);
  });

  it('the meal plan and the weekly insight are tried four times, as before', async () => {
    const meal = world([waitRanOut]);
    const insight = world([waitRanOut]);
    const answers = await Promise.all([
      refusal(meal.service.generateMealPlan('coach-1', { clientId: 'client-1', days: 14 })),
      refusal(insight.service.generateClientInsight('coach-1', { clientId: 'client-1' })),
    ]);
    expect(answers.map(({ status }) => status)).toEqual([500, 500]);
    expect([meal.sent.length, insight.sent.length]).toEqual([4, 4]);
  }, 20_000);
});

describe('one log line for a program that did not come whole', () => {
  const lines: string[] = [];
  beforeEach(() => {
    lines.length = 0;
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...said: unknown[]) => void lines.push(said.map(String).join(' ')));
    }
  });
  afterEach(() => jest.restoreAllMocks());
  const about = () => lines.filter((line) => line.startsWith('Program not whole'));

  it.each([
    [
      'cut off',
      [program(8, 7, 8)],
      /^Program not whole: cut off, training_days=56 tokens=21000 ms=\d+$/,
    ],
    [
      'cut off on the second try',
      ['Here is the plan', program(8, 7, 8)],
      /^Program not whole: cut off, training_days=56 tokens=21000 ms=\d+$/,
    ],
    [
      'the wait ran out',
      [waitRanOut],
      /^Program not whole: wait ran out, training_days=56 tokens=unknown ms=\d+$/,
    ],
  ])(
    '%s: which of the two, days, tokens and milliseconds, and no word of anybody',
    async (_case, answers, line) => {
      const { generate } = world(answers);
      expect((await refusal(generate(8, 7, 'Mind the left ankle.'))).status).toBe(422);
      expect(about()).toEqual([expect.stringMatching(line)]);
      expect(lines.join('\n')).not.toMatch(/coach-1|client-1|ankle|strength|Squat|Lower A/);
    },
  );

  it.each([
    ['a program that came', 4, 4],
    ['a size refused before the call', 12, 5],
  ])('no line for %s', async (_case, w, d) => {
    await refusal(world([program(4, 4, 5)]).generate(w, d));
    expect(about()).toEqual([]);
  });
});

describe('an exercise without a name', () => {
  const unnamed = (id: string, name?: unknown) => exercise(1, { exercise_external_id: id, name });
  const nameOf = async (row: object) => {
    const { generate, drafts } = world([oneDay(row)]);
    await generate(1, 1);
    return drafts[0].generatedPayload.days[0].exercises[0].name;
  };

  it.each([
    ['no name, an id our list knows', unnamed('barbell-bench-press'), 'Barbell Bench Press'],
    [
      'a blank name, an id our list knows',
      unnamed('barbell-bench-press', '  '),
      'Barbell Bench Press',
    ],
    ['a number as the name', unnamed('barbell-bench-press', 7), 'Barbell Bench Press'],
    ['null as the name', unnamed('barbell-bench-press', null), 'Barbell Bench Press'],
    ['no name, an id our list does not know', unnamed('coach-special-move'), 'Exercise'],
    [
      'a number as the name, an id our list does not know',
      unnamed('coach-special-move', 7),
      'Exercise',
    ],
    ['a name of its own', unnamed('coach-special-move', 'Tempo Hold'), 'Tempo Hold'],
  ])('%s', async (_case, row, name) => {
    expect(await nameOf(row)).toBe(name);
  });

  // The injury check reads words. An exercise our list does not know has only its id for that when the name is missing.
  it.each([undefined, 'Include one exercise for the glutes.'])(
    'the injury check still reads the id, and the coach never does (coach notes: %s)',
    async (notes) => {
      const id = 'paused-jump-squat-hold';
      const { generate, drafts } = world([oneDay(unnamed(id))], { injuries: ['knee'] });
      await generate(1, 1, notes);
      const { days, coach_notes } = drafts[0].generatedPayload;
      expect(days[0].exercises.map((e) => e.exercise_external_id)).not.toContain(id);
      expect(days[0].exercises[0].notes).toContain('for the knee limitation');
      expect(JSON.stringify(days) + coach_notes).not.toContain(id);
    },
  );

  it('left out because no safe swap is left: the coach reads no id', async () => {
    const id = 'paused-jump-squat-hold';
    const rows = Array.from({ length: 14 }, () => unnamed(id));
    const { generate, drafts } = world([oneDay(...rows)], { injuries: ['knee'] });
    await generate(1, 1);
    const { days, coach_notes } = drafts[0].generatedPayload;
    expect(days[0].exercises.length).toBeLessThan(14);
    expect(coach_notes).toContain("Removed for the client's limitations: Exercise (knee).");
    expect(JSON.stringify(days) + coach_notes).not.toContain(id);
  });
});

describe('the other two callers are the same to the letter', () => {
  const JSON_ONLY =
    '\n\nIMPORTANT: respond with VALID JSON only. No prose before or after the JSON. No markdown code fences. The JSON must conform exactly to the schema described above.';
  const request = (max_tokens: number, system: string, user: unknown) => ({
    model: COACH_AI_MODEL,
    max_tokens,
    thinking: { type: 'between_tools' },
    output_config: { effort: 'high' },
    system: system + JSON_ONLY,
    messages: [{ role: 'user', content: user }],
  });

  it('meal plan: 4,096 tokens and one second try when cut off, as before', async () => {
    const { service, sent } = world(['x'.repeat(40_000)]);
    const call = service.generateMealPlan('coach-1', { clientId: 'client-1', days: 14 });
    expect(await refusal(call)).toEqual({ status: 500, body: null });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(
      request(4_096, MealPlanPrompt.system, expect.stringContaining('days: 14')),
    );
    expect(sent[1].max_tokens).toBe(4_096);
  });

  it('weekly insight: 1,024 tokens and one second try when cut off, as before', async () => {
    const { service, sent } = world(['x'.repeat(40_000)]);
    const call = service.generateClientInsight('coach-1', { clientId: 'client-1', windowDays: 30 });
    expect(await refusal(call)).toEqual({ status: 500, body: null });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(
      request(1_024, ClientInsightPrompt.system, expect.stringContaining('window_days: 30')),
    );
    expect(sent[1].max_tokens).toBe(1_024);
  });
});
