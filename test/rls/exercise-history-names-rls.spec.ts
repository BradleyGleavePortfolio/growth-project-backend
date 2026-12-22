/**
 * EXERCISE-HISTORY-BE: an exercise keeps its history under every name it was saved with, over a real database.
 *
 * GET /workouts/exercise-history answers for the exercise. When the name or the id asked for is a row of our own list
 * (src/exercise-library), every set of this person whose saved name or saved id is that row counts: the old list's
 * name, a name typed by hand, a `seed:` id, an id written as words by an automatic plan, a digit id beside a name.
 * What the list does not hold, a name that fits several rows included, matches as it always did.
 *
 * The real controller, service, sign-in, role and entitlement guards and the app's pipe and filter run over real HTTP
 * on a replayed Postgres; only the check of the token's signature is replaced. All data is made up.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import type { JwksVerifierService } from '../../src/auth/jwks.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import { WorkoutController } from '../../src/workout/workout.controller';
import { WorkoutService } from '../../src/workout/workout.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'exercise-history-names-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type TopSet = { weight_lbs: number; reps: number; unit: string | null };
type Point = { date: string; top_set: TopSet | null };
type History = {
  best: Point | null;
  first: Point | null;
  sessions: Array<Record<string, unknown> & { date: string; unit: string | null; top_set: TopSet }>;
};
type Ask = { name?: string; exercise_id?: string };
/** One set on a workout of its own: the day, the saved name, the saved id, pounds, reps or seconds, the stored unit. */
type Logged = [string, string, string | null, number, number, ('reps' | 'seconds')?];

const SQUATS: Logged[] = [
  ['2026-01-05', 'Barbell Squat', null, 225, 5], // the old list's name, and the heaviest
  ['2026-02-02', 'Exercise 1', 'barbell-back-squat', 205, 5], // the words an automatic plan writes
  ['2026-03-02', 'Back Squat', null, 215, 3],
  ['2026-04-06', 'Exercise 2', 'seed:legs-001', 195, 5],
  ['2026-05-04', 'BB  squats!', '0043', 200, 5], // an old digit id beside a name typed by hand
  ['2026-06-01', 'back squat', 'seed:legs-001', 225, 5], // ties the first day
];
const PUSH_UPS: Logged[] = [
  ['2026-01-06', 'Push-Ups', null, 0, 30],
  ['2026-02-03', 'Push Up', null, 0, 20],
  ['2026-03-03', 'pushup', 'push-up', 0, 25],
];
const PLANKS: Logged[] = [
  ['2026-01-07', 'Front Plank', null, 25, 60, 'seconds'],
  ['2026-02-04', 'Plank', null, 10, 45],
];
const OTHERS: Logged[] = [
  ['2026-01-08', 'Front Squat', null, 500, 5],
  ['2026-01-09', 'Goblet Squat', 'seed:legs-027', 510, 5],
  // Outside the list.
  ['2026-01-10', 'Sled Drag March', null, 90, 10],
  ['2026-01-11', 'sled drag march', 'my-sled', 95, 10],
  ['2026-01-12', 'Sled-Drag March', null, 100, 10],
  ['2026-01-13', 'Sled Drag March', 'other-sled', 105, 10],
  // Fits several rows, so it is no row's name.
  ['2026-01-14', 'Flyes', null, 40, 10],
  ['2026-01-15', 'flyes', null, 45, 10],
  ['2026-01-16', 'Fly', null, 50, 10],
  ['2026-01-17', 'Dumbbell Fly', null, 55, 10],
];

