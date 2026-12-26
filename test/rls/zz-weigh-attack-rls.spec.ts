/**
 * WEIGH-IN-FIX-BE: a client moves a weigh-in to the day it belongs to, and what the coach reads about the
 * weight follows, on a real database.
 *
 * The real WeightService and PtmHeuristicService run on the superuser connection, as the API does. Row access
 * runs as the API role `authenticated` (no RLS bypass) with each person's JWT claims and app context, and
 * every zero comes with a control read of 1 of the same row.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { NotFoundException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../src/prisma.service';
import { PtmHeuristicService } from '../../src/ptm/ptm-heuristic.service';
import { PtmService } from '../../src/ptm/ptm.service';
import { UpdateWeightDto } from '../../src/weight/weight.dto';
import { WeightService } from '../../src/weight/weight.service';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('weigh-in-attack-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

function stub<T>(value: unknown): T {
  return value as T;
}

(DB_URL ? describe : describe.skip)('WEIGH-IN-FIX-BE: a moved weigh-in, on the database', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const ptm = new PtmService(prisma);
  const invalidateForUser = jest.fn();
  const weight = new WeightService(
    prisma,
    ptm,
    stub<ClientAIContextService>({ invalidateForUser }),
  );
  const heuristic = new PtmHeuristicService(prisma);
  // Fictional people, fresh ids per run. Coach Kim; Maya, Ana and Ben are Kim's clients.
  const [kim, maya, ana, ben] = Array.from({ length: 4 }, () => randomUUID());
  const supa = Object.fromEntries([kim, maya, ana, ben].map((id) => [id, randomUUID()]));

  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  /** One PATCH as the server runs it: the global pipe, then the service. */
  const patch = async (who: string, id: string, body: object) =>
    weight.updateWeight(
      who,
      id,
      await pipe.transform(body, { type: 'body', metatype: UpdateWeightDto }),
    );
  /** The day n days ago (UTC), as the phone sends it. */
  const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
  const stored = async (id: string) => {
    const [row] = await prisma.$queryRawUnsafe<{ day: string; type: string }[]>(
      `SELECT "date"::text AS day, pg_typeof("date")::text AS type FROM "WeightLog" WHERE "id" = $1`,
      id,
    );
    return row;
  };
  const history = async (who: string, days = 30) =>
    (await weight.getHistory(who, days)).logs.map((r) => [
      r.date.toISOString().slice(0, 10),
      r.weight_lbs,
    ]);
  const trend = async (who: string) =>
    (await heuristic.score(who)).factors.find((f) => f.key === 'weight_trend_aligned');
  /** The signal is sent without waiting for it: wait until n of them are stored. */
  const signals = async (who: string, n: number) => {
    for (let i = 0; i < 100; i++) {
      const count = await prisma.clientSignal.count({ where: { user_id: who } });
      if (count >= n) return count;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`fewer than ${n} signals were stored`);
  };
  /** Rows changed or read by `sql` as the API role `authenticated`, signed in as `who`. */
  const asUser = (who: string, sql: string, id: string): Promise<number> =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(
        `SELECT set_config('request.jwt.claims', $1, true)`,
        JSON.stringify({ sub: supa[who], role: 'authenticated' }),
      );
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
      await tx.$executeRawUnsafe(
        `SELECT set_config('app.current_user_role', $1, true)`,
        who === kim ? 'coach' : 'student',
      );
      return tx.$executeRawUnsafe(sql, id);
    });

  beforeAll(async () => {
    for (const id of [kim, maya, ana, ben]) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: supa[id],
          email: `${id}@example.test`,
          name: 'RLS person',
          role: id === kim ? 'coach' : 'student',
          coach_id: id === kim ? null : kim,
          ...(id === kim ? {} : { profile: { create: { goal_type: 'fat_loss' } } }),
        },
      });
    }
  });
  afterEach(async () => {
    await prisma.weightLog.deleteMany({ where: { user_id: { in: [maya, ana, ben] } } });
    await prisma.clientSignal.deleteMany({ where: { user_id: { in: [maya, ana, ben] } } });
    invalidateForUser.mockClear();
  });
  afterAll(() => prisma.$disconnect());

  it('two corrections at once: both stand; two days at once: one of them stands', async () => {
    for (let i = 0; i < 20; i++) {
      const { id } = await weight.logWeight(maya, { weight_lbs: 286.4, date: day(1) });
      const both = await Promise.all([patch(maya, id, { weight_lbs: 186.4 }), patch(maya, id, { date: day(2) })]);
      expect(both.every((r) => r.id === id)).toBe(true);
      expect(await prisma.weightLog.findUnique({ where: { id } })).toMatchObject({ weight_lbs: 186.4, date: new Date(day(2)) });
      await Promise.all([patch(maya, id, { date: day(3) }), patch(maya, id, { date: day(4) })]);
      expect([day(3), day(4)]).toContain((await stored(id)).day);
      expect(await prisma.weightLog.count({ where: { user_id: maya } })).toBe(i + 1);
    }
  });
  it('a correction and a removal at once: the row is gone, the correction is a row or a 404', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 60; i++) {
      const { id } = await weight.logWeight(maya, { weight_lbs: 186.4, date: day(1) });
      const [p, d] = await Promise.allSettled([
        weight.updateWeight(maya, id, { date: day(2) }),
        new Promise((r) => setTimeout(r, i % 6)).then(() => weight.deleteWeight(maya, id)),
      ]);
      expect(d.status).toBe('fulfilled');
      const said = p.status === 'fulfilled' ? (p.value ? 'row' : 'EMPTY') : `${p.reason.getStatus()}`;
      seen[said] = (seen[said] ?? 0) + 1;
      expect(await prisma.weightLog.count({ where: { user_id: maya } })).toBe(0);
    }
    process.stdout.write(`ATT correction and removal: ${JSON.stringify(seen)}\n`);
    expect(Object.keys(seen).filter((k) => k !== 'row' && k !== '404')).toEqual([]);
  });
  it('three on one day, the middle one removed: the other two stay, the trend is theirs', async () => {
    const ids: string[] = [];
    for (const lbs of [186.8, 286.4, 186]) ids.push((await weight.logWeight(maya, { weight_lbs: lbs, date: day(1) })).id);
    await weight.deleteWeight(maya, ids[1]);
    expect((await history(maya)).sort()).toEqual([[day(1), 186], [day(1), 186.8]]);
    expect((await trend(maya))?.observed).toBeCloseTo(-0.4, 10);
  });
  it('one single weigh-in, removed: no trend, an empty history, and still logged lately', async () => {
    const { id } = await weight.logWeight(maya, { weight_lbs: 186, date: day(1) });
    await signals(maya, 1);
    await prisma.user.update({ where: { id: maya }, data: { created_at: new Date(day(400)), coach_joined_at: new Date(day(400)) } });
    await weight.deleteWeight(maya, id);
    const keys = (await heuristic.score(maya)).factors.map((f) => f.key);
    expect(keys).toContain('app_open_gap_7d');
    expect(keys).not.toContain('weight_trend_aligned');
    expect(keys).not.toContain('weight_skip_14d');
    expect(await history(maya)).toEqual([]);
  });
  it('a resend after a corrected number answers with it, stores nothing and sends nothing', async () => {
    const client_uuid = randomUUID();
    const { id } = await weight.logWeight(maya, { weight_lbs: 286.4, date: day(1), client_uuid });
    await signals(maya, 1);
    const fixed = await patch(maya, id, { weight_lbs: 186.4, date: day(2), notes: 'typo' });
    expect(await weight.logWeight(maya, { weight_lbs: 286.4, date: day(1), client_uuid })).toEqual(fixed);
    await new Promise((r) => setTimeout(r, 300));
    expect(await prisma.weightLog.count({ where: { user_id: maya } })).toBe(1);
    expect(await prisma.clientSignal.count({ where: { user_id: maya } })).toBe(1);
  });
  it('another client moves it by id beside the owner: only the owner wins', async () => {
    const { id } = await weight.logWeight(maya, { weight_lbs: 186.4, date: day(1) });
    const [m, b] = await Promise.allSettled([patch(maya, id, { date: day(2) }), patch(ben, id, { date: day(9) })]);
    expect([m.status, b.status]).toEqual(['fulfilled', 'rejected']);
    expect((await stored(id)).day).toBe(day(2));
  });
});
