// LS lens, round 1 on b#1349: failing tests for the two sentences the pages lack.
// B1: a client's own check-in score, which the health page lists as consumer health
// data "used to coach you", also moves the coach's nightly score that the TGP team sees.
// C1: a message deleted in the coaching chat loses its words at once.
import { CoachEffectivenessService } from '../src/coach/coach-effectiveness.service';
import { MessageActionsService } from '../src/messaging/message-actions.service';
import { renderTrustPage, type TrustPage } from '../src/public-pages/trust-pages.html';

const DAY = 24 * 60 * 60 * 1000;

function lines(page: TrustPage): string[] {
  return [...renderTrustPage(page).matchAll(/<(li|p)[^>]*>([\s\S]*?)<\/\1>/g)].map((m) =>
    m[2]
      .replace(/<[^>]*>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

/** The coach's score for one client of 61 days whose own score goes from `first` to `last`. */
async function coachScore(first: number, last: number): Promise<number> {
  const joined = new Date(Date.now() - 61 * DAY);
  const at = (day: number) => new Date(joined.getTime() + day * DAY);
  const db = {
    user: {
      findMany: async () => [{ id: 'client', created_at: joined, archived_at: null }],
      count: async () => 0,
    },
    clientOutcome: { count: async () => 0 },
    coachMessage: { groupBy: async () => [] },
    // The rows carry the columns the service asks for; every one that is not an id
    // or a date is the client's score.
    ptmPrediction: {
      findMany: async ({ select }: { select: Record<string, boolean> }) =>
        [
          { score: first, day: 1 },
          { score: last, day: 50 },
        ].map(({ score, day }) =>
          Object.fromEntries(
            Object.keys(select).map((key) => [
              key,
              key === 'user_id' ? 'client' : key === 'computed_at' ? at(day) : score,
            ]),
          ),
        ),
    },
    coachEffectivenessScore: {
      create: async ({ data }: { data: { score: number } }) => data,
    },
  };
  const scope = { getAuthorizedClientIds: async () => ['client'] };
  const service: CoachEffectivenessService = Reflect.construct(CoachEffectivenessService, [
    db,
    scope,
  ]);
  return (await service.score('coach')).score;
}

describe('B1: the health page names every use of the client score', () => {
  const USE =
    /coach.s (own )?score|score (that )?we work out for (your|the) coach|how (well )?(your )?coach(es)? /;

  it.each([
    ['the line that lists the score', /^Derived information/],
    ['the sentence that says "only"', /^We use consumer health data only/],
  ])('%s', async (_name, start) => {
    const moved = (await coachScore(0.9, 0.1)) !== (await coachScore(0.1, 0.9));
    const [line] = lines('consumer-health').filter((l) => start.test(l));
    expect(line).toBeDefined();
    // Passes when the page says it, or when the client score no longer moves the coach's.
    expect({ clientScoreMovesCoachScore: moved, pageSaysSo: USE.test(line) }).not.toEqual({
      clientScoreMovesCoachScore: true,
      pageSaysSo: false,
    });
  });
});

it('C1: the pages say that a message deleted in the coaching chat loses its words', async () => {
  const row = {
    id: 'm1',
    sender_id: 'client',
    body: 'my words',
    voice_url: null,
    deleted_at: null,
    pinned_at: null,
    created_at: new Date(),
  };
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const db = {
    coachMessage: { findFirst: async () => row, updateMany },
    coachMessageCard: { deleteMany: async () => ({ count: 0 }) },
    $transaction: async (run: (tx: unknown) => Promise<number>) => run(db),
  };
  const messaging = {
    hiddenIdsFor: async () => new Set<string>(),
    serializeMessage: (m: unknown) => m,
    notifyThreadUpdated: () => undefined,
  };
  const actions: MessageActionsService = Reflect.construct(MessageActionsService, [
    db,
    messaging,
    { write: async () => undefined },
  ]);
  await actions.delete(
    {
      coachId: 'coach',
      clientId: 'client',
      actorId: 'client',
      actorSide: 'client',
      otherPartyId: 'coach',
    },
    'm1',
  );
  expect(updateMany.mock.calls[0][0].data.body).toBeNull();

  for (const page of ['privacy', 'consumer-health'] as const)
    expect(
      lines(page)
        .flatMap((l) => l.split(/(?<=\.)\s/))
        .filter((s) => /delete/.test(s) && /coaching chat|chat with your coach/.test(s)),
    ).not.toEqual([]);
});
