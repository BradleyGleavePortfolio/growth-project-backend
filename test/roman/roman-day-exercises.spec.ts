// ROMAN-DAY-BE: Roman knows every exercise of the client's day, and says so when it sees only a part of it.
// Days from the frozen copy and from the live plan, through the real builder and renderer over the persona double.
import 'reflect-metadata';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import {
  ROMAN_CONTEXT_MAX_QUERIES,
  RomanClientContextService,
} from '../../src/roman/context/roman-client-context.service';
import {
  ROMAN_CONTEXT_HARD_CAP_TOKENS,
  renderClientContext,
} from '../../src/roman/context/roman-client-context.renderer';
import type {
  RomanClientContext,
  RomanCtxSession,
} from '../../src/roman/context/roman-client-context.types';
import { FakeConsentReader } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource, makePersonaDb, NOW, P1 } from './fixtures/roman-personas';

type Row = Record<string, unknown>;
type Copy = 'frozen' | 'live';
/** Read this way so that the file also runs, and fails on what Roman reads, where a day has no count yet. */
type Day = (RomanCtxSession & { exercise_count?: number }) | null | undefined;
const SIZES = [0, 1, 8, 9, 11, 24, 25, 60];
const NEXT_SHORT = 'plan.next_session.exercises.short';
const TODAY_SHORT = 'plan.today_session.exercises.short';

/** The nth exercise: no two are alike, every tenth is timed, each has a cue. */
const move = (n: number, over: Row = {}): Row => ({
  ...{ exercise_external_id: `move-${n}`, order: n, sets: 1 + (n % 5), notes: `Cue ${n}` },
  ...{ reps_or_duration_seconds: 5 + n, unit: n % 10 ? 'reps' : 'seconds', archived_at: null },
  ...over,
});
const moves = (count: number, from = 1) => Array.from({ length: count }, (_, i) => move(from + i));
/** What is no exercise in a frozen copy, and what the coach took out of a live plan (first and last in its order). */
const BROKEN = [null, 'words', { sets: 3 }, { exercise_external_id: 7, sets: 3 }];
const ARCHIVED = [-3, -2, -1, 0, 99].map((n) => move(n, { archived_at: NOW }));

const TODAY = '2026-09-30T20:00:00Z'; // 13:00 in Los Angeles, on the day of NOW
const [NEXT, LATER] = ['2026-10-01T14:00:00Z', '2026-10-02T14:00:00Z'];
function workout(name: string, at: string, rows: unknown[], copy: Copy, over: Row = {}): Row {
  const [frozen, live] = [
    [...BROKEN, ...rows, null],
    [...rows, ...ARCHIVED],
  ];
  return {
    ...{ id: name, client_id: P1, assigned_by_coach_id: 'coach-A', scheduled_for: new Date(at) },
    ...{ completed_at: null, skipped_at: null, post_rpe: null, post_notes: null },
    snapshot: copy === 'live' ? null : { plan_name: name, plan_type: 'x', exercises_json: frozen },
    // Under a frozen copy the coach's plan has moved on: nothing of it is the client's day.
    workout_plan: {
      ...{ name, type: 'x', program: null },
      exercises: copy === 'live' ? live : moves(5, 900),
    },
    ...over,
  };
}
async function roman(assignments: Row[], withoutAi: string[] = []) {
  const db = makePersonaDb();
  db.raw.assignments = assignments;
  db.raw.catalog = moves(130).map((_, i) => ({
    ...{ id: `move-${i + 1}`, slug: `slug-${i + 1}` },
    name: i === 4 ? 'Press < 90 & hold > 2' : `Move ${i + 1}`,
  }));
  const reader = new FakeConsentReader();
  reader.grantAll = true;
  withoutAi.forEach((id) => reader.coachesWithout.add(id));
  const intake = new FakeSafetyIntakeSource();
  const service = new RomanClientContextService(db.prisma, intake, new AiEgressService(reader));
  const bundle = await service.buildFresh({ id: P1, role: 'student' }, NOW);
  const today: Day = bundle.context.plan?.today_session;
  const next: Day = bundle.context.plan?.next_session;
  return { db, ...bundle, today, next };
}
/** What Roman must read of a day: its first eight exercises whole, up to the 24th without the cue. */
const listed = (count: number, from = 1) =>
  moves(Math.min(count, 24), from).map((r, i) => ({
    name: from + i === 5 ? 'Press < 90 & hold > 2' : `Move ${from + i}`,
    sets: r.sets,
    ...(r.unit === 'seconds'
      ? { seconds: r.reps_or_duration_seconds }
      : { reps: r.reps_or_duration_seconds }),
    cue: i < 8 ? r.notes : null,
  }));
