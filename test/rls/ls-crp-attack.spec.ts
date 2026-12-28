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
  throw new Error('ls-crp-attack: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const WEEK = 7 * 24 * 60 * 60_000;

(DB_URL ? describe : describe.skip)('LS attack live', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=10');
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


  const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const ring = () => jest.spyOn(notifications, 'sendPush');
  afterEach(() => jest.restoreAllMocks());

  it('the same Send ten times at one moment, five rounds: sendPush is called once each', async () => {
    for (let i = 0; i < 5; i++) {
      const spy = ring();
      const { coach, client } = await pair();
      const id = await suggest(client);
      await Promise.all(Array.from({ length: 10 }, () => copilot.send(client, id)));
      await copilot.send(client, id);
      expect(spy.mock.calls.filter(([p]) => p.user_id === coach.id)).toHaveLength(1);
      spy.mockRestore();
    }
  });

  it('four different requests of one client at once, 25 rounds: never silent', async () => {
    const seen: string[] = [];
    for (let i = 0; i < 25; i++) {
      const spy = ring();
      const { coach, client } = await pair();
      const ids: string[] = [];
      for (let k = 0; k < 4; k++) ids.push(await suggest(client));
      await Promise.all(ids.map(async (id) => { await nap(Math.random() * 4); return copilot.send(client, id); }));
      const rows = (await queue(coach.id)).length;
      seen.push(`${spy.mock.calls.length}/${rows}`);
      expect(rows).toBeGreaterThanOrEqual(1);
      spy.mockRestore();
    }
    console.info(`LS calls/rows: ${seen.join(' ')}`);
  }, 60_000);

  it('the queue asks "does anything wait" while a new request comes in, 40 rounds: the coach is always told', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 40; i++) {
      const { coach, client } = await pair();
      const other = await person('student', coach.id);
      const first = await suggest(client);
      const second = await suggest(other);
      await copilot.send(client, first);
      await prisma.aiActionDraft.update({ where: { id: first }, data: { status: 'approved' } });
      await Promise.all([
        nap(Math.random() * 6).then(() => outbox.drain()),
        nap(Math.random() * 6).then(() => copilot.send(other, second)),
      ]);
      await outbox.drain();
      const end = (await queue(coach.id)).map((r) => r.status).join('+');
      seen[end] = (seen[end] ?? 0) + 1;
      expect(end).toContain('sent');
    }
    console.info(`LS race ends: ${JSON.stringify(seen)}`);
  }, 60_000);

  it('the client account is erased from the table: dropped', async () => {
    const { coach, client } = await pair();
    await copilot.send(client, await suggest(client));
    await prisma.user.delete({ where: { id: client.id } });
    await outbox.drain();
    expect((await queue(coach.id)).map((r) => r.status)).toEqual(['dropped']);
  });

  it('how long Send takes with and without the ring', async () => {
    const quiet = Reflect.construct(CopilotService, [prisma, grantAllEgress()]) as CopilotService;
    const time = async (s: CopilotService) => {
      const ms: number[] = [];
      for (let i = 0; i < 30; i++) {
        const { client } = await pair();
        const id = await suggest(client);
        const t = process.hrtime.bigint();
        await s.send(client, id);
        ms.push(Number(process.hrtime.bigint() - t) / 1e6);
      }
      return ms.sort((a, b) => a - b)[15].toFixed(1);
    };
    console.info(`LS median ms without ${await time(quiet)}, with ${await time(copilot)}`);
  }, 60_000);

  it('the queue table is held for three seconds by somebody else: Send', async () => {
    const { client } = await pair();
    const id = await suggest(client);
    const hold = prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE "PushOutbox" IN ACCESS EXCLUSIVE MODE');
      await nap(3000);
    }, { timeout: 10_000 });
    await nap(200);
    const t = Date.now();
    await copilot.send(client, id);
    console.info(`LS Send waited ${Date.now() - t} ms for the queue table`);
    await hold;
  }, 20_000);

  it('EXPECTED RED: the client is archived before the push goes out', async () => {
    const { coach, client } = await pair();
    await copilot.send(client, await suggest(client));
    await prisma.user.update({ where: { id: client.id }, data: { archived_at: new Date() } });
    await outbox.drain();
    expect((await queue(coach.id)).map((r) => r.status)).toEqual(['dropped']);
  });
});
