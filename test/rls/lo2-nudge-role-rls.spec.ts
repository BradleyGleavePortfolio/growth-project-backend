import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { NudgeDetectorService } from '../../src/notifications/nudges/nudge-detector.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const DAY = 86_400_000;

// Questions of the reviewer on a real database; never merged.
(DB_URL ? describe : describe.skip)('nudges go to clients only, on Postgres', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const ROLES = ['student', 'coach', 'sub_coach', 'owner'] as const;
  const now = new Date('2026-12-17T20:00:00Z');
  const ago = (n: number) => new Date(now.getTime() - n * DAY);
  const ids: Record<string, string> = {};
  const person = async (key: string, role: string | null, created: Date, days: number[], read?: Date) => {
    const id = randomUUID();
    ids[id] = key;
    // role null: the insert names no role, as for an account whose role was never chosen.
    await prisma.user.create({
      data: {
        ...{ id, supabase_id: randomUUID(), email: `lo2-${id}`, name: 'RLS user', created_at: created },
        ...(role ? { role: role as 'student' } : {}),
        profile: { create: { onboardingCompleted: false } },
      },
    });
    for (const n of days) {
      const date = new Date(ago(n).toISOString().slice(0, 10));
      await prisma.checkIn.create({ data: { user_id: id, date, soreness: 1, logged_at: ago(n) } });
    }
    if (read)
      await prisma.notification.create({
        data: { user_id: id, kind: 'coach_alert', body: 'x', channel: 'inapp', read_at: read },
      });
  };
  afterAll(async () => {
    const user_id = { in: Object.keys(ids) };
    await prisma.notification.deleteMany({ where: { user_id } });
    await prisma.checkIn.deleteMany({ where: { user_id } });
    await prisma.userProfile.deleteMany({ where: { user_id } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: user_id } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  it('only the clients, one without a chosen role too', async () => {
    for (const role of [...ROLES, null]) {
      const who = role ?? 'no role given';
      await person(`${who} signed up 60 hours ago`, role, ago(2.5), []);
      await person(`${who} checked in daily until two days ago`, role, ago(40), [2, 3, 4, 5, 6, 7, 8, 9]);
      await person(`${who} read the last notice nine days ago`, role, ago(40), [], ago(9));
      await person(`${who} Thu 3, Sun 6, Sun 13`, role, ago(40), [4, 11, 14]);
    }
    const svc = new NudgeDetectorService(
      stub<ConstructorParameters<typeof NudgeDetectorService>[0]>(prisma),
    );
    const got = (await svc.scanAll(now))
      .filter((c) => ids[c.user_id])
      .map((c) => `${ids[c.user_id]}: ${c.trigger_type}`)
      .sort();
    expect(got).toEqual([
      'no role given checked in daily until two days ago: missed_checkin',
      'no role given checked in daily until two days ago: streak_broken',
      'no role given read the last notice nine days ago: inactive',
      'no role given signed up 60 hours ago: onboarding_abandoned',
      'student checked in daily until two days ago: missed_checkin',
      'student checked in daily until two days ago: streak_broken',
      'student read the last notice nine days ago: inactive',
      'student signed up 60 hours ago: onboarding_abandoned',
    ]);
  });
});
