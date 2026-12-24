import { CoachService } from '../src/coach/coach.service';
import { stub } from './utils/trial-fakes';

// LS lens, round 1 (C1): one finish has one rating and one note. A day that was trained twice (two
// phones, or again while the first finish still waits for signal) leaves two workouts that name it;
// the server refuses the second finish, so what is stored was said about one of them.
const workout = (id: string) => ({
  id,
  workout_name: 'Lower A',
  exercises: [{ id: `${id}-set`, plan_assignment_id: 'day' }],
  comments: [],
});

it('a day trained twice: the words of its one finish do not stand on both workouts', async () => {
  const none = { findMany: async () => [], findFirst: async () => null };
  const day = {
    id: 'day',
    client_id: 'jordan',
    post_rpe: 9,
    post_notes: 'Knee hurt, stopped early.',
  };
  const prisma = {
    user: {
      findFirst: async () => ({ id: 'jordan', coach_id: 'sam', name: 'Jordan', profile: null }),
    },
    loggedFoodEntry: none,
    weightLog: none,
    coachAlert: none,
    workoutSession: { findMany: async () => [workout('second'), workout('first')] },
    clientWorkoutAssignment: { findMany: async () => [day] },
  };
  const service = new CoachService(stub(prisma), stub({ write: async () => undefined }));
  const answer = await service.getClientSummary('sam', 'jordan', undefined, 'coach');
  const { recent_workouts } = stub<{ recent_workouts: Array<{ id: string; post_notes: unknown }> }>(
    answer,
  );
  expect(recent_workouts.filter((w) => w.post_notes !== null).map((w) => w.id)).not.toEqual([
    'second',
    'first',
  ]);
});
