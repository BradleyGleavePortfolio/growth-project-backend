/**
 * LO-1411-r1 (review seat, LO lens): an answer that takes longer than 300 seconds.
 *
 * The service, the adapter, the consent gate and the installed client package are the real ones. A call that does not stream gets
 * its first byte when the answer is whole. Node's fetch waits 300 seconds for that byte, then the client package says "timed out",
 * and the adapter asks for the same program again. 21,000 tokens (the limit from 24 training days on) take 300 seconds at 70 a second.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import { createAnthropicClient } from '../../src/ai-egress/provider-clients';
import { egressWithGrants, fakeOf, withTx } from '../ai-egress/ai-egress.fakes';

const CUT_OFF = JSON.stringify({
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model: 'stand-in',
  content: [{ type: 'text', text: '{"summary":"A block that builds strength.","weeks":12,"da' }],
  stop_reason: 'max_tokens',
  stop_sequence: null,
  usage: { input_tokens: 5_000, output_tokens: 21_000 },
});

/** 12 weeks of 4 days, asked once by a coach. The status the coach's phone gets. */
async function askOnce(transport: typeof fetch): Promise<number> {
  const db = fakeOf<never>(
    withTx({
      aICallLog: { create: async () => ({}) },
      aIDraft: { create: async () => ({ id: 'draft-1' }) },
    }),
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
    new AnthropicAdapter(
      fakeOf({ get: () => undefined }),
      db,
      egressWithGrants(['client-1']).egress,
      createAnthropicClient('test-key', { fetch: transport }),
    ),
    fakeOf({ build: async () => context }),
    fakeOf({}),
    fakeOf({ assertCanAccessClient: async () => undefined }),
  );
  try {
    await service.generateWorkoutProgram('coach-1', {
      clientId: 'client-1',
      weeks: 12,
      daysPerWeek: 4,
    });
    return 200;
  } catch (e) {
    return (e as { getStatus?: () => number }).getStatus?.() ?? 500;
  }
}

describe('LO-1411-r1: a program whose answer takes longer than fetch waits', () => {
  it('the wait ran out: the same program is not asked for again, and the coach gets the 422', async () => {
    let calls = 0;
    const status = await askOnce(async () => {
      calls++;
      const cause = Object.assign(new Error('Headers Timeout Error'), {
        name: 'HeadersTimeoutError',
        code: 'UND_ERR_HEADERS_TIMEOUT',
      });
      throw Object.assign(new TypeError('fetch failed'), { cause });
    });
    expect({ calls, status }).toEqual({ calls: 1, status: 422 });
  }, 30_000);

  // The proof with the clock of the real fetch, five minutes long. The case above says the same at once and is the one to keep.
  it.skip('in real time: cut off at its limit after 310 seconds, one call', async () => {
    let calls = 0;
    let timer: NodeJS.Timeout | undefined;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        calls++;
        const answer = () => {
          if (res.destroyed) return;
          res.setHeader('content-type', 'application/json');
          res.end(CUT_OFF);
        };
        // Only the first answer takes its real time, so that the case ends after five minutes and not after twenty.
        if (calls === 1) timer = setTimeout(answer, 310_000);
        else answer();
      });
    });
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    try {
      const status = await askOnce((_url, init) => fetch(`http://127.0.0.1:${port}/`, init));
      expect({ calls, status }).toEqual({ calls: 1, status: 422 });
    } finally {
      clearTimeout(timer);
      server.closeAllConnections();
      server.close();
    }
  }, 400_000);
});
