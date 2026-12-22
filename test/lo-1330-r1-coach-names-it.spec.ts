/**
 * LO round 1 on #1330. Red at 5b2d0d89, green on main 865c8463.
 *
 * The multi-week builder takes the coach's focus and notes. The model is told to
 * use an advanced exercise when the coach asks for it by name, and does. The
 * level check then swaps it out, because it looks for the exact letters of the
 * model's name ("muscle-up") in notes from which every hyphen was taken away
 * ("include muscle ups"), and because it wants a word like "include" next to it.
 */
import { CoachAIService } from '../src/ai/coach/coach-ai.service';
import type { WorkoutContextService } from '../src/ai/context/workout-context.service';
import { fakeOf, withTx } from './ai-egress/ai-egress.fakes';

/** "Muscle-Ups" and "Muscle Up" are one name. */
const plain = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .replace(/s$/, '');

/** One program for a client whose level is intermediate; the model writes one day with `name`. */
async function program(name: string, input: { focus?: string; notes?: string }) {
  const row = { exercise_external_id: name.toLowerCase().replace(/\s/g, '-'), name, order: 1 };
  const count = { sets: 3, reps_or_duration_seconds: 5, weight_lbs: null, rest_seconds: 120 };
  const exercises = [{ ...row, ...count, notes: null }];
  const day = { week: 1, day: 1, name: 'Day', type: 'strength', exercises };
  const data = { summary: 'Block', weeks: 1, days_per_week: 1, coach_notes: 'Go.', days: [day] };
  const context = {
    identity: { first_name: 'Jane' },
    profile: { workout_experience: 'intermediate', injuries: [], equipment_access: [] },
    recent_workout_assignments: [],
    coach: { has_coach: true },
    prescribed: { calories: null, protein_g: null },
  };
  const answer = { data, tokensIn: 1, tokensOut: 1, modelUsed: 'm', latencyMs: 1 };
  const svc = new CoachAIService(
    fakeOf(withTx({ aIDraft: { create: jest.fn(async () => ({ id: 'draft-1' })) } })),
    fakeOf({ isReady: () => true }),
    fakeOf({ completeStructured: jest.fn(async () => answer) }),
    fakeOf({ build: jest.fn(async () => context) }),
    fakeOf({}),
    fakeOf({ assertCanAccessClient: jest.fn(async () => undefined) }),
    undefined,
    fakeOf<WorkoutContextService>({ build: jest.fn(async () => null) }),
  );
  const { payload } = await svc.generateWorkoutProgram('coach1', {
    clientId: 'client1',
    weeks: 1,
    daysPerWeek: 1,
    ...input,
  });
  const names = payload.days[0].exercises.map((e) => plain(e.name));
  return { names, coachNotes: payload.coach_notes };
}

describe('the multi-week builder keeps an exercise the coach asked for by name', () => {
  it.each([
    ['Muscle-Up', 'Include muscle-ups.'],
    ['Handstand Push-Up', 'Include handstand push-ups.'],
    ['Weighted Pull-Up', 'Include weighted pull-ups on day 1.'],
    ['Toes-to-Bar', 'Include toes-to-bar.'],
  ])('the model writes %s with a hyphen, the coach wrote "%s"', async (name, notes) => {
    const out = await program(name, { notes });
    expect(out.names).toEqual([plain(name)]);
    expect(out.coachNotes).not.toContain('only a coach picks');
  });

  it.each([
    ['Weighted Pull Up', { notes: 'Weighted pull ups and dips first, then rows.' }],
    ['Power Clean', { notes: 'Start day 1 with power cleans.' }],
    ['Muscle Up', { focus: 'muscle up progression' }],
  ])('%s is named, with no word like "include" next to it', async (name, input) => {
    const out = await program(name, input);
    expect(out.names).toEqual([plain(name)]);
    expect(out.coachNotes).not.toContain('only a coach picks');
  });
});
