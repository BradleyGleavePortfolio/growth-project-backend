/**
 * FREE-WORKOUT (run part): a run, a walk, a ride, a row or a swim is one logged exercise that holds its
 * seconds and its meters, each only when the client gave it. The app's ValidationPipe options (main.ts)
 * and the real service run over a small store. Without either number every path is what it was.
 */
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import type { ClientAIContextService } from '../src/ai/client-ai-context.service';
import type { PrismaService } from '../src/prisma.service';
import type { PtmService } from '../src/ptm/ptm.service';
import { CreateWorkoutDto, UpdateWorkoutDto } from '../src/workout/workout.dto';
import { WorkoutService } from '../src/workout/workout.service';

function stub<T>(value: unknown): T {
  return value as T;
}
type Row = Record<string, unknown>;

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const read = <T>(metatype: new () => T, body: unknown): Promise<T> =>
  pipe.transform(body, { type: 'body', metatype });

const RUN = {
  exercise_name: 'Outdoor Run',
  muscle_group: 'cardio',
  sets_completed: 1,
  reps_per_set: [],
  weight_per_set: [],
  rpe: 6,
  notes: '3.1 miles, 28 min',
};
const workout = (...exercises: Row[]) => ({
  date: '2027-01-01',
  workout_name: 'Outdoor run, 3.1 miles, 28 min',
  workout_type: 'cardio',
  duration_minutes: 28,
  exercises,
});

function world() {
  const sessions = new Map<string, Row>();
  let sets: Row[] = [];
  const signals: unknown[][] = [];
  // As Postgres gives a row back: a column that was not written reads null.
  const columns = (e: Row) => ({
    ...e,
    duration_seconds: e.duration_seconds ?? null,
    distance_meters: e.distance_meters ?? null,
  });
  const whole = (id: string) => {
    const s = sessions.get(id);
    return s ? { ...s, exercises: sets.filter((x) => x.workout_id === id) } : null;
  };
  const prisma = {
    workoutSession: {
      create: ({ data }: { data: Row }) => {
        const id = `w${sessions.size + 1}`;
        const { exercises, ...session } = data;
        sessions.set(id, { ...session, id });
        const created = stub<{ create: Row[] } | undefined>(exercises)?.create ?? [];
        sets.push(...created.map((e) => columns({ ...e, workout_id: id })));
        return Promise.resolve(whole(id));
      },
      findUnique: ({ where }: { where: { id: string } }) => Promise.resolve(whole(where.id)),
      update: () => Promise.resolve({}),
    },
    exerciseSet: {
      findMany: ({ where }: { where: { workout_id: string } }) =>
        Promise.resolve(sets.filter((x) => x.workout_id === where.workout_id)),
      deleteMany: ({ where }: { where: { workout_id: string } }) => {
        sets = sets.filter((x) => x.workout_id !== where.workout_id);
        return Promise.resolve({});
      },
      createMany: ({ data }: { data: Row[] }) => {
        sets.push(...data.map(columns));
        return Promise.resolve({});
      },
    },
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
  };
  const service = new WorkoutService(
    stub<PrismaService>(prisma),
    stub<PtmService>({ emit: (...args: unknown[]) => signals.push(args) }),
    stub<ClientAIContextService>({ invalidateForUser: () => undefined }),
  );
  const numbers = (id: string) =>
    sets
      .filter((x) => x.workout_id === id)
      .map((x) => [x.exercise_name, x.duration_seconds, x.distance_meters]);
  return { service, signals, numbers };
}

