/**
 * FREE-WORKOUT: a run, a walk, a ride, a row or a swim is one logged exercise that holds its seconds and
 * its meters, a hold (a plank) has the seconds of each set, and a workout the time it began, each only when
 * the client gave it. The app's ValidationPipe options (main.ts) and the real service run over a small
 * store. Without any of them every path is what it was.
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
    seconds_per_set: e.seconds_per_set ?? [],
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
        const given = stub<{ date: Date; started_at?: Date | null }>(session);
        const date = new Date(`${given.date.toISOString().slice(0, 10)}T00:00:00.000Z`);
        sessions.set(id, { ...session, id, date, started_at: given.started_at ?? null });
        const created = stub<{ create: Row[] } | undefined>(exercises)?.create ?? [];
        sets.push(...created.map((e) => columns({ ...e, workout_id: id })));
        return Promise.resolve(whole(id));
      },
      findUnique: ({ where }: { where: { id: string } }) => Promise.resolve(whole(where.id)),
      update: ({ where, data }: { where: { id: string }; data: Row }) => {
        const given = Object.entries(data).filter(([, value]) => value !== undefined);
        sessions.set(where.id, { ...sessions.get(where.id), ...Object.fromEntries(given) });
        return Promise.resolve({});
      },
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
  const seconds = (id: string) =>
    sets
      .filter((x) => x.workout_id === id)
      .map((x) => [x.exercise_name, x.sets_completed, x.seconds_per_set]);
  return { service, signals, numbers, seconds };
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

describe('the seconds of each set', () => {
  const PLANK = {
    exercise_name: 'Plank',
    muscle_group: 'core',
    sets_completed: 2,
    reps_per_set: [],
    weight_per_set: [],
    notes: '45 seconds, 30 seconds',
  };
  const saved = async (...exercises: Row[]) => {
    const w = world();
    const { id } = await w.service.createWorkout(
      'u1',
      await read(CreateWorkoutDto, workout(...exercises)),
    );
    const put = async (...corrected: Row[]) =>
      w.service.updateWorkout('u1', id, await read(UpdateWorkoutDto, { exercises: corrected }));
    return { ...w, id, put };
  };

  it('a plank of 45 and one of 30 are one exercise of two sets; a counted exercise has none', async () => {
    const { id, seconds, numbers } = await saved(
      { ...PLANK, seconds_per_set: [45, 30] },
      { ...PLANK, exercise_name: 'Push Up', reps_per_set: [12, 10], weight_per_set: [0, 0] },
    );
    expect(seconds(id)).toEqual([
      ['Plank', 2, [45, 30]],
      ['Push Up', 2, []],
    ]);
    expect(numbers(id)).toEqual([
      ['Plank', null, null],
      ['Push Up', null, null],
    ]);
  });

  it.each([[[-1]], [[12.5]], [['45']], [[86401]], [45], [Array(101).fill(30)]])(
    'seconds_per_set %j is refused',
    async (seconds_per_set) => {
      await expect(
        read(CreateWorkoutDto, workout({ ...PLANK, seconds_per_set })),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it('an older phone sends the plank back without its seconds: they stay, and never more than its sets', async () => {
    const { id, seconds, put } = await saved({ ...PLANK, seconds_per_set: [45, 30] });
    // As version 12 writes a saved set without a count, with another note.
    const older = { ...PLANK, notes: 'hips low', reps_per_set: [0, 0], weight_per_set: [0, 0] };
    await put(older);
    expect(seconds(id)).toEqual([['Plank', 2, [45, 30]]]);
    await put({ ...older, sets_completed: 1, reps_per_set: [0], weight_per_set: [0] });
    expect(seconds(id)).toEqual([['Plank', 1, [45]]]);
  });

  it('an exercise with counts and seconds keeps its seconds too', async () => {
    const carry = { ...PLANK, exercise_name: 'Suitcase Carry', reps_per_set: [2, 2] };
    const { id, seconds, put } = await saved({ ...carry, seconds_per_set: [40, 35] });
    await put(carry);
    expect(seconds(id)).toEqual([['Suitcase Carry', 2, [40, 35]]]);
  });

  it.each([[null], [[]]])(
    'new seconds take the place of the old; %j takes them away',
    async (none) => {
      const { id, seconds, put } = await saved({ ...PLANK, seconds_per_set: [45, 30] });
      await put({ ...PLANK, seconds_per_set: [50, 30] });
      expect(seconds(id)).toEqual([['Plank', 2, [50, 30]]]);
      await put({ ...PLANK, seconds_per_set: none });
      expect(seconds(id)).toEqual([['Plank', 2, []]]);
    },
  );
});

describe('the time a workout began', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2027-01-02T02:13:00.000Z') }));
  afterEach(() => jest.useRealTimers());
  const post = async (fields: Row) => {
    const w = world();
    const saved = await w.service.createWorkout(
      'u1',
      await read(CreateWorkoutDto, { ...workout(RUN), ...fields }),
    );
    const put = async (body: Row) =>
      (await w.service.updateWorkout('u1', saved.id, await read(UpdateWorkoutDto, body)))
        ?.started_at;
    return { began: saved.started_at, put };
  };
  const EVENING = '2027-01-01T18:30:00-05:00';
  const at = (iso: string) => new Date(iso);

  it('is kept as the instant it was; the day alone stays a whole entry', async () => {
    expect((await post({ started_at: EVENING })).began).toEqual(at(EVENING));
    expect((await post({})).began).toBeNull();
    expect((await post({ started_at: null })).began).toBeNull();
  });

  it.each([
    ['later than now', '2027-01-02T02:13:01Z'],
    ['before the day, wherever on earth it began', '2026-12-31T09:59:59Z'],
  ])('%s: it is left out, and the workout is saved with its day', async (_why, started_at) => {
    expect((await post({ started_at })).began).toBeNull();
  });

  it.each([
    ['now', '2027-01-02T02:13:00Z'],
    ['the first minute of the day where it began first', '2027-01-01T00:00:00+14:00'],
  ])('%s is kept', async (_why, started_at) => {
    expect((await post({ started_at })).began).toEqual(at(started_at));
  });

  it('a time of a later day than the one it is saved under is left out', async () => {
    jest.setSystemTime(new Date('2027-01-05T12:00:00.000Z'));
    expect((await post({ started_at: '2027-01-02T11:59:59Z' })).began).not.toBeNull();
    expect((await post({ started_at: '2027-01-04T18:30:00Z' })).began).toBeNull();
  });

  it.each(['18:30', '2027-01-01', '2027-01-01T18:30:00', 'yesterday', 1798828200000])(
    '%p is no instant and is refused',
    async (started_at) => {
      await expect(read(CreateWorkoutDto, { ...workout(RUN), started_at })).rejects.toMatchObject({
        status: 400,
      });
    },
  );

  it('a correction that does not name it keeps it; a new one takes its place; null takes it away', async () => {
    const { put } = await post({ started_at: EVENING });
    expect(await put({ notes: 'windy' })).toEqual(at(EVENING));
    expect(await put({ started_at: '2027-01-01T17:00:00-05:00' })).toEqual(
      at('2027-01-01T22:00:00Z'),
    );
    expect(await put({ started_at: null })).toBeNull();
  });

  it('with the workout moved to another day, the time of the old day is gone', async () => {
    const { put } = await post({ started_at: EVENING });
    expect(await put({ date: '2026-12-28' })).toBeNull();
    const other = await post({ started_at: EVENING });
    expect(
      await other.put({ date: '2026-12-31', started_at: '2026-12-31T18:30:00-05:00' }),
    ).toEqual(at('2026-12-31T23:30:00Z'));
  });
});
