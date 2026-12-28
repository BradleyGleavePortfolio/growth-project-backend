/**
 * Seat LO-PAUSED-C-1, growth-project-backend#1457: the coach's and the client's days after a move and an added workout,
 * read by every page that names them. Live, real services, the routes over HTTP. Fictional people.
 */
import { randomUUID } from 'crypto';
import type { ExecutionContext, INestApplication, Type } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { ClientPathChangeMaterializer } from '../../src/ai/gateway/materialisers/client-path-change.materialiser';
import { ClientFollowsService } from '../../src/coach/client-follows.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { dayAssignments, workoutReminderStillDue } from '../../src/engagement/workout-reminder-due';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { PlannedWorkoutsReadService } from '../../src/workout-builder/planned-workouts-read.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderModule } from '../../src/workout-builder/workout-builder.module';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo-1457: no TEST_DATABASE_URL');
const NOW = '2026-10-14T18:00:00.000Z'; // Wednesday
const [SQUAT, FRONT, PUSH] = ['seed:legs-001', 'seed:legs-002', 'seed:push-003'];
const COUNT = { sets: 3, reps_or_duration_seconds: 10, unit: 'reps' as const };
const ROWS = [SQUAT, PUSH, FRONT, 'plank'].map((id, i) => ({
  ...{ exercise_external_id: id, order: i + 1, ...COUNT, rest_seconds: 60 },
}));
/** assignmentDay of the phone. */
const phoneDay = (moment: string | Date, zone: string) => {
  const at = new Date(moment).toISOString();
  return at.endsWith('T00:00:00.000Z')
    ? at.slice(0, 10)
    : new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(at));
};
/** nextAssignment of the phone. */
const nextOf = (rows: any[], today: string, zone: string) => {
  const open = rows
    .filter((a) => !a.completed_at && !a.skipped_at)
    .sort((a, b) => phoneDay(a.scheduled_for, zone).localeCompare(phoneDay(b.scheduled_for, zone)));
  return open.find((a) => phoneDay(a.scheduled_for, zone) >= today) ?? open[open.length - 1] ?? null;
};