describe('a run on POST /workouts', () => {
  it('keeps the seconds and the meters, and lifts no pounds', async () => {
    const { service, signals, numbers } = world();
    const body = await read(
      CreateWorkoutDto,
      workout({ ...RUN, duration_seconds: 1680, distance_meters: 4988.97 }),
    );
    const saved = await service.createWorkout('u1', body);
    expect(numbers(saved.id)).toEqual([['Outdoor Run', 1680, 4988.97]]);
    expect(signals).toEqual([['u1', 'workout_logged', 0, { exercise_count: 1, duration_min: 28 }]]);
  });

  it('one entry holds the day, the time, the way and how hard it was; sets keep each their own numbers', async () => {
    const { service } = world();
    const squats = {
      exercise_name: 'Goblet Squat',
      muscle_group: 'legs',
      sets_completed: 3,
      reps_per_set: [8, 8, 6],
      weight_per_set: [35, 40, 40],
    };
    const saved = await service.createWorkout(
      'u1',
      await read(
        CreateWorkoutDto,
        workout({ ...RUN, duration_seconds: 1680, distance_meters: 4988.97 }, squats),
      ),
    );
    expect(saved).toMatchObject({
      date: new Date('2027-01-01T00:00:00.000Z'),
      exercises: [{ duration_seconds: 1680, distance_meters: 4988.97, rpe: 6 }, squats],
    });
  });

  it('one of the two is enough, and the other stays empty', async () => {
    const { service, numbers } = world();
    const time = await service.createWorkout(
      'u1',
      await read(CreateWorkoutDto, workout({ ...RUN, duration_seconds: 1680 })),
    );
    const way = await service.createWorkout(
      'u1',
      await read(CreateWorkoutDto, workout({ ...RUN, distance_meters: 5000 })),
    );
    expect(numbers(time.id)).toEqual([['Outdoor Run', 1680, null]]);
    expect(numbers(way.id)).toEqual([['Outdoor Run', null, 5000]]);
  });

  it.each([
    ['duration_seconds', 0],
    ['duration_seconds', 12.5],
    ['duration_seconds', 604801],
    ['distance_meters', 0],
    ['distance_meters', -5],
    ['distance_meters', 2000001],
    ['distance_meters', '5000'],
  ])('a %s of %p is refused', async (field, value) => {
    await expect(read(CreateWorkoutDto, workout({ ...RUN, [field]: value }))).rejects.toMatchObject(
      { status: 400 },
    );
  });
});

describe('a run on PUT /workouts/:id', () => {
  const saved = async () => {
    const w = world();
    const { id } = await w.service.createWorkout(
      'u1',
      await read(
        CreateWorkoutDto,
        workout(
          { ...RUN, duration_seconds: 1680, distance_meters: 4988.97 },
          { ...RUN, exercise_name: 'Walk', duration_seconds: 600 },
        ),
      ),
    );
    return { ...w, id };
  };

  it('a phone that does not know the two numbers sends the run back without them: they stay', async () => {
    const { service, id, numbers } = await saved();
    await service.updateWorkout(
      'u1',
      id,
      await read(UpdateWorkoutDto, {
        notes: 'windy',
        // As version 12 writes a saved set without a count.
        exercises: [
          { ...RUN, notes: 'windy', reps_per_set: [0], weight_per_set: [0] },
          { ...RUN, exercise_name: 'Walk' },
        ],
      }),
    );
    expect(numbers(id)).toEqual([
      ['Outdoor Run', 1680, 4988.97],
      ['Walk', 600, null],
    ]);
  });

  it('a new number takes the place of the old one, null takes it away, and a removed walk is gone', async () => {
    const { service, id, numbers } = await saved();
    await service.updateWorkout(
      'u1',
      id,
      await read(UpdateWorkoutDto, {
        exercises: [{ ...RUN, duration_seconds: 1700, distance_meters: null }],
      }),
    );
    expect(numbers(id)).toEqual([['Outdoor Run', 1700, null]]);
  });

  it('laps of one name: with the first one taken out by an older phone, the second keeps its own numbers', async () => {
    const { service, numbers } = world();
    const lap = (notes: string, duration_seconds?: number) => ({ ...RUN, notes, duration_seconds });
    const { id } = await service.createWorkout(
      'u1',
      await read(CreateWorkoutDto, workout(lap('1:30', 90), lap('1:35', 95), lap('1:41', 101))),
    );
    await service.updateWorkout(
      'u1',
      id,
      await read(UpdateWorkoutDto, { exercises: [lap('1:35'), lap('1:41')] }),
    );
    expect(numbers(id)).toEqual([
      ['Outdoor Run', 95, null],
      ['Outdoor Run', 101, null],
    ]);
  });
});