/** The line beside the data that says what is not listed; null when there is none. */
const line = (rendered: string) =>
  /^Not every exercise is listed: .*$/m.exec(rendered)?.[0] ?? null;

describe('every exercise of the day', () => {
  const days = SIZES.map((count, i) => [count, SIZES[SIZES.length - 1 - i]]);
  const cases = (['frozen', 'live'] as const).flatMap((copy) =>
    days.map(([a, b]) => [copy, a, b] as const),
  );
  it.each(cases)('%s copy: %i today and %i on the next day', async (copy, a, b) => {
    const other = copy === 'live' ? 'frozen' : 'live';
    const rows = [
      workout('Today', TODAY, moves(a), copy),
      workout('Next', NEXT, moves(b, 61), other),
    ];
    const read = await roman(rows);
    expect(read.today).toMatchObject({ name: 'Today', exercise_count: a, exercises: listed(a) });
    expect(read.next).toMatchObject({ name: 'Next', exercise_count: b, exercises: listed(b, 61) });
    // The line is there only when a day lists fewer than it has, and names that day's own numbers.
    const told = line(read.rendered);
    expect(told === null).toBe(a <= 24 && b <= 24);
    if (a > 24)
      expect(told).toContain(`today_session has ${a} exercises, only the first 24 are listed`);
    if (b > 24)
      expect(told).toContain(`next_session has ${b} exercises, only the first 24 are listed`);
    if (told) expect(told).toMatch(/say that you see only part .* Train .* never guess/);
    expect(told ?? '').not.toContain(a > 24 ? 'next_session' : 'today_session');
    // One read of the coming days and one of the names, as before.
    expect(read.query_count).toBeLessThanOrEqual(ROMAN_CONTEXT_MAX_QUERIES);
    const asked = (call: string) => read.db.calls.filter((c) => c === call).length;
    expect(asked('clientWorkoutAssignment.findMany')).toBe(2);
    expect(asked('exerciseCatalogItem.findMany')).toBe(1);
    // A name can close nothing: the block has its own two tags and no other.
    expect(read.rendered.match(/[<>&]/g)).toHaveLength(4);
  });

  it('a row as Roman reads it: so many reps or so many seconds, always one of the two', async () => {
    const pair = { superset_group_id: 'A', sets: 4, notes: null };
    const rows = [
      move(1, { sets: 3, reps_or_duration_seconds: 10, notes: 'Chest tall' }),
      move(2, { sets: 3, reps_or_duration_seconds: 40, unit: 'seconds', notes: null }),
      move(3, { ...pair, reps_or_duration_seconds: 12 }),
      move(4, { ...pair, reps_or_duration_seconds: 30, unit: 'seconds' }),
    ];
    const read = [
      '{"name":"Move 1","sets":3,"reps":10,"cue":"Chest tall"}',
      '{"name":"Move 2","sets":3,"seconds":40,"cue":null}',
      '{"name":"Move 3","sets":4,"reps":12,"cue":null}',
      '{"name":"Move 4","sets":4,"seconds":30,"cue":null}',
    ];
    for (const copy of ['frozen', 'live'] as const) {
      const { rendered } = await roman([workout('T', TODAY, rows, copy)]);
      expect(rendered).toContain(`"exercises":[${read.join()}]`);
      expect(rendered).not.toMatch(/reps_or_duration_seconds|superset/);
    }
    // Frozen before units: the note says seconds, or it is reps. Without a number it is 0, as before.
    const old = [
      move(6, { sets: 2, unit: undefined, notes: 'SECONDS. Hold' }),
      move(7, { sets: 2, unit: undefined, reps_or_duration_seconds: undefined, notes: null }),
    ];
    const { rendered } = await roman([workout('T', TODAY, old, 'frozen')]);
    expect(rendered).toContain(
      '[{"name":"Move 6","sets":2,"seconds":11,"cue":"SECONDS. Hold"},{"name":"Move 7","sets":2,"reps":0,"cue":null}]',
    );
  });

  it('an earlier coach without a grant: every name and the count, no cue', async () => {
    const theirs = { assigned_by_coach_id: 'coach-B' };
    const { today } = await roman([workout('T', TODAY, moves(11), 'live', theirs)], ['coach-B']);
    expect(today).toMatchObject({ name: 'Workout', exercise_count: 11 });
    expect(today?.exercises).toEqual(listed(11).map((e) => ({ ...e, cue: null })));
  });

  it('an exercise no list knows is still one of the day, in its place', async () => {
    const rows = [...moves(9), move(10, { exercise_external_id: 'nobody-knows-it' }), move(11)];
    const { today } = await roman([workout('T', TODAY, rows, 'frozen')]);
    expect(today?.exercise_count).toBe(11);
    expect(today?.exercises.slice(8).map((e) => e.name)).toEqual(['Move 9', 'Exercise', 'Move 11']);
  });

  it('a workout the client left out or has done is neither the workout of today nor the next one', async () => {
    const [left, done] = [{ skipped_at: NOW }, { completed_at: NOW }];
    const rows = [
      workout('Today, done', TODAY, moves(3), 'frozen', done),
      workout('Today, left out', TODAY, moves(3), 'frozen', left),
      workout('Next, done', NEXT, moves(3), 'frozen', done),
      workout('Next, left out', NEXT, moves(3), 'frozen', left),
      workout('Friday', LATER, moves(3), 'frozen'),
    ];
    const { context, today, next } = await roman(rows);
    expect([today, next?.name]).toEqual([null, 'Friday']);
    expect(context.plan?.adherence_14d).toEqual({ completed: 1, scheduled: 2 });
    const open = workout('Tonight', '2026-10-01T01:00:00Z', moves(3), 'frozen');
    expect((await roman([...rows, open])).today?.name).toBe('Tonight');
  });
});