(DB_URL ? describe : describe.skip)('EXERCISE-HISTORY-BE: one exercise, one history', () => {
  const db = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const prisma = cast<PrismaService>(db);
  const queries: string[] = [];
  db.$on('query', (e) => queries.push(e.query));
  const workouts = new WorkoutService(
    prisma,
    cast<PtmService>({ emit: jest.fn() }),
    cast<ClientAIContextService>({ invalidateForUser: jest.fn() }),
  );
  const ids = { A: randomUUID(), B: randomUUID(), LONG: randomUUID(), COACH: randomUUID() };
  type Who = keyof typeof ids;
  let app: INestApplication | undefined;
  let url = '';

  const save = async (who: Who, sets: Logged[]) => {
    for (const [date, exercise_name, exercise_external_id, lbs, count, asked_unit] of sets) {
      await db.workoutSession.create({
        data: {
          user_id: ids[who],
          date: new Date(`${date}T00:00:00.000Z`),
          workout_name: 'Made up',
          workout_type: 'strength',
          exercises: {
            create: {
              exercise_name,
              exercise_external_id,
              muscle_group: 'legs',
              sets_completed: 1,
              reps_per_set: [count],
              weight_per_set: [lbs],
              asked_unit,
            },
          },
        },
      });
    }
  };
  const get = (who: Who | null, ask: Ask) =>
    fetch(`${url}/workouts/exercise-history?${new URLSearchParams(ask)}`, {
      headers: who ? { authorization: `Bearer ${ids[who]}` } : {},
    });
  const overHttp = async (who: Who, ask: Ask): Promise<History> => {
    const res = await get(who, ask);
    expect(res.status).toBe(200);
    return cast<History>(await res.json());
  };
  const direct = async (who: Who, ask: Ask): Promise<History> =>
    cast<History>(await workouts.getExerciseHistory(ids[who], ask));
  /** The days an answer holds, oldest first. */
  const days = (h: History) => h.sessions.map((s) => s.date).reverse();
  const daysOf = (sets: Logged[]) => sets.map(([date]) => date);

  beforeAll(async () => {
    for (const [who, id] of Object.entries(ids)) {
      await db.user.create({
        data: {
          id,
          supabase_id: id,
          email: `ehb-${id}@example.test`,
          name: `Test ${who}`,
          role: who === 'COACH' ? 'coach' : 'student',
          // The sign-in guard lets a client in only with an age of 16 or more.
          profile: { create: { date_of_birth: new Date('1990-01-01T00:00:00.000Z') } },
        },
      });
    }
    await save('A', [...SQUATS, ...PUSH_UPS, ...PLANKS, ...OTHERS]);
    await save('B', [
      ['2026-01-05', 'Barbell Squat', null, 405, 5],
      ['2026-01-06', 'High bar squat', 'seed:legs-001', 415, 5],
    ]);
    const long = Array.from({ length: 105 }, (_, i): Logged => {
      const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      return [date, i % 2 ? 'Barbell Squat' : 'Back Squat', null, i === 1 ? 300 : 100, 5];
    });
    await save('LONG', long);

    const module = await Test.createTestingModule({
      controllers: [WorkoutController],
      providers: [
        { provide: WorkoutService, useValue: workouts },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      // The real guard; the token is the subject, in place of the signature check.
      .useValue(
        new JwtAuthGuard(
          prisma,
          cast<JwksVerifierService>({ verify: async (token: string) => ({ sub: token }) }),
          new Reflector(),
          cast<PtmService>({ emit: jest.fn() }),
        ),
      )
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  });
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });

  describe.each([
    ['service', direct],
    ['HTTP', overHttp],
  ] as const)('%s', (_way, read) => {
    it.each<[string, Ask]>([
      ['the name of the row', { name: 'Back Squat' }],
      ['the old name', { name: 'Barbell Squat' }],
      ['a short name typed by hand', { name: 'bb-squats' }],
      ['the seed id', { exercise_id: 'seed:legs-001' }],
      ['the seed id and the old name', { exercise_id: 'seed:legs-001', name: 'Barbell Squat' }],
      ['the id in words', { exercise_id: 'barbell-back-squat' }],
      ['a digit id and a name', { exercise_id: '0043', name: 'Back Squat' }],
      ['an id nobody knows and a name', { exercise_id: 'ex-9', name: 'back squats' }],
    ])('asked by %s: every back squat, whatever it was saved as', async (_what, ask) => {
      const h = await read('A', ask);
      expect(days(h)).toEqual(daysOf(SQUATS));
      // The tie on 2026-06-01 does not take the day from the first.
      const best = { weight_lbs: 225, reps: 5, unit: null };
      expect(h.best).toEqual({ date: '2026-01-05', top_set: best });
      expect(h.first).toEqual({ date: '2026-01-05', top_set: best });
    });

    it('a hyphen and a plural typed by hand are the same push up', async () => {
      for (const name of ['Push Up', 'Push-Ups', 'PUSH UPS']) {
        const h = await read('A', { name });
        expect(days(h)).toEqual(daysOf(PUSH_UPS));
        expect(h.best?.top_set).toEqual({ weight_lbs: 0, reps: 30, unit: null });
      }
    });

    it('a timed set and a set with no unit each keep their own', async () => {
      const h = await read('A', { name: 'Plank' });
      expect(h.sessions.map((s) => [s.date, s.unit, s.top_set.unit])).toEqual([
        ['2026-02-04', null, null],
        ['2026-01-07', 'seconds', 'seconds'],
      ]);
      expect(h.best?.top_set).toEqual({ weight_lbs: 25, reps: 60, unit: 'seconds' });
    });

    it('what the list does not hold matches as it did', async () => {
      const cases: Array<[Ask, string[]]> = [
        [{ name: 'SLED DRAG MARCH' }, ['2026-01-10', '2026-01-11', '2026-01-13']],
        [{ exercise_id: 'my-sled' }, ['2026-01-11']],
        // An id with its name: the id, and the name only where no id was saved.
        [{ exercise_id: 'my-sled', name: 'Sled Drag March' }, ['2026-01-10', '2026-01-11']],
        [{ exercise_id: '0043' }, ['2026-05-04']],
        [{ name: 'Never Logged Lift' }, []],
      ];
      for (const [ask, want] of cases)
        expect([ask, days(await read('A', ask))]).toEqual([ask, want]);
    });

    it('a name that fits several rows is no row: only that name, and no row takes it', async () => {
      expect(days(await read('A', { name: 'Flyes' }))).toEqual(['2026-01-14', '2026-01-15']);
      expect(days(await read('A', { name: 'Dumbbell Flyes' }))).toEqual(['2026-01-17']);
    });

    it('two people with the same lift: each reads their own sets', async () => {
      const b = await read('B', { name: 'Back Squat' });
      expect(b.sessions.map((s) => s.top_set.weight_lbs)).toEqual([415, 405]);
      expect(b.best?.top_set?.weight_lbs).toBe(415);
      expect((await read('B', { name: 'Push Up' })).sessions).toEqual([]);
    });

    it('over two names: the newest 100, newest first, with best and first from all of them', async () => {
      const h = await read('LONG', { name: 'Back Squat' });
      const got = h.sessions.map((s) => s.date);
      expect(got).toHaveLength(100);
      expect(got).toEqual([...got].sort().reverse());
      expect(got[0]).toBe('2026-04-15');
      expect(h.first?.date).toBe('2026-01-01');
      expect(h.best).toEqual({
        date: '2026-01-02',
        top_set: { weight_lbs: 300, reps: 5, unit: null },
      });
    });
  });

  it('the answer has the fields the phone knows, no more', async () => {
    const h = await overHttp('A', { name: 'Back Squat' });
    expect(Object.keys(h).sort()).toEqual(['best', 'first', 'sessions']);
    for (const s of h.sessions) {
      expect(Object.keys(s).sort()).toEqual([
        'coach_comments',
        'date',
        'est_1rm_lbs',
        'reps_per_set',
        'rpe',
        'sets',
        'top_set',
        'unit',
        'volume_lbs',
        'weight_per_set_lbs',
        'workout_id',
      ]);
    }
  });

  it('signed out reads nothing; a coach who asks reads only sets of their own, here none', async () => {
    expect((await get(null, { name: 'Back Squat' })).status).toBe(401);
    expect(await overHttp('COACH', { name: 'Back Squat' })).toEqual({
      best: null,
      first: null,
      sessions: [],
    });
  });

  it('one read more for a row of the list, none for another name, nothing written', async () => {
    // The query log arrives a little later than the answers: wait until a query of our own is in it.
    const logCaughtUp = async () => {
      const mark = `mark ${randomUUID()}`;
      await db.$queryRawUnsafe(`SELECT '${mark}'::text AS mark`);
      for (let i = 0; i < 200 && !queries.some((q) => q.includes(mark)); i++) {
        await new Promise((done) => setTimeout(done, 10));
      }
      expect(queries.some((q) => q.includes(mark))).toBe(true);
    };
    const readsFor = async (name: string) => {
      await logCaughtUp();
      queries.length = 0;
      await direct('B', { name });
      await logCaughtUp();
      expect(queries.filter((q) => !/^SELECT/i.test(q))).toEqual([]);
      const sets = queries.filter((q) => q.includes('FROM "public"."ExerciseSet"'));
      // Every read of sets is held to one person's workouts.
      for (const q of sets) expect(q).toContain('"user_id" = $');
      return sets.length;
    };
    expect(await readsFor('Back Squat')).toBe(2);
    expect(await readsFor('Never Logged Lift')).toBe(1);
  });
});
