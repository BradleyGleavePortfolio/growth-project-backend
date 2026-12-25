/**
 * LO-1411-r1 (review seat, LO lens): an answer that takes longer than 300 seconds.
 *
 * The service, the adapter, the consent gate, the installed client package and Node's own fetch are the real ones. The provider is
 * a small server on this machine: like the provider it sends nothing before the answer is whole, because the call does not stream.
 * 21,000 tokens (the limit of every size from 24 training days on) take 300 seconds at 70 tokens a second; here they take 310.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import { createAnthropicClient } from '../../src/ai-egress/provider-clients';
import type { CoachAIBudgetService } from '../../src/ai-credits/coach-ai-budget.service';
import { egressWithGrants, fakeOf, withTx } from '../ai-egress/ai-egress.fakes';

const WAIT_MS = 310_000;

describe('LO-1411-r1: a long answer against the 300 seconds that fetch waits for the first byte', () => {
  let server: Server;
  const askedAt: number[] = [];
  const start = Date.now();
  const seconds = () => Math.round((Date.now() - start) / 1000);
  const timers: NodeJS.Timeout[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        askedAt.push(seconds());
        const answer = () => {
          if (res.destroyed) return;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              id: 'msg_test',
              type: 'message',
              role: 'assistant',
              model: 'stand-in',
              content: [{ type: 'text', text: '{"summary":"A block that builds strength.","weeks":12,"da' }],
              stop_reason: 'max_tokens',
              stop_sequence: null,
              usage: { input_tokens: 5_000, output_tokens: 21_000 },
            }),
          );
        };
        // Only the first answer takes its real time, so that the case ends in six minutes and not in twenty.
        if (askedAt.length === 1) timers.push(setTimeout(answer, WAIT_MS));
        else answer();
      });
    });
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });
  afterAll(async () => {
    timers.forEach(clearTimeout);
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  it('12 weeks of 4 days, cut off at its limit after 310 seconds: one call and the 422, as the body says', async () => {
    const { port } = server.address() as AddressInfo;
    const callLog: Array<{ success: boolean; tokensOut: number; errorMessage: string | null }> = [];
    const db = fakeOf<never>(
      withTx({
        aICallLog: { create: async ({ data }: { data: (typeof callLog)[number] }) => callLog.push(data) },
        aIDraft: { create: async () => ({ id: 'draft-1' }) },
      }),
    );
    const { egress } = egressWithGrants(['client-1']);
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
      new AnthropicAdapter(
        fakeOf({ get: () => undefined }),
        db,
        egress,
        // The real fetch of Node; only the address is another.
        createAnthropicClient('test-key', {
          fetch: ((_url: unknown, init?: RequestInit) =>
            fetch(`http://127.0.0.1:${port}/v1/messages`, init)) as typeof fetch,
        }),
      ),
      fakeOf({ build: async () => context }),
      fakeOf({}),
      fakeOf({ assertCanAccessClient: async () => undefined }),
      fakeOf<CoachAIBudgetService>({
        resolveHeadCoachId: async (id: string) => id,
        canCharge: async () => ({
          allowed: true,
          budget: { actual_used_cents: 0, total_actual_available_cents: 4_000 },
        }),
        getBudgetDto: async () => ({}),
        recordUsage: async () => ({ recorded: true }),
      }),
    );
    const status = await service
      .generateWorkoutProgram('coach-1', { clientId: 'client-1', weeks: 12, daysPerWeek: 4 })
      .then(
        () => 200,
        (e: { getStatus?: () => number }) => e.getStatus?.() ?? 500,
      );
    // eslint-disable-next-line no-console
    console.log(`LO-1411 node ${process.version} asked at seconds ${askedAt.join(', ')}; status ${status}; ended at ${seconds()}; log ${JSON.stringify(callLog.map((r) => [r.success, r.tokensOut, r.errorMessage]))}`);
    expect({ calls: askedAt.length, status }).toEqual({ calls: 1, status: 422 });
  }, 400_000);
});