describe('what is left out when the block is full', () => {
  /** The client's block with the coach's guidelines drawn out until it holds this many tokens. */
  function filled(ctx: RomanClientContext, tokens: number): RomanClientContext {
    const full = structuredClone(ctx);
    full.coach.guidelines = '';
    const room = tokens * 4 - renderClientContext(full).rendered.length;
    full.coach.guidelines = 'x'.repeat(room);
    return full;
  }
  const both = (a: number, b: number) =>
    roman([
      workout('Today', TODAY, moves(a), 'frozen'),
      workout('Next', NEXT, moves(b, 61), 'live'),
    ]);

  it.each([
    [9, 9],
    [24, 8],
    [60, 8],
  ])(
    'at 3,400 tokens a next day of %i lists %i, and nothing else of the client goes',
    async (count, kept) => {
      const before = filled((await both(8, 8)).context, 3400);
      expect(renderClientContext(before)).toMatchObject({ estimated_tokens: 3400 });
      const after = structuredClone(before);
      const { next } = await both(8, count);
      if (after.plan && next) after.plan.next_session = next;
      const { context, rendered } = renderClientContext(after);
      expect(context.data_quality.truncated).toEqual(kept < count ? [NEXT_SHORT] : []);
      expect(context.plan?.next_session).toEqual({ ...next, exercises: listed(kept, 61) });
      const told = `next_session has ${count} exercises, only the first ${kept} are listed`;
      expect(line(rendered)?.includes(told) ?? false).toBe(kept < count);
      const rest = (c: RomanClientContext) => ({ ...c, data_quality: null, plan: null });
      expect(rest(context)).toEqual(rest(after));
      expect(context.plan?.today_session).toEqual(before.plan?.today_session);
    },
  );

  /** A client whose block with two days of eight holds so many tokens, given days of these lengths. */
  const given = async (tokens: number, a: number, b: number) => {
    const { plan } = (await both(a, b)).context;
    return renderClientContext({ ...filled((await both(8, 8)).context, tokens), plan });
  };

  it.each([
    [8, 9],
    [8, 11],
    [8, 12],
    [8, 13],
    [9, 8],
    [11, 8],
    [12, 8],
    [13, 8],
  ])(
    'a full block names all %i of today and all %i of the next day: shorter than to say that some are missing',
    async (a, b) => {
      const { context, rendered } = await given(3500, a, b);
      expect(context.plan?.today_session?.exercises).toEqual(listed(a));
      expect(context.plan?.next_session?.exercises).toEqual(listed(b, 61));
      expect(context.data_quality.truncated).toEqual(['wearables.days']);
      expect(line(rendered)).toBeNull();
    },
  );

  it.each([
    [14, 8, TODAY_SHORT],
    [8, 14, NEXT_SHORT],
  ])(
    'a full block takes a day of fourteen back to eight: %i today, %i on the next day',
    async (a, b, cut) => {
      const { context } = await given(3460, a, b);
      expect(context.data_quality.truncated).toEqual([cut, 'wearables.days']);
      expect(context.plan?.today_session?.exercises).toEqual(listed(8));
      expect(context.plan?.next_session?.exercises).toEqual(listed(8, 61));
    },
  );

  it.each([
    [3400, 24, 8, 8, 8, [TODAY_SHORT]],
    [3400, 60, 8, 8, 8, [TODAY_SHORT]],
    [3380, 60, 60, 8, 8, [NEXT_SHORT, TODAY_SHORT]],
    // The next day goes first: where that is enough, today keeps its 24.
    [3200, 24, 24, 24, 8, [NEXT_SHORT]],
  ])(
    'at %i tokens, %i today and %i on the next day: %i and %i are named, and no older part goes',
    async (tokens, a, b, today, next, cut) => {
      const { context, rendered, estimated_tokens } = await given(tokens, a, b);
      expect(context.data_quality.truncated).toEqual(cut);
      expect(estimated_tokens).toBeLessThanOrEqual(ROMAN_CONTEXT_HARD_CAP_TOKENS);
      const [first, second]: Day[] = [context.plan?.today_session, context.plan?.next_session];
      expect(first).toMatchObject({ exercise_count: a, exercises: listed(a).slice(0, today) });
      expect(second).toMatchObject({ exercise_count: b, exercises: listed(b, 61).slice(0, next) });
      if (today < a)
        expect(line(rendered)).toContain(`today_session has ${a} exercises, only the first 8`);
      if (next < b)
        expect(line(rendered)).toContain(`next_session has ${b} exercises, only the first 8`);
    },
  );

  it("near the end today keeps its names and gives up its cues, and only the next day's list goes", async () => {
    const { context: day } = await both(30, 30);
    /** The block at the first length of injuries, which nothing shortens before the exercises, that needs this step. */
    const at = (step: string) => {
      const ctx = structuredClone(day);
      for (let characters = 5000; characters < 14_000; characters += 50) {
        ctx.profile.injuries = ['z'.repeat(characters)];
        const block = renderClientContext(ctx);
        if (block.context.data_quality.truncated.slice(-1)[0] === step) return block;
      }
      throw new Error(`no block ends with ${step}`);
    };
    const short = at('plan.session_exercises.short');
    const [today, next]: Day[] = [
      short.context.plan?.today_session,
      short.context.plan?.next_session,
    ];
    expect(short.context.data_quality.truncated.slice(-2)).toEqual([
      'meal_plan',
      'plan.session_exercises.short',
    ]);
    expect(today).toMatchObject({ exercise_count: 30 });
    expect(today?.exercises).toEqual(listed(8).map((e) => ({ ...e, cue: null })));
    expect(next).toMatchObject({ exercise_count: 30, exercises: [] });
    expect(line(short.rendered)).toMatch(
      /today_session has 30 exercises, only the first 8 are listed/,
    );
    expect(line(short.rendered)).toMatch(/next_session has 30 exercises, none are listed/);
    // Still too much: the last step empties today's list too, and the count stays.
    const empty = at('plan.session_exercises');
    expect(empty.context.plan?.today_session).toMatchObject({ exercise_count: 30, exercises: [] });
    expect(line(empty.rendered)).toMatch(/today_session has 30 exercises, none are listed/);
    expect(empty.estimated_tokens).toBeLessThanOrEqual(ROMAN_CONTEXT_HARD_CAP_TOKENS);
  });
});
