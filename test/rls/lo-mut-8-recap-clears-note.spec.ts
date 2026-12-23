jest.mock('../../src/scheduling/scheduling-session-lifecycle.service', () => jest.requireActual('../../src/scheduling/scheduling-session-lifecycle.lomut8'));
/**
 * CLIENT-FOLLOWS-BE: what a client follows now (GET /coach/clients/:id/follows), the client's past sessions with their
 * recaps (GET /coach/clients/:id/sessions/past) and the coach's recap (PUT /scheduling/sessions/:id/recap), over HTTP
 * through the real AppModule (guards, body checks, services) on the replayed migration chain, on the superuser
 * connection as the API runs. Stand-ins: the JWT check (the bearer token is the user's id), the rate limit and the
 * client's paid plan.
 * Fictional people, fresh ids per run. K is the head coach now, in Los Angeles; S has a seat in K's team; D has none,
 * only a client K gave D; T had a seat and left; E coached J before K and has a seat in the team of N, another coach; O
 * is the owner. A client is given to one team coach at a time. The clock: Wednesday 2026-10-14 13:41 UTC, 06:41 in Los Angeles.
 *
 * Runs in the rls-live-tests job on a superuser copy of rls_replay.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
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
import { ConsentScope, ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SchedulingAccessService } from '../../src/scheduling/scheduling-access.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('client-follows: CI=true but no TEST_DATABASE_URL; not skipping.');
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
const fromNow = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

(DB_URL ? describe : describe.skip)('CLIENT-FOLLOWS-BE', () => {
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
  /** The head coach gives the client to this team coach, and takes them from the one before. */
  const give = async (client_id: string, to: string, by = 'K') => {
    const open = { client_id, unassigned_at: null };
    await prisma.subCoachAssignment.updateMany({ where: open, data: { unassigned_at: NOW } });
    const data = { client_id, head_coach_id: id[by], sub_coach_id: id[to] };
    await prisma.subCoachAssignment.create({ data });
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

  describe('programs in force: week / weeks, and who set it', () => {
    const half = { 0: -1, 2: -1, 4: -1 };
    const end = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [144 + i, -1]));
    const cases: Array<[string, Array<[string, Copy?]>, string[], string?, string?]> = [
      ['from the library, 14 days in', [['09-30']], ['3/8 you']],
      ['from a package, planned at the moment it was bought', [['10-08T02:15:33Z']], ['2/8 you']],
      ['from sign-up (no client on the copy)', [['10-12', { signUp: true }]], ['1/8 you']],
      ["the client's own sign-up", [['10-12', { signUp: true, by: 'self' }]], ['1/8 null']],
      ['from an earlier coach', [['09-30', { by: 'E' }]], ['3/8 earlier']],
      ['from a team coach', [['09-30', { by: 'S' }]], ['3/8 team']],
      ['one day of it given again by a team coach', [['09-30', { dayOneBy: 'S' }]], ['3/8 you']],
      ['two at once', [['09-30'], ['10-11', { weeks: 4, by: 'E' }]], ['1/4 earlier', '3/8 you']],
      ['four', [['10-01'], ['10-14'], ['10-02'], ['10-08']], ['1/8 you', '1/8 you', '2/8 you']],
      ['begins tomorrow', [['10-15']], []],
      ['its last day is today', [['09-17', { weeks: 4 }]], ['4/4 you']],
      ['ended yesterday', [['09-16', { weeks: 4 }]], []],
      ['a full year, its end moved', [['2025-10-16', { weeks: 52, moved: end }]], ['52/52 you']],
      ['taken off', [['09-30', { off: true }]], []],
      ['days given straight from a master program', [['09-30', { master: true }]], []],
      ['the last rest day of week 3', [['09-24']], ['3/8 you']],
      ['days moved eight back and nine on', [['09-30', { moved: { 0: -8, 5: 9 } }]], ['3/8 you']],
      ['half its days moved', [['10-08', { weeks: 2, moved: half }]], ['2/2 you']],
      // Planned for 00:30 in Los Angeles; once the clocks go back on November 1 that is 23:30 the evening before.
      ['the clocks change', [['10-25T07:30:00Z', { weeks: 2 }]], ['2/2 you'], '11-08T07:45:00Z'],
      ['planned as a plain date, that day in any zone', [['10-01T00:00:00Z']], ['2/8 you']],
      ['the 15th in Tokyo', [['10-01']], ['3/8 you'], '10-14T15:30:00Z', 'Asia/Tokyo'],
      ['and still the 14th in Los Angeles', [['10-01']], ['2/8 you'], '10-14T15:30:00Z', LA],
    ];
    it.each(cases)('%s', async (_name, copies, want, now = '10-14T13:41:00Z', zone = undefined) => {
      const c = await client(zone);
      for (const [first, options] of copies) await program(c, first, options);
      jest.setSystemTime(at(now));
      type Row = { week: number; weeks: number; set_by: string | null };
      const { programs } = await follows(c);
      expect(programs.map((p: Row) => `${p.week}/${p.weeks} ${p.set_by}`)).toEqual(want);
    });

    it("no zone of the client's or their coach's: the caller's own", async () => {
      const profile = { user_id: id.O, invite_code: `cf-${id.O}`, timezone: 'Asia/Tokyo' };
      await prisma.coachProfile.create({ data: profile });
      jest.setSystemTime(at('10-14T15:30:00Z'));
      expect((await follows(await client(undefined, 'N'), 'O')).today).toBe('2026-10-15');
    });

    it("the whole answer, on the client's own day; a single workout is no program", async () => {
      const c = await client('Asia/Tokyo');
      const key = await program(c, '10-01');
      const one = { coach_id: id.K, name: 'One workout', type: 'strength' as const };
      const { id: workout_plan_id } = await prisma.workoutPlan.create({ data: one });
      const row = { workout_plan_id, client_id: c, assigned_by_coach_id: id.K, scheduled_for: NOW };
      await prisma.clientWorkoutAssignment.create({ data: row });
      jest.setSystemTime(at('10-14T15:30:00Z'));
      expect(await follows(c)).toEqual({
        today: '2026-10-15',
        programs: [{ id: key, name: 'Strength base', week: 3, weeks: 8, set_by: 'you' }],
        meal_plans: [],
        last_session: null,
        next_session: null,
      });
    });
  });

  describe('meal plans in force: name, meals, who set it, and whether the coach can open it', () => {
    type Row = { name: string; meals: number; set_by: string | null; mine: boolean };
    const line = (m: Row) => `${m.name} ${m.meals} ${m.set_by} ${m.mine}`;
    const plans = async (c: string, who = 'K') => (await follows(c, who)).meal_plans.map(line);

    it('two at once, the newest start first; none that is over, not begun or archived', async () => {
      const c = await client();
      expect(await plans(c)).toEqual([]);
      await mealPlan(c, 'Base', '10-01', { meals: 3 });
      await mealPlan(c, 'Trip', '10-10', { by: 'S', to: '10-14' });
      await mealPlan(c, 'Over', '10-02', { to: '10-13' });
      await mealPlan(c, 'Next', '10-15');
      await mealPlan(c, 'Off', '10-03', { off: true });
      expect(await plans(c)).toEqual(['Trip 4 team false', 'Base 3 you true']);
    });

    it("an earlier coach's stays, archived too; an archived one opens for nobody", async () => {
      const c = await client();
      await give(c, 'S');
      await mealPlan(c, 'Kept', '10-01', { by: 'E', off: true });
      await mealPlan(c, 'Sams', '10-02', { by: 'S', off: true });
      expect(await plans(c)).toEqual(['Sams 4 team false', 'Kept 4 earlier false']);
      expect(await plans(c, 'S')).toEqual(['Sams 4 you false', 'Kept 4 earlier false']);
    });

    it('three at most, one row a plan however often given, by the id the coach opens', async () => {
      const c = await client();
      const lean = await mealPlan(c, 'Lean', '10-02');
      for (const day of ['10-08', '10-09']) await mealPlan(c, '', day, { again: lean });
      for (const day of ['10-04', '10-07', '10-05']) await mealPlan(c, day, day);
      expect(await plans(c)).toEqual(['Lean 4 you true', '10-07 4 you true', '10-05 4 you true']);
      expect((await follows(c)).meal_plans[0].id).toBe(lean);
      expect((await read(`/coach/daily-meal-plans/${lean}`, 'K')).name).toBe('Lean');
    });
  });

  it('the Workouts switch hides programs, the food switch meal plans, neither the sessions', async () => {
    const c = await client();
    await program(c, '09-30');
    await mealPlan(c, 'Lean', '10-01');
    await session('K', c, '10-08');
    const shared = async (off?: string) => {
      const gate = jest.spyOn(app.get(ConsentService), 'coachCanAccess');
      gate.mockImplementation(async (_coach, _client, scope) => scope !== off);
      const out = await follows(c);
      gate.mockRestore();
      return [out.programs.length, out.meal_plans.length, out.last_session?.status];
    };
    expect(await shared()).toEqual([1, 1, 'completed']);
    expect(await shared(ConsentScope.FITNESS_WORKOUTS)).toEqual([0, 1, 'completed']);
    expect(await shared(ConsentScope.FITNESS_FOOD_MACROS)).toEqual([1, 0, 'completed']);
  });

  describe('sessions', () => {
    it('past: every status that was a session, newest first, in six fields and no more', async () => {
      const c = await client();
      const words = { client_recap_md: 'Good depth today.', coach_notes_md: 'Private.' };
      const first = await session('K', c, '10-01', 'completed', words);
      await session('K', c, '10-02', 'no_show', { end_reason: 'No answer' });
      await session('K', c, '10-03', 'canceled', { end_reason: null });
      await session('K', c, '10-04', 'canceled', { end_reason: 'Travel' });
      await session('E', c, '10-05', 'canceled', { end_reason: 'client_moved' });
      const others = ['scheduled', 'pending_provider', 'requested', 'declined', 'expired'] as const;
      for (const [i, status] of others.entries()) {
        await session('K', c, at('10-06', i * DAY).toISOString(), status);
      }
      const { sessions, more, totals } = await past(c);
      type Row = { start_at: string; status: string };
      const seen = sessions.map((s: Row) => `${s.start_at.slice(8, 10)} ${s.status}`).join(', ');
      expect(seen).toBe(
        '07 scheduled, 06 scheduled, 04 canceled, 03 canceled, 02 no_show, 01 completed',
      );
      const [start_at, end_at] = [at('10-01').toISOString(), at('10-01', HOUR).toISOString()];
      const held = { id: first, start_at, end_at, status: 'completed', with: 'you' };
      expect(sessions[5]).toEqual({ ...held, recap: 'Good depth today.' });
      expect(sessions[4].recap).toBeNull();
      expect([more, totals]).toEqual([false, { count: 6, first_at: start_at, with_you: 6 }]);
      const last = { start_at: at('10-07').toISOString(), status: 'scheduled', with: 'you' };
      expect((await follows(c)).last_session).toEqual(last);
    });

    it('last: once it has ended; next: the first one still to end that the caller holds', async () => {
      const c = await client();
      await give(c, 'S');
      const ended = await session('K', c, fromNow(-HOUR), 'scheduled');
      const running = await session('S', c, fromNow(-HOUR / 2), 'pending_provider');
      await session('K', c, fromNow(12 * HOUR), 'requested');
      const [start_at, title] = [fromNow(50 * HOUR), 'Video'];
      const next = await session('K', c, start_at, 'pending_provider', { title });
      await session('K', c, fromNow(90 * HOUR), 'scheduled');
      expect((await past(c)).sessions.map((s: { id: string }) => s.id)).toEqual([ended]);
      const [mine, sams] = [await follows(c), await follows(c, 'S')];
      expect(mine.next_session).toEqual({ id: next, start_at, title, status: 'scheduled' });
      expect(sams.next_session).toMatchObject({ id: running, status: 'scheduled' });
      expect([mine.last_session.with, sams.last_session.with]).toEqual(['you', 'team']);
    });

    it('51 in pages of 20, six at one time over the border, totals on the first page only', async () => {
      const c = await client();
      const ids: string[] = [];
      for (let i = 0; i < 51; i++) {
        const start = fromNow(-(i > 16 && i < 23 ? 20 : i + 1) * DAY); // rows 18 to 23 start together
        ids.push(await session(i % 3 ? 'K' : 'E', c, start));
      }
      ids.splice(17, 6, ...ids.slice(17, 23).sort().reverse());
      const seen: string[] = [];
      const pages: unknown[] = [];
      for (let query = ''; pages.length < 3; ) {
        const { sessions, more, totals } = await past(c, query);
        seen.push(...sessions.map((s: { id: string }) => s.id));
        pages.push([sessions.length, more, totals]);
        const end = sessions[sessions.length - 1];
        query = `?before=${end.start_at}&before_id=${end.id}`;
      }
      expect(seen).toEqual(ids);
      const totals = { count: 51, first_at: fromNow(-51 * DAY), with_you: 34 };
      expect(pages[0]).toEqual([20, true, totals]);
      expect(pages.slice(1)).toEqual([
        [20, true, null],
        [11, false, null],
      ]);
      for (const [limit, size] of Object.entries({ many: 20, 7: 7, 500: 50, 0: 1 })) {
        expect((await past(c, `?limit=${limit}`)).sessions).toHaveLength(size);
      }
    });

    it('a damaged cursor is a 400 with its code; no session yet is an empty first page', async () => {
      const c = await client();
      for (const query of ['before=soon', `before=${fromNow(0)}&before_id=a%20b`, 'before_id=a']) {
        const res = await call('K', 'GET', `/coach/clients/${c}/sessions/past?${query}`);
        expect([query, res.status, res.json.code]).toEqual([query, 400, 'INVALID_LIST_QUERY']);
      }
      const totals = { count: 0, first_at: null, with_you: 0 };
      expect(await past(c)).toEqual({ sessions: [], more: false, totals });
    });
  });

  describe('a client who came from an earlier coach', () => {
    beforeAll(async () => {
      await program(id.J, '09-30', { by: 'E' });
      await mealPlan(id.J, 'Lean', '10-01', { by: 'E' });
      const [video_url, client_recap_md] = ['https://x.example.org', 'Your depth is there.'];
      const notes = { title: 'Elena Earlier call', coach_notes_md: 'Secret', video_url };
      await session('E', id.J, '09-01', 'completed', { ...notes, client_recap_md });
      await session('T', id.J, '09-08', 'completed', notes);
      for (const [i, coach] of ['D', 'S', 'K', 'N', 'O'].entries()) {
        await session(coach, id.J, at('09-15', i * DAY).toISOString());
      }
    });

    it('team is the head coach, a seat or this client given; one who left the team is earlier', async () => {
      const who = async (caller: string) => {
        const { sessions, totals } = await past(id.J, '', caller);
        const list = sessions.map((s: { with: string }) => s.with).reverse();
        return [...list, totals.with_you].join(' ');
      };
      // In the order E, T, D, S, K, N, O; then how many were with the caller.
      await give(id.J, 'D');
      expect(await who('K')).toBe('earlier earlier team team you earlier earlier 1');
      expect(await who('D')).toBe('earlier earlier you team team earlier earlier 1');
      await give(id.J, 'D', 'N');
      expect(await who('K')).toBe('earlier earlier earlier team you earlier earlier 1');
      await give(await client(), 'D');
      await give(id.J, 'T');
      expect(await who('K')).toBe('earlier earlier earlier team you earlier earlier 1');
      await give(id.J, 'S');
      expect(await who('S')).toBe('earlier earlier earlier you team earlier earlier 1');
      expect((await follows(id.J, 'S')).programs[0].set_by).toBe('earlier');
    });

    it("the client's coach now, and a team coach given the client, may read; nobody else", async () => {
      const paths = [`/coach/clients/${id.J}/follows`, `/coach/clients/${id.J}/sessions/past`];
      const where = { target_user_id: id.J, action: 'coach.viewed_client_data' };
      await prisma.auditLog.deleteMany({ where });
      const status = async (who: string) => {
        const [a, b] = [await call(who, 'GET', paths[0]), await call(who, 'GET', paths[1])];
        return `${who} ${a.status} ${b.status}`;
      };
      const seen: string[] = [];
      for (const given of ['T', 'D', 'S']) {
        await give(id.J, given);
        seen.push(await status(given));
      }
      for (const who of ['K', 'O', 'E', 'N', 'D', 'J', 'nobody']) seen.push(await status(who));
      const may = ['T 404 404', 'D 200 200', 'S 200 200', 'K 200 200', 'O 200 200'];
      const mayNot = ['E 404 404', 'N 404 404', 'D 404 404', 'J 403 403', 'nobody 401 401'];
      expect(seen).toEqual([...may, ...mayNot]);
      expect((await call('E', 'GET', paths[0])).json.message).toBe('Client not found');
      const views = await prisma.auditLog.findMany({ where });
      const line = (actor: unknown, metadata: unknown) => JSON.stringify([actor, metadata]);
      const want = ['D', 'S', 'K', 'O'].flatMap((who) =>
        ['follows', 'past_sessions'].map((view) => line(id[who], { view })),
      );
      expect(views.map((v) => line(v.actor_id, v.metadata)).sort()).toEqual(want.sort());
    });

    it("the answers hold the earlier coach's words, and nothing that says whose they were", async () => {
      const text = JSON.stringify([await follows(id.J), await past(id.J)]);
      expect(text).toContain('Your depth is there.');
      const ids = ['E', 'T', 'D', 'S', 'N', 'O'].map((who) => id[who]);
      for (const word of [...ids, 'Elena', 'Toni', 'example.org', 'Secret', 'coach_id', 'title']) {
        expect([word, text.includes(word)]).toEqual([word, false]);
      }
    });

    it('a deleted client, and a coach in place of a client, are not found', async () => {
      const gone = await client();
      await prisma.user.update({ where: { id: gone }, data: { deleted_at: NOW } });
      for (const c of [gone, id.S]) {
        for (const path of ['follows', 'sessions/past']) {
          expect((await call('K', 'GET', `/coach/clients/${c}/${path}`)).status).toBe(404);
        }
      }
    });
  });

  describe('the recap', () => {
    const WORDS = 'Good depth today. Slow the last two sets.';
    let c = '';
    let mine = '';
    beforeAll(async () => {
      c = await client();
      await give(c, 'S');
      mine = await session('K', c, '10-08', 'completed', { coach_notes_md: 'Private note.' });
    });

    it('is written, trimmed, read by coach and client, changed and taken away', async () => {
      const { status, json } = await recap('K', mine, { recap: `  ${WORDS}\n` });
      expect([status, json.id, json.client_recap_md]).toEqual([200, mine, WORDS]);
      expect((await past(c)).sessions[0].recap).toBe(WORDS);
      const theirs = await read(`/scheduling/sessions/${mine}`, c);
      expect([theirs.client_recap_md, theirs.coach_notes_md]).toEqual([WORDS, null]);
      for (const words of ['Second words.', null, 'Third.', '', 'Fourth.', '  \n ']) {
        expect((await recap('K', mine, { recap: words })).status).toBe(200);
        expect((await saved(mine)).client_recap_md).toBe(words?.trim() || null);
      }
      expect((await saved(mine)).coach_notes_md).toBe('Private note.');
    });

    it('holds 1,000 characters and no more; a body it cannot read takes nothing away', async () => {
      expect((await recap('K', mine, { recap: ` ${'a'.repeat(1000)} ` })).status).toBe(200);
      const more = { recap: 'b', coach_notes_md: 'b' };
      for (const body of [{ recap: 'b'.repeat(1001) }, {}, { recap: 7 }, more]) {
        expect((await recap('K', mine, body)).status).toBe(400);
      }
      expect((await saved(mine)).client_recap_md).toBe('a'.repeat(1000));
    });

    it('stands on a completed session only', async () => {
      const first = 'Mark this session complete first, then write the recap.';
      const over = (what: string) => `This session is ${what}, so it cannot have a recap.`;
      const cases: Array<[SessionStatus, string]> = [
        ['scheduled', first],
        ['pending_provider', first],
        ['requested', first],
        ['canceled', over('cancelled')],
        ['no_show', over('marked as a no-show')],
        ['declined', over('declined')],
        ['expired', over('closed because it was not confirmed in time')],
      ];
      for (const [i, [status, message]] of cases.entries()) {
        const key = await session('K', c, `09-0${i + 1}`, status);
        const res = await recap('K', key, { recap: WORDS });
        const want = [status, 409, 'SESSION_NOT_ACTIVE', message];
        expect([status, res.status, res.json.code, res.json.message]).toEqual(want);
        expect((await saved(key)).client_recap_md).toBeNull();
      }
    });

    it("is written by the session's own coach alone, the owner too only in their own session", async () => {
      const [sams, owners] = [await session('S', c, '10-07'), await session('O', c, '10-06')];
      const before = (await saved(mine)).client_recap_md;
      const tries = { S: mine, N: mine, K: sams, [c]: mine, O: mine, nobody: mine };
      const got: number[] = [];
      for (const [who, key] of Object.entries(tries)) {
        got.push((await recap(who, key, { recap: 'No.' })).status);
      }
      expect(got).toEqual([404, 404, 404, 403, 403, 401]);
      const refused = (await recap('O', mine, { recap: 'No.' })).json;
      expect([refused.code, refused.message]).toEqual([
        'NOT_SESSION_PARTICIPANT',
        'Only the coach for this session can do this. Open Calendar to see the sessions you can change.',
      ]);
      expect((await saved(mine)).client_recap_md).toBe(before);
      expect((await saved(sams)).client_recap_md).toBeNull();
      expect((await recap('S', sams, { recap: WORDS })).status).toBe(200);
      expect((await recap('O', owners, { recap: WORDS })).status).toBe(200);
    });

    it('is out of reach for the coach the client left; the words stay', async () => {
      const old = await session('E', c, '08-01', 'completed', { client_recap_md: 'First words.' });
      const res = await recap('E', old, { recap: null });
      expect([res.status, res.json.code]).toEqual([404, 'SESSION_NOT_FOUND']);
      expect((await saved(old)).client_recap_md).toBe('First words.');
    });

    it('two at once: one stands whole; a session no longer completed refuses', async () => {
      const both = ['One.', 'Two.'].map((words) => recap('K', mine, { recap: words }));
      expect((await Promise.all(both)).map((r) => r.status)).toEqual([200, 200]);
      expect(['One.', 'Two.']).toContain((await saved(mine)).client_recap_md);
      const key = await session('K', c, '10-05');
      const meanwhile = jest.spyOn(app.get(SchedulingAccessService), 'assertSessionStillTheirs');
      meanwhile.mockImplementationOnce(async () => {
        await prisma.coachingSession.update({ where: { id: key }, data: { status: 'no_show' } });
      });
      const res = await recap('K', key, { recap: WORDS });
      meanwhile.mockRestore();
      expect([res.status, res.json.code]).toEqual([409, 'SESSION_STATE_CHANGED']);
      expect((await saved(key)).client_recap_md).toBeNull();
    });

    it('is logged as saved or removed, never in words, and nobody is told', async () => {
      const key = await session('K', c, '10-04');
      for (const words of [WORDS, ' ']) await recap('K', key, { recap: words });
      const where = { target_id: key };
      const rows = await prisma.auditLog.findMany({ where, orderBy: { created_at: 'asc' } });
      const row = (removed: boolean) => ['session.recap_saved', id.K, c, { removed }];
      const got = rows.map((r) => [r.action, r.actor_id, r.target_user_id, r.metadata]);
      expect(got).toEqual([row(false), row(true)]);
      const kept = JSON.stringify([log, await prisma.auditLog.findMany()]);
      expect(kept).toContain('PUT /scheduling/sessions/');
      for (const words of ['Slow the last', 'Second words.', 'Check-in', 'Strength', 'Kim Head']) {
        expect([words, kept.includes(words)]).toEqual([words, false]);
      }
      expect(await prisma.notification.count({ where: { user_id: c } })).toBe(0);
    });
  });
});
