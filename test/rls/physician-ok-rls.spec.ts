/**
 * OK-KEPT (20270502016900): the client's word that the physician's OK is there, on the replayed chain. The client sets it on
 * the own row only, the client's coach reads it and cannot set it, another coach does not see it.
 *
 * Gate: TEST_DATABASE_URL. No URL: skipped, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { OnboardingService } from '../../src/onboarding/onboarding.service';
import type { PrismaService } from '../../src/prisma.service';
import type { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('physician-ok-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)("the physician's OK: the client's own word", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const [coach, stranger, client, other] = Array.from({ length: 4 }, () => randomUUID());

  /** Rows that one statement reads or changes as the API role, for `who`. */
  const rowsAs = (who: string, role: string, sql: string) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, role);
      return tx.$queryRawUnsafe<unknown[]>(sql, client);
    });
  const READ = `SELECT "physician_ok_at" FROM public."ClientOnboardingIntake" WHERE "client_id" = $1`;
  const SET = `UPDATE public."ClientOnboardingIntake" SET "physician_ok_at" = now() WHERE "client_id" = $1 RETURNING "id"`;

  beforeAll(async () => {
    for (const [id, role, coach_id] of [
      [coach, 'coach', null],
      [stranger, 'coach', null],
      [client, 'student', coach],
      [other, 'student', coach],
    ] as const) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name: 'Live person',
          role,
          coach_id,
        },
      });
    }
    for (const client_id of [client, other]) {
      await prisma.clientOnboardingIntake.create({
        data: {
          client_id,
          version: 'consult-v1',
          answers: { P2: 'yes' },
          screening_any_yes: true,
          completed_at: new Date(),
        },
      });
    }
  });
  afterAll(() => prisma.$disconnect());

  it('is set on the own row, once, and no coach can set it', async () => {
    expect(await rowsAs(coach, 'coach', SET)).toHaveLength(0);
    const service = new OnboardingService(prisma as PrismaService, {} as WorkoutBuilderService);
    const first = await service.sayPhysicianOk(client, new Date('2027-01-02T09:00:00.000Z'));
    expect(first).toEqual({ physician_ok_at: '2027-01-02T09:00:00.000Z' });
    expect(await service.sayPhysicianOk(client)).toEqual(first);
    expect((await service.getOnboarding(other)).physician_ok_at).toBeNull();

    const day = [{ physician_ok_at: new Date('2027-01-02T09:00:00.000Z') }];
    expect(await rowsAs(client, 'student', READ)).toEqual(day);
    expect(await rowsAs(coach, 'coach', READ)).toEqual(day);
    expect(await rowsAs(stranger, 'coach', READ)).toEqual([]);
  });

  it('LS: five taps at once keep one day; without a yes nothing is kept; no client sets it on the row of another', async () => {
    const service = new OnboardingService(prisma as PrismaService, {} as WorkoutBuilderService);
    expect(await rowsAs(other, 'student', SET)).toHaveLength(0);
    expect(await rowsAs(other, 'student', READ)).toEqual([]);
    const days = await Promise.all(
      [1, 2, 3, 4, 5].map((h) => service.sayPhysicianOk(other, new Date(`2027-01-03T0${h}:00:00.000Z`))),
    );
    await service.sayPhysicianOk(other);
    const end = (await service.getOnboarding(other)).physician_ok_at;
    expect(days.map((d) => d.physician_ok_at)).toEqual(Array(5).fill(end));
    await prisma.clientOnboardingIntake.update({
      where: { client_id: other },
      data: { screening_any_yes: false, physician_ok_at: null },
    });
    expect(await service.sayPhysicianOk(other)).toEqual({ physician_ok_at: null });
    expect(await service.sayPhysicianOk(randomUUID())).toEqual({ physician_ok_at: null });
  });
});
