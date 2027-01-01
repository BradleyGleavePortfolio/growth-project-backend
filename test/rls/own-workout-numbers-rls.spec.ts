/**
 * FREE-WORKOUT (20270502016300): on the replayed migration chain, a logged exercise keeps the seconds of
 * each set or the time and the way of a run, and a workout the time it began. The real WorkoutService
 * writes on the superuser connection, as the API does; the rows are read back as the API role
 * `authenticated` (no RLS bypass): the client and their coach read them, another member reads none.
 * The small-store twin with the refused values is test/run-distance-be.spec.ts.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import type { CreateExerciseSetDto } from '../../src/workout/workout.dto';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('own-workout-numbers-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

function stub<T>(value: unknown): T {
  return value as T;
}

(DB_URL ? describe : describe.skip)('a workout of their own on a live Postgres', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const workouts = new WorkoutService(
    prisma,
    stub<PtmService>({ emit: jest.fn() }),
    stub<ClientAIContextService>({ invalidateForUser: jest.fn() }),
  );
  const users = {
    coach: { id: randomUUID(), supabase: randomUUID() },
    client: { id: randomUUID(), supabase: randomUUID() },
    other: { id: randomUUID(), supabase: randomUUID() },
  };
  type Who = keyof typeof users;
  const row = (fields: Partial<CreateExerciseSetDto>): CreateExerciseSetDto => ({
    exercise_name: 'Plank',
    muscle_group: 'core',
    sets_completed: 2,
    reps_per_set: [],
    weight_per_set: [],
    ...fields,
  });
  const run = { exercise_name: 'Outdoor Run', muscle_group: 'cardio', sets_completed: 1 } as const;
  const read = (who: Who, id: string) =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const role = who === 'coach' ? 'coach' : 'student';
      const claims = JSON.stringify({ sub: users[who].supabase, role: 'authenticated' });
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRaw`SELECT set_config('app.current_user_id', ${users[who].id}, true)`;
      await tx.$executeRaw`SELECT set_config('app.current_user_role', ${role}, true)`;
      await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${claims}, true)`;
      return tx.workoutSession.findMany({
        where: { id },
        select: {
          started_at: true,
          exercises: {
            orderBy: { exercise_name: 'asc' },
            select: {
              exercise_name: true,
              seconds_per_set: true,
              duration_seconds: true,
              distance_meters: true,
            },
          },
        },
      });
    });

  beforeAll(async () => {
    for (const who of Object.keys(users) as Who[]) {
      const { id, supabase } = users[who];
      const role = who === 'coach' ? 'coach' : 'student';
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id}, ${supabase}, ${`own-${id}@example.test`}, ${who}, ${role}::"Role", ${who === 'client' ? users.coach.id : null})`;
    }
  });
  afterAll(() => prisma.$disconnect());

  it('the client and their coach read the seconds of each set, the run and the time it began; an older phone does not lose them', async () => {
    const saved = await workouts.createWorkout(users.client.id, {
      date: '2026-11-04',
      started_at: '2026-11-04T18:30:00-05:00',
      workout_name: 'Wednesday',
      workout_type: 'strength',
      exercises: [
        row({ ...run, duration_seconds: 1680, distance_meters: 4988.97 }),
        row({ seconds_per_set: [45, 30] }),
      ],
    });
    const whole = [
      {
        started_at: new Date('2026-11-04T23:30:00.000Z'),
        exercises: [
          {
            exercise_name: 'Outdoor Run',
            seconds_per_set: [],
            duration_seconds: 1680,
            distance_meters: 4988.97,
          },
          {
            exercise_name: 'Plank',
            seconds_per_set: [45, 30],
            duration_seconds: null,
            distance_meters: null,
          },
        ],
      },
    ];
    expect(await read('client', saved.id)).toEqual(whole);
    expect(await read('coach', saved.id)).toEqual(whole);
    expect(await read('other', saved.id)).toEqual([]);
    await workouts.updateWorkout(users.client.id, saved.id, {
      notes: 'windy',
      exercises: [row(run), row({ notes: 'hips low' })],
    });
    expect(await read('client', saved.id)).toEqual(whole);
  });

  it('a row with nothing in the new columns reads empty, and its correction goes on', async () => {
    const [workout, set] = [randomUUID(), randomUUID()];
    await prisma.$executeRaw`INSERT INTO "WorkoutSession" ("id", "user_id", "date", "workout_name", "workout_type")
      VALUES (${workout}, ${users.client.id}, '2026-11-03'::date, 'Push', 'strength')`;
    await prisma.$executeRaw`INSERT INTO "ExerciseSet" ("id", "workout_id", "exercise_name", "muscle_group", "sets_completed", "reps_per_set", "weight_per_set", "seconds_per_set")
      VALUES (${set}, ${workout}, 'Bench', 'chest'::"MuscleGroup", 1, ARRAY[8], ARRAY[100.0], NULL)`;
    const empty = [
      {
        started_at: null,
        exercises: [
          {
            exercise_name: 'Bench',
            seconds_per_set: [],
            duration_seconds: null,
            distance_meters: null,
          },
        ],
      },
    ];
    expect(await read('client', workout)).toEqual(empty);
    const bench = { exercise_name: 'Bench', muscle_group: 'chest', sets_completed: 1 } as const;
    await workouts.updateWorkout(users.client.id, workout, {
      exercises: [row({ ...bench, reps_per_set: [9], weight_per_set: [100] })],
    });
    expect(await read('client', workout)).toEqual(empty);
  });
});