(DB_URL ? describe : describe.skip)('LO 1457', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const told = { createNotification: jest.fn(), sendPush: jest.fn() };
  const builder = new WorkoutBuilderService(prisma, undefined, scope, stub(told));
  const audit = new AuditService(prisma);
  const consent = new ConsentService(prisma, audit, scope);
  const coaches = new CoachService(prisma, audit, consent, scope);
  const follows = new ClientFollowsService(prisma, audit, coaches);
  const library = new ProgramLibraryService(
    prisma,
    builder,
    new ProgramDeliveryService(prisma),
    scope,
  );
  const planned = new PlannedWorkoutsReadService(prisma, builder, library);
  const timeline = new RomanTimelineReader(prisma, grantAllEgress());
  let app: INestApplication;
  const K = randomUUID();
  const NY = 'America/New_York';

  const person = async (role: 'coach' | 'student', coach_id: string | null, id: string, timezone: string) => {
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    await prisma.notificationPreferences.create({
      data: { user_id: id, timezone, timezone_updated_at: new Date() },
    });
    return id;
  };
  const client = (zone = NY) => person('student', K, randomUUID(), zone);
  const call = async (method: string, at: string, sent?: object, key: string = randomUUID()) => {
    const headers = {
      ...{ authorization: `${K} coach`, 'content-type': 'application/json', 'idempotency-key': key },
    };
    const body = sent && JSON.stringify(sent);
    const res = await fetch(`${await app.getUrl()}/coach/clients/${at}`, { method, headers, body });
    return { status: res.status, ...((await res.json()) as any) };
  };
  const week = (c: string, on?: string) => call('GET', `${c}/plan-days${on ? `?week=${on}` : ''}`);
  const move = (c: string, body: object, key?: string) => call('POST', `${c}/plan-days/move`, body, key);
  const mine = async (c: string) => stub<any>(await builder.listMyAssignments(c, { limit: 100 })).items as any[];
  const finish = (c: string, id: string, at = new Date()) =>
    builder.completeAssignment(c, id, stub({ idempotency_key: randomUUID(), started_at: at.toISOString() }));

  /** A program of six weeks, three days a week, from Monday 28 September, as a client's own copy. */
  const program = async (c: string) => {
    const own = { coach_id: K, name: 'Strength base', owner_user_id: K, weeks: 6, days_per_week: 3 };
    const { id: program_id } = await prisma.workoutProgram.create({
      data: { ...own, is_template: false, client_id: c },
    });
    const ids: string[] = [];
    for (let w = 0; w < 6; w++) {
      for (const [n, d] of [0, 2, 4].entries()) {
        const { id: workout_plan_id } = await prisma.workoutPlan.create({
          data: {
            ...{ coach_id: K, name: `Day ${w * 3 + n + 1}`, type: 'strength' as const, program_id },
            ...{ week_index: w, day_index: d, exercises: { create: ROWS } },
          },
        });
        const at = new Date(Date.parse('2026-09-28T12:00:00Z') + (w * 7 + d) * 86_400_000);
        const { id } = await prisma.clientWorkoutAssignment.create({
          data: { workout_plan_id, client_id: c, assigned_by_coach_id: K, scheduled_for: at },
        });
        await prisma.$transaction((tx) => builder.writeAssignmentSnapshot(tx, id, workout_plan_id));
        ids.push(id);
      }
    }
    return { program_id, ids };
  };

  beforeAll(async () => {
    const real = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'nextTick'];
    const clock = ['setImmediate', 'clearImmediate', 'queueMicrotask', 'performance', 'hrtime'];
    jest.useFakeTimers({ now: new Date(NOW), doNotFake: stub([...real, ...clock]) });
    await person('coach', null, K, 'America/Los_Angeles');
    const listed = (kind: string) =>
      (Reflect.getMetadata(kind, WorkoutBuilderModule) as Type[]).filter((c) =>
        c.name?.startsWith('PlanDays'),
      );
    const login = (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest();
      const [id, role] = req.headers.authorization.split(' ');
      return (req.user = { id, role });
    };
    const module = await Test.createTestingModule({
      controllers: listed('controllers'),
      providers: [
        ...listed('providers'),
        { provide: PrismaService, useValue: prisma },
        { provide: WorkoutBuilderService, useValue: builder },
        { provide: AuditService, useValue: audit },
        { provide: NotificationsService, useValue: told },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: login })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
  }, 60_000);
  beforeEach(() => {
    jest.setSystemTime(new Date(NOW));
    for (const sent of Object.values(told)) sent.mockReset().mockResolvedValue(null);
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    jest.useRealTimers();
  });

  describe('one missed week of six', () => {
    const missed = async () => {
      const A = await client();
      const { program_id, ids } = await program(A);
      for (const id of ids.slice(0, 3)) await finish(A, id);
      return { A, ids, program_id };
    };

    it('W1 what the coach\'s reads name for "all that follow": the missed day of this week is in neither', async () => {
      const { A, ids } = await missed();
      const last = await week(A, '2026-10-05');
      const own = last.days.map((d: any) => d.id);
      const ahead = last.ahead.map((d: any) => d.id);
      expect(own).toEqual(ids.slice(3, 6));
      expect(ahead).toEqual(ids.slice(7));
      expect([...own, ...ahead]).not.toContain(ids[6]); // Monday 12 October, missed
    });

    it('W2 the client: the plan goes on, nothing reads as missed, each day stands once', async () => {
      const { A, ids } = await missed();
      const also = ids.slice(4);
      const out = await move(A, { id: ids[3], from: '2026-10-05', to: '2026-10-19', also });
      expect([out.status, out.moved.length, out.stayed]).toEqual([200, 15, []]);
      const rows = await mine(A);
      const days = Object.fromEntries(rows.map((a) => [a.id, phoneDay(a.scheduled_for, NY)]));
      expect(ids.map((id) => days[id])).toEqual([
        ...['2026-09-28', '2026-09-30', '2026-10-02', '2026-10-19', '2026-10-21', '2026-10-23'],
        ...['2026-10-26', '2026-10-28', '2026-10-30', '2026-11-02', '2026-11-04', '2026-11-06'],
        ...['2026-11-09', '2026-11-11', '2026-11-13', '2026-11-16', '2026-11-18', '2026-11-20'],
      ]);
      expect(nextOf(rows, '2026-10-14', NY).id).toBe(ids[3]);
      const strip = await coaches.getClientWeek(K, A, 'coach', {}, new Date());
      expect(strip.assignments).toEqual([]);
      const read = await planned.read(K, A);
      expect(read.programs).toMatchObject([
        ...[{ workouts: 18, done: 3, left: 15, missed: 0, upcoming: 15 }],
      ]);
      expect([read.programs[0].first_on, read.programs[0].last_on]).toEqual(['2026-09-28', '2026-11-20']);
      const range = { from: new Date('2026-09-25T00:00:00Z'), to: new Date(Date.parse(NOW) + 60_000) };
      const kinds: any = ['workout_done', 'workout_missed'];
      const page = await timeline.read(A, { ...range, kinds });
      expect(page.events.map((e: any) => e.kind)).toEqual(Array(3).fill('workout_done'));
      expect(told.createNotification).not.toHaveBeenCalled();
      expect(told.sendPush).not.toHaveBeenCalled();
    });

    it('W3 the coach takes the moved program off: the done days stay, all moved ones go; one finished all the same is back on its new day', async () => {
      const { A, ids, program_id } = await missed();
      await move(A, { id: ids[3], from: '2026-10-05', to: '2026-10-19', also: ids.slice(4) });
      const who = { actorId: K, tenantId: K, clientId: A };
      const off = await prisma.$transaction((tx) => takeOffPlan(tx, who, { programIds: [program_id] }));
      expect(off).toEqual({ removed: 15, kept: 3 });
      await finish(A, ids[3]);
      expect(phoneDay((await mine(A)).find((a) => a.id === ids[3]).scheduled_for, NY)).toBe('2026-10-19');
    });

    it('W4 the client\'s file: which week of the program the coach reads after most of it was done and the rest moved', async () => {
      const A = await client();
      const { ids } = await program(A);
      jest.setSystemTime(new Date('2026-10-28T18:00:00Z')); // week 5 of the calendar
      for (const id of ids.slice(0, 12)) await finish(A, id); // four weeks done
      const out = await move(A, { id: ids[12], from: '2026-10-26', to: '2026-11-02', also: ids.slice(13) });
      expect(out.moved.length).toBe(6);
      const at = async (now: string) => {
        jest.setSystemTime(new Date(now));
        const { programs } = await follows.getFollows({ id: K, role: 'coach' }, A, new Date(now));
        const days = (await week(A)).days.map((d: any) => d.program.week);
        return { file: programs.map((p) => p.week), page: [...new Set(days)] };
      };
      const seen = { nov4: await at('2026-11-04T18:00:00Z'), nov11: await at('2026-11-11T18:00:00Z') };
      expect(seen).toEqual({ nov4: { file: [5], page: [5] }, nov11: { file: [6], page: [6] } });
    });
  });

  describe('one day', () => {
    it('D1 the client\'s today, not the coach\'s: late in Los Angeles it is tomorrow in New York', async () => {
      const A = await client();
      const { ids } = await program(A);
      jest.setSystemTime(new Date('2026-10-15T05:00:00Z')); // 22:00 on the 14th, 01:00 on the 15th
      expect((await week(A)).today).toBe('2026-10-15');
      const body = { id: ids[6], from: '2026-10-12' };
      const early = await move(A, { ...body, to: '2026-10-14' });
      expect([early.status, early.code ?? null]).toEqual([400, null]);
      const out = await move(A, { ...body, to: '2026-10-15' });
      expect(out.moved).toEqual([{ id: ids[6], day: '2026-10-15' }]);
      expect(nextOf(await mine(A), '2026-10-15', NY).id).toBe(ids[6]);
    });

    it('D2 the reminder: none for the day it left, one on the day it stands; a left-out day is due again', async () => {
      const A = await client();
      const { ids } = await program(A);
      await move(A, { id: ids[7], from: '2026-10-14', to: '2026-10-15' });
      const due = (localDate: string, assignmentId: string) => workoutReminderStillDue(prisma, A, { localDate, assignmentId });
      expect([await due('2026-10-14', ids[7]), await due('2026-10-15', ids[7])]).toEqual([false, true]);
      await builder.updateAssignment(A, ids[8], stub({ skip: true }));
      expect(await due('2026-10-16', ids[8])).toBe(false);
      const back = await move(A, { id: ids[8], from: '2026-10-16', to: '2026-10-16' });
      expect(back.moved.length).toBe(1);
      expect(await due('2026-10-16', ids[8])).toBe(true);
      const on = await dayAssignments(prisma, A, new Date('2026-10-16T00:00:00Z'));
      expect(on.map((a) => a.id)).toEqual([ids[8]]);
      // The client can leave it out once more, and move it.
      await builder.updateAssignment(A, ids[7], stub({ scheduled_for: '2026-10-17T00:00:00Z' }));
      const late = await move(A, { id: ids[7], from: '2026-10-15', to: '2026-10-20' });
      expect([late.status, late.code]).toEqual([409, 'day_changed']);
      const now = (await week(A)).days.find((d: any) => d.id === ids[7]);
      expect([now.day, now.state]).toEqual(['2026-10-17', 'open']);
      await builder.updateAssignment(A, ids[8], stub({ skip: true }));
      expect((await week(A)).days.find((d: any) => d.id === ids[8]).state).toBe('left_out');
    });

    it('D3 a client who trains while the coach moves it: today\'s training counts once, and the coach reads it done', async () => {
      const A = await client();
      const { ids } = await program(A);
      const began = new Date('2026-10-14T17:00:00Z');
      await move(A, { id: ids[7], from: '2026-10-14', to: '2026-10-15' });
      await finish(A, ids[7], began);
      const rows = await mine(A);
      expect(rows.filter((a) => a.id === ids[7]).map((a) => !!a.completed_at)).toEqual([true]);
      const range = { from: new Date('2026-10-14T00:00:00Z'), to: new Date('2026-10-16T00:00:00Z') };
      const page = await timeline.read(A, { ...range, kinds: ['workout_done', 'workout_missed'] as any });
      const own = page.events.filter((e: any) => e.kind === 'workout_done');
      expect(own.length).toBe(1);
      const again = await move(A, { id: ids[7], from: '2026-10-15', to: '2026-10-16' });
      expect([again.status, again.code]).toEqual([409, 'day_done']);
    });

    it('D4 a move the client asked Roman for: approved after the coach\'s own move it changes nothing', async () => {
      const A = await client();
      const { ids } = await program(A);
      const row = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id: ids[8] } });
      const change = {
        ...{ kind: 'move_session', assignment_id: ids[8], from_at: row.scheduled_for.toISOString() },
        to_at: '2026-10-17T12:00:00.000Z',
      };
      await move(A, { id: ids[8], from: '2026-10-16', to: '2026-10-19' });
      const roman: any = new ClientPathChangeMaterializer(prisma, grantAllEgress(), stub({}));
      await expect(roman.moveSession(A, change)).rejects.toMatchObject({ status: 409 });
      const now = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id: ids[8] } });
      expect(now.scheduled_for.toISOString()).toBe('2026-10-19T12:00:00.000Z');
    });

    it('D5 two workouts on one day: both stand, finishing one leaves the other', async () => {
      const A = await client();
      const { ids } = await program(A);
      await move(A, { id: ids[8], from: '2026-10-16', to: '2026-10-14' });
      const on = (await week(A)).days.filter((d: any) => d.day === '2026-10-14');
      expect(on.map((d: any) => d.id).sort()).toEqual([ids[7], ids[8]].sort());
      await finish(A, ids[7]);
      expect(nextOf(await mine(A), '2026-10-14', NY).id).toBe(ids[8]);
    });
  });

  describe('an added workout', () => {
    const saved = async (data: object = {}) => {
      const { id } = await builder.createPlan(K, stub({ name: 'Push day', type: 'strength', duration_estimate_minutes: 60 }));
      await builder.setExercises(K, id, stub(ROWS));
      await prisma.workoutPlan.update({ where: { id }, data });
      const { head_revision_id: revision } = await builder.getPlan(K, id);
      return { workout_plan_id: id, revision };
    };
    /** assignmentPrescription(...).durationMinutes of the phone: none once exercises differ from the day as first given. */
    const minutes = (a: any) => {
      const told = a.coach_changes;
      const others = (told?.rows ?? []).some((r: any) => r.added || Object.keys(r.was ?? {}).some((f) => f !== 'notes' && f !== 'weight_lbs'));
      return told && (told.removed.length > 0 || others) ? null : (a.workout_plan?.duration_estimate_minutes ?? null);
    };

    it('A1 one exercise of four: the minutes the client reads are not those of the whole saved workout', async () => {
      const A = await client();
      const plan = await saved();
      const exercises = [{ from: 1 }];
      // As today: given, then changed.
      const old = await builder.assignPlan(K, plan.workout_plan_id, { client_id: A, scheduled_for: '2026-10-15T12:00:00Z' });
      const d = (await week(A)).days.find((x: any) => x.id === old!.id);
      await call('PUT', `${A}/plan-days/${old!.id}`, { version: d.version, exercises });
      const { day } = await call('POST', `${A}/plan-days`, { ...plan, day: '2026-10-16', exercises });
      const [was, now] = await Promise.all([old!.id, day.id].map((id) => builder.getMyAssignment(A, id)));
      expect([stub<any>(was).exercises.length, stub<any>(now).exercises.length]).toEqual([1, 1]);
      expect({ given_then_changed: minutes(was), added_with_changes: minutes(now) }).toEqual({
        ...{ given_then_changed: null, added_with_changes: null },
      });
    });

    it('A2 the client\'s read of the added day holds nothing of the request', async () => {
      const A = await client();
      const { day } = await call('POST', `${A}/plan-days`, { ...(await saved()), day: '2026-10-16' });
      expect((await mine(A)).find((a) => a.id === day.id).idempotency_key).toBeNull();
    });

    it('A3 it is one more single workout of this coach, beside a program, opens from its notice, and can be moved and taken off', async () => {
      const A = await client();
      const { ids } = await program(A);
      const { status, day } = await call('POST', `${A}/plan-days`, { ...(await saved()), day: '2026-10-15', note: 'Easy today' });
      expect(status).toBe(201);
      await new Promise((next) => setImmediate(next));
      expect(told.sendPush.mock.calls.map(([p]) => p.deep_link)).toEqual([`tgp://workouts/${day.id}`]);
      expect(stub<any>(await builder.getMyAssignment(A, day.id)).client_note).toBe('Easy today');
      const read = await planned.read(K, A);
      expect(read.single_workouts).toEqual([{ id: day.id, name: 'Push day', from: 'you', planned_on: '2026-10-15' }]);
      // Together with a day of the program.
      const out = await move(A, { id: day.id, from: '2026-10-15', to: '2026-10-16', also: [ids[8]] });
      expect(out.moved).toEqual([{ id: day.id, day: '2026-10-16' }, { id: ids[8], day: '2026-10-17' }]);
      const who = { actorId: K, tenantId: K, clientId: A };
      expect(await prisma.$transaction((tx) => takeOffPlan(tx, who, { workoutIds: [day.id] }))).toEqual({ removed: 1, kept: 0 });
      expect((await mine(A)).some((a) => a.id === day.id)).toBe(false);
    });
  });
});
