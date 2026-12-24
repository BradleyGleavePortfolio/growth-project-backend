/** Seat LO-1382-M: the plan read of #1382 beside what main brought (#1378 follows, #1381 finish), one real AppModule. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { Prisma, Role } from '@prisma/client';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { PrismaService } from '../../src/prisma.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
jest.setTimeout(300_000);
const DAY = 86_400_000;
const NOW = new Date('2026-10-14T13:41:00Z');

(DB_URL ? describe : describe.skip)('LO-1382 seams', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  let app: INestApplication;
  let base = '';
  const id: Record<string, string> = {};

  const call = async (who: string, method: string, path: string, body?: object) => {
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${id[who] ?? who}`,
      'idempotency-key': randomUUID(),
    };
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text || 'null') };
  };
  const follows = (c: string, who = 'K') => call(who, 'GET', `/coach/clients/${c}/follows`);
  const plan = (c: string, who = 'K') => call(who, 'GET', `/coach/clients/${c}/planned-workouts`);
  const remove = (c: string, what: object, who = 'K') =>
    call(who, 'POST', `/coach/clients/${c}/planned-workouts/remove`, what);
  const finish = (c: string, day: string) =>
    call(c, 'PATCH', `/assignments/${day}/complete`, { idempotency_key: randomUUID() });

  const person = async (role: Role, name: string, coach_id: string | null = null) => {
    const key = randomUUID();
    const email = `${name.replace(' ', '.')}-${key}@example.org`;
    await prisma.user.create({ data: { id: key, supabase_id: key, email, name, role, coach_id } });
    return key;
  };
  const client = async (coach = 'K') => {
    const user_id = await person('student', 'Some Client', id[coach]);
    const date_of_birth = new Date('1990-01-01T00:00:00Z');
    await prisma.userProfile.create({ data: { user_id, date_of_birth } });
    return user_id;
  };
  const give = async (client_id: string, to: string) => {
    const data = { client_id, head_coach_id: id.K, sub_coach_id: id[to] };
    await prisma.subCoachAssignment.create({ data });
  };
  const program = async (client_id: string, by: string, signUp = false, count = 24) => {
    const program_id = randomUUID();
    await prisma.workoutProgram.create({
      data: {
        ...{ id: program_id, coach_id: by, owner_user_id: by, name: 'Strength base' },
        ...{ weeks: 8, days_per_week: 3, is_template: false, client_id: signUp ? null : client_id },
      },
    });
    if (signUp) {
      const structure_json = { materialised: { client_id } };
      const who = { author_id: by, author_kind: 'coach', cause: 'initial' };
      await prisma.workoutProgramRevision.create({
        data: { program_id, revision_index: 0, structure_json, ...who },
      });
    }
    const plans: Prisma.WorkoutPlanCreateManyInput[] = [];
    const rows: Prisma.ClientWorkoutAssignmentCreateManyInput[] = [];
    const copies: Prisma.ClientWorkoutAssignmentSnapshotCreateManyInput[] = [];
    for (let i = 0; i < count; i++) {
      const [key, day, week_index, day_index] = [
        randomUUID(),
        randomUUID(),
        Math.floor(i / 3),
        (i % 3) * 2,
      ];
      const scheduled_for = new Date(
        Date.parse('2026-09-30T12:00:00Z') + (week_index * 7 + day_index) * DAY,
      );
      plans.push({
        ...{ id: key, coach_id: by, name: 'Day', type: 'strength', program_id },
        ...{ week_index, day_index },
      });
      const own = { client_id, assigned_by_coach_id: by, workout_plan_id: key };
      rows.push({ id: day, ...own, scheduled_for });
      const kept = { plan_name: 'Day', plan_type: 'strength' as const, exercises_json: [] };
      copies.push({ assignment_id: day, ...kept, source_plan_id: key, source_version: 1 });
    }
    await prisma.workoutPlan.createMany({ data: plans });
    await prisma.clientWorkoutAssignment.createMany({ data: rows });
    await prisma.clientWorkoutAssignmentSnapshot.createMany({ data: copies });
    return { program_id, days: rows.map((r) => r.id as string) };
  };

  beforeAll(async () => {
    const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
    jest.useFakeTimers({ now: NOW, doNotFake: [...timers, ...ticks, 'performance', 'hrtime'] });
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
    id.N = await person('coach', 'Noor Other');
    id.E = await person('coach', 'Elena Earlier');
    id.O = await person('owner', 'Ola Owner');
    for (const [key, name] of Object.entries({
      ...{ S: 'Sam Seat', D: 'Dee Given', G: 'Gil Given', T: 'Toni Gone' },
    })) {
      id[key] = await person('coach', name, id.K);
    }
    id.M = await person('coach', 'Mo Moved', id.N); // the seat with K was never archived
    id.X = await person('student', 'Xe Nocoach', id.K); // no coach account any more, the seat stays
    const seat = async (sub: string, archived_at: Date | null = null) => {
      const data = { head_coach_id: id.K, sub_coach_id: id[sub], archived_at };
      await prisma.teamSubCoachAssignment.create({ data });
    };
    await Promise.all([seat('S'), seat('T', NOW), seat('M'), seat('X')]);
    await give(await client(), 'G'); // G was given another client, never this one
  });
  afterAll(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await app?.close();
    await prisma.$disconnect();
  });

  it('who made it: the word of follows beside the word of the plan read', async () => {
    const table: Record<string, string> = {};
    for (const by of ['K', 'S', 'D', 'G', 'T', 'E', 'N', 'M', 'X', 'O', 'self', 'signUp']) {
      const c = await client();
      if (by === 'D') await give(c, 'D');
      const maker = by === 'self' ? c : by === 'signUp' ? id.K : id[by];
      const { program_id } = await program(c, maker, by === 'signUp' || by === 'self');
      const [f, p] = [await follows(c), await plan(c)];
      expect([f.status, p.status]).toEqual([200, 200]);
      expect([f.json.programs[0].id, p.json.programs[0].id]).toEqual([program_id, program_id]);
      expect(f.json.programs[0].name).toBe(p.json.programs[0].name);
      table[by] = `${f.json.programs[0].set_by} / ${p.json.programs[0].from}`;
    }
    expect(table).toEqual({
      K: 'you / you',
      S: 'team / team',
      D: 'team / team',
      G: 'earlier / team',
      T: 'earlier / former_coach',
      E: 'earlier / former_coach',
      N: 'earlier / former_coach',
      M: 'team / former_coach',
      X: 'team / former_coach',
      O: 'null / former_coach',
      self: 'null / sign_up',
      signUp: 'you / sign_up',
    });
  });

  it('who may read: both answer the same people, but for the owner', async () => {
    const c = await client();
    await program(c, id.E);
    const seen: Record<string, string> = {};
    for (const who of ['K', 'E', 'N', 'S', 'O', c]) {
      seen[who === c ? 'client' : who] = `${(await follows(c, who)).status} / ${(await plan(c, who)).status}`;
    }
    expect(seen).toEqual({
      K: '200 / 200',
      E: '404 / 403',
      N: '404 / 403',
      S: '404 / 403',
      O: '200 / 403',
      client: '403 / 403',
    });
  });

  it('a day changed, taken off, the plan edited, then finished on the phone: every count follows', async () => {
    const c = await client();
    const { program_id, days } = await program(c, id.E, false, 9);
    const count = async () => {
      const [p] = (await plan(c)).json.programs;
      return p && [p.workouts, p.done, p.left, p.missed, p.upcoming, p.from];
    };
    expect(await count()).toEqual([9, 0, 9, 6, 3, 'former_coach']);
    const url = `/coach/clients/${c}/plan-days`;
    const week = (await call('K', 'GET', `${url}?week=2026-10-14`)).json;
    const { version } = week.days.find((d: { id: string }) => d.id === days[7]);
    const added = { exercise_external_id: 'row', sets: 5, reps_or_duration_seconds: 8 };
    const change = { version, exercises: [{ ...added, unit: 'reps' }], note: 'Slow' };
    expect((await call('K', 'PUT', `${url}/${days[7]}`, change)).status).toBe(200);
    expect(await count()).toEqual([9, 0, 9, 6, 3, 'former_coach']);
    expect((await remove(c, { workout_ids: [days[7]] })).json).toEqual({ removed: 1, kept: 0 });
    expect((await call('K', 'PUT', `${url}/${days[7]}`, change)).status).toBe(404);
    expect(await count()).toEqual([8, 0, 8, 6, 2, 'former_coach']);
    await prisma.workoutPlan.updateMany({ where: { program_id }, data: { version: 7 } });
    expect((await finish(c, days[7])).status).toBe(200);
    expect(await count()).toEqual([9, 1, 8, 6, 2, 'former_coach']);
    const where = { assignment_id: days[7] };
    const back = await prisma.clientWorkoutAssignmentSnapshot.findUniqueOrThrow({ where });
    expect(back.exercises_json).toMatchObject([added]);
    expect((await finish(c, days[0])).status).toBe(200);
    expect(await count()).toEqual([9, 2, 7, 5, 2, 'former_coach']);
    const { left, workouts } = (await plan(c)).json.programs[0];
    const off = (await remove(c, { program_id })).json;
    expect(off).toEqual({ removed: left, kept: workouts - left });
    const [f, p] = [await follows(c), await plan(c)];
    expect([f.json.programs, p.json.programs, p.json.single_workouts]).toEqual([[], [], []]);
    // The last one was trained without signal; it counts, and brings no program back.
    expect((await finish(c, days[8])).status).toBe(200);
    expect([(await follows(c)).json.programs, (await plan(c)).json.programs]).toEqual([[], []]);
    const done = { client_id: c, completed_at: { not: null } };
    expect(await prisma.clientWorkoutAssignment.count({ where: done })).toBe(3);
  });

  it('can_edit_days of the week says who gets the plan read', async () => {
    const [theirs, own] = [await client(), await client('O')];
    const say = async (who: string, c: string) => [
      (await call(who, 'GET', `/coach/clients/${c}/week`)).json.can_edit_days,
      (await plan(c, who)).status,
    ];
    expect([await say('K', theirs), await say('O', theirs), await say('O', own)]).toEqual([
      [true, 200],
      [false, 403],
      [true, 200],
    ]);
  });

  it('the week, the follows and the plan read agree on a day after a removal', async () => {
    const c = await client();
    const { days } = await program(c, id.K, false, 9);
    const week = async () =>
      (await call('K', 'GET', `/coach/clients/${c}/week`)).json.assignments.map(
        (a: { id: string }) => a.id,
      );
    const before = await week();
    expect(before.length).toBeGreaterThan(0);
    expect((await remove(c, { workout_ids: before })).json.removed).toBe(before.length);
    expect(await week()).toEqual([]);
    const [p] = (await plan(c)).json.programs;
    expect([p.workouts, p.left]).toEqual([days.length - before.length, days.length - before.length]);
    expect((await follows(c)).json.programs[0]).toMatchObject({ week: 3, weeks: 8, set_by: 'you' });
  });
});
