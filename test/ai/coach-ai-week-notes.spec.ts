/**
 * AI-WEEK-NOTE-BE (owner list item 29, ALM-D124 Option 1, #ALM-E131): the
 * "Week notes (optional)" box on an AI workout draft reaches the client.
 *
 * At approve of a WORKOUT_PROGRAM draft the server copies each week's note
 * into every assignment it makes for that week's days, as the coach's day
 * note (ClientWorkoutAssignment.client_note) the client's Train day already
 * leads with. The note follows the coach day-note route's own rules
 * (PATCH /assignments/:id, UpdateAssignmentDto.client_note): at most
 * COACH_TEXT_MAX characters as sent, trimmed, blank is none. A note that route
 * would refuse is not written, and approve still goes through.
 *
 * The real WorkoutBuilderService writes the assignments here, over an
 * in-memory store whose transaction rolls back on a throw, so these tests
 * read the rows the client would read.
 */
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../../src/ai/coach/coach-ai-state.service';
import type { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import type { ClientContextService } from '../../src/ai/context/client-context.service';
import type { MealPlansService } from '../../src/meal-plans/meal-plans.service';
import type { PrismaService } from '../../src/prisma.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { COACH_TEXT_MAX } from '../../src/workout-builder/workout-builder.dto';
import { fakeOf } from '../ai-egress/ai-egress.fakes';

type Row = Record<string, any>;

const ex = [
  { exercise_external_id: 'bench', name: 'Bench', order: 1, sets: 4, reps_or_duration_seconds: 8 },
];
// Days out of week order on purpose: a day's week is its own `week`, not its place in the list.
const DAYS = [
  { week: 1, day: 1, name: 'Upper', type: 'strength', exercises: ex },
  { week: 2, day: 1, name: 'Upper', type: 'strength', exercises: ex },
  { week: 1, day: 3, name: 'Lower', type: 'strength', exercises: ex },
  { week: 2, day: 3, name: 'Lower', type: 'strength', exercises: ex },
];
const program = (extra: Row = {}): Row => ({
  summary: 'Strength block',
  weeks: 2,
  days_per_week: 2,
  days: DAYS,
  coach_notes: '',
  ...extra,
});

function world(generatedPayload: Row, type = 'WORKOUT_PROGRAM') {
  const drafts: Row[] = [
    {
      id: 'd1',
      coachId: 'coach1',
      clientId: 'client1',
      type,
      status: 'DRAFT',
      generatedPayload,
      approvedAsId: null,
      createdAt: new Date(),
    },
  ];
  const assignments: Row[] = [];
  const created: Row[] = [];
  let failSnapshotAt = 0;
  let snapshots = 0;
  const db: Row = {
    $executeRaw: async () => 1,
    aIDraft: {
      findUnique: async ({ where }: Row) => drafts.find((d) => d.id === where.id) ?? null,
      update: async ({ where, data }: Row) => {
        const d = drafts.find((x) => x.id === where.id);
        if (!d) throw new Error('not found');
        Object.assign(d, data);
        return { ...d };
      },
      updateMany: async ({ where, data }: Row) => {
        const hit = drafts.filter(
          (d) =>
            d.id === where.id &&
            (where.coachId === undefined || d.coachId === where.coachId) &&
            (where.status === undefined || d.status === where.status) &&
            (where.approvedAsId === undefined || (d.approvedAsId ?? null) === where.approvedAsId),
        );
        hit.forEach((d) => Object.assign(d, data));
        return { count: hit.length };
      },
    },
    clientWorkoutAssignment: {
      create: async ({ data }: Row) => {
        created.push(data);
        const row = { id: `cwa-${created.length}`, client_note: null, ...data };
        assignments.push(row);
        return row;
      },
    },
    workoutPlan: {
      findUnique: async ({ where }: Row) => ({
        id: where.id,
        name: 'Day',
        type: 'strength',
        version: 1,
        exercises: [],
      }),
    },
    clientWorkoutAssignmentSnapshot: {
      findUnique: async () => null,
      create: async ({ data }: Row) => {
        snapshots += 1;
        if (failSnapshotAt && snapshots === failSnapshotAt) throw new Error('db down');
        return data;
      },
    },
    notificationPreferences: { findUnique: async () => null },
    coachProfile: { findUnique: async () => null },
    coachingSession: { findUnique: async () => null },
    user: { findUnique: async () => null },
  };
  // One transaction: what it wrote is gone again when it throws.
  const limits: unknown[] = [];
  db.$transaction = async (fn: (tx: unknown) => Promise<unknown>, given?: unknown) => {
    limits.push(given);
    const savedDrafts = drafts.map((d) => ({ ...d }));
    const mark = assignments.length;
    try {
      return await fn(db);
    } catch (err) {
      assignments.splice(mark);
      drafts.forEach((d, i) => Object.assign(d, savedDrafts[i]));
      throw err;
    }
  };

  const prisma = fakeOf<PrismaService>(db);
  const workouts = new WorkoutBuilderService(prisma);
  let plan = 0;
  const planWeek = new Map<string, number>();
  const createPlan = jest.spyOn(workouts, 'createPlan').mockImplementation(async () => {
    const id = `wp-${++plan}`;
    // Plans are made before the approve transaction, so a retry makes the days' plans again.
    const days = (drafts[0].generatedPayload as Row).days as Row[];
    planWeek.set(id, days[(plan - 1) % days.length].week);
    return { id } as never;
  });
  jest.spyOn(workouts, 'setExercises').mockResolvedValue([] as never);
  jest.spyOn(workouts, 'assertCanAccessClient').mockResolvedValue(undefined as never);
  const notify = jest.spyOn(workouts, 'notifyProgramAssigned').mockImplementation(() => undefined);
  const mealPlans = { createForClient: jest.fn().mockResolvedValue({ id: 'mp-1' }) };
  const svc = new CoachAIService(
    prisma,
    fakeOf<CoachAIStateService>({ isReady: () => true }),
    fakeOf<AnthropicAdapter>({}),
    fakeOf<ClientContextService>({}),
    fakeOf<MealPlansService>(mealPlans),
    workouts,
  );
  /** [week of the day, the note the client reads] for every assignment, in write order. */
  const notesByWeek = () =>
    assignments.map((a) => [planWeek.get(a.workout_plan_id), a.client_note]);
  return {
    svc,
    drafts,
    assignments,
    created,
    limits,
    createPlan,
    notify,
    mealPlans,
    notesByWeek,
    failSnapshotOnce: (n: number) => {
      failSnapshotAt = n;
      snapshots = 0;
    },
  };
}

describe("AI-WEEK-NOTE-BE approve copies the week note into that week's workouts", () => {
  it('writes the week 1 note on every week 1 day and the week 2 note on every week 2 day', async () => {
    const w = world(
      program({
        week_notes: [
          { week: 1, notes: 'Go easy, learn the moves' },
          { week: 2, notes: 'Add a set to each lift' },
        ],
      }),
    );
    const approved: Row = await w.svc.approveDraft('coach1', 'd1');
    expect(approved.status).toBe('APPROVED');
    expect(approved.assigned_count).toBe(4);
    expect(w.notesByWeek()).toEqual([
      [1, 'Go easy, learn the moves'],
      [2, 'Add a set to each lift'],
      [1, 'Go easy, learn the moves'],
      [2, 'Add a set to each lift'],
    ]);
    expect(w.notify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no note', []],
    ['an empty note', [{ week: 2, notes: '' }]],
    ['a whitespace-only note', [{ week: 2, notes: '   \n\t ' }]],
    ['a note that is not text', [{ week: 2, notes: 42 }]],
  ])('a week with %s leaves its days without a note', async (_label, week2) => {
    const w = world(program({ week_notes: [{ week: 1, notes: 'Week one' }, ...week2] }));
    await w.svc.approveDraft('coach1', 'd1');
    expect(w.notesByWeek()).toEqual([
      [1, 'Week one'],
      [2, null],
      [1, 'Week one'],
      [2, null],
    ]);
  });

  it('the calendar is written with the limits of the other two program paths, not the default 5 seconds', async () => {
    const w = world(program());
    await w.svc.approveDraft('coach1', 'd1');
    expect(w.limits).toEqual([{ maxWait: 10_000, timeout: 30_000 }]);
  });

  it('trims a note as the coach day-note route does', async () => {
    const w = world(program({ week_notes: [{ week: 1, notes: '  Easy pace this week \n' }] }));
    await w.svc.approveDraft('coach1', 'd1');
    expect(w.notesByWeek()).toEqual([
      [1, 'Easy pace this week'],
      [2, null],
      [1, 'Easy pace this week'],
      [2, null],
    ]);
  });

  it('a note at the day-note limit is written whole', async () => {
    const long = 'x'.repeat(COACH_TEXT_MAX);
    const w = world(program({ week_notes: [{ week: 1, notes: long }] }));
    await w.svc.approveDraft('coach1', 'd1');
    expect(w.notesByWeek()).toEqual([
      [1, long],
      [2, null],
      [1, long],
      [2, null],
    ]);
  });

  it.each([
    ['one character over', 'x'.repeat(COACH_TEXT_MAX + 1)],
    [
      'over only with its spaces (the route counts the note as sent)',
      ` ${'x'.repeat(COACH_TEXT_MAX)}`,
    ],
  ])(
    'a note the day-note route would refuse (%s) is not written, and approve still assigns the program',
    async (_label, note) => {
      const w = world(
        program({
          week_notes: [
            { week: 1, notes: note },
            { week: 2, notes: 'Week two' },
          ],
        }),
      );
      const approved: Row = await w.svc.approveDraft('coach1', 'd1');
      expect(approved.status).toBe('APPROVED');
      expect(approved.assigned_count).toBe(4);
      expect(w.notesByWeek()).toEqual([
        [1, null],
        [2, 'Week two'],
        [1, null],
        [2, 'Week two'],
      ]);
    },
  );

  it('a second approve (double tap) replays the result and writes no note again', async () => {
    const w = world(program({ week_notes: [{ week: 1, notes: 'Week one' }] }));
    const first: Row = await w.svc.approveDraft('coach1', 'd1');
    const second: Row = await w.svc.approveDraft('coach1', 'd1');
    expect(second.assigned_count).toBe(first.assigned_count);
    expect(second.approvedAsId).toBe(first.approvedAsId);
    expect(w.assignments).toHaveLength(4);
    expect(w.notesByWeek()).toEqual([
      [1, 'Week one'],
      [2, null],
      [1, 'Week one'],
      [2, null],
    ]);
  });

  it('a failed approve leaves no note behind, and the retry writes each note once', async () => {
    const w = world(
      program({
        week_notes: [
          { week: 1, notes: 'Week one' },
          { week: 2, notes: 'Week two' },
        ],
      }),
    );
    w.failSnapshotOnce(3);
    await expect(w.svc.approveDraft('coach1', 'd1')).rejects.toThrow('db down');
    expect(w.assignments).toEqual([]);
    expect(w.drafts[0].status).toBe('DRAFT');
    const retried: Row = await w.svc.approveDraft('coach1', 'd1');
    expect(retried.assigned_count).toBe(4);
    expect(w.assignments).toHaveLength(4);
    expect(w.assignments.map((a) => a.client_note)).toEqual([
      'Week one',
      'Week two',
      'Week one',
      'Week two',
    ]);
  });

  it('an old draft with no week notes approves exactly as today', async () => {
    const w = world(program());
    const approved: Row = await w.svc.approveDraft('coach1', 'd1');
    expect(approved.assigned_count).toBe(4);
    expect(w.notesByWeek()).toEqual([
      [1, null],
      [2, null],
      [1, null],
      [2, null],
    ]);
    // The assignment write itself is unchanged: no note field at all.
    for (const data of w.created) {
      expect(Object.keys(data).sort()).toEqual([
        'assigned_by_coach_id',
        'client_id',
        'scheduled_for',
        'scheduled_time',
        'workout_plan_id',
      ]);
    }
  });

  it("reads the week notes today's App Store app saved inside its weeks list", async () => {
    // Today's app saves its whole screen view: `weeks` becomes a list of { week, notes, days }.
    const w = world(
      program({
        weeks: [
          { week: 1, notes: ' Week one from the old app ', days: [] },
          { week: 2, notes: null, days: [] },
        ],
      }),
    );
    await w.svc.approveDraft('coach1', 'd1');
    expect(w.notesByWeek()).toEqual([
      [1, 'Week one from the old app'],
      [2, null],
      [1, 'Week one from the old app'],
      [2, null],
    ]);
  });

  it('a weeks list saved after week_notes wins (the new app always replaces that list when it saves)', async () => {
    const w = world(
      program({
        week_notes: [{ week: 1, notes: 'Saved by the new app' }],
        weeks: [{ week: 1, notes: 'Saved later by the old app', days: [] }],
      }),
    );
    await w.svc.approveDraft('coach1', 'd1');
    expect(w.notesByWeek()).toEqual([
      [1, 'Saved later by the old app'],
      [2, null],
      [1, 'Saved later by the old app'],
      [2, null],
    ]);
  });

  it('a meal plan draft carrying week notes approves exactly as today', async () => {
    const days = [
      { day: 1, meals: [], daily_totals: { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 } },
    ];
    const w = world(
      {
        summary: 'Cut plan',
        days,
        coach_notes: 'Swap if needed',
        week_notes: [{ week: 1, notes: 'Week one' }],
      },
      'MEAL_PLAN',
    );
    const approved: Row = await w.svc.approveDraft('coach1', 'd1');
    expect(approved.status).toBe('APPROVED');
    expect(approved.approvedAsId).toBe('mp-1');
    expect(w.mealPlans.createForClient).toHaveBeenCalledWith('coach1', 'client1', {
      title: 'Cut plan',
      notes: 'Swap if needed',
      items: [{ name: 'AI meal plan (no items materialized)' }],
      days,
    });
    expect(w.assignments).toEqual([]);
    expect(w.createPlan).not.toHaveBeenCalled();
  });

  it('an insight draft carrying week notes approves exactly as today', async () => {
    const w = world(
      { summary: 'Steady week', week_notes: [{ week: 1, notes: 'Week one' }] },
      'INSIGHT',
    );
    const approved: Row = await w.svc.approveDraft('coach1', 'd1');
    expect(approved.status).toBe('APPROVED');
    expect(approved.approvedAsId).toBeNull();
    expect(approved.generatedPayload).toEqual({
      summary: 'Steady week',
      week_notes: [{ week: 1, notes: 'Week one' }],
    });
    expect(w.assignments).toEqual([]);
    expect(w.mealPlans.createForClient).not.toHaveBeenCalled();
  });
});
