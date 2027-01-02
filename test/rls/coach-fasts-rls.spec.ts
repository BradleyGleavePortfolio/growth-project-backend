/**
 * FAST-FOOD-BE (#DYN-E125) on the replayed migration chain: a client's fasts reach the coach now beside the meals,
 * and nobody else. Client A starts with coach F and moves to K; U coaches B.
 * The fasts are made, ended and removed by the client's own timer service. The real services run as the API does;
 * the row layer is read as the non-bypass `authenticated` role, and each 0 follows a 1 for the same row.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import type { AuditService } from '../../src/audit/audit.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { FastingService } from '../../src/fasting/fasting.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-fasts-rls: CI=true but no TEST_DATABASE_URL; not skipping.');
}

(DB_URL ? describe : describe.skip)(
  "FAST-FOOD-BE: a client's fasts reach the coach now only",
  () => {
    const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    const stub = <T>(part: Partial<T>) => part as T;
    const audit = stub<AuditService>({ write: jest.fn(async () => undefined) });
    const scope = new SubCoachScopeService(prisma);
    const coach = new CoachService(prisma, audit, new ConsentService(prisma, audit, scope), scope);
    const timer = new FastingService(
      prisma,
      stub<ClientAIContextService>({ invalidateForUser: jest.fn() }),
    );
    const [F, K, U, A, B] = Array.from({ length: 5 }, () => randomUUID());
    const NOTE = 'Drank tea at noon';
    const REFUSED = { error: 'Client not found' };

    const page = async (who: string, fastsCursor?: string) => {
      const out = await coach.getClientTimeline(who, A, 90, 'coach', { fastsCursor });
      if (!out.fasts) throw new Error('refused');
      return out.fasts;
    };
    const refused = (who: string) => coach.getClientTimeline(who, A, 90, 'coach');
    /** A's fasts as the signed-in API role sees them. */
    const rows = (who: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', 'coach', true)`);
        return tx.fastingWindow.count({ where: { user_id: A } });
      });

    beforeAll(async () => {
      const people = [
        [F, null],
        [K, null],
        [U, null],
        [A, F],
        [B, U],
      ] as const;
      for (const [id, coach_id] of people) {
        const role = coach_id ? 'student' : 'coach';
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
    });
    afterAll(() => prisma.$disconnect());

    it("the client's own timer: running, ended, removed; the note never leaves", async () => {
      const { id } = await timer.startFast(A, { protocol: '16:8', notes: NOTE });
      const [runs] = await page(F);
      expect(runs).toEqual({
        id,
        start_time: expect.any(Date),
        end_time: null,
        day: expect.any(String),
      });

      const { end_time } = await timer.endFast(A, NOTE);
      expect(await page(F)).toEqual([{ ...runs, end_time }]);
      expect(JSON.stringify(await refused(F))).not.toContain(NOTE);

      await timer.deleteFast(A, id);
      expect(await page(F)).toEqual([]);
    });

    it('a hundred a page, the next page from the last id: none twice, none left out', async () => {
      const HOUR = 3_600_000;
      const data = Array.from({ length: 105 }, (_, i) => {
        const end = Date.now() - (i * 20 + 1) * HOUR;
        return { user_id: A, start_time: new Date(end - 13 * HOUR), end_time: new Date(end) };
      });
      await prisma.fastingWindow.createMany({ data });
      const first = await page(F);
      const next = await page(F, first[99].id);
      expect([first.length, next.length]).toEqual([100, 5]);
      expect([...first, ...next].map((f) => f.end_time)).toEqual(data.map((d) => d.end_time));
    });

    it('follows the client to the new coach; the former one and a stranger read nothing', async () => {
      expect([await rows(F), await rows(K), await rows(U)]).toEqual([105, 0, 0]);
      expect([await refused(K), await refused(U)]).toEqual([REFUSED, REFUSED]);

      const phone = { timezone: 'America/New_York', timezone_updated_at: new Date() };
      await prisma.notificationPreferences.create({ data: { user_id: A, ...phone } });
      await prisma.user.update({ where: { id: A }, data: { coach_id: K } });
      expect([await rows(F), await rows(K), await rows(U)]).toEqual([0, 105, 0]);
      expect(await page(K)).toHaveLength(100);
      const told = await coach.getClientTimeline(K, A, 90, 'coach');
      expect(told).toMatchObject({ client_time_zone: phone.timezone });
      expect([await refused(F), await refused(U)]).toEqual([REFUSED, REFUSED]);
    });
  },
);
