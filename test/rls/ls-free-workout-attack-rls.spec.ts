import { randomUUID } from 'crypto';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import type { CreateExerciseSetDto } from '../../src/workout/workout.dto';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL; refusing to skip');
function stub<T>(value: unknown): T {
  return value as T;
}

(DB_URL ? describe : describe.skip)('LS: attacks on a workout of their own', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const signals = jest.fn();
  const svc = new WorkoutService(
    prisma,
    stub<PtmService>({ emit: signals }),
    stub<ClientAIContextService>({ invalidateForUser: jest.fn() }),
  );
  const [coach, client, other] = [randomUUID(), randomUUID(), randomUUID()];
  const lap = (f: Partial<CreateExerciseSetDto> = {}): CreateExerciseSetDto => ({
    exercise_name: 'Outdoor Run',
    muscle_group: 'cardio',
    sets_completed: 1,
    reps_per_set: [],
    weight_per_set: [],
    ...f,
  });
  const base = { workout_type: 'cardio' } as const;
  type Saved = Awaited<ReturnType<typeof svc.getWorkouts>>[number];
  // What versions 11 and 12 send back (loggedWorkoutEditPayload): rows in the order of GET, notes '' for none,
  // 0 for a count or a weight that is not there, none of the new fields.
  const asOldPhone = (w: Saved, change: (e: CreateExerciseSetDto, i: number) => CreateExerciseSetDto = (e) => e) => ({
    notes: 'changed',
    exercises: w.exercises.map((e, i) =>
      change(
        {
          exercise_name: e.exercise_name,
          muscle_group: e.muscle_group as CreateExerciseSetDto['muscle_group'],
          sets_completed: e.sets_completed,
          weight_per_set: Array.from({ length: e.sets_completed }, (_, s) => e.weight_per_set[s] ?? 0),
          reps_per_set: Array.from({ length: e.sets_completed }, (_, s) => e.reps_per_set[s] ?? 0),
          notes: e.notes ?? '',
          rpe: e.rpe ?? undefined,
        },
        i,
      ),
    ),
  });
  const get = async (id: string) => (await svc.getWorkouts(client, 50)).find((w) => w.id === id) as Saved;
  const pairs = (w: Saved) =>
    Object.fromEntries(w.exercises.map((e) => [String(e.rpe), [e.duration_seconds, e.distance_meters]]));

  beforeAll(async () => {
    for (const [id, role, of] of [[coach, 'coach', null], [client, 'student', coach], [other, 'student', null]] as const)
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id}, ${randomUUID()}, ${`ls-${id}@example.test`}, 'x', ${role}::"Role", ${of})`;
  });
  afterAll(() => prisma.$disconnect());

  it('ten laps of one name without a note keep each their own time through many corrections of an old phone', async () => {
    const laps = Array.from({ length: 10 }, (_, i) => lap({ rpe: i, duration_seconds: 90 + i, distance_meters: 400 + i }));
    const { id } = await svc.createWorkout(client, { ...base, date: '2026-12-01', workout_name: 'Laps', exercises: laps });
    const want = Object.fromEntries(laps.map((l) => [String(l.rpe), [l.duration_seconds, l.distance_meters]]));
    for (let round = 0; round < 12; round += 1) {
      // Others write and delete between, and the table is cleaned, so that rows land in old gaps.
      const fill: string[] = [];
      for (let k = 0; k < 6; k += 1)
        fill.push((await svc.createWorkout(client, { ...base, date: '2026-11-30', workout_name: `f${k}`, exercises: laps.slice(0, 1 + ((k + round) % 9)) })).id);
      for (const f of fill.filter((_, k) => (k + round) % 2 === 0)) await svc.deleteWorkout(client, f);
      await prisma.$executeRawUnsafe('VACUUM "ExerciseSet"');
      const seen = await get(id);
      await svc.updateWorkout(client, id, asOldPhone(seen, (e, i) => (i === round % 10 ? { ...e, weight_per_set: [round] } : e)));
      expect(pairs(await get(id))).toEqual(want);
    }
  });

  it('two corrections at once leave one list, whole', async () => {
    const { id } = await svc.createWorkout(client, {
      ...base, date: '2026-12-02', workout_name: 'Race', started_at: '2026-12-02T06:30:00-08:00',
      exercises: [lap({ rpe: 3, duration_seconds: 600 }), lap({ rpe: 6, exercise_name: 'Plank', sets_completed: 2, seconds_per_set: [45, 30] })],
    });
    for (let n = 0; n < 8; n += 1) {
      const seen = await get(id);
      await Promise.all(Array.from({ length: 4 }, () => svc.updateWorkout(client, id, asOldPhone(seen))));
      const now = await get(id);
      expect(now.exercises.map((e) => [e.exercise_name, e.duration_seconds, e.seconds_per_set]).sort()).toEqual([
        ['Outdoor Run', 600, []],
        ['Plank', null, [45, 30]],
      ]);
      expect(now.started_at).toEqual(new Date('2026-12-02T14:30:00.000Z'));
    }
  });

  it('a lost answer: the same key again, at once or later, with or without the fields, is one workout', async () => {
    const body = { ...base, date: '2026-12-03', workout_name: 'Once', started_at: '2026-12-03T23:50:00-08:00', exercises: [lap({ duration_seconds: 1680, distance_meters: 4988.97 })] };
    const bare = { ...base, date: '2026-12-03', workout_name: 'Once', exercises: [lap()] };
    const key = `${client}:1764800000000`;
    signals.mockClear();
    const all = await Promise.all([body, body, body, body].map((b) => svc.createWorkout(client, b, key)));
    all.push(await svc.createWorkout(client, bare, key));
    expect(new Set(all.map((w) => w.id)).size).toBe(1);
    expect(signals).toHaveBeenCalledTimes(1);
    expect(all[4]).toMatchObject({ started_at: new Date('2026-12-04T07:50:00.000Z'), exercises: [{ duration_seconds: 1680, distance_meters: 4988.97 }] });
    // The same key of another member is another workout.
    expect((await svc.createWorkout(other, body, key)).id).not.toBe(all[0].id);
  });

  it('nobody else corrects or deletes it, the coach neither', async () => {
    const { id } = await svc.createWorkout(client, { ...base, date: '2026-12-05', workout_name: 'Mine', exercises: [lap({ duration_seconds: 60 })] });
    for (const who of [other, coach]) {
      await expect(svc.updateWorkout(who, id, { started_at: null, exercises: [] })).rejects.toMatchObject({ status: 404 });
      await expect(svc.deleteWorkout(who, id)).rejects.toMatchObject({ status: 404 });
    }
    expect((await get(id)).exercises).toMatchObject([{ duration_seconds: 60 }]);
  });

  it('over midnight, the days the clock changes and far zones: the day stays as it was sent, the time is kept', async () => {
    for (const [date, started_at] of [
      ['2026-12-31', '2026-12-31T23:59:00-10:00'],
      ['2026-11-01', '2026-11-01T01:30:00-05:00'],
      ['2026-03-08', '2026-03-08T03:00:00-07:00'],
      ['2026-12-10', '2026-12-10T00:05:00+13:00'],
      ['2026-12-11', '2026-12-10T23:40:00-05:00'], // began before midnight, saved under the day it ended
    ]) {
      const { id } = await svc.createWorkout(client, { ...base, date, started_at, workout_name: 'Late', exercises: [lap({ duration_seconds: 60 })] });
      const w = await prisma.workoutSession.findUniqueOrThrow({ where: { id } });
      expect([w.date.toISOString().slice(0, 10), w.started_at]).toEqual([date, new Date(started_at)]);
      await svc.updateWorkout(client, id, { notes: 'n', date });
      expect((await prisma.workoutSession.findUniqueOrThrow({ where: { id } })).started_at).toEqual(new Date(started_at));
    }
  });
});
