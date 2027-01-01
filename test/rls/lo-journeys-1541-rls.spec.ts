/** Seat LO, #1541: the days of a person who trains, through the real body check, the real services and a live Postgres. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { ValidationPipe } from '@nestjs/common';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { CreateWorkoutDto, UpdateWorkoutDto } from '../../src/workout/workout.dto';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
type Row = Record<string, unknown>;
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const read = <T>(metatype: new () => T, body: unknown): Promise<T> => pipe.transform(body, { type: 'body', metatype });
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const DAY = 86_400_000;
/** A day that is over everywhere. */
const D = day(Date.now() - 4 * DAY);
const next = (d: string, n = 1) => day(Date.parse(`${d}T00:00:00Z`) + n * DAY);

(DB_URL ? describe : describe.skip)('LO journeys', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const quiet = { emit: () => undefined, invalidateForUser: () => undefined, write: async () => undefined };
  const workouts = new WorkoutService(prisma, stub(quiet), stub(quiet));
  const scope = new SubCoachScopeService(prisma);
  const coach = new CoachService(prisma, stub(quiet), new ConsentService(prisma, stub(quiet), scope), scope);
  const person = async (role: 'coach' | 'student', coach_id: string | null = null) => {
    const id = randomUUID();
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } });
    return id;
  };
  const post = async (who: string, body: Row, key?: string) => workouts.createWorkout(who, await read(CreateWorkoutDto, body), key);
  const put = async (who: string, id: string, body: Row) => workouts.updateWorkout(who, id, await read(UpdateWorkoutDto, body));
  const run = (o: Row = {}) => ({ exercise_name: 'Outdoor Run', muscle_group: 'cardio', sets_completed: 1, reps_per_set: [], weight_per_set: [], rpe: 6, notes: '3.1 miles, 28 min', duration_seconds: 1680, distance_meters: 4988.97, ...o });
  const body = (date: string, exercises: Row[], o: Row = {}) => ({ date, workout_name: 'Outdoor run, 3.1 miles, 28 min', workout_type: 'cardio', duration_minutes: 28, exercises, ...o });
  afterAll(() => prisma.$disconnect());

  it('an evening run: the client and the coach read the same numbers, the history of Train and the coach page both hold them', async () => {
    const K = await person('coach'); const A = await person('student', K);
    await post(A, body(D, [run()], { started_at: `${D}T18:30:00-08:00` }));
    const [mine] = await workouts.getWorkouts(A);
    const theirs = stub<{ recent_workouts: Row[] }>(await coach.getClientSummary(K, A, undefined, 'coach')).recent_workouts[0];
    const line = stub<{ workouts: Row[] }>(await coach.getClientTimeline(K, A, {}, 'coach')).workouts[0];
    for (const w of [stub<Row>(mine), theirs, line]) {
      expect(JSON.parse(JSON.stringify(w))).toMatchObject({ date: `${D}T00:00:00.000Z`, started_at: `${next(D)}T02:30:00.000Z`, exercises: [{ duration_seconds: 1680, distance_meters: 4988.97, sets_completed: 1, reps_per_set: [] }] });
    }
    // What the coach's phone gets about WHERE that hour was: nothing.
    console.log('COACH KEYS', Object.keys(theirs).sort().join(','), '| ZONE OR OFFSET', JSON.stringify(theirs).match(/zone|offset|-08:00/i));
  });

  it('every hour of the day, every zone: begun on the day it is saved under is kept; begun before midnight and saved under the day it ended', async () => {
    const A = await person('student'); const lost: string[] = []; const past: string[] = [];
    for (const z of ['-12:00', '-10:00', '-08:00', '-05:00', '+00:00', '+05:30', '+11:00', '+13:00', '+14:00']) {
      for (const t of ['00:00', '05:30', '12:00', '18:30', '23:59']) if (!(await post(A, body(D, [run()], { started_at: `${D}T${t}:00${z}` }))).started_at) lost.push(t + z);
      if (!(await post(A, body(next(D), [run()], { started_at: `${D}T23:50:00${z}` }))).started_at) past.push(z);
    }
    console.log('LOST ON ITS DAY', lost, 'LOST OVER MIDNIGHT', past);
    expect(lost).toEqual([]);
  });

  it('no signal: sent two days later, and sent twice', async () => {
    const A = await person('student'); const key = `k-${randomUUID()}`;
    const b = body(D, [run({ duration_seconds: undefined })], { started_at: `${D}T06:10:00-05:00` });
    const one = await post(A, b, key); const two = await post(A, b, key);
    expect(two.id).toBe(one.id); expect(one.started_at).toEqual(new Date(`${D}T11:10:00Z`));
    expect(await workouts.getWorkouts(A)).toHaveLength(1);
    expect(one.exercises[0]).toMatchObject({ duration_seconds: null, distance_meters: 4988.97 });
  });

  it('"I do not know" to both: the run is saved with its day', async () => {
    const A = await person('student');
    const w = await post(A, body(D, [run({ duration_seconds: null, distance_meters: null, notes: '' })], { duration_minutes: undefined, started_at: null }));
    expect(w.exercises[0]).toMatchObject({ duration_seconds: null, distance_meters: null });
  });

  it('moved by one day, the old hour sent along by nobody', async () => {
    const A = await person('student'); const out: Row = {};
    for (const z of ['-08:00', '-05:00', '+01:00']) for (const t of ['05:30', '18:30']) for (const n of [-1, 1]) {
      const w = await post(A, body(D, [run()], { started_at: `${D}T${t}:00${z}` }));
      const u = await put(A, w.id, { date: next(D, n) });
      out[`${t}${z} day ${n}`] = u?.started_at ? 'hour kept' : 'hour gone';
    }
    console.log('MOVED', JSON.stringify(out));
  });

  it('a workout of three exercises with 2, 4 and 1 sets and a run, corrected by version 12 exactly as it sends it', async () => {
    const A = await person('student');
    const plank = { exercise_name: 'Plank', muscle_group: 'core', sets_completed: 2, reps_per_set: [], weight_per_set: [], seconds_per_set: [45, 30], notes: '45 seconds, 30 seconds' };
    const squat = { exercise_name: 'Goblet Squat', muscle_group: 'legs', sets_completed: 4, reps_per_set: [8, 8, 7, 6], weight_per_set: [35, 40, 40, 40] };
    const push = { exercise_name: 'Push Up', muscle_group: 'chest', sets_completed: 1, reps_per_set: [12], weight_per_set: [0] };
    const w = await post(A, body(D, [plank, squat, push, run()], { started_at: `${D}T18:30:00-05:00` }));
    // loggedWorkoutExercises -> completedExercisePayload of 3d1a36f2
    const old = (u: NonNullable<Awaited<ReturnType<typeof put>>> | typeof w, drop?: string) => u.exercises.map((e) => {
      const n = Array.from({ length: e.sets_completed }, (_, i) => ({ weight: e.weight_per_set[i] ?? 0, reps: e.reps_per_set[i] ?? 0 }));
      const sets = e.exercise_name === drop ? n.slice(1) : n;
      return { exercise_name: e.exercise_name, muscle_group: e.muscle_group, sets_completed: sets.length, weight_per_set: sets.map((s) => s.weight), reps_per_set: sets.map((s) => s.reps), notes: e.notes ?? '', rpe: e.rpe ?? undefined, video_url: e.video_url ?? undefined };
    });
    const a = await put(A, w.id, { notes: 'windy', exercises: old(w) });
    const numbers = (u: typeof a) => Object.fromEntries((u?.exercises ?? []).map((e) => [e.exercise_name, [e.sets_completed, e.reps_per_set, e.seconds_per_set, e.duration_seconds, e.distance_meters]]));
    expect(numbers(a)).toEqual({ Plank: [2, [0, 0], [45, 30], null, null], 'Goblet Squat': [4, [8, 8, 7, 6], [], null, null], 'Push Up': [1, [12], [], null, null], 'Outdoor Run': [1, [0], [], 1680, 4988.97] });
    expect(a?.started_at).toEqual(w.started_at);
    const b = await put(A, w.id, { notes: 'windy', exercises: old(a!, 'Plank') });
    console.log('FIRST PLANK (45) TAKEN OUT ON VERSION 12:', JSON.stringify(numbers(b).Plank));
    // The exercise's own page, the next morning.
    for (const name of ['Plank', 'Outdoor Run']) { const h = await workouts.getExerciseHistory(A, { name }); console.log('EXERCISE PAGE', name, JSON.stringify(h)); }
  });
});
