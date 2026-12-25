/**
 * LS round 1 on AI-LONG-ANSWER-BE. The real service, adapter, consent gate and client package; only the network is a stand-in.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { AnthropicAdapter as BaseAdapter } from '../../src/ai/adapters/ls-base.adapter';
import { createAnthropicClient } from '../../src/ai-egress/provider-clients';
import { WorkoutProgramPrompt } from '../../src/ai/prompts/workout-program.prompt';
import { WorkoutProgramPrompt as BasePrompt } from '../../src/ai/prompts/ls-base.prompt';
import { applyProgramSafety } from '../../src/ai/gateway/workout-builder/training-substitutions';
import { applyProgramSafety as baseSafety } from '../../src/ai/gateway/workout-builder/ls-base-substitutions';
import { INJURY_AREAS } from '../../src/onboarding/consultation-answers';
import { SEED_EXERCISES, findSeedByName } from '../../src/exercise-library/seed-catalog';
import { egressWithGrants, fakeOf, withTx } from '../ai-egress/ai-egress.fakes';

const TOO_LONG_CODE = 'ai_program_too_long';
const row = (order: number, more: object = {}) => ({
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
const program = (weeks: number, perWeek: number, rows: number, days = weeks * perWeek) =>
  JSON.stringify({
    summary: 'A block that builds strength.',
    weeks,
    days_per_week: perWeek,
    days: Array.from({ length: days }, (_, i) => ({
      week: Math.floor(i / perWeek) + 1,
      day: (i % perWeek) + 1,
      name: 'Lower A',
      type: 'strength',
      duration_estimate_minutes: 60,
      exercises: Array.from({ length: rows }, (_r, j) => row(j + 1)),
    })),
    coach_notes: 'Add weight when every set is done.',
  });

type Answer = { text: string; stop?: string | null };
const wire = (body: { model: string }, a: Answer) =>
  JSON.stringify({
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: body.model,
    content: [{ type: 'text', text: a.text }],
    stop_reason: a.stop === undefined ? 'end_turn' : a.stop,
    stop_sequence: null,
    usage: { input_tokens: 5_000, output_tokens: Math.ceil(a.text.length / 4) },
  });

function world(
  answers: Answer[],
  opts: { fetch?: typeof fetch; Adapter?: typeof AnthropicAdapter } = {},
) {
  const { egress } = egressWithGrants(['client-1']);
  const sent: Array<Record<string, unknown>> = [];
  const transport = (async (_u: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body));
    const a = answers[Math.min(sent.length, answers.length - 1)];
    sent.push(body);
    return new Response(wire(body, a), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const callLog: Array<Record<string, unknown>> = [];
  const drafts: Array<{ generatedPayload: { days: Array<{ exercises: unknown[] }> } & Record<string, unknown> }> = [];
  const db = fakeOf<never>(
    withTx({
      aICallLog: { create: jest.fn(async ({ data }: { data: never }) => callLog.push(data)) },
      aIDraft: {
        create: jest.fn(async ({ data }: { data: never }) => {
          drafts.push(data);
          return { id: 'draft-1' };
        }),
      },
    }),
  );
  const recordUsage = jest.fn(async (_d: { actualCostCents: number }) => ({ recorded: true }));
  const Adapter = opts.Adapter ?? AnthropicAdapter;
  const adapter = new Adapter(
    fakeOf({ get: () => undefined }),
    db,
    egress,
    createAnthropicClient('test-key', { fetch: opts.fetch ?? transport }),
  );
  const context = {
    identity: {},
    profile: { injuries: [], workout_experience: 'intermediate' },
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
    fakeOf({ isReady: () => true }),
    adapter,
    fakeOf({ build: async () => context }),
    fakeOf({}),
    fakeOf({ assertCanAccessClient: async () => undefined }),
    fakeOf({
      resolveHeadCoachId: async (id: string) => id,
      canCharge: async () => ({
        allowed: true,
        budget: { actual_used_cents: 0, total_actual_available_cents: 4_000 },
      }),
      getBudgetDto: async () => ({}),
      recordUsage,
    }),
  );
  const generate = (weeks: number, daysPerWeek: number) =>
    service.generateWorkoutProgram('coach-1', { clientId: 'client-1', weeks, daysPerWeek });
  return { service, generate, sent, callLog, drafts, recordUsage };
}
const outcome = (call: Promise<unknown>) =>
  call.then(
    () => ({ status: 200, code: null as string | null }),
    (e: { getStatus?: () => number; getResponse?: () => { code?: string } }) => ({
      status: e.getStatus?.() ?? 500,
      code: e.getResponse?.().code ?? null,
    }),
  );
const say = (label: string, value: unknown) =>
  process.stdout.write(`LS1411 ${label}: ${JSON.stringify(value)}\n`);

describe('F1 an answer that takes over 300 seconds', () => {
  // Node's own fetch gives up when no header has come for 300 seconds, and the client package sets nothing else.
  it('is waited for and asked for once', async () => {
    let asked = 0;
    const times: number[] = [];
    const t0 = Date.now();
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        asked += 1;
        times.push(Date.now() - t0);
        const send = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(wire(JSON.parse(raw), { text: program(8, 7, 5) }));
        };
        if (asked === 1) setTimeout(send, 310_000).unref();
        else send();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const local = ((_u: unknown, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${port}/v1/messages`, init)) as typeof fetch;
    const { generate, callLog, drafts } = world([], { fetch: local });
    const got = await outcome(generate(8, 7));
    say('F1', { got, asked, times, seconds: Math.round((Date.now() - t0) / 1000), callLog, drafts: drafts.length, node: process.version });
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    expect(asked).toBe(1);
  }, 420_000);

  it('that never comes in time is not asked for four times', async () => {
    let asked = 0;
    const gaveUp = (async () => {
      asked += 1;
      const cause = Object.assign(new Error('Headers Timeout Error'), {
        name: 'HeadersTimeoutError',
        code: 'UND_ERR_HEADERS_TIMEOUT',
      });
      throw new TypeError('fetch failed', { cause } as never);
    }) as typeof fetch;
    const { generate, callLog, recordUsage } = world([], { fetch: gaveUp });
    const got = await outcome(generate(8, 7));
    say('F1b', { got, asked, callLog, charged: recordUsage.mock.calls.length });
    expect(asked).toBe(1);
  }, 30_000);
});

describe('A cut at every place', () => {
  const whole = program(4, 4, 5);
  it('every 41st letter, the first ones and the last ones: 422, one call, no draft, nothing charged', async () => {
    const places = new Set<number>([0, 1, 2, 3]);
    for (let k = 5; k < whole.length; k += 41) places.add(k);
    for (let k = 1; k <= 60; k++) places.add(whole.length - k);
    const wrong: unknown[] = [];
    for (const k of places) {
      const w = world([{ text: whole.slice(0, k), stop: 'max_tokens' }]);
      const got = await outcome(w.generate(4, 4));
      if (got.status !== 422 || got.code !== TOO_LONG_CODE || w.sent.length !== 1 || w.drafts.length || w.recordUsage.mock.calls.length || w.callLog.length !== 1)
        wrong.push([k, got, w.sent.length, w.drafts.length]);
    }
    say('A1', { places: places.size, wrong: wrong.length });
    expect(wrong).toEqual([]);
  }, 60_000);

  it('the same on the second try', async () => {
    const wrong: unknown[] = [];
    for (let k = 0; k < whole.length; k += 211) {
      const w = world([{ text: 'Here is the plan' }, { text: whole.slice(0, k), stop: 'max_tokens' }]);
      const got = await outcome(w.generate(4, 4));
      if (got.status !== 422 || w.sent.length !== 2 || w.drafts.length || w.recordUsage.mock.calls.length || w.callLog.length !== 2)
        wrong.push([k, got, w.sent.length]);
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  it('right after the last bracket: the whole program is a draft', async () => {
    const w = world([{ text: whole, stop: 'max_tokens' }]);
    expect(await outcome(w.generate(4, 4))).toEqual({ status: 200, code: null });
    expect(w.drafts[0].generatedPayload.days).toHaveLength(16);
    expect(w.sent).toHaveLength(1);
  });

  it('told, not judged: whole but with words after it, a fence that never closed, fewer days than asked, a refusal', async () => {
    const seen: Record<string, unknown> = {};
    for (const [label, answer] of [
      ['words after it', { text: `${whole}\nNote`, stop: 'max_tokens' }],
      ['open fence', { text: '```json\n' + whole, stop: 'max_tokens' }],
      ['8 of 16 days', { text: program(4, 4, 5, 8) }],
      ['no days', { text: program(4, 4, 5, 0) }],
      ['no stop reason, broken', { text: '{', stop: null }],
      ['refusal', { text: '', stop: 'refusal' }],
    ] as Array<[string, Answer]>) {
      const w = world([answer]);
      const got = await outcome(w.generate(4, 4));
      seen[label] = { ...got, calls: w.sent.length, days: w.drafts[0]?.generatedPayload.days.length ?? null, notes: w.drafts[0]?.generatedPayload.coach_notes ?? null, charged: w.recordUsage.mock.calls.length };
    }
    say('A4', seen);
  });

  it('no word of an answer that was cut off stands in a log line or in the 422', async () => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) =>
      jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))),
    );
    const secret = 'Zebra Quartz';
    const cut = world([{ text: whole.replace('Lower A', secret).slice(0, 900), stop: 'max_tokens' }]);
    await outcome(cut.generate(4, 4));
    const onCut = [...lines];
    lines.length = 0;
    const broken = world([{ text: `${secret} {` }]);
    await outcome(broken.generate(4, 4));
    const onBroken = [...lines];
    lines.length = 0;
    const base = world([{ text: `${secret} {` }], { Adapter: BaseAdapter as never });
    await outcome(base.generate(4, 4));
    say('A5', { onCut, onBroken, baseOnBroken: lines });
    spies.forEach((s) => s.mockRestore());
    expect(onCut.join('\n')).not.toContain(secret);
  });
});

describe('B insight and meal plan: base against head, every request to the letter', () => {
  const insight = JSON.stringify({ summary: 'ok', wins: [], concerns: [], suggestions: [], suggested_message: '' });
  const answers: Record<string, Answer[]> = {
    good: [{ text: insight }],
    'broken twice': [{ text: 'no' }],
    'cut twice': [{ text: 'x'.repeat(9_000), stop: 'max_tokens' }],
    'cut, then broken': [{ text: '{"a":', stop: 'max_tokens' }, { text: 'no' }],
  };
  it.each(Object.keys(answers))('%s', async (label) => {
    const run = async (Adapter: never) => {
      const out: unknown[] = [];
      for (const kind of ['insight', 'meal'] as const) {
        const w = world(answers[label], { Adapter });
        const got = await outcome(
          kind === 'insight'
            ? w.service.generateClientInsight('coach-1', { clientId: 'client-1', windowDays: 7 })
            : w.service.generateMealPlan('coach-1', { clientId: 'client-1', days: 7 }),
        );
        out.push({ kind, got, sent: w.sent, charged: w.recordUsage.mock.calls, log: w.callLog.map((l) => ({ ...l, latencyMs: 0 })) });
      }
      return out;
    };
    const [base, head] = [await run(BaseAdapter as never), await run(AnthropicAdapter as never)];
    say('B', { label, calls: (head as Array<{ sent: unknown[]; got: unknown }>).map((x) => [x.sent.length, x.got]) });
    expect(head).toEqual(base);
  });
});

describe('C the injury check: base against head', () => {
  const one = (exercise: object) => ({ weeks: 1, days_per_week: 1, summary: '', coach_notes: '', days: [{ week: 1, day: 1, name: 'A', type: 'strength', exercises: [exercise] }] });
  const run = (prompt: { validate: (x: never) => unknown }, safety: typeof applyProgramSafety, exercise: object, injuries: readonly string[], coachText = '') => {
    const payload = prompt.validate(one(exercise) as never) as { days: Array<{ exercises: Array<{ exercise_external_id: string; name: string; notes?: string | null }> }> };
    const report = safety(payload.days as never, { injuries: injuries as never, coachText, lastWeightById: new Map(), experience: 'intermediate' });
    return { days: payload.days, report };
  };
  const names = [...new Set(SEED_EXERCISES.flatMap((e) => [e.name, ...((e as unknown as { aliases?: string[] }).aliases ?? [])]))];
  const slug = (n: string) => n.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const areas = INJURY_AREAS.filter((a) => a !== 'other');

  it('a row with a name of its own: the same rows and the same report', () => {
    const differ: string[] = [];
    for (const n of names) for (const a of areas) {
      const ex = row(1, { exercise_external_id: slug(n), name: n });
      if (JSON.stringify(run(WorkoutProgramPrompt as never, applyProgramSafety, ex, [a])) !== JSON.stringify(run(BasePrompt as never, baseSafety as never, ex, [a]))) differ.push(`${n}/${a}`);
    }
    say('C1', { names: names.length, differ });
    expect(differ).toEqual([]);
  }, 240_000);

  it('a row without a name: what the check decides', () => {
    const differ: unknown[] = [];
    const shownIds: string[] = [];
    const made = ['paused-jump-squat-hold', 'coach-special-move', 'tempo-overhead-press-x', 'sled-sprint-hill', 'weird-deadlift-thing', 'atg-lunge-walk', 'box-jump-over-x', 'neutral-grip-dip-x', 'my-good-morning-x'];
    for (const id of [...names.map(slug), ...made]) for (const a of areas) for (const name of [undefined, 7]) {
      const ex = row(1, { exercise_external_id: id, name });
      const h = run(WorkoutProgramPrompt as never, applyProgramSafety, ex, [a]);
      const b = run(BasePrompt as never, baseSafety as never, { ...ex, name: undefined }, [a]);
      const ids = (x: typeof h) => x.days[0].exercises.map((e) => e.exercise_external_id).join();
      if (ids(h) !== ids(b)) differ.push([id, a, ids(b), ids(h)]);
      if (JSON.stringify(h.days[0].exercises.map((e) => [e.name, e.notes])).includes(id) && id.includes('-')) shownIds.push(id);
    }
    say('C2', { differ, shownIds: [...new Set(shownIds)] });
    say('C2 name', { exercise: findSeedByName('Exercise')?.name ?? null, plyo: findSeedByName('plyo-push-up'), burpee: findSeedByName('dumbbell-burpee-snatch') });
  }, 240_000);
});
