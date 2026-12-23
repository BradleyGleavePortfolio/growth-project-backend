/**
 * Review of #1378 (CLIENT-FOLLOWS-BE), LS lens, round 1: one case for each C of the AUDIT. The harness is that of
 * test/rls/client-follows.spec.ts. At e708d19e the meal plan case is green (it guards a rule no other case holds); the
 * recap case and the team case are red.
 * K is the head coach, S has a seat in K's team, T left it, E and N are other coaches, O is the owner.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { Prisma, Role, SessionStatus } from '@prisma/client';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { PrismaService } from '../../src/prisma.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('ls-1378-r1: CI=true but no TEST_DATABASE_URL; not skipping.');
}

jest.setTimeout(300_000);

const DAY = 86_400_000;
const HOUR = 3_600_000;
const LA = 'America/Los_Angeles';
/** '10-14' is noon UTC on that day of 2026 (how a program day is saved), '2025-10-16' of another year. */
const at = (when: string, plusMs = 0) => {
  const day = /^\d{4}-/.test(when) ? when : `2026-${when}`;
  return new Date(new Date(day.includes('T') ? day : `${day}T12:00:00Z`).getTime() + plusMs);
};
const NOW = at('10-14T13:41:00Z');

(DB_URL ? describe : describe.skip)('btest LS #1378 round 1', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  let app: INestApplication;
  let base = '';
  const id: Record<string, string> = {};
  /** Every line the server logged. */
  const log: string[] = [];

  const call = async (who: string, method: string, path: string, body?: object) => {
    const authorization = who === 'nobody' ? '' : `Bearer ${id[who] ?? who}`;
    const headers = { 'content-type': 'application/json', authorization };
    const init = { method, headers, body: body && JSON.stringify(body) };
    const res = await fetch(`${base}${path}`, init);
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text || 'null') };
  };
  const read = async (path: string, who: string) => {
    const res = await call(who, 'GET', path);
    expect([path, res.status]).toEqual([path, 200]);
    return res.json;
  };
  const follows = (c: string, who = 'K') => read(`/coach/clients/${c}/follows`, who);
  const past = (c: string, query = '', who = 'K') =>
    read(`/coach/clients/${c}/sessions/past${query}`, who);
  const recap = (who: string, session: string, body: object) =>
    call(who, 'PUT', `/scheduling/sessions/${session}/recap`, body);

  const person = async (role: Role, name: string, coach_id: string | null = null) => {
    const key = randomUUID();
    const email = `${name.replace(' ', '.')}-${key}@example.org`;
    await prisma.user.create({ data: { id: key, supabase_id: key, email, name, role, coach_id } });
    return key;
  };
  const client = async (zone?: string, coach = 'K') => {
    const user_id = await person('student', 'Some Client', id[coach]);
    await prisma.userProfile.create({ data: { user_id, date_of_birth: at('1990-01-01') } });
    if (zone) {
      const data = { user_id, timezone: zone, timezone_updated_at: NOW };
      await prisma.notificationPreferences.create({ data });
    }
    return user_id;
  };
  /** A client's own copy of a program: days 1, 3 and 5 of each week, planned `first` plus their days, as its writers do. */
  type Moved = Record<number, number>;
  type Is = { signUp?: boolean; off?: boolean; master?: boolean };
  type Copy = Is & { by?: string; dayOneBy?: string; weeks?: number; moved?: Moved };
  const program = async (client_id: string, first: string, o: Copy = {}) => {
    const { weeks = 8, moved = {} } = o;
    const by = o.by === 'self' ? client_id : id[o.by ?? 'K'];
    const program_id = randomUUID();
    await prisma.workoutProgram.create({
      data: {
        ...{ id: program_id, coach_id: by, owner_user_id: by, name: 'Strength base' },
        ...{ weeks, days_per_week: 3, is_template: !!o.master, archived_at: o.off ? NOW : null },
        client_id: o.signUp ? null : client_id,
      },
    });
    const day = { coach_id: by, name: 'Day', type: 'strength' as const, program_id };
    const row = { client_id, assigned_by_coach_id: by };
    const plans: Prisma.WorkoutPlanCreateManyInput[] = [];
    const rows: Prisma.ClientWorkoutAssignmentCreateManyInput[] = [];
    for (let i = 0; i < weeks * 3; i++) {
      const [key, week_index, day_index] = [randomUUID(), Math.floor(i / 3), (i % 3) * 2];
      const scheduled_for = at(first, (week_index * 7 + day_index + (moved[i] ?? 0)) * DAY);
      plans.push({ ...day, id: key, week_index, day_index });
      rows.push({ ...row, workout_plan_id: key, scheduled_for });
    }
    if (o.dayOneBy) rows[0].assigned_by_coach_id = id[o.dayOneBy];
    await prisma.workoutPlan.createMany({ data: plans });
    await prisma.clientWorkoutAssignment.createMany({ data: rows });
    return program_id;
  };

  type Meal = { by?: string; meals?: number; to?: string; off?: boolean; again?: string };
  const mealPlan = async (client_id: string, name: string, from: string, o: Meal = {}) => {
    const coach_id = id[o.by ?? 'K'];
    const food = { calories_kcal: 400, protein_g: 20, carbs_g: 60, fats_g: 9 };
    const meal = await prisma.mealTemplate.create({ data: { coach_id, name: 'Oats', ...food } });
    const slot = { slot_label: 'Meal', meal_template_id: meal.id };
    const slots = Array.from({ length: o.meals ?? 4 }, (_, order) => ({ ...slot, order }));
    const plan = { coach_id, name, notes: 'Secret plan note', archived_at: o.off ? NOW : null };
    const key =
      o.again ??
      (await prisma.dailyMealPlan.create({ data: { ...plan, slots: { create: slots } } })).id;
    const dates = { starts_on: at(from), ends_on: o.to ? at(o.to) : null };
    await prisma.dailyMealPlanAssignment.create({
      data: { daily_meal_plan_id: key, client_id, assigned_by_coach_id: coach_id, ...dates },
    });
    return key;
  };

  const session = async (
    coach: string,
    client_id: string,
    start: string,
    status: SessionStatus = 'completed',
    extra: Record<string, string | null> = {},
  ) => {
    const times = { start_at: at(start), end_at: at(start, HOUR) };
    const data = { coach_id: id[coach], client_id, status, title: 'Check-in', ...times, ...extra };
    return (await prisma.coachingSession.create({ data })).id;
  };
  const saved = (key: string) => prisma.coachingSession.findUniqueOrThrow({ where: { id: key } });

  beforeAll(async () => {
    // Only the date is held still.
    const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
    jest.useFakeTimers({ now: NOW, doNotFake: [...timers, ...ticks, 'performance', 'hrtime'] });
    jest.spyOn(process.stdout, 'write').mockImplementation((line) => log.push(String(line)) > 0);
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const verify = async (sub: string) => ({ sub });
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(JwksVerifierService)
      .useValue({ verify, verifyForDeletionReceipt: verify })
      .overrideGuard(ClientEntitlementGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = ref.createNestApplication({ logger: false });
    const checks = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(checks));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));

    id.K = await person('coach', 'Kim Head');
    const profile = { user_id: id.K, invite_code: `cf-${id.K}`, timezone: LA };
    await prisma.coachProfile.create({ data: profile });
    for (const [key, name] of Object.entries({ S: 'Sam Seat', D: 'Dee Given', T: 'Toni Gone' })) {
      id[key] = await person('coach', name, id.K);
    }
    id.E = await person('coach', 'Elena Earlier');
    id.N = await person('coach', 'Noor Other');
    id.O = await person('owner', 'Ola Owner');
    const seat = async (head: string, sub: string, archived_at: Date | null = null) => {
      const data = { head_coach_id: id[head], sub_coach_id: id[sub], archived_at };
      await prisma.teamSubCoachAssignment.create({ data });
    };
    await Promise.all([seat('K', 'S'), seat('K', 'T', NOW), seat('N', 'E')]);
    id.J = await client();
  });
  beforeEach(() => void jest.setSystemTime(NOW));
  afterAll(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await app?.close();
    await prisma.$disconnect();
  });

  it("meal plans: those of the client's own page, on the client's day and not the server's", async () => {
    for (const [zone, clock, day] of [
      ['Asia/Tokyo', '10-14T15:30:00Z', '2026-10-15'],
      ['Pacific/Pago_Pago', '10-15T10:30:00Z', '2026-10-14'],
      [LA, '10-15T03:00:00Z', '2026-10-14'],
    ]) {
      jest.setSystemTime(at('10-14T12:00:00Z'));
      const c = await client(zone);
      await mealPlan(c, 'Until the 14th', '10-01', { to: '10-14' });
      await mealPlan(c, 'From the 15th', '10-15');
      jest.setSystemTime(at(clock));
      const f = await follows(c);
      const own = await read(`/me/meal-plan/today?date=${day}`, c);
      const list = Array.isArray(own) ? own : own.assignments;
      expect([f.today, f.meal_plans.map((m: { id: string }) => m.id)]).toEqual([
        day,
        list.map((a: { daily_meal_plan: { id: string } }) => a.daily_meal_plan.id),
      ]);
    }
  });

  it('recap: none on the session of a client who deleted their account; the erasure wiped it once', async () => {
    const c = await client();
    const s = await session('K', c, '10-01', 'completed', { client_recap_md: 'Old words.' });
    await prisma.$transaction((tx) =>
      executeErasureManifest(tx, {
        userId: c,
        email: `${c}@example.org`,
        tombstoneEmail: `${c}@example.org`,
        now: NOW,
      }),
    );
    expect(await prisma.coachingSession.findUniqueOrThrow({ where: { id: s } })).toMatchObject({
      client_id: null,
      client_recap_md: null,
    });
    const res = await recap('K', s, { recap: 'Words about a deleted client.' });
    expect([res.status < 300, (await saved(s)).client_recap_md]).toEqual([false, null]);
  });

  it("team (v1.1): a client whose own coach is a team coach; the head coach's work is the team's", async () => {
    const c = await client();
    await program(c, '09-30', { by: 'K' });
    await session('K', c, '10-01');
    await prisma.user.update({ where: { id: c }, data: { coach_id: id.S } });
    expect((await follows(c, 'S')).programs[0].set_by).toBe('team');
    expect((await past(c, '', 'S')).sessions[0].with).toBe('team');
  });
});
