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
  throw new Error('weigh-in-fix-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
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

  it('points 1, 3 and 4: a weigh-in logged ten past midnight moves to the day before, once, and stays itself', async () => {
    const client_uuid = randomUUID();
    const before = await weight.logWeight(maya, { weight_lbs: 186.4, date: day(3), client_uuid });
    const other = await weight.logWeight(maya, { weight_lbs: 187, date: day(4) });
    const moved = await patch(maya, before.id, { date: day(4) });
    expect(moved).toEqual({ ...before, client_uuid, date: new Date(day(4)) });
    expect(await stored(before.id)).toEqual({ day: day(4), type: 'date' });
    expect((await history(maya)).sort()).toEqual([
      [day(4), 186.4],
      [day(4), 187],
    ]);
    expect((await weight.getHistory(maya, 30)).logs).toContainEqual(moved);
    expect(await stored(other.id)).toEqual({ day: day(4), type: 'date' });
    // The same key sent again answers with the moved row and stores nothing.
    expect(await weight.logWeight(maya, { weight_lbs: 150, date: day(3), client_uuid })).toEqual(
      moved,
    );
    expect(await prisma.weightLog.count({ where: { user_id: maya } })).toBe(2);
  });

  it('point 2: the oldest day a weigh-in can move to is still in the history the phone reads', async () => {
    const { id } = await weight.logWeight(maya, { weight_lbs: 186.4, date: day(0) });
    await patch(maya, id, { date: day(3650) });
    expect(await history(maya, 3650)).toEqual([[day(3650), 186.4]]);
    await expect(patch(maya, id, { date: day(3651) })).rejects.toThrow(
      'A weigh-in cannot be older than ten years.',
    );
    await expect(patch(maya, id, { date: day(-2) })).rejects.toThrow(
      'A weigh-in cannot lie in the future.',
    );
    expect(await stored(id)).toEqual({ day: day(3650), type: 'date' });
  });

  it("point 4: another client's weigh-in is not read, moved or removed by its id, and neither is a made-up or a removed one", async () => {
    const row = await weight.logWeight(maya, { weight_lbs: 186.4, date: day(1) });
    const gone = await weight.logWeight(ben, { weight_lbs: 200, date: day(1) });
    await weight.deleteWeight(ben, gone.id);
    invalidateForUser.mockClear();
    for (const id of [row.id, gone.id, 'made-up']) {
      await expect(patch(ben, id, { date: day(2) })).rejects.toThrow(
        new NotFoundException('Weigh-in not found.'),
      );
      await expect(weight.deleteWeight(ben, id)).rejects.toThrow(
        new NotFoundException('Weigh-in not found.'),
      );
    }
    expect(invalidateForUser).not.toHaveBeenCalled();
    expect(await history(ben)).toEqual([]);
    expect(await history(maya)).toEqual([[day(1), 186.4]]);
  });

  it('point 4: under row security the owner alone moves the row; the coach reads it and another client does not', async () => {
    const { id } = await weight.logWeight(maya, { weight_lbs: 186.4, date: day(1) });
    const read = `SELECT 1 FROM public."WeightLog" WHERE "id" = $1`;
    const move = `UPDATE public."WeightLog" SET "date" = "date" - 1 WHERE "id" = $1`;
    const drop = `DELETE FROM public."WeightLog" WHERE "id" = $1`;
    expect(await asUser(maya, read, id)).toBe(1);
    expect(await asUser(kim, read, id)).toBe(1);
    expect(await asUser(ben, read, id)).toBe(0);
    for (const who of [ben, kim]) {
      expect(await asUser(who, move, id)).toBe(0);
      expect(await asUser(who, drop, id)).toBe(0);
    }
    expect(await stored(id)).toEqual({ day: day(1), type: 'date' });
    expect(await asUser(maya, move, id)).toBe(1);
    expect(await stored(id)).toEqual({ day: day(2), type: 'date' });
  });

  it("points 5 and 6: Maya's 286.4 mended to 186.4 reads on Kim's list as Ana's, who never made it", async () => {
    await weight.logWeight(maya, { weight_lbs: 186.8, date: day(5) });
    const wrong = await weight.logWeight(maya, { weight_lbs: 286.4, date: day(2) });
    await patch(maya, wrong.id, { weight_lbs: 186.4 });
    await weight.logWeight(maya, { weight_lbs: 186, date: day(1) });
    // Three saves, three signals; the correction sent none.
    expect(await signals(maya, 3)).toBe(3);
    await weight.logWeight(ana, { weight_lbs: 186.8, date: day(5) });
    await weight.logWeight(ana, { weight_lbs: 186.4, date: day(2) });
    await weight.logWeight(ana, { weight_lbs: 186, date: day(1) });
    await signals(ana, 3);
    const factor = await trend(maya);
    expect(factor).toMatchObject({ contribution: -0.12 });
    expect(factor).toEqual(await trend(ana));
  });

  it('point 5: a removed and a moved weigh-in leave the factor of the client who never had them wrong', async () => {
    await weight.logWeight(maya, { weight_lbs: 186.8, date: day(6) });
    const twice = await weight.logWeight(maya, { weight_lbs: 286, date: day(4) });
    const moved = await weight.logWeight(maya, { weight_lbs: 187.4, date: day(1) });
    await weight.logWeight(maya, { weight_lbs: 186, date: day(2) });
    await weight.deleteWeight(maya, twice.id);
    await patch(maya, moved.id, { date: day(9) });
    await weight.logWeight(ana, { weight_lbs: 187.4, date: day(9) });
    await weight.logWeight(ana, { weight_lbs: 186.8, date: day(6) });
    await weight.logWeight(ana, { weight_lbs: 186, date: day(2) });
    await signals(maya, 4);
    await signals(ana, 3);
    const factor = await trend(maya);
    expect(factor).toMatchObject({ contribution: -0.12 });
    expect(factor).toEqual(await trend(ana));
  });

  it('point 5: Postgres counts the day 14 days ago, not the one before it and not a day to come', async () => {
    await weight.logWeight(maya, { weight_lbs: 180, date: day(0) });
    const { id } = await weight.logWeight(maya, { weight_lbs: 182, date: day(14) });
    await weight.logWeight(maya, { weight_lbs: 300, date: day(-30) });
    expect((await trend(maya))?.observed).toBeCloseTo(-1, 10);
    await patch(maya, id, { date: day(15) });
    expect(await trend(maya)).toBeUndefined();
    await signals(maya, 3);
  });
});
