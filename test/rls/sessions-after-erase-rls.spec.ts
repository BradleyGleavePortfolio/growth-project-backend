/**
 * SESSIONS-AFTER-ERASE-BE, live on the replayed migration chain: Jordan deletes the account. What
 * stood ahead with Sam is cancelled and the time is free again; what took place stays; Ana's session
 * stays. The real AccountDeletionService finalizes with the real session lifecycle beside it.
 * Gate: TEST_DATABASE_URL; no URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import type { SessionStatus } from '@prisma/client';
import { AccountDeletionModule } from '../../src/account-deletion/account-deletion.module';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AuditAction, AuditService } from '../../src/audit/audit.service';
import type { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { PrismaService } from '../../src/prisma.service';
import type { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { SchedulingAccessService } from '../../src/scheduling/scheduling-access.service';
import { SchedulingCoachCalendarService } from '../../src/scheduling/scheduling-coach-calendar.service';
import { SchedulingOpenSlotsService } from '../../src/scheduling/scheduling-open-slots.service';
import { SchedulingSessionLifecycleService } from '../../src/scheduling/scheduling-session-lifecycle.service';
import { SchedulingModule } from '../../src/scheduling/scheduling.module';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('sessions-after-erase-rls: CI=true but no TEST_DATABASE_URL; not skipping.');
}
type Deps = ConstructorParameters<typeof AccountDeletionService>;
const HOUR = 3_600_000;

it('the deletion has the session lifecycle beside it in production', () => {
  expect(Reflect.getMetadata('imports', AccountDeletionModule)).toContain(SchedulingModule);
  expect(Reflect.getMetadata('design:paramtypes', AccountDeletionService)).toContain(
    SchedulingSessionLifecycleService,
  );
});

(DB_URL ? describe : describe.skip)('a client deletes the account', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const [sam, jordan, ana] = [randomUUID(), randomUUID(), randomUUID()];
  const told: string[] = [];
  const undone: string[] = [];
  const audit = new AuditService(prisma);
  const lifecycle = new SchedulingSessionLifecycleService(
    prisma,
    audit,
    stub<SchedulingProviderRegistry>({
      resolveCalendar: () => ({ cancelEvent: async (id: string) => undone.push(id) }),
      resolveVideo: () => ({ cancelMeeting: async (id: string) => undone.push(id) }),
    }),
    stub<BookingEmitter>(new Proxy({}, { get: (_t, kind) => async () => told.push(String(kind)) })),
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
      purge: async () => ({ removed: 0, byKind: {} }),
    }),
    stub<Deps[6]>({
      collectSubscriptionIds: async () => [],
      collectUnboundAttemptSubscriptionIds: async () => [],
      cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }),
    }),
    stub<Deps[7]>({
      collect: async () => ({}),
      erase: async () => ({ outcomes: {}, left: null }),
    }),
    lifecycle,
  );

  const from = new Date(Math.ceil(Date.now() / HOUR) * HOUR);
  const at = (hours: number) => new Date(from.getTime() + hours * HOUR);
  const book = (client_id: string, status: SessionStatus, hours: number, extra: object = {}) =>
    prisma.coachingSession.create({
      data: {
        coach_id: sam,
        client_id,
        status,
        title: 'Strength',
        start_at: at(hours),
        end_at: at(hours + 1),
        ...extra,
      },
    });
  const row = (id: string) => prisma.coachingSession.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    const user = (id: string, name: string, coach_id: string | null) =>
      prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name,
          role: coach_id ? 'student' : 'coach',
          coach_id,
        },
      });
    await user(sam, 'Sam', null);
    await user(jordan, 'Jordan', sam);
    await user(ana, 'Ana', sam);
  });
  afterAll(() => prisma.$disconnect());

  it('what is ahead is cancelled and its time is free; what took place and every other client stay', async () => {
    const series_id = randomUUID();
    const ahead = [
      await book(jordan, 'scheduled', 24, {
        series_id,
        calendar_event_id: 'event',
        video_provider: 'zoom',
        video_meeting_id: 'meeting',
      }),
      await book(jordan, 'scheduled', 24 * 8, { series_id }),
      await book(jordan, 'requested', 30),
      await book(jordan, 'pending_provider', 32),
    ];
    const held = await book(jordan, 'scheduled', -48);
    const done = await book(jordan, 'completed', -72);
    const anas = await book(ana, 'scheduled', 26);

    await expect(deletion.finalizeUserDeletion(jordan, { mode: 'admin' })).resolves.toMatchObject({
      outcome: 'finalized',
    });

    for (const { id } of ahead) {
      expect(await row(id)).toMatchObject({
        status: 'canceled',
        ended_at: expect.any(Date),
        end_reason: 'account_deleted',
        client_id: null,
      });
    }
    expect(await row(held.id)).toMatchObject({ status: 'scheduled', ended_at: null });
    expect(await row(done.id)).toMatchObject({ status: 'completed' });
    expect(await row(anas.id)).toMatchObject({ status: 'scheduled', client_id: ana });

    // Sam's week has Ana alone in it, and somebody else can have Jordan's time.
    const actor = { id: sam, role: 'coach' as const, email: null, coach_id: null };
    const access = new SchedulingAccessService(prisma);
    const openSlots = new SchedulingOpenSlotsService(prisma, access);
    const calendar = new SchedulingCoachCalendarService(prisma, access, openSlots);
    const week = await calendar.getMyCalendar(actor, {
      from: at(1).toISOString(),
      to: at(24 * 7).toISOString(),
    });
    expect(week.sessions.filter((s) => s.status !== 'canceled').map((s) => s.id)).toEqual([
      anas.id,
    ]);
    await expect(book(ana, 'scheduled', 24)).resolves.toBeTruthy();

    // The entry and the meeting are undone, each cancel is audited without the person, nobody is told.
    expect(undone).toEqual(['event', 'meeting']);
    const audits = await prisma.auditLog.findMany({
      where: { tenant_coach_id: sam, action: AuditAction.SESSION_CANCELED },
    });
    expect(audits.map((a) => a.target_id).sort()).toEqual(ahead.map((s) => s.id).sort());
    expect(JSON.stringify(audits)).not.toContain(jordan);
    expect(audits[0]).toMatchObject({ actor_id: null, actor_role: 'system' });
    expect(told).toEqual([]);
  });
});
