/** Review seat, a throwaway: never merged. */
import { randomUUID } from 'crypto';
import type { SessionStatus } from '@prisma/client';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AuditAction, AuditService } from '../../src/audit/audit.service';
import type { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { PrismaService } from '../../src/prisma.service';
import { SessionReminderJob } from '../../src/scheduling/jobs/reminder.job';
import type { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { SchedulingSessionLifecycleService } from '../../src/scheduling/scheduling-session-lifecycle.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
type Deps = ConstructorParameters<typeof AccountDeletionService>;
const HOUR = 3_600_000;
jest.setTimeout(120_000);

(DB_URL ? describe : describe.skip)('attacks: sessions after an erased account', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = new AuditService(prisma);
  let told: { kind: string; sessionId?: string }[] = [];
  let undone: string[] = [];
  let providerFails = false;
  let purge: () => Promise<void> = async () => undefined;
  const undo = async (id: string) => {
    if (providerFails) throw new Error('provider down');
    undone.push(id);
  };
  const emitter = stub<BookingEmitter>(
    new Proxy(
      {},
      {
        get: (_t, kind) => async (a: { sessionId?: string }) => {
          told.push({ kind: String(kind), sessionId: a?.sessionId });
        },
      },
    ),
  );
  const lifecycle = new SchedulingSessionLifecycleService(
    prisma,
    audit,
    stub<SchedulingProviderRegistry>({
      resolveCalendar: () => ({ cancelEvent: undo }),
      resolveVideo: () => ({ cancelMeeting: undo }),
    }),
    emitter,
  );
  const deletion = new AccountDeletionService(
    prisma,
    audit,
    stub<Deps[2]>({ get: () => undefined }),
    stub<Deps[3]>({
      getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }),
    }),
    stub<Deps[4]>({}),
    stub<Deps[5]>({
      collect: async () => [],
      withoutRetainedMedia: async () => [],
      purge: async () => {
        await purge();
        return { removed: 0, byKind: {} };
      },
    }),
    stub<Deps[6]>({
      collectSubscriptionIds: async () => [],
      collectUnboundAttemptSubscriptionIds: async () => [],
      cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }),
    }),
    stub<Deps[7]>({ collect: async () => ({}), erase: async () => ({ outcomes: {}, left: null }) }),
    lifecycle,
  );
  const from = new Date(Math.ceil(Date.now() / HOUR) * HOUR);
  const person = async (name: string, coach_id: string | null) => {
    const id = randomUUID();
    const role = coach_id ? 'student' : 'coach';
    await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name, role, coach_id },
    });
    return id;
  };
  const book = (
    coach_id: string,
    client_id: string,
    status: SessionStatus,
    hours: number,
    extra: object = {},
  ) =>
    prisma.coachingSession.create({
      data: {
        coach_id,
        client_id,
        status,
        title: 'Strength',
        start_at: new Date(from.getTime() + hours * HOUR),
        end_at: new Date(from.getTime() + (hours + 1) * HOUR),
        ...extra,
      },
    });
  const row = (id: string) => prisma.coachingSession.findUniqueOrThrow({ where: { id } });
  const cancels = (coach: string) =>
    prisma.auditLog.count({
      where: { tenant_coach_id: coach, action: AuditAction.SESSION_CANCELED },
    });
  const erase = (id: string) => deletion.finalizeUserDeletion(id, { mode: 'admin' });
  const coachActor = (id: string) => ({ id, role: 'coach' as const, email: null, coach_id: null });

  beforeEach(() => {
    told = [];
    undone = [];
    providerFails = false;
    purge = async () => undefined;
  });
  afterAll(() => prisma.$disconnect());

  it('a later step fails: the session stands untouched; the next run cancels once; a third does nothing', async () => {
    const sam = await person('Sam', null);
    const jordan = await person('Jordan', sam);
    const s = await book(sam, jordan, 'scheduled', 24, { calendar_event_id: 'event-a' });
    purge = async () => {
      throw new Error('storage down');
    };
    await expect(erase(jordan)).rejects.toThrow('storage down');
    expect(await row(s.id)).toMatchObject({
      status: 'scheduled',
      client_id: jordan,
      end_reason: null,
      ended_at: null,
    });
    expect([undone, await cancels(sam)]).toEqual([[], 0]);
    purge = async () => undefined;
    expect(await erase(jordan)).toMatchObject({ outcome: 'finalized' });
    expect(await erase(jordan)).toMatchObject({ outcome: 'skipped', reason: 'already_deleted' });
    expect(await row(s.id)).toMatchObject({ status: 'canceled', client_id: null });
    expect([undone, await cancels(sam), told]).toEqual([['event-a'], 1, []]);
  });

  it('two servers finalize at once: one does it, each session is cancelled and audited once', async () => {
    const sam = await person('Sam', null);
    const jordan = await person('Jordan', sam);
    await book(sam, jordan, 'scheduled', 24, { calendar_event_id: 'event-b' });
    purge = () => new Promise((r) => setTimeout(r, 400));
    const out = await Promise.all([erase(jordan), erase(jordan)]);
    expect(out.map((o) => o.outcome).sort()).toEqual(['finalized', 'skipped']);
    expect([undone, await cancels(sam)]).toEqual([['event-b'], 1]);
  });

  it('the calendar and the meeting cannot be undone: the deletion still ends, the time is free', async () => {
    const sam = await person('Sam', null);
    const jordan = await person('Jordan', sam);
    const s = await book(sam, jordan, 'scheduled', 24, {
      calendar_event_id: 'event-c',
      video_provider: 'zoom',
      video_meeting_id: 'meeting-c',
    });
    providerFails = true;
    expect(await erase(jordan)).toMatchObject({ outcome: 'finalized', authIdentity: 'removed' });
    expect(await row(s.id)).toMatchObject({ status: 'canceled' });
  });

  it('the coach cancels and approves while the deletion runs: refused, nothing twice, nobody told', async () => {
    const sam = await person('Sam', null);
    const jordan = await person('Jordan', sam);
    const s = await book(sam, jordan, 'scheduled', 24);
    const q = await book(sam, jordan, 'requested', 30);
    let pressed: Promise<PromiseSettledResult<unknown>[]> | undefined;
    purge = async () => {
      pressed = Promise.allSettled([
        lifecycle.cancelSession(coachActor(sam), s.id, {}),
        lifecycle.approveSession(coachActor(sam), q.id),
      ]);
      await new Promise((r) => setTimeout(r, 600));
    };
    expect(await erase(jordan)).toMatchObject({ outcome: 'finalized' });
    const answers = (await pressed) ?? [];
    expect(answers.map((a) => a.status)).toEqual(['rejected', 'rejected']);
    for (const a of answers)
      expect((a as PromiseRejectedResult).reason.getStatus()).toBeLessThan(500);
    for (const { id } of [s, q])
      expect(await row(id)).toMatchObject({ status: 'canceled', end_reason: 'account_deleted' });
    expect([await cancels(sam), told]).toEqual([2, []]);
  });

  it('a year of three rows a week with two coaches goes in one run, and no other client loses one', async () => {
    const [sam, lee] = [await person('Sam', null), await person('Lee', null)];
    const jordan = await person('Jordan', sam);
    const ana = await person('Ana', sam);
    const week = 24 * 7;
    const rows = [randomUUID(), randomUUID(), randomUUID()];
    const data = [0, 24, 48].flatMap((day, i) =>
      Array.from({ length: 52 }, (_, n) => ({
        coach_id: i === 2 ? lee : sam,
        client_id: jordan,
        status: 'scheduled' as const,
        title: 'Strength',
        series_id: rows[i],
        start_at: new Date(from.getTime() + (24 + day + n * week) * HOUR),
        end_at: new Date(from.getTime() + (25 + day + n * week) * HOUR),
      })),
    );
    await prisma.coachingSession.createMany({
      data,
    });
    const anas = await book(sam, ana, 'scheduled', 26);
    const t0 = Date.now();
    expect(await erase(jordan)).toMatchObject({ outcome: 'finalized' });
    console.log(`156 sessions erased in ${Date.now() - t0} ms`);
    const left = await prisma.coachingSession.groupBy({
      by: ['status'],
      where: { coach_id: { in: [sam, lee] } },
      _count: true,
    });
    expect(left.map((l) => [l.status, l._count]).sort()).toEqual([
      ['canceled', 156],
      ['scheduled', 1],
    ]);
    expect(await row(anas.id)).toMatchObject({ status: 'scheduled', client_id: ana });
    expect([await cancels(sam), await cancels(lee)]).toEqual([104, 52]);
  });

  it('the day before: the coach is reminded of the other client alone', async () => {
    const sam = await person('Sam', null);
    const jordan = await person('Jordan', sam);
    const ana = await person('Ana', sam);
    const day = Date.now() + 24 * HOUR;
    const near = (ms: number) => ({
      start_at: new Date(day + ms),
      end_at: new Date(day + ms + 60_000),
    });
    const s = await book(sam, jordan, 'scheduled', 0, near(0));
    const a = await book(sam, ana, 'scheduled', 0, near(120_000));
    await erase(jordan);
    const was = process.env.BOOKING_REMINDERS_ENABLED;
    process.env.BOOKING_REMINDERS_ENABLED = 'on';
    try {
      await new SessionReminderJob(prisma, emitter).runTwentyFourHourReminderSweep();
    } finally {
      if (was === undefined) delete process.env.BOOKING_REMINDERS_ENABLED;
      else process.env.BOOKING_REMINDERS_ENABLED = was;
    }
    expect(told.some((t) => t.sessionId === a.id)).toBe(true);
    expect(told.some((t) => t.sessionId === s.id)).toBe(false);
  });
});
