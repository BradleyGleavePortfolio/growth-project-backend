import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { Role } from '@prisma/client';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { PrismaService } from '../../src/prisma.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

// The planned-workouts read beside what main brought: the follows read (#1378) and the finish of a removed day (#1381).
const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
jest.setTimeout(300_000);
const NOW = new Date('2026-12-23T18:00:00Z');
const MONDAY = new Date('2026-12-21T12:00:00Z');

(DB_URL ? describe : describe.skip)('SEAM 1382', () => {
  const db = new PrismaService({ datasources: { db: { url: DB_URL } } });
  let app: INestApplication;
  let base = '';
  const id: Record<string, string> = {};
  const call = async (who: string, method: string, path: string, body?: object) => {
    const headers = {
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      authorization: `Bearer ${id[who] ?? who}`,
    };
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text || 'null') };
  };
  const good = async (who: string, method: string, path: string, body?: object) => {
    const res = await call(who, method, path, body);
    if (res.status !== 200) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(res.json)}`);
    return res.json;
  };
  const planned = (c: string, who = 'K') => good(who, 'GET', `/coach/clients/${c}/planned-workouts`);
  const follows = (c: string, who = 'K') => good(who, 'GET', `/coach/clients/${c}/follows`);
  const remove = (c: string, what: object, who = 'K') =>
    good(who, 'POST', `/coach/clients/${c}/planned-workouts/remove`, what);
  const finish = (c: string, day: string) =>
    good(c, 'PATCH', `/assignments/${day}/complete`, { idempotency_key: randomUUID() });

  const person = async (role: Role, coach_id: string | null = null) => {
    const key = randomUUID();
    const own = { id: key, supabase_id: key, email: `${key}@example.org`, name: 'Some One' };
    await db.user.create({ data: { ...own, role, coach_id } });
    if (role === 'student') {
      const data = { user_id: key, date_of_birth: new Date('1990-01-01') };
      await db.userProfile.create({ data });
    }
    return key;
  };
  const give = async (client_id: string, to: string) => {
    const open = { client_id, unassigned_at: null };
    await db.subCoachAssignment.updateMany({ where: open, data: { unassigned_at: NOW } });
    const data = { client_id, head_coach_id: id.K, sub_coach_id: id[to] };
    await db.subCoachAssignment.create({ data });
  };
  const headOf = (by: string) => (by === 'S' || by === 'D' || by === 'T' ? 'K' : by);
  const deliver = async (clientId: string, by: string, days = [0, 2, 7]) => {
    const [coach_id, owner_user_id] = [id[headOf(by)], id[by]];
    const data = { coach_id, owner_user_id, visibility: 'owner_only', name: 'Base', weeks: 26 };
    const master = await db.workoutProgram.create({ data: { ...data, days_per_week: 3 } });
    for (const day of days) {
      const at = { week_index: Math.floor(day / 7), day_index: day % 7, is_template: true };
      const set = { exercise_external_id: 'squat', order: 0, sets: 3, reps_or_duration_seconds: 8 };
      const own = { coach_id, name: 'Push', type: 'strength' as const, program_id: master.id, ...at };
      await db.workoutPlan.create({ data: { ...own, exercises: { create: set } } });
    }
    const out = await app.get(ProgramDeliveryService, { strict: false }).deliver({
      clientId,
      actingUserId: id[by],
      tenantCoachId: coach_id,
      authorKind: headOf(by) === by ? 'coach' : 'sub_coach',
      masterProgramId: master.id,
      startAt: MONDAY,
      source: 'bulk_assign',
      deliveryKey: randomUUID(),
    });
    return out.program_id;
  };
  const daysOf = (client_id: string) =>
    db.clientWorkoutAssignment.findMany({
      where: { client_id },
      orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
    });

  beforeAll(async () => {
    const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
    jest.useFakeTimers({ now: NOW, doNotFake: [...timers, ...ticks, 'performance', 'hrtime'] });
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const verify = async (sub: string) => ({ sub });
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(db)
      .overrideProvider(JwksVerifierService)
      .useValue({ verify, verifyForDeletionReceipt: verify })
      .overrideGuard(ClientEntitlementGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = ref.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));
    id.K = await person('coach');
    for (const key of ['S', 'D', 'T']) id[key] = await person('coach', id.K);
    id.E = await person('coach');
    id.O = await person('owner');
    const seat = (sub: string, archived_at: Date | null) =>
      db.teamSubCoachAssignment.create({
        data: { head_coach_id: id.K, sub_coach_id: id[sub], archived_at },
      });
    await seat('S', null);
    await seat('T', NOW);
    await give(await person('student', id.K), 'D'); // D is on the team through this other client
  });
  afterAll(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await app?.close();
    await db.$disconnect();
  });

  it('SEAM-A who made it: "from" and "set_by" of #1378 name the same person alike', async () => {
    const same: Record<string, string> = { you: 'you', team: 'team', former_coach: 'earlier' };
    const table: string[] = [];
    const differ: string[] = [];
    for (const caller of ['K', 'S', 'D'])
      for (const maker of ['K', 'S', 'D', 'T', 'E']) {
        const c = await person('student', id.K);
        if (caller !== 'K') await give(c, caller);
        const copy = await deliver(c, maker);
        const [mine] = (await planned(c, caller)).programs;
        const [other] = (await follows(c, caller)).programs;
        expect([mine.id, other.id, other.name]).toEqual([copy, copy, mine.name]);
        const row = `${caller} reads ${maker}: from=${mine.from} set_by=${other.set_by}`;
        table.push(row);
        if (same[mine.from] !== other.set_by) differ.push(row);
      }
    console.log(`XSEAM ${JSON.stringify({ table, differ }, null, 1)}`);
    // D has no seat, only another client of K: on the team for the one, earlier for the other.
    expect(differ.every((row) => row.includes('reads D'))).toBe(true);
  });

  it('SEAM-B a removed day that the client finishes after all is counted by the read as the removal counts it', async () => {
    const c = await person('student', id.K);
    const copy = await deliver(c, 'E', [0, 2, 3, 7]);
    const [first, second, third] = await daysOf(c);
    // The plan of the second day changed after it was given, so its exercises come back from the removal's own row.
    await db.workoutPlan.update({
      where: { id: second.workout_plan_id },
      data: { version: { increment: 1 } },
    });
    const count = async () => {
      const { programs, ...rest } = await planned(c);
      return [programs.map((p: any) => [p.id === copy, p.from, p.workouts, p.done, p.left]), rest];
    };
    const none = { single_workouts: [], single_workouts_total: 0, programs_on_same_days: 0 };
    expect(await count()).toEqual([[[true, 'former_coach', 4, 0, 4]], none]);
    expect(await remove(c, { workout_ids: [first.id, second.id] })).toEqual({ removed: 2, kept: 0 });
    expect(await count()).toEqual([[[true, 'former_coach', 2, 0, 2]], none]);
    await finish(c, second.id);
    expect(await count()).toEqual([[[true, 'former_coach', 3, 1, 2]], none]);
    expect(await remove(c, { program_id: copy })).toEqual({ removed: 2, kept: 1 });
    expect(await count()).toEqual([[], none]);
    await finish(c, third.id);
    expect(await count()).toEqual([[], none]);
    expect((await daysOf(c)).map((d) => [d.id, !!d.completed_at, d.assigned_by_coach_id])).toEqual([
      [second.id, true, id.E],
      [third.id, true, id.E],
    ]);
    expect((await follows(c)).programs).toEqual([]);
    // The client gets a new program and the old finished days stay out of it.
    const next = await deliver(c, 'K');
    expect((await planned(c)).programs).toMatchObject([{ id: next, from: 'you', workouts: 3, left: 3 }]);
  });

  it('SEAM-C the two reads refuse the same people', async () => {
    const c = await person('student', id.K);
    await deliver(c, 'E');
    const both = async (who: string) => [
      (await call(who, 'GET', `/coach/clients/${c}/planned-workouts`)).status,
      (await call(who, 'GET', `/coach/clients/${c}/follows`)).status,
      (await call(who, 'GET', `/coach/clients/${c}/week`)).status,
    ];
    const seen = Object.fromEntries(
      await Promise.all(['K', 'S', 'D', 'T', 'E', 'O'].map(async (w) => [w, await both(w)])),
    );
    seen.client = await both(c);
    console.log(`XSEAM who ${JSON.stringify(seen)}`);
    for (const who of ['S', 'D', 'T', 'E']) expect(seen[who]).toEqual([403, 404, 404]);
    expect(seen.K).toEqual([200, 200, 200]);
    expect(seen.client.every((s: number) => s === 403)).toBe(true);
  });
});
