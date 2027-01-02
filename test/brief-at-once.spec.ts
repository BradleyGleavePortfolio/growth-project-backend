/**
 * BRIEF-OPENS (owner #DYN-E119: the brief comes up each morning as the app opens). The app waits two seconds for it, and
 * the AI's words can take far longer. GET /coach/brief/today therefore answers at once with today's live numbers and the
 * plain-text narrative while the words are being written; the next read has them. The 8 am push still waits for them.
 */
import { CoachBriefController } from '../src/coach/brief/coach-brief.controller';
import { CoachBriefService, buildFallbackNarrative } from '../src/coach/brief/coach-brief.service';
import type { CoachBriefResponse } from '../src/coach/brief/coach-brief.types';
import type { AuthedRequest } from '../src/auth/auth-request';
import {
  asAnthropic,
  asConfig,
  asPrismaService,
  makeBriefContext,
  makeMockAnthropic,
  makeMockConfig,
  makeMockPrisma,
  wireSoloDefaults,
} from './_fixtures/coach-brief-mocks';
import { grantAllEgress } from './ai-egress/ai-egress.fakes';

// 4:00 am in New York, the coach's own zone: four hours before the push job would write anything.
const FOUR_AM = new Date('2026-10-05T08:00:00.000Z');
const AI_WORDS =
  'Good morning, Sarah. One client has not checked in yet today. The full details are below.';
type Row = Record<string, unknown> & { status: string };

function world(row: Row | null = null, clientIds = ['client-1']) {
  const prisma = makeMockPrisma();
  wireSoloDefaults(prisma, { coachId: 'coach-1', clientIds });
  prisma.user.findMany
    .mockReset()
    .mockResolvedValue(
      clientIds.map((id) => ({
        id,
        coach_id: 'coach-1',
        created_at: FOUR_AM,
        name: 'Review Buyer',
      })),
    );
  // No phone is registered for pushes: the 8 am job never writes a brief for this coach.
  prisma.user.findUnique.mockResolvedValue({
    name: 'Sarah Johnson',
    expo_push_token: null,
    notification_prefs: null,
    coach_profile: { timezone: 'America/New_York' },
  });
  prisma.coachBrief.findUnique.mockImplementation(async () => row && { ...row });
  const save = async ({ data }: { data: object }) => (row = { ...row, ...data } as Row);
  prisma.coachBrief.create.mockImplementation(async ({ data }: { data: object }) =>
    save({ data: { id: 'brief-1', created_at: new Date(), generated_at: null, ...data } }),
  );
  prisma.coachBrief.update.mockImplementation(save);
  prisma.coachBrief.updateMany.mockImplementation(async (args: { data: object }) => {
    await save(args);
    return { count: 1 };
  });
  // The AI answers when the test says so.
  const anthropic = makeMockAnthropic('');
  let speak: (words: string) => void = () => undefined;
  const said = new Promise<string>((resolve) => (speak = resolve));
  anthropic.messages.create.mockImplementation(async () => ({
    content: [{ type: 'text', text: await said }],
  }));
  const service = new CoachBriefService(
    asPrismaService(prisma),
    asConfig(makeMockConfig()),
    grantAllEgress(),
    asAnthropic(anthropic),
  );
  const controller = new CoachBriefController(service, {} as never, {} as never);
  const open = () =>
    controller.getTodaysBrief({ user: { id: 'coach-1', role: 'coach' } } as AuthedRequest);
  return {
    prisma,
    service,
    anthropic,
    open,
    speak: (words = AI_WORDS) => speak(words),
    row: () => row,
  };
}

const turns = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
/** What the phone has in hand while the AI is still writing. */
async function inHand(
  asked: Promise<CoachBriefResponse>,
): Promise<CoachBriefResponse | 'nothing yet'> {
  return Promise.race([asked, turns().then(() => 'nothing yet' as const)]);
}
const plain = (brief: CoachBriefResponse) => buildFallbackNarrative(brief.summary!.brief_context);

describe('GET /coach/brief/today while nothing is written yet', () => {
  beforeEach(() => jest.useFakeTimers({ now: FOUR_AM, doNotFake: ['setImmediate', 'nextTick'] }));
  afterEach(() => jest.useRealTimers());

  it("4 am, a coach with no phone registered: live numbers and plain words at once, the AI's words at the next read", async () => {
    const w = world();
    const first = await inHand(w.open());
    if (first === 'nothing yet') throw new Error(first);
    expect(first).toMatchObject({
      id: 'brief-1',
      brief_date: '2026-10-05',
      status: 'generated',
      brief_mode: 'solo_coach',
      generated_at: FOUR_AM.toISOString(),
      summary: {
        date: '2026-10-05',
        generated_by: 'fallback',
        brief_context: { roster_size: 1, missed_checkin: 1 },
      },
    });
    expect(first.summary?.narrative).toBe(plain(first));
    expect(first.summary?.action_items.length).toBeGreaterThan(0);
    expect(w.row()).toMatchObject({ status: 'generating' });

    w.speak();
    await turns();
    const next = await w.open();
    expect(next.summary).toMatchObject({ narrative: AI_WORDS, generated_by: 'ai' });
    expect(w.anthropic.messages.create).toHaveBeenCalledTimes(1);
  });

  it('a second ask while it is being written is answered at once too, with no second AI call', async () => {
    const w = world();
    void w.open();
    await turns();
    const second = await inHand(w.open());
    if (second === 'nothing yet') throw new Error(second);
    expect(second).toMatchObject({
      id: 'brief-1',
      status: 'generated',
      summary: { generated_by: 'fallback' },
    });
    expect(w.anthropic.messages.create).toHaveBeenCalledTimes(1);
  });

  it('a stored brief that must be written again (a client has moved away): the live numbers at once', async () => {
    const w = world({
      id: 'brief-1',
      coach_id: 'coach-1',
      brief_date: '2026-10-05',
      status: 'generated',
      generated_at: FOUR_AM,
      created_at: FOUR_AM,
      generation_started_at: null,
      narrative: 'Old words.',
      generated_by: 'ai',
      brief_mode: 'solo_coach',
      action_items: [],
      brief_context: {
        ...makeBriefContext({ roster_size: 2 }),
        scope_client_ids: ['client-1', 'moved'],
      },
    });
    const brief = await inHand(w.open());
    if (brief === 'nothing yet') throw new Error(brief);
    expect(brief.summary?.brief_context).toMatchObject({ roster_size: 1 });
    expect(brief.summary?.narrative).toBe(plain(brief));
  });

  it('the writing fails after the answer: nothing is thrown, and the day is marked as not prepared', async () => {
    const w = world();
    w.prisma.coachBrief.update.mockRejectedValue(new Error('database gone'));
    expect(await inHand(w.open())).toMatchObject({ status: 'generated' });
    w.speak();
    await turns();
    expect(w.row()).toMatchObject({ status: 'failed' });
  });

  it("the push still waits for the AI's words", async () => {
    const w = world();
    const push = w.service.getOrGenerateTodaysBrief('coach-1');
    expect(await inHand(push)).toBe('nothing yet');
    w.speak();
    expect((await push).summary).toMatchObject({ narrative: AI_WORDS, generated_by: 'ai' });
  });
});
