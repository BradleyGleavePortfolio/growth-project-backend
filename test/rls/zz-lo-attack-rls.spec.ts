/** LO seat, attack tests for BUILDER-NOTE-BE. Throwaway: never merged. */
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const say = (name: string, value: unknown) =>
  process.stdout.write(`LO-RESULT ${JSON.stringify({ name, value })}\n`);
const TUESDAY = 'Move the bar fast, leave two in the tank.';
type Row = Record<string, any>;

describe('LO attack', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: liveTestDatabaseUrl() } },
    log: [{ emit: 'event', level: 'query' }],
  } as any);
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const delivery = new ProgramDeliveryService(prisma);
  const library = new ProgramLibraryService(prisma, builder, delivery, scope);
  const quiet: any = { capture: () => undefined };
  const autosave = new WorkoutBuilderAutosaveService(prisma, builder, quiet, scope);
  const days = new PlanDaysService(prisma, builder, new AuditService(prisma));
  const K = randomUUID();
  let queries = 0;
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role: id === K ? 'coach' : 'student', coach_id } });
    return id;
  };
  const row = async (id: string): Promise<Row> =>
    prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
  const head = async (id: string) => {
    const p = await prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
    const at = await prisma.workoutPlanRevision.findUniqueOrThrow({
      where: { id: p.head_revision_id! },
    });
    return {
      index: at.revision_index,
      meta: at.plan_meta_json as Row,
      rows: at.exercises_json as Row[],
      token: computeLockToken(id, p.version, at.id),
    };
  };
  const save = async (id: string, ...ops: object[]) => {
    const { index, token } = await head(id);
    return autosave.applyAutosave(
      id,
      { userId: K },
      { base_revision_index: index, lock_token: token, cause: 'autosave', ops },
    );
  };
  const meta = (id: string, m: object) => save(id, { op: 'plan_meta', meta: m });
  const undo = (id: string, to_revision_index: number) =>
    autosave.applyUndo(id, { userId: K }, { to_revision_index });
  const add = (order: number, ref: string) => ({
    op: 'upsert_exercise',
    payload: { exercise_external_id: ref, order, sets: 3, reps_or_duration_seconds: 5 },
  });
  const workout = async () => {
    const { id } = await builder.createPlan(K, {
      name: 'Lower A',
      type: 'strength',
      duration_estimate_minutes: 45,
    } as any);
    await save(id, add(1, 'seed:legs-001'), add(2, 'seed:push-003'));
    return id;
  };
  const program = async (weeks: number, slots: number[]) => {
    const { id } = await library.createProgram(
      K,
      { name: 'Base', weeks, days_per_week: slots.length } as any,
      randomUUID(),
    );
    for (let w = 0; w < weeks; w++) {
      for (const d of slots) {
        await library.setDay(K, id, w, d, { source: 'blank' } as any, randomUUID());
        await save(await dayAt(id, w, d), add(1, 'seed:legs-001'));
      }
    }
    return id;
  };
  const dayAt = async (program_id: string, week_index: number, day_index: number) =>
    (await prisma.workoutPlan.findFirstOrThrow({ where: { program_id, week_index, day_index } }))
      .id;
  const reads = async (client: string) => {
    const { items } = await builder.listMyAssignments(client, { limit: 100 } as any);
    const one: Row[] = [];
    for (const i of items as Row[]) one.push((await builder.getMyAssignment(client, i.id)) as Row);
    expect(one.map((r) => r.client_note)).toEqual((items as Row[]).map((r) => r.client_note));
    expect(JSON.stringify([items, one])).not.toContain('day_note');
    return one.map((r) => r.client_note);
  };
  const tried = (run: Promise<unknown>) =>
    run.then(
      () => 'saved',
      (e: any) =>
        `${e?.constructor?.name} ${e?.status ?? ''} ${e?.code ?? ''} ${String(e?.message).replace(/\s+/g, ' ').slice(-160)}`,
    );

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'lo-attack-test-secret-0123456789';
    await person(null, K);
    (prisma as any).$on('query', () => (queries += 1));
  });
  afterAll(() => prisma.$disconnect());

  it('the Tuesday of a coach: three clients keep it, the fourth reads the next one, the fifth the one put back', async () => {
    const master = await program(2, [0, 1, 3]);
    const tuesday = await dayAt(master, 0, 1);
    await meta(tuesday, { day_note: TUESDAY });
    const first = [await person(K), await person(K), await person(K)];
    const give = async (client_ids: string[], start_date: string) =>
      (await library.bulkAssign(K, master, { client_ids, start_date } as any, randomUUID()))
        .summary;
    expect((await give(first, '2026-10-12')).assigned).toBe(3);
    const at = (await head(tuesday)).index;
    await meta(tuesday, { day_note: 'Slow and heavy.' });
    const fourth = await person(K);
    await give([fourth], '2026-10-19');
    await undo(tuesday, at);
    const fifth = await person(K);
    await give([fifth], '2026-10-26');
    await undo(tuesday, at + 1);
    const sixth = await person(K);
    await builder.assignProgramToClient(K, master, {
      client_id: sixth,
      start_date: '2026-10-26',
    } as any);
    const week = (text: string) => [null, text, null, null, null, null];
    for (const c of first) expect(await reads(c)).toEqual(week(TUESDAY));
    expect(await reads(fourth)).toEqual(week('Slow and heavy.'));
    expect(await reads(fifth)).toEqual(week(TUESDAY));
    expect(await reads(sixth)).toEqual(week('Slow and heavy.'));
  });

  it('Save changes, as the phone sends it (PATCH then PUT), keeps the note; an undo after it goes to the right minutes', async () => {
    const id = await workout();
    await meta(id, { day_note: TUESDAY });
    const put = [
      { exercise_external_id: 'seed:legs-001', order: 1, sets: 4, reps_or_duration_seconds: 6 },
    ];
    await builder.updatePlan(K, id, { name: 'Lower B', duration_estimate_minutes: 60 } as any);
    await builder.setExercises(K, id, put as any);
    expect(await row(id)).toMatchObject({ day_note: TUESDAY, duration_estimate_minutes: 60 });
    expect((await head(id)).meta).toMatchObject({ day_note: TUESDAY, duration_estimate_minutes: 60 });
    const saved = (await head(id)).index;
    await save(id, add(2, 'plank'));
    await undo(id, saved);
    expect(await row(id)).toMatchObject({ name: 'Lower B', day_note: TUESDAY, duration_estimate_minutes: 60 });
  });

  it('SAVE: a note, Save changes, one more exercise, its undo: the note stands', async () => {
    const id = await workout();
    await meta(id, { day_note: TUESDAY });
    await builder.updatePlan(K, id, { name: 'Lower A' } as any);
    await builder.setExercises(K, id, [
      { exercise_external_id: 'seed:legs-001', order: 1, sets: 4, reps_or_duration_seconds: 6 },
    ] as any);
    const saved = (await head(id)).index;
    await save(id, add(2, 'plank'));
    await undo(id, saved);
    expect((await row(id)).day_note).toBe(TUESDAY);
  });

  it('minutes sent by PATCH alone, then an exercise, then the undo of that exercise', async () => {
    const id = await workout();
    const before = (await head(id)).index;
    await builder.updatePlan(K, id, { name: 'Lower B', duration_estimate_minutes: 60 } as any);
    await save(id, add(3, 'plank'));
    await undo(id, before);
    const { name, duration_estimate_minutes } = await row(id);
    say('patch alone, add, undo: name and minutes', { name, duration_estimate_minutes });
  });

  it('odd texts: what a note and a name answer', async () => {
    const id = await workout();
    const texts: Record<string, string> = {
      nul: 'a\u0000b',
      half_emoji: 'a\ud83d',
      zero_width_only: '\u200b\u200b',
      crlf: 'One.\r\nTwo.',
      nbsp_only: '\u00a0\u00a0',
      rtl: '\u202Eabc',
    };
    const out: Row = {};
    for (const [k, v] of Object.entries(texts)) {
      const note = await tried(meta(id, { day_note: v }));
      const kept = JSON.stringify((await row(id)).day_note);
      out[k] = { note, kept, name: await tried(meta(id, { name: v })) };
    }
    say('odd texts', out);
  });

  it("a coach changes one client's day: numbers alone leave the note, a new note is for that client only", async () => {
    const id = await workout();
    await meta(id, { day_note: TUESDAY });
    const [A, B] = [await person(K), await person(K)];
    const today = new Date().toISOString().slice(0, 10);
    for (const client_id of [A, B]) {
      await builder.assignPlan(K, id, { client_id, scheduled_for: `${today}T12:00:00Z` } as any);
    }
    const caller = { id: K, role: 'coach' };
    const from = { ip: null, userAgent: null };
    const read = async (c: string) =>
      (await days.readWeek(caller, c, undefined, from)).days[0] as Row;
    const day = await read(A);
    expect(day.note).toBe(TUESDAY);
    const list = day.exercises.map((e: Row, i: number) => ({ from: e.order, ...(i ? {} : { sets: 6 }) }));
    const one = await days.saveDay(caller, A, day.id, { version: day.version, exercises: list } as any, randomUUID(), from);
    expect((one.day as Row).note).toBe(TUESDAY);
    expect(await reads(A)).toEqual([TUESDAY]);
    await days.saveDay(caller, A, day.id, { version: (one.day as Row).version, note: 'Only you.' } as any, randomUUID(), from);
    expect([await reads(A), await reads(B)]).toEqual([['Only you.'], [TUESDAY]]);
    expect((await row(id)).day_note).toBe(TUESDAY);
  });

  it('a day with a note is taken off the plan while the client trains it, and then finished', async () => {
    const id = await workout();
    const A = await person(K);
    await prisma.workoutPlan.update({ where: { id }, data: { day_note: TUESDAY } as any }).catch(() => 0);
    const { id: day } = await builder.assignPlan(K, id, { client_id: A, scheduled_for: '2026-10-15T00:00:00Z' } as any);
    if ((await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id: day } })).client_note === null) {
      await builder.updateAssignment(K, day, { client_note: TUESDAY } as any);
    }
    await prisma.$transaction((tx) =>
      takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [day] }),
    );
    await builder.completeAssignment(A, day, { idempotency_key: 'k1' } as any);
    const back = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id: day } });
    say('finished after it was taken off: the note', { client_note: back.client_note, done: !!back.completed_at });
  });

  it('a workout is given while its note changes: the day has one of the two texts, never a mix', async () => {
    const id = await workout();
    const seen: Row = {};
    for (let i = 0; i < 15; i++) {
      await meta(id, { day_note: 'Old.' });
      const A = await person(K);
      const [given] = await Promise.all([
        builder.assignPlan(K, id, { client_id: A, scheduled_for: '2026-10-15T00:00:00Z' } as any),
        meta(id, { day_note: 'New.' }),
      ]);
      expect(['Old.', 'New.']).toContain(given.client_note);
      seen[String(given.client_note)] = (seen[String(given.client_note)] ?? 0) + 1;
    }
    say('given during a change', seen);
  });

  it('the list of versions after a note alone', async () => {
    const id = await workout();
    await meta(id, { day_note: TUESDAY });
    await meta(id, { name: 'Renamed' });
    const list = await autosave.listRevisions(id, { userId: K }, undefined);
    say('versions', list.map((r) => r.summary));
  });

  it('36 days and 45 clients: the questions to the database', async () => {
    const master = await program(12, [0, 2, 4]);
    expect(await prisma.workoutPlan.count({ where: { program_id: master } })).toBe(36);
    const cost = async (run: () => Promise<unknown>) => {
      await new Promise((r) => setTimeout(r, 200));
      const before = queries;
      await run();
      await new Promise((r) => setTimeout(r, 200));
      return queries - before;
    };
    const start_date = '2026-10-12';
    const many = await Promise.all(Array.from({ length: 45 }, () => person(K)));
    const [one, single] = [await person(K), await person(K)];
    const id = await workout();
    say('questions: 45 clients x 36 days, one client x 36 days, one workout', [
      await cost(() => library.bulkAssign(K, master, { client_ids: many, start_date } as any, randomUUID())),
      await cost(() => builder.assignProgramToClient(K, master, { client_id: one, start_date } as any)),
      await cost(() => builder.assignPlan(K, id, { client_id: single, scheduled_for: `${start_date}T00:00:00Z` } as any)),
    ]);
    expect(await prisma.clientWorkoutAssignment.count({ where: { client_id: { in: many } } })).toBe(45 * 36);
  }, 240_000);
});
