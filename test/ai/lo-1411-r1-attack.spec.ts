/* LO lens, round 1: attacks. Never merge. */
import { Logger } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import { createAnthropicClient } from '../../src/ai-egress/provider-clients';
import type { CoachAIBudgetService } from '../../src/ai-credits/coach-ai-budget.service';
import { WorkoutProgramPrompt, programAnswerTokens } from '../../src/ai/prompts/workout-program.prompt';
import { applyProgramSafety } from '../../src/ai/gateway/workout-builder/training-substitutions';
import { INJURY_AREAS } from '../../src/ai/gateway/workout-builder/training-safety.constants';
import { SEED_EXERCISES } from '../../src/exercise-library/seed-catalog';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { egressWithGrants, fakeOf, withTx } from '../ai-egress/ai-egress.fakes';

const say = (line: string) => process.stdout.write(`LO-1411 ${line}\n`);
const row = (order: number, more: object = {}) => ({
  exercise_external_id: 'barbell-back-squat', name: 'Barbell Back Squat', order, sets: 4, reps_or_duration_seconds: 8,
  unit: 'reps', weight_lbs: null, rest_seconds: 120, superset_group_id: null, notes: 'Stay tall', ...more,
});
const program = (weeks: number, dpw: number, rows: number, days = weeks * dpw) =>
  JSON.stringify({
    summary: 'A block.', weeks, days_per_week: dpw,
    days: Array.from({ length: days }, (_, i) => ({
      week: Math.floor(i / dpw) + 1, day: (i % dpw) + 1, name: 'Lower A', type: 'strength', duration_estimate_minutes: 60,
      exercises: Array.from({ length: rows }, (_r, j) => row(j + 1)),
    })),
    coach_notes: 'Add weight.',
  });
