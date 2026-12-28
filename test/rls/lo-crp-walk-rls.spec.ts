/** LO seat, scratch: the walk from Send to the coach's answer on real tables; only Expo is a stand-in and only Date is faked. */
import { randomUUID } from 'crypto';
import { AiApprovalService } from '../../src/ai/gateway/ai-approval.service';
import type { AuditService } from '../../src/audit/audit.service';
import { CopilotService } from '../../src/copilot/copilot.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import type { ExpoPushClient } from '../../src/notifications/push/expo-push-client';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { PrismaService } from '../../src/prisma.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const MIN = 60_000;
const WEEK = 7 * 24 * 60 * MIN;
const seen: string[] = [];

(DB_URL ? describe : describe.skip)('LO walk', () => {
  jest.setTimeout(120_000);
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=6') } } });
  const expo = jest.fn(async (all: any[]) => all.map((_m, i) => ({ status: 'ok', id: `t${i}` })));
  const outbox = new PushDeliveryService(prisma, stub<ExpoPushClient>({ send: expo }));
  outbox.autoDrain = false;
  const notes = new NotificationsService(prisma, undefined, undefined, outbox);
  const copilot = new CopilotService(prisma, grantAllEgress(), notes);
  const silent = new CopilotService(prisma, grantAllEgress());
  const approvals = new AiApprovalService(prisma, stub<AuditService>({ write: async () => undefined }));

  const person = async (role: 'coach' | 'student', coach_id: string | null = null, zone?: string) => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id, expo_push_token: `ExponentPushToken[${id}]` },
    });
    if (zone)
      await prisma.notificationPreferences.create({ data: { user_id: id, timezone: zone, timezone_updated_at: new Date() } });
    return { id, role, coach_id };
  };
  const suggest = async (client: { id: string }, kind = 'set_calorie_target') =>
    (
      await prisma.aiActionDraft.create({
        data: {
          requester_id: client.id, subject_user_id: client.id, status: 'suggested', capability: 'client_path_change',
          payload: { kind }, expires_at: new Date(Date.now() + WEEK), created_at: new Date(),
        },
      })
    ).id;
  const ask = async (client: Awaited<ReturnType<typeof person>>) => copilot.send(client, await suggest(client));
  const rows = (user_id: string) => prisma.pushOutbox.findMany({ where: { user_id }, orderBy: { created_at: 'asc' } });
  const queue = async (c: { id: string }) => (await approvals.pageQueue({ tenantCoachId: c.id, limit: 100, readerId: c.id })).total;
  const rings = (c: { id: string }) => expo.mock.calls.flatMap(([a]) => a).filter((m: any) => m.to.includes(c.id));
  const at = (d: Date) => jest.setSystemTime(d);

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'hrtime', 'performance'],
    });
    expo.mockClear();
  });
  afterEach(() => jest.useRealTimers());
  afterAll(async () => {
    console.log(`LO-SEEN\n${seen.join('\n')}\nLO-END`);
    await prisma.$disconnect();
  });

  it('the walk: Send, ring, the list holds it, the coach answers, the next Send rings', async () => {
    const t = Date.now();
    const coach = await person('coach');
    const client = await person('student', coach.id);
    const plain = await silent.send(client, await suggest(client));
    await prisma.aiActionDraft.deleteMany({ where: { id: plain.id } });
    const view = await ask(client);
    expect(Object.keys(view).sort()).toEqual(Object.keys(plain).sort());
    expect({ ...view, id: 0, sent_at: 0 }).toEqual({ ...plain, id: 0, sent_at: 0 });
    await outbox.drain();
    expect(rings(coach)).toHaveLength(1);
    const { title, body, data } = rings(coach)[0];
    seen.push(`message: ${JSON.stringify({ title, body, data })}`);
    expect(await queue(coach)).toBe(1);
    await approvals.decide({ draftId: view.id, decision: 'rejected', decider: { id: coach.id, role: 'coach' } } as any);
    expect(await queue(coach)).toBe(0);
    at(new Date(t + 3 * MIN));
    await ask(client);
    await outbox.drain();
    expect(rings(coach)).toHaveLength(2);
  });

  it('what the morning does with a push of the night, beside what the list shows', async () => {
    const day = new Date();
    const night = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1, 7, 0)); // 23:00 in LA
    const eight = new Date(night.getTime() + 9 * 60 * MIN);
    const cases: Array<[string, (c: string, id: string) => Promise<unknown>]> = [
      ['waits', async () => undefined],
      ['answered', (_c, id) => prisma.aiActionDraft.update({ where: { id }, data: { status: 'rejected' } })],
      ['client moved', async (c) => prisma.user.update({ where: { id: c }, data: { coach_id: (await person('coach')).id } })],
      ['client has no coach', (c) => prisma.user.update({ where: { id: c }, data: { coach_id: null } })],
      ['client archived', (c) => prisma.user.update({ where: { id: c }, data: { archived_at: new Date() } })],
      ['client leaving (deletion scheduled)', (c) => prisma.user.update({ where: { id: c }, data: { deletion_scheduled_at: new Date() } })],
      ['client deleted', (c) => prisma.user.update({ where: { id: c }, data: { deleted_at: new Date() } })],
      ['ran out', (_c, id) => prisma.aiActionDraft.update({ where: { id }, data: { expires_at: new Date(night.getTime() + MIN), created_at: new Date(night.getTime() - WEEK) } })],
    ];
    const got: Record<string, string> = {};
    for (const [what, change] of cases) {
      at(night);
      const coach = await person('coach', null, 'America/Los_Angeles');
      const client = await person('student', coach.id);
      const { id } = await ask(client);
      await outbox.drain();
      expect(rings(coach)).toHaveLength(0);
      await change(client.id, id);
      at(new Date(eight.getTime() - MIN));
      await outbox.drain();
      expect(rings(coach)).toHaveLength(0);
      at(eight);
      await outbox.drain();
      got[what] = `rings=${rings(coach).length} row=${(await rows(coach.id)).map((r) => `${r.status}/${r.result_code}`)} list=${await queue(coach)}`;
      seen.push(`${what}: ${got[what]}`);
    }
    expect(got.waits).toContain('rings=1');
    for (const w of ['answered', 'client moved', 'client has no coach', 'client deleted', 'client leaving (deletion scheduled)', 'ran out'])
      expect([w, got[w]]).toEqual([w, expect.stringContaining('rings=0')]);
  });

  it('three at night of two clients: one ring at 8', async () => {
    const day = new Date();
    const night = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1, 7, 0));
    at(night);
    const coach = await person('coach', null, 'America/Los_Angeles');
    const [a, b] = [await person('student', coach.id), await person('student', coach.id)];
    await ask(a);
    at(new Date(night.getTime() + 5 * MIN));
    await ask(b);
    at(new Date(night.getTime() + 40 * MIN));
    await ask(a);
    expect(await rows(coach.id)).toHaveLength(1);
    at(new Date(night.getTime() + 9 * 60 * MIN));
    await outbox.drain();
    expect(rings(coach)).toHaveLength(1);
    expect(await queue(coach)).toBe(3);
  });

  it('archived client sends in the day; two clients in one minute, the first answered already', async () => {
    const t = Date.now();
    const c1 = await person('coach');
    const old = await person('student', c1.id);
    await prisma.user.update({ where: { id: old.id }, data: { archived_at: new Date() } });
    await ask(old);
    await outbox.drain();
    seen.push(`an archived client sends in the day: rings=${rings(c1).length} list=${await queue(c1)}`);

    const c2 = await person('coach');
    const [a, b] = [await person('student', c2.id), await person('student', c2.id)];
    const first = await ask(a);
    await outbox.drain();
    at(new Date(t + 0.4 * MIN));
    await approvals.decide({ draftId: first.id, decision: 'rejected', decider: { id: c2.id, role: 'coach' } } as any);
    at(new Date(t + 0.7 * MIN));
    await ask(b);
    await outbox.drain();
    at(new Date(t + 6 * MIN));
    await ask(b);
    await outbox.drain();
    seen.push(`first answered, another client 40 seconds later and again after 6 minutes: rings=${rings(c2).length} list=${await queue(c2)}`);
  });

  it('how long Send takes with and without the push', async () => {
    const time = async (svc: CopilotService) => {
      const ms: number[] = [];
      for (let i = 0; i < 40; i++) {
        const coach = await person('coach', null, 'UTC');
        const client = await person('student', coach.id);
        const id = await suggest(client);
        const from = process.hrtime.bigint();
        await svc.send(client, id);
        ms.push(Number(process.hrtime.bigint() - from) / 1e6);
      }
      ms.sort((x, y) => x - y);
      return `median ${ms[20].toFixed(1)} ms, slowest of 40 ${ms[39].toFixed(1)} ms`;
    };
    seen.push(`Send without the push: ${await time(silent)}`, `Send with it: ${await time(copilot)}`);
  });
});
