/**
 * LS round 1 on AI-LONG-ANSWER-BE (C1): an answer that takes over 300 seconds is thrown away and asked for again.
 *
 * Node's own fetch gives up when no header has come for 300 seconds, and nothing here sets another number. The client
 * package turns that into a timeout, and the adapter sends the same request again, up to three times.
 * The real service, adapter, consent gate and client package run; only the network is a stand-in. No live call, no key.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import { createAnthropicClient } from '../../src/ai-egress/provider-clients';
import { egressWithGrants, fakeOf, withTx } from '../ai-egress/ai-egress.fakes';

const DAYS = 56;
const PROGRAM = JSON.stringify({
  summary: 'A block that builds strength.',
  weeks: 8,
  days_per_week: 7,
  days: Array.from({ length: DAYS }, (_, i) => ({
    week: Math.floor(i / 7) + 1,
    day: (i % 7) + 1,
    name: 'Lower A',
    type: 'strength',
    exercises: [
      {
        exercise_external_id: 'barbell-back-squat',
        name: 'Barbell Back Squat',
        order: 1,
        sets: 4,
        reps_or_duration_seconds: 8,
      },
    ],
  })),
  coach_notes: 'Add weight when every set is done.',
});

/** 8 weeks of 7 days, asked for over this network: how it ended, and what the call log holds. */
async function generate(network: typeof fetch) {
  const callLog: unknown[] = [];
  const db = fakeOf<never>(
    withTx({
      aICallLog: { create: jest.fn(async ({ data }: { data: unknown }) => callLog.push(data)) },
      aIDraft: { create: jest.fn(async () => ({ id: 'draft-1' })) },
    }),
  );
  const service = new CoachAIService(
    db,
    fakeOf({ isReady: () => true }),
    new AnthropicAdapter(
      fakeOf({ get: () => undefined }),
      db,
      egressWithGrants(['client-1']).egress,
      createAnthropicClient('test-key', { fetch: network }),
    ),
    fakeOf({
      build: async () => ({
        profile: { injuries: [], workout_experience: 'intermediate' },
        recent_workout_assignments: [],
        coach: { has_coach: true },
      }),
    }),
    fakeOf({}),
    fakeOf({ assertCanAccessClient: async () => undefined }),
  );
  const draft = await service
    .generateWorkoutProgram('coach-1', { clientId: 'client-1', weeks: 8, daysPerWeek: 7 })
    .catch(() => null);
  return { draft, callLog };
}

describe('an answer that takes over 300 seconds', () => {
  it('that never comes in time is asked for once, not four times', async () => {
    let asked = 0;
    const gaveUp = (async () => {
      asked += 1;
      const cause = Object.assign(new Error('Headers Timeout Error'), {
        name: 'HeadersTimeoutError',
        code: 'UND_ERR_HEADERS_TIMEOUT',
      });
      throw Object.assign(new TypeError('fetch failed'), { cause });
    }) as typeof fetch;
    await generate(gaveUp);
    expect(asked).toBe(1);
  }, 30_000);

  // The proof with Node's own fetch and a server that answers after 310 seconds: it takes five minutes.
  it.skip('that comes after 310 seconds is waited for and asked for once', async () => {
    let asked = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        asked += 1;
        const send = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'msg_test',
              type: 'message',
              role: 'assistant',
              model: 'test',
              content: [{ type: 'text', text: PROGRAM }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 5_000, output_tokens: 20_000 },
            }),
          );
        };
        if (asked === 1) setTimeout(send, 310_000).unref();
        else send();
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const local = ((_url: unknown, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${port}/v1/messages`, init)) as typeof fetch;
    const { draft } = await generate(local);
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    expect(draft).not.toBeNull();
    expect(asked).toBe(1);
  }, 420_000);
});
