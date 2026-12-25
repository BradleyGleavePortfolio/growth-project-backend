/**
 * BUILDER-NOTE-BE: one note of the coach on a workout (WorkoutPlan.day_note), on the replayed migration chain with the
 * real services: written by the builder's autosave, kept in every version, taken along by every copy, and put on every
 * client's day made from the workout from then on (client_note). A day a client has already keeps its text.
 * Fictional people: head coach K, S (a sub-coach of K's team), O (another coach), clients of K.
 * The new column is read as the row has it, never by its type, so each case is red by its own name without it.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { snapshotFromRevisionJson } from '../../src/ai/gateway/materialisers/__shared/workout-diff.types';
import { AssignWorkoutMaterializer } from '../../src/ai/gateway/materialisers/assign-workout.materialiser';
import { CreateWorkoutPlanMaterializer } from '../../src/ai/gateway/materialisers/create-workout-plan.materialiser';
import { EditWorkoutPlanMaterializer } from '../../src/ai/gateway/materialisers/edit-workout-plan.materialiser';
import { writeProgramTree } from '../../src/onboarding/program-writer';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutType } from '../../src/workout-builder/workout-builder.dto';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { outcomes, severalClientsApp, type SeveralAnswer } from '../utils/several-clients-app';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('builder-note-be: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Row = Record<string, unknown>;
const NOTE = 'Move the bar fast.';
const SQUAT = 'seed:legs-001';
const EVERY = { week_index: 'asc' as const };
const THREE_WEEKS = [0, 1, 2].flatMap((week) => [0, 2, 4].map((day) => [week, day] as const));
/** Two of the nine days of the program have a note. */
const NOTED: Record<string, string> = { '0:2': NOTE, '2:4': 'Stop two reps early.' };
const NINE = THREE_WEEKS.map(([w, d]) => NOTED[`${w}:${d}`] ?? null);

