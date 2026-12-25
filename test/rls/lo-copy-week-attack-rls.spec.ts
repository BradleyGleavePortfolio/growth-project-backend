/* Review attack, never merged: one coach with a twelve-week program and forty clients on it. */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const say = (name: string, what: unknown) =>
  process.stdout.write(`\nLOOK ${name}: ${JSON.stringify(what)}\n`);

(DB_URL ? describe : describe.skip)('LO attack', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const library = new ProgramLibraryService(prisma, builder, new ProgramDeliveryService(prisma), scope);
  const autosave = new WorkoutBuilderAutosaveService(
    prisma,
    builder,
    stub({ capture: () => undefined }),
    scope,
  );
  const [KIM, TEAM]: string[] = [randomUUID(), randomUUID()];
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = [KIM, TEAM].includes(id) ? ('coach' as const) : ('student' as const);
    await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id },
    });
    return id;
  };
  const code = async (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: { getStatus?: () => number; getResponse?: () => unknown; code?: string; message?: string }) => {
        const r = e.getResponse?.() as { code?: string; error?: string; message?: string } | undefined;
        return e.getStatus
          ? `${e.getStatus()} ${r?.code ?? r?.error ?? r?.message ?? ''}`
          : `500 ${e.code ?? ''} ${String(e.message).slice(-160).replace(/\s+/g, ' ')}`;
      },
    );
  const daysOf = (program_id: string) =>
    prisma.workoutPlan.findMany({
      where: { program_id, archived_at: null },
      orderBy: [{ week_index: 'asc' }, { day_index: 'asc' }],
      include: { exercises: { where: { archived_at: null }, orderBy: { order: 'asc' } } },
    });
  type Days = Awaited<ReturnType<typeof daysOf>>;
  const at = async (program_id: string, week_index: number, day_index: number) =>
    (await prisma.workoutPlan.findFirstOrThrow({ where: { program_id, week_index, day_index, archived_at: null } })).id;
  /** All a coach can see of a day but its ids, clocks and place; a superset as the places it joins. */
  const text = (d: Days[number], place = true) => ({
    ...(place ? { at: `${d.week_index}:${d.day_index}`, name: d.name } : {}),
    type: d.type,
    minutes: d.duration_estimate_minutes,
    note: d.day_note,
    exercises: d.exercises.map(({ id: _i, workout_plan_id: _p, superset_group_id: g, ...e }) => ({
      ...e,
      created_at: undefined,
      updated_at: undefined,
      with: d.exercises.filter((x) => g && x.superset_group_id === g).map((x) => x.order),
    })),
  });
  const grid = async (id: string) => (await daysOf(id)).map((d) => ({ id: d.id, ...text(d) }));
  const versionOf = async (id: string) =>
    (await prisma.workoutProgram.findUniqueOrThrow({ where: { id } })).version;
  const ROWS = [
    { exercise_external_id: 'seed:legs-001', order: 1, sets: 4, reps_or_duration_seconds: 8, weight_lbs: 185.5, rest_seconds: 0, superset_group_id: 'a', notes: 'Slow.', alternative_external_ids: ['seed:legs-002', 'plank'] },
    { exercise_external_id: 'seed:legs-002', order: 2, sets: 4, reps_or_duration_seconds: 12, superset_group_id: 'a' },
    { exercise_external_id: 'plank', order: 3, sets: 3, reps_or_duration_seconds: 45, unit: 'seconds' as const, notes: 'Hold.' },
    { exercise_external_id: 'seed:legs-003', order: 7, sets: 2, reps_or_duration_seconds: 20, superset_group_id: 'b', rest_seconds: 90 },
    { exercise_external_id: 'seed:legs-001', order: 9, sets: 2, reps_or_duration_seconds: 20, superset_group_id: 'b' },
  ];
  const auto = async (planId: string, ops: object[]) => {
    const plan = await prisma.workoutPlan.findUniqueOrThrow({ where: { id: planId } });
    const head = String(plan.head_revision_id);
    const rev = await prisma.workoutPlanRevision.findUniqueOrThrow({ where: { id: head } });
    return () =>
      autosave.applyAutosave(planId, { userId: KIM }, {
        base_revision_index: rev.revision_index,
        lock_token: computeLockToken(planId, plan.version, head),
        cause: 'autosave',
        ops,
      });
  };
  const program = async (weeks: number, who = KIM) => {
    const { id } = await library.createProgram(who, { name: 'Strength base', weeks, days_per_week: 4 }, randomUUID());
    return id;
  };
  const put = async (id: string, w: number, d: number, name?: string, rows: object[] = ROWS, who = KIM) => {
    await library.setDay(who, id, w, d, { source: 'blank', ...(name && { name }) }, randomUUID());
    const plan = await at(id, w, d);
    if (rows.length > 0) await builder.setExercises(KIM, plan, rows as never);
    return plan;
  };
  const copy = (id: string, into: number[], if_filled: 'replace' | 'keep' = 'replace', week = 0, who = KIM, key: string = randomUUID()) =>
    library.copyWeek(who, id, week, { into, if_filled }, key);
  const waiting = async (n: number) => {
    for (let i = 0; i < 200; i += 1) {
      const [{ now }] = await prisma.$queryRaw<{ now: number }[]>`
        SELECT count(*)::int AS now FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (now >= n) return;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error(`fewer than ${n} wait`);
  };
  const inOrder = async <A, B>(planId: string, first: () => Promise<A>, second: () => Promise<B>) => {
    const run = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "WorkoutPlan" WHERE "id" = ${planId} FOR UPDATE`;
        const one = first();
        await waiting(1);
        const two = second();
        await waiting(2);
        return { one, two };
      },
      { timeout: 30_000 },
    );
    return [await run.one, await run.two] as const;
  };

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET ??= 'copy-week-live-test-0123456789abcdef';
    await person(null, KIM);
    await person(KIM, TEAM);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: KIM, sub_coach_id: TEAM } });
  });
  afterAll(() => prisma.$disconnect());

  it('A. the whole journey of one coach with twelve weeks and forty clients', async () => {
    const id = await program(12);
    // Week 1: two days called after their place, one with a name, one with nothing in it; days 3, 5 and 7 rest.
    const d1 = await put(id, 0, 0);
    await (await auto(d1, [{ op: 'plan_meta', meta: { day_note: 'Bring a towel.', duration_estimate_minutes: 50, type: 'cardio' } }]))();
    await put(id, 0, 1, 'Heavy legs');
    await put(id, 0, 3);
    await put(id, 0, 5, 'Walk', []);
    // Week 5 has two own workouts, one of them on a day week 1 rests; week 8 is filled as week 1 is.
    await put(id, 4, 1, 'Own pull');
    const sunday = await put(id, 4, 6, 'Sunday run');
    for (const d of [0, 1, 3, 5]) await put(id, 7, d, `Own ${d}`);
    const clients: string[] = [];
    for (let i = 0; i < 40; i += 1) clients.push(await person(KIM));
    const given = await library.bulkAssign(KIM, id, { client_ids: clients, start_date: '2027-01-04' }, randomUUID());
    expect(given.summary.assigned).toBe(40);
    // One more has two days of the library program itself, given one by one.
    const single = await person(KIM);
    const old = await at(id, 4, 1);
    for (const plan of [old, d1]) await builder.assignPlan(KIM, plan, { client_id: single, scheduled_for: '2027-02-01' }, randomUUID());
    // What each client's phone gets, whole: read as the phone reads it.
    const phones = async (without: string[] = []) => {
      const all: unknown[] = [];
      for (const c of [...clients, single]) all.push((await builder.listMyAssignments(c, { limit: 100 })).items);
      return JSON.parse(JSON.stringify(all, (k, v) => (without.includes(k) ? undefined : v))) as unknown[];
    };
    const [seen, seenPlain] = [await phones(), await phones(['archived_at', 'updated_at'])];

    const start = await grid(id);
    const v = await versionOf(id);
    // 1. keep, into all eleven.
    const kept = await copy(id, range(1, 11), 'keep');
    say('A keep', kept.copy);
    expect(kept.copy).toEqual({ version: v + 1, weeks: 11, copied: 44 - 5, replaced: 0, kept: 5 });
    expect(kept.program).toMatchObject({ version: v + 1, filled_days: start.length + 39 });
    let now = await daysOf(id);
    const src = now.filter((d) => d.week_index === 0);
    const names = (w: number) => [`Week ${w + 1}, Day 1`, 'Heavy legs', `Week ${w + 1}, Day 4`, 'Walk'];
    for (const w of range(1, 11).filter((x) => x !== 4 && x !== 7)) {
      const week = now.filter((d) => d.week_index === w);
      expect(week.map((d) => d.day_index)).toEqual([0, 1, 3, 5]);
      expect(week.map((d) => d.name)).toEqual(names(w));
      expect(week.map((d) => text(d, false))).toEqual(src.map((d) => text(d, false)));
    }
    expect(now.filter((d) => d.week_index === 4).map((d) => d.name)).toEqual(['Week 5, Day 1', 'Own pull', 'Week 5, Day 4', 'Walk', 'Sunday run']);
    expect(now.filter((d) => d.week_index === 7).map((d) => d.name)).toEqual(['Own 0', 'Own 1', 'Own 3', 'Own 5']);
    expect(src.map((d) => [d.type, d.day_note, d.duration_estimate_minutes])[0]).toEqual(['cardio', 'Bring a towel.', 50]);
    // 2. back.
    await library.undoWeekCopy(KIM, id, kept.copy.version);
    expect(await grid(id)).toEqual(start);
    // 3. replace into all eleven: 5 own days go, Sunday stays.
    const put2 = await copy(id, range(1, 11));
    say('A replace', put2.copy);
    expect(put2.copy).toEqual({ version: v + 3, weeks: 11, copied: 44, replaced: 5, kept: 0 });
    now = await daysOf(id);
    expect(now).toHaveLength(49);
    expect(now.filter((d) => d.week_index === 4).map((d) => d.name)).toEqual([...names(4), 'Sunday run']);
    expect(await at(id, 4, 6)).toBe(sunday);
    // The two days given one by one: the one that was replaced is still the same on the phone.
    expect(await phones(['archived_at', 'updated_at'])).toEqual(seenPlain);
    // 4. the second device: opens a copy, reads the program, tries an old version and a filled day.
    expect((await library.getProgram(KIM, id)).days).toHaveLength(49);
    expect(await code(library.updateProgram(KIM, id, { expected_version: v, name: 'Old' }, randomUUID()))).toBe('409 program_version_conflict');
    expect(await code(library.setDay(KIM, id, 4, 1, { source: 'blank' }, randomUUID()))).toBe('409 program_day_filled');
    // 5. back again: everything as before the first press.
    const back = await library.undoWeekCopy(KIM, id, put2.copy.version);
    expect(back.program).toMatchObject({ version: v + 4, filled_days: start.length });
    expect(await grid(id)).toEqual(start);
    // 6. an edit of week 1, then once more; an edit of a copy then holds the copy.
    await (await auto(d1, [{ op: 'plan_meta', meta: { day_note: 'No towel.', name: 'Upper' } }]))();
    const third = await copy(id, [4]);
    expect(third.copy).toEqual({ version: v + 5, weeks: 1, copied: 4, replaced: 1, kept: 0 });
    const edited = await at(id, 4, 0);
    expect(await prisma.workoutPlan.findUniqueOrThrow({ where: { id: edited } })).toMatchObject({ name: 'Upper', day_note: 'No towel.' });
    const live = await prisma.workoutPlanExercise.findFirstOrThrow({ where: { workout_plan_id: edited, order: 1, archived_at: null } });
    const { id: _i, workout_plan_id: _w, archived_at: _a, created_at: _c, alternative_external_ids: _x, ...row } = live;
    await (await auto(edited, [{ op: 'upsert_exercise', row_id: live.id, payload: { ...row, weight_lbs: 200 } }]))();
    expect(await code(library.undoWeekCopy(KIM, id, third.copy.version))).toBe('409 copy_undo_gone');
    expect((await daysOf(id)).find((d) => d.id === edited)?.exercises[0].weight_lbs).toBe(200);
    // 7. the history, newest first.
    const { items } = await library.listRevisions(KIM, id);
    say('A history', items.slice(0, 6).map((r) => `#${r.revision_index + 1} ${r.cause} ${r.day_count}`));
    expect(items.slice(0, 5).map((r) => [r.cause, r.day_count])).toEqual([
      ['manual_edit', start.length + 3], ['undo', start.length], ['manual_edit', 49], ['undo', start.length], ['manual_edit', start.length + 39],
    ]);
    // 8. the clients: not one letter.
    expect((await phones()).slice(0, 40)).toEqual(seen.slice(0, 40));
    expect(await phones(['archived_at', 'updated_at'])).toEqual(seenPlain);
    // A client can finish the day whose library workout was replaced.
    const mine = (await builder.listMyAssignments(single, {})).items as { id: string; workout_plan_id: string }[];
    const day = mine.find((a) => a.workout_plan_id === old);
    say('A finish of a replaced single day', await code(builder.completeAssignment(single, String(day?.id), { idempotency_key: randomUUID() })));
  }, 120_000);

  it('B. the explicit save of the builder and the undo in the same second, both orders', async () => {
    for (const saveFirst of [true, false]) {
      const id = await program(2);
      await put(id, 0, 0);
      const { copy: made } = await copy(id, [1]);
      const plan = await at(id, 1, 0);
      const row = { exercise_external_id: 'plank', order: 1, sets: 3, reps_or_duration_seconds: 5, weight_lbs: 222 };
      const save = () => code(builder.setExercises(KIM, plan, [row]));
      const undo = () => code(library.undoWeekCopy(KIM, id, made.version));
      const [a, b] = saveFirst ? await inOrder(plan, save, undo) : await inOrder(plan, undo, save);
      const left = (await daysOf(id)).map((d) => [d.week_index, d.exercises.map((e) => e.weight_lbs)]);
      say(`B ${saveFirst ? 'save, undo' : 'undo, save'}`, [a, b, left, saveFirst ? '' : await save()]);
      if (saveFirst) expect([a, b, left[1][1]]).toEqual(['ok', '409 copy_undo_gone', [222]]);
      else {
        expect(a).toBe('ok');
        expect(left).toHaveLength(1);
        expect(b).not.toBe('ok');
      }
    }
  }, 60_000);

  it('C. a save with a name into a day that is replaced in the same second: no 500 either way', async () => {
    const id = await program(2);
    await put(id, 0, 0);
    const own = await put(id, 1, 0, 'Own push');
    const save = await auto(own, [{ op: 'plan_meta', meta: { name: 'Too late' } }]);
    const [pressed, saved] = await inOrder(own, () => copy(id, [1]), () => code(save()));
    say('C replace, save', [pressed.copy, saved, await code(save())]);
    await library.undoWeekCopy(KIM, id, pressed.copy.version);
    expect((await daysOf(id)).map((d) => d.name)).toEqual(['Week 1, Day 1', 'Own push']);
    expect(await code(save())).toBe('ok');
  }, 60_000);

  it('D. many hands at once: copy, undo, clear, old archive, archive of the program, a save, twenty rounds', async () => {
    const seen: Record<string, number> = {};
    for (let round = 0; round < 20; round += 1) {
      const id = await program(4);
      for (const d of [0, 1, 2]) await put(id, 0, d);
      const own = await put(id, 1, 0, 'Own push');
      const first = await copy(id, [2, 3]);
      const save = await auto(own, [{ op: 'plan_meta', meta: { name: 'Saved' } }]);
      const results = await Promise.all([
        code(copy(id, [1, 2])),
        code(library.undoWeekCopy(KIM, id, first.copy.version)),
        code(library.clearDay(KIM, id, 1, 0)),
        code(builder.archivePlan(KIM, await at(id, 0, 2), randomUUID())),
        code(save()),
        code(library.archiveProgram(KIM, id)),
      ]);
      results.forEach((r, i) => (seen[`${['copy', 'undo', 'clear', 'old archive', 'save', 'archive'][i]}: ${r}`] = (seen[`${['copy', 'undo', 'clear', 'old archive', 'save', 'archive'][i]}: ${r}`] ?? 0) + 1));
      const places = (await daysOf(id)).map((d) => `${d.week_index}:${d.day_index}`);
      expect(new Set(places).size).toBe(places.length);
      const revs = await prisma.workoutProgramRevision.findMany({ where: { program_id: id }, orderBy: { revision_index: 'asc' } });
      expect(revs.map((r) => r.revision_index)).toEqual(revs.map((_, i) => i));
      expect(await versionOf(id)).toBe(revs.length);
    }
    say('D', seen);
  }, 120_000);

  it('E. a coach of the team with a program of their own; a rename with nothing in it; the same key with another body', async () => {
    const id = await program(3, TEAM);
    await library.setDay(TEAM, id, 0, 0, { source: 'blank', name: 'Push' }, randomUUID());
    const made = await copy(id, [1, 2], 'keep', 0, TEAM);
    expect(made.copy).toMatchObject({ copied: 2 });
    expect((await daysOf(id)).map((d) => d.coach_id)).toEqual([KIM, KIM, KIM]);
    expect(await code(copy(id, [1], 'replace', 0, KIM))).toMatch(/^40[34] /);
    await library.undoWeekCopy(TEAM, id, made.copy.version);
    expect(await daysOf(id)).toHaveLength(1);
    const own = await program(4);
    const plan = await put(own, 0, 0);
    say('E a rename with nothing in it', await code(builder.updatePlan(KIM, plan, {})));
    const key = randomUUID();
    const one = await copy(own, [1], 'replace', 0, KIM, key);
    const two = await copy(own, [1, 2, 3], 'replace', 0, KIM, key);
    say('E same key, other weeks', [one.copy, two.copy, (await daysOf(own)).length]);
    // A copy whose answer was lost, then a new choice, then undo: what of the coach's own workout.
    const lost = await program(3);
    await put(lost, 0, 0, 'Push');
    await put(lost, 1, 0, 'Own push');
    await copy(lost, [1]);
    const again = await copy(lost, [1, 2]);
    await library.undoWeekCopy(KIM, lost, again.copy.version);
    say('E lost answer, new choice, undo', [again.copy, (await daysOf(lost)).map((d) => `${d.week_index}:${d.day_index} ${d.name}`)]);
    // Week 3 full, week 2 empty, keep: which number of weeks is said.
    const half = await program(3);
    await put(half, 0, 0, 'Push');
    await put(half, 2, 0, 'Own');
    say('E keep with one week full', (await copy(half, [1, 2], 'keep')).copy);
  }, 60_000);
});