type Answer = { text?: string; stop?: string; down?: boolean };
function world(answers: Answer[]) {
  const { egress } = egressWithGrants(['client-1']);
  let calls = 0;
  const transport = async () => {
    const a = answers[Math.min(calls, answers.length - 1)];
    calls++;
    if (a.down) {
      const cause = Object.assign(new Error('Headers Timeout Error'), { name: 'HeadersTimeoutError', code: 'UND_ERR_HEADERS_TIMEOUT' });
      throw Object.assign(new TypeError('fetch failed'), { cause });
    }
    return new Response(
      JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'stand-in', content: a.text == null ? [] : [{ type: 'text', text: a.text }], stop_reason: a.stop ?? 'end_turn', stop_sequence: null, usage: { input_tokens: 5000, output_tokens: 21000 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const log: Array<Record<string, unknown>> = [];
  const drafts: Array<{ generatedPayload: { days: Array<{ exercises: Array<{ name: string }> }>; coach_notes: string } }> = [];
  const db = fakeOf<never>(withTx({
    aICallLog: { create: async ({ data }: { data: Record<string, unknown> }) => log.push(data) },
    aIDraft: { create: async ({ data }: { data: (typeof drafts)[number] }) => { drafts.push(data); return { id: 'd' }; } },
  }));
  const taken: number[] = [];
  const ctx = { identity: {}, profile: { injuries: [], workout_experience: 'intermediate' }, prescribed: {}, recent_workout_assignments: [], recent_check_ins: [], weight_trend_90d: [], today: {}, food_log_totals_last_7d: {}, coach: {} };
  const service = new CoachAIService(
    db, fakeOf({ isReady: () => true }),
    new AnthropicAdapter(fakeOf({ get: () => undefined }), db, egress, createAnthropicClient('test-key', { fetch: transport as unknown as typeof fetch })),
    fakeOf({ build: async () => ctx }), fakeOf({}), fakeOf({ assertCanAccessClient: async () => undefined }),
    fakeOf<CoachAIBudgetService>({
      resolveHeadCoachId: async (id: string) => id,
      canCharge: async () => ({ allowed: true, budget: { actual_used_cents: 0, total_actual_available_cents: 4000 } }),
      getBudgetDto: async () => ({}),
      recordUsage: async (d: { actualCostCents: number }) => { taken.push(d.actualCostCents); return { recorded: true }; },
    }),
  );
  const ask = (weeks: number, daysPerWeek: number, notes?: string) =>
    service.generateWorkoutProgram('coach-1', { clientId: 'client-1', weeks, daysPerWeek, notes }).then(
      () => ({ status: 200, err: null as unknown }),
      (err: { getStatus?: () => number }) => ({ status: err.getStatus?.() ?? 500, err: err as unknown }),
    );
  return { ask, calls: () => calls, log, drafts, taken };
}

describe('LO-1411 attacks', () => {
  it('limits against the installed package', () => {
    const client = new Anthropic({ apiKey: 'test-key' }) as unknown as { calculateNonstreamingTimeout(n: number): number };
    const sizes = [[1, 1], [4, 4], [8, 5], [12, 4], [12, 7]].map(([w, d]) => [w, d, programAnswerTokens(w, d), client.calculateNonstreamingTimeout(programAnswerTokens(w, d))]);
    say(`limits ${JSON.stringify(sizes)}`);
    expect(sizes.map((s) => s[2])).toEqual([4096, 14200, 21000, 21000, 21000]);
    expect(() => client.calculateNonstreamingTimeout(21_334)).toThrow();
    expect(client.calculateNonstreamingTimeout(21_333)).toBe(600_000);
  });

  it('every connection time-out is asked again: calls, log rows, what the coach gets', async () => {
    const w = world([{ down: true }]);
    const { status, err } = await w.ask(12, 4);
    say(`time-out each time: calls ${w.calls()} status ${status} ${(err as Error).constructor.name} log ${JSON.stringify(w.log.map((r) => [r.success, r.tokensOut, r.costCents, r.errorMessage]))} pool ${w.taken.length}`);
    expect(w.calls()).toBe(4);
    expect(status).toBe(500);
  }, 30_000);

  it('whole JSON that stopped at the limit is a draft; fewer days than asked is a draft too', async () => {
    const whole = world([{ text: program(4, 4, 5), stop: 'max_tokens' }]);
    expect((await whole.ask(4, 4)).status).toBe(200);
    expect(whole.calls()).toBe(1);
    const fewer = world([{ text: program(4, 4, 5, 3) }]);
    expect((await fewer.ask(4, 4)).status).toBe(200);
    say(`fewer days: asked 16, draft has ${fewer.drafts[0].generatedPayload.days.length}, coach notes "${fewer.drafts[0].generatedPayload.coach_notes}"`);
    const none = world([{ text: JSON.stringify({ summary: 's', weeks: 4, days_per_week: 4, days: [], coach_notes: '' }) }]);
    say(`no days at all: status ${(await none.ask(4, 4)).status} drafts ${none.drafts.length}`);
    const empty = world([{ stop: 'refusal' }]);
    say(`refused by the provider: status ${(await empty.ask(4, 4)).status} calls ${empty.calls()}`);
    const cutEmpty = world([{ stop: 'max_tokens' }]);
    const r = await cutEmpty.ask(4, 4);
    say(`cut off with no text: status ${r.status} calls ${cutEmpty.calls()}`);
    expect(r.status).toBe(422);
  });

  it('the 422 through the error filter, and nobody\'s words in the log', async () => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void lines.push(a.join(' '))));
    const secret = 'bad left knee since the accident';
    const text = program(8, 7, 8).slice(0, 5000).replace('Stay tall', secret);
    for (const [w, d] of [[8, 7], [12, 7]]) {
      const { err, status } = await world([{ text, stop: 'max_tokens' }]).ask(w, d, secret);
      expect(status).toBe(422);
      let sent: unknown;
      const res = { status: (s: number) => ({ json: (b: object) => void (sent = { s, ...b }) }) };
      new HttpExceptionFilter().catch(err, { switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ method: 'POST', url: '/coach/ai/workout-program', route: { path: '/coach/ai/workout-program' }, headers: {} }) }) } as never);
      say(`${w}x${d} body ${JSON.stringify(sent)}`);
      expect(JSON.stringify(sent)).not.toContain('knee');
    }
    spies.forEach((s) => s.mockRestore());
    say(`log lines ${JSON.stringify(lines)}`);
    expect(lines.join('\n')).not.toContain('knee');
  });

  it('names: odd values', () => {
    const nameOf = (id: string, name: unknown) =>
      WorkoutProgramPrompt.validate({ weeks: 1, days_per_week: 1, days: [{ week: 1, day: 1, exercises: [row(1, { exercise_external_id: id, name })] }] }).days[0].exercises[0].name;
    const odd: unknown[] = [undefined, null, '', '  ', '\n\t', 0, 7, true, [], ['Push Up'], {}, 'barbell-bench-press', 'Bench'];
    for (const id of ['barbell-bench-press', 'coach-special-move', 'seed:legs-001', '7', '!!'])
      say(`names ${id}: ${JSON.stringify(odd.map((n) => nameOf(id, n)))}`);
    for (const n of odd.slice(0, 11)) {
      expect(nameOf('barbell-bench-press', n)).toBe('Barbell Bench Press');
      expect(nameOf('coach-special-move', n)).toBe('Exercise');
    }
  });

  it('the injury check without a name: every exercise of our list and every other name of it, every area, old against new', () => {
    const slug = (s: string) => s.toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const ids = new Set<string>(['paused-jump-squat-hold', 'db-overhead-press-iso', 'heavy-good-morning-tempo', 'farmers-overhead-carry-long', 'slow-hang-snatch-pull', 'sprint-ladder', 'sissy-squat-iso', 'ez-barbell-curl-21s']);
    for (const e of SEED_EXERCISES) for (const n of [e.id, e.name, ...((e as { aliases?: string[] }).aliases ?? [])]) ids.add(n.startsWith('seed:') ? n : slug(n));
    const areas = INJURY_AREAS.filter((a) => a !== 'other');
    const run = (id: string, name: string | undefined, area: string, text: string, experience: string) => {
      const [day] = WorkoutProgramPrompt.validate({ weeks: 1, days_per_week: 1, days: [{ week: 1, day: 1, exercises: [row(1, { exercise_external_id: id, name })] }] }).days;
      const report = applyProgramSafety([day] as never, { injuries: [area] as never, coachText: text, lastWeightById: new Map([[id, 100]]), experience });
      return { left: day.exercises.map((e) => e.exercise_external_id).join(), words: JSON.stringify([report, day.exercises.map((e) => [e.name, e.notes])]), unit: day.exercises[0]?.unit };
    };
    const softer: string[] = [], stricter: string[] = [], tells: string[] = [];
    let n = 0;
    for (const id of ids) for (const area of areas) for (const experience of ['beginner', 'advanced']) {
      n++;
      const old = run(id, id, area, '', experience);
      const now = run(id, undefined, area, '', experience);
      if (old.left !== now.left) (now.left === id ? softer : stricter).push(`${id}/${area}/${experience}: ${old.left} -> ${now.left}`);
      if (!id.startsWith('seed:') && /-/.test(id) && now.words.replace(/"exercise_external_id":"[^"]*"/g, '').includes(id)) tells.push(id);
    }
    say(`injury sweep ids ${ids.size} cases ${n} softer ${softer.length} ${JSON.stringify(softer.slice(0, 12))} other ${stricter.length} ${JSON.stringify(stricter.slice(0, 12))} id told ${tells.length}`);
    expect(tells).toEqual([]);
  }, 120_000);

  it('the size of a draft against the 100 kB a save may have', () => {
    for (const [w, d, r] of [[8, 7, 5], [8, 7, 6], [12, 4, 7]] as const) {
      const text = program(w, d, r);
      const p = WorkoutProgramPrompt.validate(JSON.parse(text));
      const patch = JSON.stringify({ patch: { days: p.days.map((x) => ({ ...x, exercises: x.exercises.map((e) => ({ ...e, rir: null, rpe: null })) })), week_notes: [] } });
      say(`${w}x${d}x${r}: answer ${text.length} characters, a save sends ${patch.length}`);
    }
  });
});
