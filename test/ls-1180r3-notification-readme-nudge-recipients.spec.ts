import { readFileSync } from 'fs';
import { join } from 'path';
import type { Prisma } from '@prisma/client';
import { NudgeDetectorService } from '../src/notifications/nudges/nudge-detector.service';
import { NudgeEngineService } from '../src/notifications/nudges/nudge-engine.service';
import { NudgeStatus, NudgeTriggerType } from '../src/notifications/nudges/nudge.types';
import { NotificationsService } from '../src/notifications/notifications.service';
import { stub } from './utils/trial-fakes';

// LS-1180R3 B1, turned round by NUDGE-ROLE: these sentences speak to a client, so the detector picks
// clients only, and the matrix says so.
describe('LS-1180R3 B1: nudge recipients are clients only', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [NudgeTriggerType.INACTIVE, 'nudge_inactive'],
    [NudgeTriggerType.ONBOARDING_ABANDONED, 'nudge_onboarding_abandoned'],
  ] as const)('%s goes to the client, not to the coach', async (trigger, kind) => {
    const now = new Date('2026-05-08T18:00:00Z');
    const onboarding = trigger === NudgeTriggerType.ONBOARDING_ABANDONED;
    const client = {
      id: 'eligible-client',
      name: 'Eligible Client',
      role: 'student',
      created_at: new Date(now.getTime() - (onboarding ? 3 : 30) * 86_400_000),
      archived_at: null,
      deleted_at: null,
      profile: { onboardingCompleted: false },
    };
    const people = [{ ...client, id: 'a-coach', role: 'coach' }, client];
    const createNotification = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'client-nudge-notice',
      ...data,
    }));
    const prisma = {
      user: {
        findUnique: jest.fn(async () => ({ name: client.name, email: 'client@example.com' })),
        findMany: jest.fn(async ({ where }: { where: Prisma.UserWhereInput }) => {
          // This fixture belongs to exactly one of the two creation windows.
          if (Boolean(where.profile) !== onboarding) return [];
          return people.filter((p) => !where.role || p.role === where.role);
        }),
      },
      checkIn: {
        groupBy: jest.fn(async () => []),
        findMany: jest.fn(async () => []),
      },
      notification: {
        create: createNotification,
        groupBy: jest.fn(async () =>
          onboarding
            ? []
            : people.map((p) => ({
                user_id: p.id,
                _max: { read_at: new Date(now.getTime() - 10 * 86_400_000) },
              })),
        ),
      },
      notificationPreferences: {
        findUnique: jest.fn(async () => null),
        findMany: jest.fn(async () => []),
      },
      coachSubscription: {
        findMany: jest.fn(async () => [{ coach_id: 'a-coach', status: 'active' }]),
      },
      clientPurchase: { findMany: jest.fn(async () => []) },
      nudgeLog: {
        create: jest.fn(async () => ({ id: 'client-nudge-log' })),
        findFirst: jest.fn(async () => null),
        update: jest.fn(async () => ({ id: 'client-nudge-log' })),
      },
    };
    const notifications = new NotificationsService(
      stub<ConstructorParameters<typeof NotificationsService>[0]>(prisma),
    );
    const push = jest.spyOn(notifications, 'pushToUser').mockResolvedValue({
      delivered: true,
      code: 'delivered',
    });
    const detector = new NudgeDetectorService(
      stub<ConstructorParameters<typeof NudgeDetectorService>[0]>(prisma),
    );
    const candidates = await detector.scanAll(now);
    expect(candidates).toEqual([
      expect.objectContaining({
        user_id: client.id,
        trigger_type: trigger,
      }),
    ]);
    const engine = new NudgeEngineService(
      stub<ConstructorParameters<typeof NudgeEngineService>[0]>(prisma),
      notifications,
    );
    expect(await engine.process(candidates[0], now)).toMatchObject({
      status: NudgeStatus.SENT,
      channels: ['inapp', 'push'],
    });
    expect(createNotification).toHaveBeenCalledWith({
      data: expect.objectContaining({ user_id: client.id, kind, channel: 'inapp' }),
    });
    expect(push).toHaveBeenCalledWith(
      client.id,
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ kind }),
      undefined,
      expect.objectContaining({ kind }), // PF-3-BE: the one send path's route
    );

    const readme = readFileSync(join(__dirname, '../src/notifications/README.md'), 'utf8');
    const row = readme.split('\n').find((line) => line.startsWith(`| \`${kind}\` |`));
    expect(row).toBeDefined();
    const recipients = row!
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim())[6];
    expect(recipients).toMatch(/^Client:/);
    expect(recipients).not.toMatch(/\bCoach\b/i);
  });
});
