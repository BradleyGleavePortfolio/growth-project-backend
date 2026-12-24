/* eslint-disable @typescript-eslint/no-explicit-any */
// LS lens, round 1, growth-project-backend#1402: the real night over a real database.
// The join date comes from the database's own trigger; the engine, the nightly run,
// the alert service, the At risk page and the reach-outs are the real ones.
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { AdminPtmService } from '../../src/admin/ptm/admin-ptm.service';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { ChurnInterventionService } from '../../src/coach/command-center/churn-intervention.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
import { PtmHeuristicService as BeforeEngine } from '../../src/ptm/ls-before.service';
import { PtmHeuristicService } from '../../src/ptm/ptm-heuristic.service';
import { PtmRecomputeService } from '../../src/ptm/ptm-recompute.service';
import { PtmWeightedService } from '../../src/ptm/ptm-weighted.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('ls-1402: no TEST_DATABASE_URL');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const say = (s: string) => process.stdout.write(`LS| ${s}\n`);

(DB_URL ? describe : describe.skip)('LS 1402 on a real database', () => {
  const prisma: any = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const run = (Engine: any = PtmHeuristicService) =>
    new PtmRecomputeService(prisma, new Engine(prisma), new PtmWeightedService(prisma), new CoachAlertsService(prisma));
  const person = async (name: string, role: string, coach: string | null = null, created?: Date) =>
    (await prisma.user.create({
      data: { supabase_id: randomUUID(), email: `${randomUUID()}@example.com`, name, role, coach_id: coach, ...(created ? { created_at: created } : {}) },
      select: { id: true },
    })).id as string;
  const did = (user_id: string, type: string, days: number) =>
    prisma.clientSignal.create({ data: { user_id, signal_type: type, value: 1, recorded_at: ago(days) } });
  const backdate = async (id: string, days: number) => {
    await prisma.$executeRawUnsafe('ALTER TABLE "User" DISABLE TRIGGER "User_coach_joined_at"');
    await prisma.user.update({ where: { id }, data: { coach_joined_at: ago(days) } });
    await prisma.$executeRawUnsafe('ALTER TABLE "User" ENABLE TRIGGER "User_coach_joined_at"');
  };
  const joined = async (id: string) =>
    (await prisma.user.findUnique({ where: { id }, select: { coach_joined_at: true } })).coach_joined_at as Date | null;
  const last = (user_id: string) => prisma.ptmPrediction.findFirst({ where: { user_id }, orderBy: { computed_at: 'desc' } });
  const keys = async (id: string) => ((await last(id))?.factors ?? []).map((f: any) => f.key);
  const alerts = (coach_id: string, client_id?: string) =>
    prisma.coachAlert.count({ where: { coach_id, alert_type: 'risk_red_transition', ...(client_id ? { client_id } : {}) } });
  const FIVE = ['app_open', 'coach_note_received', 'weight_logged', 'workout_logged', 'meal_logged'];
  let kim = '';
  let old = '';
  beforeAll(async () => {
    kim = await person('Kim', 'coach');
    old = await person('Old coach', 'coach');
  });
  afterAll(() => prisma.$disconnect());

  it('Ana joins today: the engine of main alerts, the engine of this change does not', async () => {
    const ana = await person('Ana', 'student', kim);
    await did(ana, 'app_open', 0);
    expect(Math.abs((await joined(ana))!.getTime() - Date.now())).toBeLessThan(60_000);
    const was = await new BeforeEngine(prisma).score(ana);
    say(`Ana, real database, engine of main: ${was.riskScore} ${was.factors.map((f: any) => f.key).join(',')}`);
    expect(was.riskScore).toBeGreaterThan(0.6);
    expect(await run().recomputeBatch()).toMatchObject({ errors: 0 });
    expect(await last(ana)).toMatchObject({ risk_score: 0, factors: [], prediction_basis: 'heuristic_v1' });
    expect(await alerts(kim)).toBe(0);
  });

  it('Jon is silent for 14 days, Ivy for 13.9, Gus for 7: red once, amber, amber; the pages say the same reasons', async () => {
    const made: Record<string, string> = {};
    for (const [name, days] of [['Jon', 14.01], ['Ivy', 13.9], ['Gus', 7.01]] as const) {
      made[name] = await person(name, 'student', kim, ago(days));
      await backdate(made[name], days);
      await did(made[name], 'app_open', days);
    }
    await run().recomputeBatch();
    await run().recomputeBatch();
    expect((await last(made.Jon)).risk_score).toBeCloseTo(0.73, 10);
    expect(await keys(made.Jon)).toEqual(['app_open_gap_7d', 'coach_note_gap_10d', 'weight_skip_14d', 'workout_skip_10d', 'meal_skip_7d']);
    expect((await last(made.Ivy)).risk_score).toBeCloseTo(0.58, 10);
    expect((await last(made.Gus)).risk_score).toBeCloseTo(0.33, 10);
    expect([await alerts(kim), await alerts(kim, made.Jon)]).toEqual([1, 1]);
    const board = new AdminPtmService(prisma, {} as any, {} as any, run());
    const page = await new CommandCenterService(prisma, board, {} as any).getAtRisk(kim, {});
    const reach = await new ChurnInterventionService(prisma, {} as any, {} as any, {} as any).getChurnAtRisk(kim, {});
    say(`At risk page: ${page.items.map((i: any) => `${i.display_name} ${i.bucket} "${i.top_factor}"`).join(' | ')}`);
    say(`reach-outs: ${reach.items.map((i: any) => `${i.display_name} ${i.bucket} [${i.risk_signals.map((s: any) => s.label).join(', ')}]`).join(' | ')}`);
    expect(page.items.map((i: any) => i.display_name).sort()).toEqual(['Gus', 'Ivy', 'Jon']);
    expect(reach.items.map((i: any) => i.display_name).sort()).toEqual(['Gus', 'Ivy', 'Jon']);
  });

  it('Ben, two years, 16 quiet days: told to the old coach; moved by a write of coach_id alone: silent for Kim, then told on day 14', async () => {
    const ben = await person('Ben', 'student', old, ago(730));
    await backdate(ben, 700);
    for (const t of FIVE) await did(ben, t, 16);
    await run().recomputeBatch();
    expect((await last(ben)).risk_score).toBeCloseTo(0.73, 10);
    expect(await alerts(old, ben)).toBe(1);
    await prisma.$executeRaw`UPDATE "User" SET "coach_id" = ${kim} WHERE "id" = ${ben}`;
    await did(ben, 'app_open', 0);
    await run().recomputeBatch();
    expect(await last(ben)).toMatchObject({ risk_score: 0, factors: [] });
    expect(await alerts(kim, ben)).toBe(0);
    // Fourteen days later: every date of Ben's moves back by 14 days.
    await backdate(ben, 14.01);
    await prisma.$executeRaw`UPDATE "ClientSignal" SET "recorded_at" = "recorded_at" - interval '14 days 1 hour' WHERE "user_id" = ${ben}`;
    await run().recomputeBatch();
    expect((await last(ben)).risk_score).toBeCloseTo(0.73, 10);
    expect(await alerts(kim, ben)).toBe(1);
    // A renewal writes the same coach again: the start stays, so Ben stays red.
    await prisma.$executeRaw`UPDATE "User" SET "coach_id" = ${kim} WHERE "id" = ${ben}`;
    await run().recomputeBatch();
    expect((await last(ben)).risk_score).toBeCloseTo(0.73, 10);
    // Left, and back again: a new start.
    await prisma.$executeRaw`UPDATE "User" SET "coach_id" = NULL WHERE "id" = ${ben}`;
    expect(await joined(ben)).toBeNull();
    await prisma.$executeRaw`UPDATE "User" SET "coach_id" = ${kim} WHERE "id" = ${ben}`;
    await run().recomputeBatch();
    expect(await keys(ben)).toEqual([]);
  });

  it('the join date is right when the session of the database keeps another clock', async () => {
    for (const zone of ['America/Los_Angeles', 'Asia/Tokyo']) {
      const id = await person(`Clock ${zone}`, 'student');
      await prisma.$transaction(async (tx: any) => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
        await tx.$executeRaw`UPDATE "User" SET "coach_id" = ${kim} WHERE "id" = ${id}`;
      });
      expect(Math.abs((await joined(id))!.getTime() - Date.now())).toBeLessThan(60_000);
    }
  });

  it('the finance reason on the real table: used before the window and stopped, never used, began this week', async () => {
    const fires = async (days: number[]) => {
      const id = await person('Cleo', 'student', kim, ago(700));
      await backdate(id, 600);
      for (const t of FIVE) await did(id, t, 0);
      for (const d of days) await did(id, 'finance_eod', d);
      return (await new PtmHeuristicService(prisma).score(id)).factors.some((f: any) => f.key === 'finance_eod_skip_5plus');
    };
    expect([await fires([9, 10]), await fires([]), await fires([1]), await fires([1, 2, 3, 9])]).toEqual([true, false, false, false]);
  });
});
