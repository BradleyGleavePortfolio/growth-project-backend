/**
 * LS lens, attack probes for CLIENT-FOLLOWS-BE. Harness as test/rls/client-follows.spec.ts: what a client follows now (GET /coach/clients/:id/follows), the client's past sessions with their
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
import { appendFileSync } from 'node:fs';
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
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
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

(DB_URL ? describe : describe.skip)('LS attack', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  } as never);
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
    app.useGlobalFilters(new HttpExceptionFilter());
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

  const raw = async (
    who: string,
    method: string,
    path: string,
    body?: string,
    type = 'application/json',
  ) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': type, authorization: `Bearer ${id[who] ?? who}` },
      body,
    });
    const text = await res.text();
    return { status: res.status, text };
  };
  const note = (what: string, value: unknown) => {
    appendFileSync('/tmp/rls-suites/zz-probes.log', `PROBE ${what}: ${JSON.stringify(value)}\n`);
  };
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

  describe('the earlier coach', () => {
    /** Every free text of an earlier coach's rows holds this mark. */
    const MARK = 'MARKED';
    let c = '';
    const allowed = new Set<string>();
    beforeAll(async () => {
      // The client was with E, then with N, then K gave them to T (who left), now with K.
      c = await client('Europe/Berlin', 'E');
      for (const [i, who] of ['E', 'N', 'T'].entries()) {
        const key = await program(c, '10-01', { by: who });
        allowed.add(key);
        const text = {
          description: `${MARK} d`,
          goal_tag: `${MARK} g`,
          regime_display_name: `${MARK} r`,
        };
        await prisma.workoutProgram.update({
          where: { id: key },
          data: { ...text, delivery_key: `${MARK}-${key}` },
        });
        await prisma.workoutPlan.updateMany({
          where: { program_id: key },
          data: { name: `${MARK} day` },
        });
        await prisma.clientWorkoutAssignment.updateMany({
          where: { client_id: c, workout_plan: { program_id: key } },
          data: { client_note: `${MARK} note` },
        });
        const plan = await mealPlan(c, `Plan ${i}`, `10-0${i + 1}`, { by: who });
        allowed.add(plan);
        await prisma.dailyMealPlan.update({ where: { id: plan }, data: { notes: `${MARK} n` } });
        await prisma.dailyMealPlanSlot.updateMany({
          where: { daily_meal_plan_id: plan },
          data: { slot_label: MARK },
        });
        await prisma.mealTemplate.updateMany({
          where: { coach_id: id[who] },
          data: { name: MARK, description: MARK },
        });
        const type = await prisma.sessionType.create({
          data: {
            coach_id: id[who],
            name: `${MARK} type`,
            duration_minutes: 30,
            default_meeting_url: `https://${MARK}.example.org`,
          },
        });
        for (const [j, status] of (
          ['completed', 'no_show', 'canceled', 'scheduled'] as const
        ).entries()) {
          const s = await session(who, c, `09-${10 + i * 5 + j}`, status, {
            title: `${MARK} title`,
            coach_notes_md: `${MARK} private`,
            video_url: `https://${MARK}.example.org/x`,
            video_meeting_id: `${MARK}-m`,
            calendar_event_id: `${MARK}-c`,
            provider_idempotency_key: `${MARK}-p-${i}-${j}`,
            end_reason: `${MARK} reason`,
            session_type_id: type.id,
            client_recap_md: status === 'completed' ? `Recap ${i}` : null,
          });
          allowed.add(s);
        }
        // Cancelled by the move, and one still ahead with that coach.
        await session(who, c, `09-2${7 + i}`, 'canceled', {
          end_reason: 'client_moved',
          title: MARK,
        });
        await session(who, c, `11-0${i + 1}`, 'scheduled', { title: `${MARK} ahead` });
      }
      await prisma.user.update({ where: { id: c }, data: { coach_id: id.N } });
      await prisma.user.update({ where: { id: c }, data: { coach_id: id.K } });
      await give(c, 'S');
      allowed.add(await session('K', c, '10-09', 'completed', { client_recap_md: 'Mine.' }));
      allowed.add(await session('K', c, '10-20', 'scheduled', { title: 'Own title' }));
    });

    it.each(['K', 'S', 'O'])('nothing of E, N or T in what %s reads, page by page', async (who) => {
      const texts = [JSON.stringify(await follows(c, who))];
      let query = '?limit=3';
      for (let i = 0; i < 9; i++) {
        const page = await past(c, query, who);
        texts.push(JSON.stringify(page));
        if (!page.more) break;
        const end = page.sessions[page.sessions.length - 1];
        query = `?limit=3&before=${end.start_at}&before_id=${end.id}`;
      }
      const text = texts.join('\n');
      note(`answers ${who}`, texts[0]);
      expect(text).not.toContain(MARK);
      for (const p of ['E', 'N', 'T', 'K', 'S', 'D'])
        expect([p, text.includes(id[p])]).toEqual([p, false]);
      for (const name of ['Elena', 'Noor', 'Toni', 'example.org', 'client_moved'])
        expect(text).not.toContain(name);
      expect([...new Set(text.match(UUID) ?? [])].filter((u) => !allowed.has(u))).toEqual([]);
      const keys = new Set([...text.matchAll(/"([a-z_]+)":/g)].map((m) => m[1]));
      note(`keys ${who}`, [...keys].sort());
    });

    it('the headers of the answers hold no id of theirs, and the refusals name nobody', async () => {
      for (const path of [`/coach/clients/${c}/follows`, `/coach/clients/${c}/sessions/past`]) {
        const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${id.K}` } });
        const text = JSON.stringify([...res.headers.entries()]);
        for (const p of ['E', 'N', 'T']) expect(text).not.toContain(id[p]);
        for (const who of ['E', 'N', 'T', 'D']) {
          const no = await call(who, 'GET', `${path}`);
          expect([who, no.status]).toEqual([who, 404]);
          for (const p of ['E', 'N', 'T', 'K', 'S']) expect(no.text).not.toContain(id[p]);
        }
      }
    });

    it('the client who comes back to E: E reads as you, K is the earlier one', async () => {
      await prisma.user.update({ where: { id: c }, data: { coach_id: id.E } });
      const mine = await follows(c, 'E');
      const list = await past(c, '?limit=50', 'E');
      note('back with E', [mine, list.totals]);
      expect(mine.programs.map((p: { set_by: string }) => p.set_by).sort()).toEqual([
        'earlier',
        'earlier',
        'you',
      ]);
      expect(mine.next_session.title).toBe(`${MARK} ahead`);
      expect(list.totals.with_you).toBe(4);
      expect((await call('K', 'GET', `/coach/clients/${c}/follows`)).status).toBe(404);
      expect((await call('S', 'GET', `/coach/clients/${c}/follows`)).status).toBe(404);
      await prisma.user.update({ where: { id: c }, data: { coach_id: id.K } });
    });
  });

  describe('any id, any caller', () => {
    it('ids', async () => {
      const mine = await client();
      const theirs = await client(undefined, 'N');
      const archived = await client();
      await prisma.user.update({ where: { id: archived }, data: { archived_at: NOW } });
      const ids: Record<string, string> = {
        theirs,
        self: id.K,
        sub: id.S,
        owner: id.O,
        upper: mine.toUpperCase(),
        space: `${mine}%20`,
        dots: '..%2f' + mine,
        nul: '%00',
        nulAfter: `${mine}%00`,
        list: `${mine},${theirs}`,
        none: randomUUID(),
        star: '*',
        long: 'a'.repeat(3000),
        undef: 'undefined',
        like: '%25',
      };
      const got: Record<string, number[]> = {};
      for (const [k, v] of Object.entries(ids)) {
        got[k] = [];
        for (const path of ['week', 'follows', 'sessions/past'])
          got[k].push((await raw('K', 'GET', `/coach/clients/${v}/${path}`)).status);
      }
      note('ids week/follows/past', got);
      for (const [k, [week, a, b]] of Object.entries(got))
        expect([k, a, b]).toEqual([k, week, week]);
      expect((await call('K', 'GET', `/coach/clients/${archived}/follows`)).status).toBe(200);
    });

    it('a query cannot widen the read', async () => {
      const mine = await client();
      const theirs = await client(undefined, 'N');
      await session('N', theirs, '10-01', 'completed', { client_recap_md: 'Theirs.' });
      const res = await call(
        'K',
        'GET',
        `/coach/clients/${mine}/sessions/past?client_id=${theirs}&id=${theirs}&coach_id=${id.N}&include=coach`,
      );
      expect(res.text).not.toContain('Theirs.');
      const cross = (await past(theirs, '', 'N')).sessions[0];
      const viaCursor = await call(
        'K',
        'GET',
        `/coach/clients/${mine}/sessions/past?before=${fromNow(0)}&before_id=${cross.id}`,
      );
      expect([viaCursor.status, viaCursor.json.sessions]).toEqual([200, []]);
    });

    it('a coach with no team row but a coach_id, and a team coach of two heads', async () => {
      const phantom = await person('coach', 'Pat Phantom', id.K);
      id.P = phantom;
      const c = await client();
      expect((await call('P', 'GET', `/coach/clients/${c}/follows`)).status).toBe(404);
      await give(c, 'E'); // E has a seat with N, and an open row by K, but is not in K's team
      expect((await call('E', 'GET', `/coach/clients/${c}/follows`)).status).toBe(404);
    });
  });

  describe('cursor, pages and the null trap', () => {
    it('odd cursors', async () => {
      const c = await client();
      const s = await session('K', c, '10-01');
      const at0 = fromNow(0);
      const got: Record<string, unknown> = {};
      const queries = [
        `before=${at0}&before_id[]=${s}`,
        `before=${at0}&before_id=${s}&before_id=x`,
        `before[]=${at0}`,
        `before[a]=1`,
        `before=${at0}&before=${at0}`,
        `limit[]=5`,
        `limit=-3`,
        `limit=1e9`,
        `limit=${'9'.repeat(400)}`,
        `limit=0x10`,
        `before=%2B275760-09-13T00:00:00.000Z`,
        `before=-271821-04-20T00:00:00.000Z`,
        `before=0`,
        `before=9999999999999`,
        `before=2026-10-14T00:00:00%2B14:00`,
        `before=${at0}&before_id=`,
        `before=&before_id=`,
        `before=${at0}&before_id=%00`,
        `before=2026-10-01T12:00:00.000Z%00`,
      ];
      for (const q of queries) {
        const [a, b] = [
          await raw('K', 'GET', `/coach/clients/${c}/sessions/past?${q}`),
          await raw('K', 'GET', `/scheduling/sessions?scope=past&${q}`),
        ];
        got[q.slice(0, 60)] = [
          a.status,
          b.status,
          a.status === 200 ? JSON.parse(a.text).sessions.length : JSON.parse(a.text).message,
        ];
      }
      note('cursors past/list', got);
      expect(Object.entries(got).filter(([, v]) => (v as number[])[0] >= 500)).toEqual([]);
    });

    it('sixty sessions: how many statements, and every row once', async () => {
      const c = await client('Europe/Berlin');
      for (let i = 0; i < 60; i++) {
        await session(
          i % 2 ? 'K' : 'E',
          c,
          fromNow(-(Math.floor(i / 4) + 1) * DAY),
          i % 5 ? 'completed' : 'canceled',
          {
            end_reason: i % 3 ? null : 'Travel',
          },
        );
      }
      await program(c, '09-30');
      await mealPlan(c, 'Lean', '10-01');
      let n = 0;
      let texts: string[] = [];
      (prisma as never as { $on: (e: string, f: (q: { query: string }) => void) => void }).$on(
        'query',
        (q) => {
          n++;
          texts.push(q.query);
        },
      );
      const count = async (go: () => Promise<unknown>) => {
        await new Promise((r) => setTimeout(r, 300));
        n = 0;
        texts = [];
        await go();
        await new Promise((r) => setTimeout(r, 300));
        return n;
      };
      const first = await count(() => follows(c));
      const page = await count(() => past(c, '?limit=50'));
      const columns = texts
        .filter((t) => t.includes('"CoachingSession"'))
        .map((t) => t.slice(0, 700));
      note('statements follows/past', [first, page]);
      note('session statements', columns);
      expect(columns.join(' ')).not.toMatch(
        /coach_notes_md|video_url|"title"|calendar_event_id|video_meeting_id/,
      );
      const seen: string[] = [];
      let query = '?limit=7';
      for (let i = 0; i < 20; i++) {
        const { sessions, more } = await past(c, query);
        seen.push(...sessions.map((s: { id: string }) => s.id));
        if (!more) break;
        const end = sessions[sessions.length - 1];
        query = `?limit=7&before=${end.start_at}&before_id=${end.id}`;
      }
      expect([seen.length, new Set(seen).size]).toEqual([60, 60]);
    });

    it('the null trap holds in the page, the totals and the last session', async () => {
      const c = await client();
      await session('K', c, '10-01', 'canceled', { end_reason: 'client_moved' });
      expect(await past(c)).toMatchObject({
        sessions: [],
        totals: { count: 0, first_at: null, with_you: 0 },
      });
      expect((await follows(c)).last_session).toBeNull();
      await session('K', c, '09-30', 'canceled', { end_reason: null });
      await session('K', c, '09-29', 'canceled', { end_reason: '' });
      await session('K', c, '09-28', 'canceled', { end_reason: 'CLIENT_MOVED' });
      const { sessions, totals } = await past(c);
      expect([sessions.length, totals.count, totals.with_you]).toEqual([3, 3, 3]);
      expect((await follows(c)).last_session.start_at).toBe(at('09-30').toISOString());
    });
  });

  describe('team', () => {
    it("a client the head coach moved to a team coach (the phone's Reassign): the head's work reads as the team's", async () => {
      const c = await client();
      await program(c, '09-30', { by: 'K' });
      await mealPlan(c, 'Lean', '10-01', { by: 'K' });
      await session('K', c, '10-01', 'completed', { client_recap_md: 'Head words.' });
      const res = await call('K', 'POST', `/sub-coaches/${id.S}/reassign-client`, { clientId: c });
      note('reassign', [res.status, res.text.slice(0, 200)]);
      const now = await prisma.user.findUniqueOrThrow({
        where: { id: c },
        select: { coach_id: true },
      });
      note('coach_id is now S', now.coach_id === id.S);
      const f = await follows(c, 'S');
      const p = await past(c, '', 'S');
      note('S reads', [f, p]);
      expect([
        f.programs[0].set_by,
        f.meal_plans[0].set_by,
        f.last_session.with,
        p.sessions[0].with,
      ]).toEqual(['team', 'team', 'team', 'team']);
    });
  });

  describe('the recap', () => {
    let c = '';
    let mine = '';
    const PATH = () => `/scheduling/sessions/${mine}/recap`;
    beforeAll(async () => {
      c = await client();
      mine = await session('K', c, '10-08', 'completed', { coach_notes_md: 'Private note.' });
    });
    beforeEach(async () => {
      await prisma.coachingSession.update({
        where: { id: mine },
        data: { client_recap_md: 'Standing words.' },
      });
    });

    it('bodies that are no recap', async () => {
      const got: Record<string, unknown> = {};
      const bodies: Record<string, [string | undefined, string?]> = {
        array: ['[]'],
        arrayOf: ['[{"recap":"x"}]'],
        nul: ['null'],
        text: ['"text"'],
        number: ['7'],
        empty: [''],
        none: [undefined],
        plain: ['recap=x', 'text/plain'],
        form: ['recap=x', 'application/x-www-form-urlencoded'],
        formEmpty: ['recap=', 'application/x-www-form-urlencoded'],
        list: ['{"recap":["x"]}'],
        object: ['{"recap":{"a":1}}'],
        falsy: ['{"recap":false}'],
        zero: ['{"recap":0}'],
        emptyList: ['{"recap":[]}'],
        proto: ['{"__proto__":{"recap":null}}'],
        ctor: ['{"constructor":{"prototype":{"recap":null}}}'],
      };
      for (const [k, [body, type]] of Object.entries(bodies)) {
        const r = await raw('K', 'PUT', PATH(), body, type);
        const { client_recap_md } = await saved(mine);
        got[k] = [r.status, client_recap_md];
        await prisma.coachingSession.update({
          where: { id: mine },
          data: { client_recap_md: 'Standing words.' },
        });
      }
      note('bodies', got);
      for (const [k, v] of Object.entries(got)) {
        if (k === 'formEmpty' || k === 'form') continue;
        expect([k, (v as string[])[1]]).toEqual([k, 'Standing words.']);
      }
    });

    it('characters: a half emoji, a zero byte, 1,000 emoji, 1,001 letters, joined marks', async () => {
      const got: Record<string, unknown> = {};
      const words: Record<string, string> = {
        half: `Kept secret ${'\ud83d'}`,
        zero: `Kept secret ${'\u0000'} end`,
        emoji: '\ud83d\ude00'.repeat(1000),
        emoji1001: '\ud83d\ude00'.repeat(1001),
        letters: 'a'.repeat(1001),
        padded: ` ${'a'.repeat(1000)}\n`,
        marks: 'a\ufe0f'.repeat(1000),
        marks2: '\ufe0f'.repeat(2000),
        family: '\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67'.repeat(300),
        invisible: '\u200b\u200b',
        nbsp: '\u00a0\u00a0',
        rtl: '\u202eabc',
        md: '[x](javascript:alert(1)) <script>1</script>',
      };
      log.length = 0;
      for (const [k, v] of Object.entries(words)) {
        const r = await call('K', 'PUT', PATH(), { recap: v });
        const row = await saved(mine).catch(() => null);
        got[k] = [r.status, r.status >= 400 ? r.text.slice(0, 160) : row?.client_recap_md?.length];
      }
      note('characters', got);
      const kept = JSON.stringify([log, await prisma.auditLog.findMany()]);
      expect(kept).not.toContain('Kept secret');
      expect(Object.entries(got).filter(([, v]) => (v as number[])[0] >= 500)).toEqual([]);
    });

    it('who: the owner after the move, a session without a client, a request, the wrong verb', async () => {
      const got: Record<string, unknown> = {};
      const moved = await client(undefined, 'E');
      const ofK = await session('K', moved, '09-01', 'completed', { client_recap_md: 'Old.' });
      got.coachAfterMove = (await recap('K', ofK, { recap: 'New.' })).status;
      got.afterMoveWords = (await saved(ofK)).client_recap_md;
      const alone = await prisma.coachingSession.create({
        data: {
          coach_id: id.K,
          client_id: null,
          status: 'completed',
          title: 'Session',
          start_at: at('09-02'),
          end_at: at('09-02', HOUR),
        },
      });
      got.noClient = (await recap('K', alone.id, { recap: 'To nobody.' })).status;
      const lost = await client();
      await give(lost, 'S');
      const ofS = await session('S', lost, '09-03', 'completed');
      await give(lost, 'D');
      got.subAfterHandover = (await recap('S', ofS, { recap: 'x' })).status;
      got.headOnSub = (await recap('K', ofS, { recap: 'x' })).status;
      got.clientOwn = (await recap(lost, ofS, { recap: 'x' })).status;
      got.badId = [
        (await recap('K', 'nope', { recap: 'x' })).status,
        (await recap('K', '%00', { recap: 'x' })).status,
      ];
      for (const verb of ['POST', 'PATCH', 'DELETE', 'GET'])
        got[verb] = (
          await raw('K', verb, PATH(), verb === 'GET' ? undefined : '{"recap":"x"}')
        ).status;
      note('who', got);
      expect([
        got.coachAfterMove,
        got.afterMoveWords,
        got.subAfterHandover,
        got.headOnSub,
        got.clientOwn,
      ]).toEqual([404, 'Old.', 404, 404, 403]);
    });

    it('no other route takes the words in, and complete does not change them', async () => {
      const got: Record<string, unknown> = {};
      const s = await session('K', c, '10-07', 'scheduled');
      got.complete = (
        await call('K', 'POST', `/scheduling/sessions/${s}/complete`, { client_recap_md: 'x' })
      ).status;
      got.completeRecap = (
        await call('K', 'POST', `/scheduling/sessions/${s}/complete`, { recap: 'x' })
      ).status;
      expect(
        (
          await call('K', 'POST', `/scheduling/sessions/${s}/complete`, {
            coach_notes_md: 'Private.',
          })
        ).status,
      ).toBeLessThan(300);
      expect((await saved(s)).client_recap_md).toBeNull();
      expect((await recap('K', s, { recap: 'Now.' })).status).toBe(200);
      got.again = (await call('K', 'POST', `/scheduling/sessions/${s}/complete`, {})).status;
      expect((await saved(s)).client_recap_md).toBe('Now.');
      note('complete', got);
    });

    it('ten saves and removals at once: the row holds one of them whole, ten audit rows say which', async () => {
      const all = Array.from({ length: 10 }, (_, i) =>
        i % 2 ? null : `Words ${i} `.repeat(40).trim(),
      );
      const before = await prisma.auditLog.count({ where: { target_id: mine } });
      const out = await Promise.all(all.map((words) => recap('K', mine, { recap: words })));
      expect(out.map((r) => r.status)).toEqual(all.map(() => 200));
      expect(all).toContain((await saved(mine)).client_recap_md);
      expect((await prisma.auditLog.count({ where: { target_id: mine } })) - before).toBe(10);
    });

    it("where the words turn up: the client's list, Roman's history; gone once taken away", async () => {
      expect((await recap('K', mine, { recap: 'Findable words.' })).status).toBe(200);
      const inList = async (who: string) =>
        (await raw(who, 'GET', '/scheduling/sessions?scope=past&limit=100')).text.includes(
          'Findable words.',
        );
      const reader = app.get(RomanTimelineReader, { strict: false });
      const roman = async () => {
        const page = await reader.read(c, {
          from: at('10-01'),
          to: at('10-12'),
          kinds: ['booking'],
          limit: 100,
          now: NOW,
        } as never);
        return JSON.stringify(page);
      };
      const first = [
        await inList('K'),
        await inList('N'),
        await inList('S'),
        await inList('O'),
        (await roman()).includes('Findable'),
      ];
      const own = await raw(c, 'GET', '/scheduling/sessions?scope=past&limit=100');
      note('words in list K N S O roman(no consent) client', [
        ...first,
        own.text.includes('Findable words.'),
        own.text.includes('Private note.'),
      ]);
      expect(first.slice(1, 3)).toEqual([false, false]);
      expect(first[4]).toBe(false);
      expect(own.text).not.toContain('Private note.');
      const views = JSON.stringify(
        await Promise.all([
          raw('K', 'GET', `/coach/clients/${c}/summary`),
          raw('K', 'GET', `/coach/clients/${c}/timeline?days=30`),
        ]),
      );
      expect(views).not.toContain('Findable words.');
      await recap('K', mine, { recap: null });
      expect((await raw(c, 'GET', '/scheduling/sessions?scope=past&limit=100')).text).not.toContain(
        'Findable words.',
      );
      expect(await roman()).not.toContain('Findable');
    });
  });
});