(DB_URL ? describe : describe.skip)('BUILDER-NOTE: a workout keeps one note from the coach', () => {
  const url = { datasources: { db: { url: DB_URL } } };
  const prisma = new PrismaService({ ...url, log: [{ emit: 'event', level: 'query' }] });
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const delivery = new ProgramDeliveryService(prisma);
  const library = new ProgramLibraryService(prisma, builder, delivery, scope);
  const quiet = { capture: () => undefined, createNotification: async () => ({}) };
  const autosave = new WorkoutBuilderAutosaveService(prisma, builder, stub(quiet), scope);
  const [K, S, O]: string[] = Array.from({ length: 3 }, () => randomUUID());
  let queries = 0;
  /** The one workout whose version 1 a case below writes by hand, as one from before the note. */
  let oldOne = '';

  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = [K, S, O].includes(id) ? ('coach' as const) : ('student' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    return id;
  };
  const planRow = async (id: string): Promise<Row> =>
    prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
  const head = async (id: string) => {
    const { head_revision_id, version } = await prisma.workoutPlan.findUniqueOrThrow({
      where: { id },
    });
    const by = { where: { id: head_revision_id ?? '' } };
    const at = await prisma.workoutPlanRevision.findUniqueOrThrow(by);
    const meta = at.plan_meta_json as Row;
    return { at, index: at.revision_index, meta, token: computeLockToken(id, version, at.id) };
  };
  const save = async (who: string, id: string, ...ops: object[]) => {
    const { index, token } = await head(id);
    const batch = { base_revision_index: index, lock_token: token, cause: 'autosave', ops };
    return autosave.applyAutosave(id, { userId: who }, batch);
  };
  const write = (id: string, meta: object, who = K) => save(who, id, { op: 'plan_meta', meta });
  const undo = (id: string, to_revision_index: number) =>
    autosave.applyUndo(id, { userId: K }, { to_revision_index });
  const add = (order: number, exercise_external_id: string) => ({
    op: 'upsert_exercise',
    payload: { exercise_external_id, order, sets: 3, reps_or_duration_seconds: 5 },
  });
  /** A workout of K's with three exercises; its versions are 0 (empty) and 1. */
  const workout = async () => {
    const dto = { name: 'Lower A', type: WorkoutType.strength, duration_estimate_minutes: 45 };
    const { id } = await builder.createPlan(K, dto);
    await save(K, id, add(1, SQUAT), add(2, 'seed:push-003'), add(3, 'plank'));
    return id;
  };
  const give = (plan: string, client_id: string, day: string) =>
    builder.assignPlan(K, plan, { client_id, scheduled_for: `${day}T00:00:00Z` });
  const daysOf = async (client_id: string) => {
    const orderBy = [{ scheduled_for: 'asc' as const }, { id: 'asc' as const }];
    const rows = await prisma.clientWorkoutAssignment.findMany({ where: { client_id }, orderBy });
    return rows.map((r) => r.client_note);
  };
  /** The notes of a program's days in order, each the same on the row and in its newest version. */
  const notesOf = async (program_id: string) => {
    const orderBy = [EVERY, { day_index: 'asc' as const }];
    const rows: Row[] = await prisma.workoutPlan.findMany({ where: { program_id }, orderBy });
    for (const r of rows) expect((await head(String(r.id))).meta.day_note).toBe(r.day_note);
    return rows.map((r) => r.day_note);
  };
  const dayAt = async (program_id: string, week_index: number, day_index: number) =>
    (await prisma.workoutPlan.findFirstOrThrow({ where: { program_id, week_index, day_index } }))
      .id;
  /** A program of K's: three weeks of three days, notes on two of the nine. */
  const program = async (who = K, noted = true) => {
    const dto = { name: 'Strength base', weeks: 3, days_per_week: 3 };
    const { id } = await library.createProgram(who, dto, randomUUID());
    for (const [week, day] of THREE_WEEKS) {
      await library.setDay(who, id, week, day, { source: 'blank' }, randomUUID());
      const day_note = NOTED[`${week}:${day}`];
      if (noted && day_note) await write(await dayAt(id, week, day), { day_note }, who);
    }
    return id;
  };
  const draft = (capability: string, payload: Prisma.InputJsonObject) =>
    prisma.aiActionDraft.create({
      data: { capability, requester_id: K, tenant_coach_id: K, payload },
    });

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    process.env.FEATURE_MWB_AI_LIVE_CREATE = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'builder-note-test-secret-0123456789';
    await person(null, K);
    await person(null, O);
    await person(K, S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
    stub<{ $on: (e: string, f: () => void) => void }>(prisma).$on('query', () => (queries += 1));
  });
  afterAll(() => prisma.$disconnect());

  it('is read back; Thursday has it, a later change is for Friday, and Thursday keeps its text', async () => {
    const [A, id] = [await person(K), await workout()];
    expect(await builder.getPlan(K, id)).toHaveProperty('day_note', null);
    await give(id, A, '2026-10-14');
    await write(id, { day_note: `  ${NOTE}\n` });
    expect(await builder.getPlan(K, id)).toMatchObject({ day_note: NOTE, name: 'Lower A' });
    const thursday = await give(id, A, '2026-10-15');
    expect(thursday.client_note).toBe(NOTE);
    await write(id, { day_note: 'Slow today.' });
    await give(id, A, '2026-10-16');
    expect(await daysOf(A)).toEqual([null, NOTE, 'Slow today.']);
    await write(id, { day_note: '   ' });
    expect((await planRow(id)).day_note).toBeNull();
    expect(await daysOf(A)).toEqual([null, NOTE, 'Slow today.']);
  });

  describe('given over the routes, while another workout of the coach has a note of its own', () => {
    const when = { scheduled_for: '2026-10-15T00:00:00Z' };
    const press = async <T = SeveralAnswer>(path: string, body: object) => {
      const app = await severalClientsApp(stub({}), builder);
      return app.post<T>(K, `/workout-plans/${path}`, body, randomUUID()).finally(app.close);
    };
    const two = async () => {
      const [id, other] = [await workout(), await workout()];
      await write(id, { day_note: 'Slow on the way down.' });
      await write(other, { day_note: 'Not for this day.' });
      return id;
    };

    it('to three clients in one press: each new day has the note, and keeps it at the next press', async () => {
      const [id, three] = [await two(), [await person(K), await person(K), await person(K)]];
      const give = () => press(`${id}/assignments/several`, { client_ids: three, ...when });
      const notes = () => Promise.all(three.map(daysOf));
      expect(outcomes((await give()).data)).toEqual(three.map(() => 'assigned'));
      expect(await notes()).toEqual(three.map(() => ['Slow on the way down.']));
      await write(id, { day_note: 'Later.' });
      expect(outcomes((await give()).data)).toEqual(three.map(() => 'already_assigned'));
      expect(await notes()).toEqual(three.map(() => ['Slow on the way down.']));
    });

    it('to one client alone: the new day has the note', async () => {
      const [id, client_id] = [await two(), await person(K)];
      const sent = await press<Row>(`${id}/assignments`, { client_id, ...when });
      expect(sent).toMatchObject({ status: 201, data: { client_note: 'Slow on the way down.' } });
      expect(await daysOf(client_id)).toEqual(['Slow on the way down.']);
    });
  });

  describe('given while the save of its last change is still being written', () => {
    /** A second server process, for the save: the runner gives each one connection. */
    const second = new PrismaService(url);
    const ofSecond = new SubCoachScopeService(second);
    const twin = new WorkoutBuilderService(second, undefined, ofSecond);
    const saver = new WorkoutBuilderAutosaveService(second, twin, stub(quiet), ofSecond);
    afterAll(() => second.$disconnect());

    /** The real autosave of a new note, a new name and one more exercise, held before it writes its version. */
    const during = async (id: string, run: () => Promise<unknown>) => {
      type Write = (...a: unknown[]) => Promise<unknown>;
      const hold = stub<{ writeRevision: Write }>(saver);
      const real = hold.writeRevision.bind(saver);
      let [reached, open] = [() => {}, () => {}];
      const there = new Promise<void>((done) => (reached = done));
      const gate = new Promise<void>((done) => (open = done));
      jest.spyOn(hold, 'writeRevision').mockImplementationOnce(async (...a) => {
        reached();
        await gate;
        return real(...a);
      });
      const { index, token } = await head(id);
      const batch = { base_revision_index: index, lock_token: token, cause: 'autosave' };
      const meta = { name: 'New name', day_note: 'New note.' };
      const ops = [{ op: 'plan_meta', meta }, add(9, 'seed:back-001')];
      const saving = saver.applyAutosave(id, { userId: K }, { ...batch, ops });
      await there;
      const giving = run();
      await new Promise((done) => setTimeout(done, 700));
      open();
      await Promise.all([saving, giving]);
    };
    /** The first day of a client: its note, and what is frozen of the workout. */
    const dayOf = async (client_id: string) => {
      const orderBy = { scheduled_for: 'asc' as const };
      const by = { where: { client_id }, orderBy, include: { snapshot: true } };
      const { client_note, snapshot } = await prisma.clientWorkoutAssignment.findFirstOrThrow(by);
      const rows = stub<Row[]>(snapshot?.exercises_json).map((r) => r.exercise_external_id);
      return { client_note, name: snapshot?.plan_name, last: rows[rows.length - 1] };
    };
    const NEWEST = { client_note: 'New note.', name: 'New name', last: 'seed:back-001' };
    const noted = async () => {
      const id = await workout();
      await write(id, { day_note: 'Old note.' });
      return id;
    };

    it('to one client: the day has the note, the name and the exercises of that save', async () => {
      const [A, id] = [await person(K), await noted()];
      await during(id, () => give(id, A, '2026-10-15'));
      expect(await dayOf(A)).toEqual(NEWEST);
    });

    it('to several clients: the first one has them too', async () => {
      const [two, id] = [[await person(K), await person(K)], await noted()];
      const dto = { client_ids: two, scheduled_for: '2026-10-15T00:00:00Z' };
      await during(id, () => builder.assignPlanToSeveral(K, id, dto));
      expect(await Promise.all(two.map(dayOf))).toEqual([NEWEST, NEWEST]);
    });

    it('a program in place: its day has them', async () => {
      const [A, master] = [await person(K), await program()];
      const start = { client_id: A, start_date: '2026-10-12' };
      const first = await dayAt(master, 0, 0);
      await during(first, () => builder.assignProgramToClient(K, master, start));
      expect(await dayOf(A)).toEqual(NEWEST);
    });
  });

  it('undo twice, redo twice, back to an older version: note, minutes, name, type and rows are those of that version', async () => {
    const id = await workout();
    const state = async () => {
      const { name, type, duration_estimate_minutes, day_note } = await planRow(id);
      const { meta, at } = await head(id);
      const shown = { name, type, duration_estimate_minutes, day_note };
      expect(meta).toMatchObject(shown);
      return { ...shown, rows: (at.exercises_json as Row[]).map((r) => r.exercise_external_id) };
    };
    const at = [undefined, await state()];
    const steps: object[] = [
      { day_note: NOTE, duration_estimate_minutes: 60 },
      { day_note: 'Two lines.\nSlow.' },
      { name: 'Engine', type: 'cardio', duration_estimate_minutes: null },
    ];
    for (const meta of steps) {
      await save(K, id, { op: 'plan_meta', meta }, add(4, `move-${at.length}`));
      at.push(await state());
    }
    expect(at.map((s) => [s?.day_note, s?.duration_estimate_minutes])).toEqual([
      [undefined, undefined],
      [null, 45],
      [NOTE, 60],
      ['Two lines.\nSlow.', 60],
      ['Two lines.\nSlow.', null],
    ]);
    for (const to of [3, 2, 3, 4, 1, 4]) {
      await undo(id, to);
      expect(await state()).toEqual(at[to]);
    }
  });

  it('"Save changes" after a note: the version it writes has the note, and an undo back to it too', async () => {
    const id = await workout();
    await write(id, { day_note: NOTE });
    await builder.updatePlan(K, id, { duration_estimate_minutes: 60 });
    const row = { exercise_external_id: SQUAT, order: 1, sets: 4, reps_or_duration_seconds: 5 };
    await builder.setExercises(K, id, [row]);
    const { at, index, meta } = await head(id);
    const kept = { day_note: NOTE, duration_estimate_minutes: 60 };
    expect([at.cause, meta]).toEqual(['manual_edit', expect.objectContaining(kept)]);
    await save(K, id, add(2, 'plank'));
    await undo(id, index);
    expect(await planRow(id)).toMatchObject(kept);
  });

  it('a version from before the note: no note after it, and the minutes change only when it names them', async () => {
    const id = (oldOne = await workout());
    await write(id, { day_note: NOTE, duration_estimate_minutes: 60 });
    const old = async (plan_meta_json: Prisma.InputJsonObject) => {
      const where = { workout_plan_id: id, revision_index: 1 };
      await prisma.workoutPlanRevision.updateMany({ where, data: { plan_meta_json } });
      await undo(id, 1);
      const { day_note, duration_estimate_minutes } = await planRow(id);
      expect((await head(id)).meta).toEqual({ ...plan_meta_json, day_note: null });
      return [day_note, duration_estimate_minutes];
    };
    expect(await old({ name: 'Lower A', type: 'strength' })).toEqual([null, 60]);
    await write(id, { day_note: NOTE });
    expect(await old({ name: 'Lower A', duration_estimate_minutes: null })).toEqual([null, null]);
  });

  it('a change by Ask AI, then its undo: the note is the same before and after, and the model never sees it', async () => {
    const [A, id] = [await person(K), await workout()];
    await give(id, A, '2026-10-14');
    await write(id, { day_note: NOTE });
    const { at, index } = await head(id);
    const seen = snapshotFromRevisionJson(at.exercises_json, at.plan_meta_json);
    expect(JSON.stringify(seen)).not.toContain(NOTE);
    const [{ client_ref }] = seen.exercises;
    const change = { kind: 'update_exercise', client_ref, sets: 5 };
    const capability = 'draft.edit_workout_plan';
    const payload = { target_plan_id: id, base_revision_index: index, diff: [change] };
    const edit = new EditWorkoutPlanMaterializer(prisma, scope, stub(quiet));
    await edit.materialize(await draft(capability, { capability, ...payload }));
    const after = await head(id);
    expect([after.index, after.at.cause, after.meta.day_note]).toEqual([3, 'ai_apply', NOTE]);
    expect((await planRow(id)).day_note).toBe(NOTE);
    await undo(id, index);
    expect((await planRow(id)).day_note).toBe(NOTE);
    await undo(id, 3);
    expect((await planRow(id)).day_note).toBe(NOTE);
  });

  it('an approved AI assign puts the note on the day; a new workout made from this one keeps it', async () => {
    const [A, id] = [await person(K), await workout()];
    await write(id, { day_note: NOTE });
    const day = { workoutPlanId: id, clientId: A, scheduledFor: '2026-10-15T00:00:00Z' };
    const assign = new AssignWorkoutMaterializer(prisma, stub(quiet));
    await assign.materialize(await draft('draft.assign_workout', day));
    expect(await daysOf(A)).toEqual([NOTE]);
    const [{ client_ref }] = snapshotFromRevisionJson(
      (await head(id)).at.exercises_json,
      {},
    ).exercises;
    const from = { template_seed: { source_template_plan_id: id }, target_client_id: A };
    const diff = [{ kind: 'update_exercise', client_ref, sets: 5 }];
    const create = new CreateWorkoutPlanMaterializer(prisma, scope, stub(quiet));
    const capability = 'draft.create_workout_plan';
    const { ref } = await create.materialize(
      await draft(capability, { capability, ...from, diff }),
    );
    expect((await planRow(String(ref))).day_note).toBe(NOTE);
    expect((await head(String(ref))).meta.day_note).toBe(NOTE);
  });

  describe('a program of three weeks with notes on two of nine days', () => {
    it('every copy has them on the same days and nowhere else; a copy and its original go their own ways', async () => {
      const [A, B, master] = [await person(K), await person(K), await program()];
      expect(await notesOf(master)).toEqual(NINE);
      const copies = [
        (await library.duplicateProgram(K, master, {}, randomUUID())).id,
        (await builder.forkTemplate(master, K)).program.id,
        (await builder.cloneProgramToClient(master, A, K)).program.id,
      ];
      const dto = { client_ids: [B], start_date: '2026-10-12' };
      const { results } = await library.bulkAssign(K, master, dto, randomUUID());
      copies.push(String(results[0].program_id));
      for (const copy of copies) expect(await notesOf(copy)).toEqual(NINE);
      expect(await daysOf(B)).toEqual(NINE);
      await write(await dayAt(copies[0], 0, 2), { day_note: 'Only the copy.' });
      expect(await notesOf(master)).toEqual(NINE);
      await write(await dayAt(master, 2, 4), { day_note: null });
      for (const copy of copies.slice(1)) expect(await notesOf(copy)).toEqual(NINE);
      expect(await daysOf(B)).toEqual(NINE);
    });

    it('a week copied day by day and a saved workout put into a day take the note along', async () => {
      const [master, saved] = [await program(), await workout()];
      await write(saved, { day_note: 'From the library.' });
      const { version } = await prisma.workoutProgram.findUniqueOrThrow({ where: { id: master } });
      await library.updateProgram(K, master, { expected_version: version, weeks: 5 }, randomUUID());
      for (const day of [0, 2, 4]) {
        const from = { source: 'copy_day' as const, from_week_index: 0, from_day_index: day };
        await library.setDay(K, master, 3, day, from, randomUUID());
      }
      const from = { source: 'saved_workout' as const, plan_id: saved };
      await library.setDay(K, master, 4, 0, from, randomUUID());
      expect(await notesOf(master)).toEqual([...NINE, null, NOTE, null, 'From the library.']);
    });

    it('45 clients in one go: each has the two notes on the right days and nowhere else', async () => {
      const clients = await Promise.all(Array.from({ length: 45 }, () => person(K)));
      const master = await program();
      const dto = { client_ids: clients, start_date: '2026-10-12' };
      const { summary } = await library.bulkAssign(K, master, dto, randomUUID());
      expect(summary.assigned).toBe(45);
      for (const id of clients) expect(await daysOf(id)).toEqual(NINE);
    }, 120_000);

    it("the whole program for one client, and sign-up's copy of it, put the notes on the days", async () => {
      const [A, B, master] = [await person(K), await person(K), await program()];
      await builder.assignProgramToClient(K, master, { client_id: A, start_date: '2026-10-12' });
      expect(await daysOf(A)).toEqual(NINE);
      const plans = THREE_WEEKS.map(([week_index, day_index], i) => ({
        data: { name: 'Day', type: 'strength', week_index, day_index, day_note: NINE[i] },
        exercises: [
          { exercise_external_id: SQUAT, order: 1, sets: 3, reps_or_duration_seconds: 5 },
        ],
      }));
      const own = { tenantCoachId: K, ownerUserId: K, clientId: B, isTemplate: false, plans };
      const rest = { name: 'Starter', weeks: 3, daysPerWeek: 3, revisionMeta: {} };
      const copy = await prisma.$transaction(async (tx) => {
        const { id } = await writeProgramTree(tx, stub({ ...own, ...rest }));
        await builder.writeProgramAssignmentsInTx(tx, K, id, B, '2026-10-12T00:00:00Z');
        return id;
      });
      expect([await notesOf(copy), await daysOf(B)]).toEqual([NINE, NINE]);
    });
  });

  it('giving a workout or a program asks the database as often as before, with notes and without', async () => {
    const cost = async (run: () => Promise<unknown>) => {
      const settled = () => new Promise((done) => setTimeout(done, 100));
      await settled();
      const before = queries;
      await run();
      await settled();
      return queries - before;
    };
    const costs = async (noted: boolean) => {
      const [A, B, C] = [await person(K), await person(K), await person(K)];
      const [id, master] = [await workout(), await program(K, noted)];
      if (noted) await write(id, { day_note: NOTE });
      const start_date = '2026-10-12';
      return [
        await cost(() => give(id, A, '2026-10-15')),
        await cost(() => builder.assignProgramToClient(K, master, { client_id: B, start_date })),
        await cost(() =>
          library.bulkAssign(K, master, { client_ids: [C], start_date }, randomUUID()),
        ),
      ];
    };
    const without = await costs(false);
    console.warn(
      `BUILDER-NOTE queries: one workout, a program in place, a program copied: ${without}`,
    );
    expect(await costs(true)).toEqual(without);
  });

  it('an AI program: the week note goes first, and a week without one has the note of the workout', async () => {
    const [A, id, bare] = [await person(K), await workout(), await workout()];
    await write(id, { day_note: NOTE });
    const days = [
      { id, week_index: 0, day_index: 0, client_note: 'Week one is easy.' },
      { id, week_index: 1, day_index: 0 },
      { id: bare, week_index: 2, day_index: 0 },
    ];
    await prisma.$transaction((tx) =>
      builder.writePlanAssignmentsInTx(tx, K, A, days, '2026-10-12T00:00:00Z'),
    );
    expect(await daysOf(A)).toEqual(['Week one is easy.', NOTE, null]);
  });

  it('who may autosave the workout may write its note, and nobody else', async () => {
    const [A, C, mine] = [await person(K), await person(K), await workout()];
    const seat = { head_coach_id: K, sub_coach_id: S, client_id: A };
    await prisma.subCoachAssignment.create({ data: seat });
    const master = await program();
    const held = (await builder.cloneProgramToClient(master, A, K)).program.id;
    const other = (await builder.cloneProgramToClient(master, C, K)).program.id;
    const own = await program(S, false);
    const said = async (who: string, id: string) =>
      write(id, { day_note: 'Mine.' }, who).then(
        () => 'saved',
        (e: unknown) => (e instanceof ForbiddenException ? 403 : e),
      );
    const [heldDay, otherDay, ownDay] = [
      await dayAt(held, 0, 0),
      await dayAt(other, 0, 0),
      await dayAt(own, 0, 0),
    ];
    expect([await said(S, heldDay), await said(S, ownDay)]).toEqual(['saved', 'saved']);
    const no = [await said(S, otherDay), await said(S, mine), await said(O, mine)];
    expect([...no, await said(A, mine)]).toEqual([403, 403, 403, 403]);
    // The client moves to another coach: the copy is no longer there for K.
    await prisma.user.update({ where: { id: A }, data: { coach_id: O } });
    await expect(write(heldDay, { day_note: 'Late.' })).rejects.toThrow('Workout plan not found');
  });

  it('two phones at the same moment: one note is saved, the other gets the 409 a name gets', async () => {
    const id = await workout();
    const { index, token } = await head(id);
    const send = (day_note: string) =>
      autosave.applyAutosave(
        id,
        { userId: K },
        {
          ...{ base_revision_index: index, lock_token: token, cause: 'autosave' },
          ops: [{ op: 'plan_meta', meta: { day_note } }],
        },
      );
    const both = await Promise.allSettled([send('One.'), send('Two.')]);
    const lost = both.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(lost.map((r) => r.reason instanceof ConflictException)).toEqual([true]);
    const kept = both[0].status === 'fulfilled' ? 'One.' : 'Two.';
    expect([(await planRow(id)).day_note, (await head(id)).index]).toEqual([kept, index + 1]);
  });

  it('a workout without a version refuses the note with the 409 a name gets, and a day can still be made of it', async () => {
    const [A, bare] = [await person(K), { coach_id: K, name: 'Bare', type: 'strength' as const }];
    const { id } = await prisma.workoutPlan.create({ data: bare });
    const send = (meta: object) => {
      const batch = { base_revision_index: 0, lock_token: '0'.repeat(16), cause: 'autosave' };
      const sent = { ...batch, ops: [{ op: 'plan_meta', meta }] };
      return autosave.applyAutosave(id, { userId: K }, sent).catch((e: ConflictException) => {
        expect(e).toBeInstanceOf(ConflictException);
        return e.message;
      });
    };
    const said = await send({ day_note: NOTE });
    expect(said).toBe('Plan has no revision baseline; cannot autosave/undo');
    expect(await send({ name: 'Other' })).toBe(said);
    await give(id, A, '2026-10-15');
    expect([(await planRow(id)).day_note, await daysOf(A)]).toEqual([null, [null]]);
  });

  it("the client reads the day's note, and never the note of the workout itself", async () => {
    const [A, id] = [await person(K), await workout()];
    await write(id, { day_note: NOTE });
    const { id: day } = await give(id, A, '2026-10-15');
    await write(id, { day_note: 'For the next one.' });
    const { items } = await builder.listMyAssignments(A);
    for (const sent of [items[0], await builder.getMyAssignment(A, day)]) {
      expect(sent).toMatchObject({ client_note: NOTE, workout_plan: { id, name: 'Lower A' } });
      expect(JSON.stringify(sent)).not.toMatch(/day_note|For the next one/);
    }
  });

  it('every version that the services wrote above knows the note', async () => {
    expect(await prisma.workoutPlanRevision.count()).toBeGreaterThan(100);
    const without = await prisma.$queryRaw`SELECT "workout_plan_id", "revision_index"
      FROM "WorkoutPlanRevision" WHERE NOT "plan_meta_json" ? 'day_note'`;
    expect(without).toEqual([{ workout_plan_id: oldOne, revision_index: 1 }]);
  });

  it('the migration adds one empty column, runs a second time, goes back and comes again', async () => {
    const run = async (file: string) => {
      const path = `../../prisma/migrations/20270502013000_workout_day_note/${file}`;
      const sql = readFileSync(join(__dirname, path), 'utf8').replace(/^\s*--.*$/gm, '');
      expect(sql).toContain(`SET LOCAL lock_timeout = '5s'`);
      const steps = sql.split(';').map((step) => step.trim());
      const inside = steps.filter((step) => step && step !== 'BEGIN' && step !== 'COMMIT');
      await prisma.$transaction(inside.map((step) => prisma.$executeRawUnsafe(step)));
    };
    const state = async () => ({
      rules: await prisma.$queryRaw`SELECT * FROM pg_policies ORDER BY tablename, policyname`,
      rows: await prisma.$queryRaw`SELECT count(*)::int AS n FROM "WorkoutPlan"`,
      column: await prisma.$queryRaw`SELECT data_type, is_nullable, column_default
        FROM information_schema.columns WHERE column_name = 'day_note'`,
    });
    const first = await state();
    expect(first.column).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
    await run('migration.sql');
    expect(await state()).toEqual(first);
    await run('down.sql');
    expect(await state()).toEqual({ ...first, column: [] });
    await run('migration.sql');
    expect(await state()).toEqual(first);
    const filled = await prisma.$queryRaw(
      Prisma.sql`SELECT count("day_note")::int AS n FROM "WorkoutPlan"`,
    );
    expect(filled).toEqual([{ n: 0 }]);
  });
});
