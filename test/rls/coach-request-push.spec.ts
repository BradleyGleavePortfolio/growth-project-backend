/**
 * COACH-REQUEST-PUSH-BE on the replayed migration chain: what a double cannot show. Send writes one row in the queue
 * with the fixed words, two taps at one moment are one row, two requests at one moment never silence each other, and
 * the reason of a push that waited is asked of the real tables. The real services; only Expo is a stand-in.
 * Fictional people. Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { CopilotService } from '../../src/copilot/copilot.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import type { ExpoPushClient } from '../../src/notifications/push/expo-push-client';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { PrismaService } from '../../src/prisma.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-request-push: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const WEEK = 7 * 24 * 60 * 60_000;

(DB_URL ? describe : describe.skip)('COACH-REQUEST-PUSH', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const expo = jest.fn(async (all: unknown[]) =>
    all.map((_m, i) => ({ status: 'ok', id: `t${i}` })),
  );
  const outbox = new PushDeliveryService(prisma, stub<ExpoPushClient>({ send: expo }));
  outbox.autoDrain = false;
  const notifications = new NotificationsService(prisma, undefined, undefined, outbox);
  const copilot = Reflect.construct(CopilotService, [
    ...[prisma, grantAllEgress(), notifications],
  ]) as CopilotService;

  const person = async (role: 'coach' | 'student', coach_id: string | null = null) => {
    const id = randomUUID();
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    const data = { ...own, role, coach_id, expo_push_token: `ExponentPushToken[${id}]` };
    await prisma.user.create({ data });
    return { id, role, coach_id };
  };
  /** A coach without a time zone, so that nothing waits for the morning, and one client. */
  const pair = async () => {
    const coach = await person('coach');
    return { coach, client: await person('student', coach.id) };
  };
  const suggest = async (client: { id: string }, kind = 'move_session') => {
    const own = { requester_id: client.id, subject_user_id: client.id, status: 'suggested' };
    const expires_at = new Date(Date.now() + WEEK);
    const { id } = await prisma.aiActionDraft.create({
      data: { ...own, capability: 'client_path_change', payload: { kind }, expires_at },
    });
    return id;
  };
  const queue = (user_id: string) =>
    prisma.pushOutbox.findMany({ where: { user_id }, orderBy: { created_at: 'asc' } });

  beforeEach(() => expo.mockClear());
  afterAll(() => prisma.$disconnect());

  it('one Send is one row in the queue with the fixed words, and one ring; no row in Notifications', async () => {
    const { coach, client } = await pair();
    await copilot.send(client, await suggest(client));
    const [row, ...more] = await queue(coach.id);
    expect([row, more]).toEqual([
      expect.objectContaining({
        ...{ kind: 'coach_request_waiting', title: 'Client request', status: 'pending' },
        body: 'A client is waiting for your answer. Open the app to see it.',
        data: expect.objectContaining({ deepLink: 'tgp://coach/roman-drafts' }),
      }),
      [],
    ]);
    expect(JSON.stringify([row.data, row.context])).not.toContain(client.id);
    await outbox.drain();
    expect((await queue(coach.id)).map((r) => r.status)).toEqual(['sent']);
    expect(await prisma.notification.count({ where: { user_id: coach.id } })).toBe(0);
  });

  it('the same Send five times at one moment: one row', async () => {
    const { coach, client } = await pair();
    const id = await suggest(client);
    const all = await Promise.all(Array.from({ length: 5 }, () => copilot.send(client, id)));
    expect(all.map((view) => view.status)).toEqual(Array(5).fill('pending'));
    expect(await queue(coach.id)).toHaveLength(1);
  });

  it('two requests of one client at one moment, ten times: the coach is always told', async () => {
    for (let i = 0; i < 10; i++) {
      const { coach, client } = await pair();
      const two = [await suggest(client), await suggest(client, 'set_calorie_target')];
      await Promise.all(two.map((id) => copilot.send(client, id)));
      expect((await queue(coach.id)).length).toBeGreaterThanOrEqual(1);
    }
  });

  it('a second request while the first waits is silent; after the answer it rings', async () => {
    const { coach, client } = await pair();
    const first = await suggest(client);
    await copilot.send(client, first);
    await prisma.pushOutbox.deleteMany({ where: { user_id: coach.id } });
    const second = await suggest(client);
    await copilot.send(client, second);
    expect(await queue(coach.id)).toEqual([]);
    await prisma.aiActionDraft.updateMany({
      where: { id: { in: [first, second] } },
      data: { status: 'approved' },
    });
    await copilot.send(client, await suggest(client));
    expect(await queue(coach.id)).toHaveLength(1);
  });

  it.each<[string, (who: { client: string; id: string }) => Promise<unknown>, string]>([
    ['still waiting', async () => undefined, 'sent'],
    [
      'answered',
      ({ id }) => prisma.aiActionDraft.update({ where: { id }, data: { status: 'rejected' } }),
      'dropped',
    ],
    [
      'of a client who moved',
      async ({ client }) =>
        prisma.user.update({
          where: { id: client },
          data: { coach_id: (await person('coach')).id },
        }),
      'dropped',
    ],
  ])('a push that waited, its request %s', async (_what, change, status) => {
    const { coach, client } = await pair();
    const id = await suggest(client);
    await copilot.send(client, id);
    await change({ client: client.id, id });
    await outbox.drain();
    expect((await queue(coach.id)).map((row) => row.status)).toEqual([status]);
  });
});
