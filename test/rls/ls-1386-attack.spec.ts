/** LS lens, throwaway: runs on main and on the head of the change; a case that needs the column is left out on main. */
import { randomUUID } from 'crypto';
import { EditWorkoutPlanMaterializer } from '../../src/ai/gateway/materialisers/edit-workout-plan.materialiser';
import { snapshotFromRevisionJson } from '../../src/ai/gateway/materialisers/__shared/workout-diff.types';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutType } from '../../src/workout-builder/workout-builder.dto';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
type Any = any; // eslint-disable-line
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('LS-1386 attack', () => {
  const prisma: Any = new PrismaService({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  } as Any);
  const scope = new SubCoachScopeService(prisma);
  const builder: Any = new WorkoutBuilderService(prisma, undefined, scope);
  const delivery = new ProgramDeliveryService(prisma);
  const library: Any = new ProgramLibraryService(prisma, builder, delivery, scope);
  const quiet: Any = { capture: () => undefined, createNotification: async () => ({}) };
  const autosave: Any = new WorkoutBuilderAutosaveService(prisma, builder, quiet, scope);
  /** A second server process: the test address may allow one connection each. */
  const other: Any = new PrismaService({ datasources: { db: { url: DB_URL } } } as Any);
  const otherScope = new SubCoachScopeService(other);
  const otherAutosave: Any = new WorkoutBuilderAutosaveService(other, new WorkoutBuilderService(other, undefined, otherScope), quiet, otherScope);
  const K = randomUUID();
  let HAS = false;
  let queries = 0;

  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: coach_id ? 'student' : 'coach', coach_id },
    });
    return id;
  };
  const row = (id: string): Promise<Any> => prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
  const head = async (id: string) => {
    const p = await row(id);
    const at = await prisma.workoutPlanRevision.findUniqueOrThrow({ where: { id: p.head_revision_id } });
    return { at, index: at.revision_index, meta: at.plan_meta_json as Any, token: computeLockToken(id, p.version, at.id) };
  };
  const save = async (id: string, ...ops: object[]) => {
    const { index, token } = await head(id);
    return autosave.applyAutosave(id, { userId: K }, { base_revision_index: index, lock_token: token, cause: 'autosave', ops });
  };
  const write = (id: string, meta: object) => save(id, { op: 'plan_meta', meta });
  const add = (order: number, exercise_external_id: string) => ({
    op: 'upsert_exercise',
    payload: { exercise_external_id, order, sets: 3, reps_or_duration_seconds: 5 },
  });
  const workout = async () => {
    const { id } = await builder.createPlan(K, { name: 'Old name', type: WorkoutType.strength, duration_estimate_minutes: 45 });
    await save(id, add(1, 'seed:legs-001'), add(2, 'plank'));
    return id as string;
  };
  const program = async (weeks: number) => {
    const { id } = await library.createProgram(K, { name: 'Base', weeks, days_per_week: 3 }, randomUUID());
    for (let w = 0; w < weeks; w += 1)
      for (const d of [0, 2, 4]) await library.setDay(K, id, w, d, { source: 'blank' }, randomUUID());
    return id as string;
  };
  const dayAt = async (program_id: string, week_index: number, day_index: number) =>
    (await prisma.workoutPlan.findFirstOrThrow({ where: { program_id, week_index, day_index, archived_at: null } })).id as string;
  const daysOf = (client_id: string): Promise<Any[]> =>
    prisma.clientWorkoutAssignment.findMany({ where: { client_id }, orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }], include: { snapshot: true } });
  const when = '2026-10-15T00:00:00Z';

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    process.env.FEATURE_MWB_AI_LIVE_CREATE = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'builder-note-test-secret-0123456789';
    await person(null, K);
    const c = await prisma.$queryRaw`SELECT 1 FROM information_schema.columns WHERE table_name = 'WorkoutPlan' AND column_name = 'day_note'`;
    HAS = c.length === 1;
    console.warn(`LS-1386 column on this tree: ${HAS}`);
    prisma.$on('query', () => (queries += 1));
  });
  afterAll(async () => {
    await other.$disconnect();
    await prisma.$disconnect();
  });

  describe('the coach gives the workout while the save of its last change is still on its way', () => {
    /** The real autosave, held after it has the row and before it writes its version. */
    const during = async (id: string, ops: object[], run: () => Promise<unknown>) => {
      let open: () => void = () => undefined;
      let there: () => void = () => undefined;
      const gate = new Promise<void>((r) => (open = r));
      const inside = new Promise<void>((r) => (there = r));
      const real = otherAutosave.writeRevision.bind(autosave);
      otherAutosave.writeRevision = async (...a: Any[]) => {
        there();
        await gate;
        return real(...a);
      };
      try {
        const { index, token } = await head(id);
        const saving = otherAutosave.applyAutosave(id, { userId: K }, { base_revision_index: index, lock_token: token, cause: 'autosave', ops });
        await inside;
        const giving = run();
        await wait(700);
        open();
        await saving;
        await giving;
      } finally {
        otherAutosave.writeRevision = real;
      }
    };
    const change = () => [
      { op: 'plan_meta', meta: { name: 'New name', ...(HAS ? { day_note: 'New note.' } : {}) } },
      add(3, 'seed:push-003'),
    ];
    const seen = async (client: string) => {
      const [d] = await daysOf(client);
      return { name: d.snapshot.plan_name, rows: d.snapshot.exercises_json.length, version: d.snapshot.source_version, note: d.client_note };
    };
    const fresh = () => ({ name: 'New name', rows: 3, version: 3, note: HAS ? 'New note.' : null });

    it('RACE one client: the day has what was saved before the day was made', async () => {
      const [A, id] = [await person(K), await workout()];
      if (HAS) await write(id, { day_note: 'Old note.' });
      await during(id, change(), () => builder.assignPlan(K, id, { client_id: A, scheduled_for: when }));
      const got = await seen(A);
      console.warn(`LS-1386 RACE one: ${JSON.stringify(got)}`);
      expect(got).toEqual({ ...fresh(), version: got.version });
    });
    it('RACE several clients: the first one has it too', async () => {
      const [A, B, id] = [await person(K), await person(K), await workout()];
      if (HAS) await write(id, { day_note: 'Old note.' });
      await during(id, change(), () => builder.assignPlanToSeveral(K, id, { client_ids: [A, B], scheduled_for: when }));
      const got = [await seen(A), await seen(B)];
      console.warn(`LS-1386 RACE several: ${JSON.stringify(got)}`);
      expect(got.map((g) => [g.name, g.rows, g.note])).toEqual([A, B].map(() => ['New name', 3, fresh().note]));
    });
    it('RACE a program in place: its first day has it', async () => {
      const [A, master] = [await person(K), await program(1)];
      const id = await dayAt(master, 0, 0);
      await during(id, change(), () => builder.assignProgramToClient(K, master, { client_id: A, start_date: '2026-10-12' }));
      const got = await seen(A);
      console.warn(`LS-1386 RACE program: ${JSON.stringify(got)}`);
      expect([got.name, got.rows, got.note]).toEqual(['New name', 1, fresh().note]);
    });
  });

  it('COUNT of the questions: 36 days and 45 clients', async () => {
    const cost = async (run: () => Promise<unknown>) => {
      await wait(150);
      const before = queries;
      await run();
      await wait(150);
      return queries - before;
    };
    const [master, id] = [await program(12), await workout()];
    if (HAS) {
      await write(await dayAt(master, 0, 0), { day_note: 'A note.' });
      await write(id, { day_note: 'A note.' });
    }
    const clients: string[] = [];
    for (let i = 0; i < 45; i += 1) clients.push(await person(K));
    const start_date = '2026-10-12';
    const numbers = {
      one_workout_one_client: await cost(() => builder.assignPlan(K, id, { client_id: clients[0], scheduled_for: when })),
      one_workout_45_clients: await cost(() => builder.assignPlanToSeveral(K, id, { client_ids: clients, scheduled_for: '2026-10-16T00:00:00Z' })),
      program_36_days_in_place: await cost(() => builder.assignProgramToClient(K, master, { client_id: clients[1], start_date })),
      program_36_days_45_clients: await cost(() => library.bulkAssign(K, master, { client_ids: clients, start_date }, randomUUID())),
      client_reads_the_list: await cost(() => builder.listMyAssignments(clients[1])),
      copy_of_the_program: await cost(() => library.duplicateProgram(K, master, {}, randomUUID())),
    };
    console.warn(`LS-1386 COUNT ${JSON.stringify(numbers)}`);
    expect(numbers.program_36_days_45_clients).toBeGreaterThan(45);
  }, 180_000);

  const only = (name: string, run: () => Promise<void>) =>
    it(name, async () => {
      if (!HAS) return;
      await run();
    }, 60_000);

  only('two plan_meta changes in one batch keep the note, in both orders; the last text wins', async () => {
    const id = await workout();
    const meta = (m: object) => ({ op: 'plan_meta', meta: m });
    await save(id, meta({ day_note: 'One.' }), meta({ duration_estimate_minutes: 30 }), meta({ name: 'N' }));
    expect(await row(id)).toMatchObject({ day_note: 'One.', duration_estimate_minutes: 30, name: 'N' });
    await save(id, meta({ day_note: 'Two.' }), add(3, 'x'), meta({ day_note: 'Three.' }));
    expect((await head(id)).meta.day_note).toBe('Three.');
    await save(id, meta({ day_note: 'Four.' }), meta({ day_note: null }));
    expect([(await row(id)).day_note, (await head(id)).meta.day_note]).toEqual([null, null]);
    await write(id, { duration_estimate_minutes: null });
    expect(await row(id)).toMatchObject({ day_note: null, duration_estimate_minutes: null });
  });

  only('a batch with the note and forty rows that is refused leaves nothing; the same batch without the fault saves once', async () => {
    const id = await workout();
    await write(id, { day_note: 'Before.' });
    const { index, token } = await head(id);
    const forty = Array.from({ length: 40 }, (_, i) => add(i + 3, `move-${i}`));
    const send = (...ops: object[]) =>
      autosave.applyAutosave(id, { userId: K }, { base_revision_index: index, lock_token: token, cause: 'autosave', ops });
    const note = { op: 'plan_meta', meta: { day_note: 'After.', duration_estimate_minutes: 20 } };
    await expect(send(note, ...forty, { op: 'remove_exercise', row_id: randomUUID() })).rejects.toThrow('not a live row');
    const same = await row(id);
    expect([same.day_note, same.duration_estimate_minutes, (await head(id)).index]).toEqual(['Before.', 45, index]);
    await send(note, ...forty);
    await expect(send(note, ...forty)).rejects.toMatchObject({ status: 409 });
    expect([(await row(id)).day_note, (await head(id)).index]).toEqual(['After.', index + 1]);
    expect(await prisma.workoutPlanExercise.count({ where: { workout_plan_id: id, archived_at: null } })).toBe(42);
    await autosave.applyUndo(id, { userId: K }, { to_revision_index: index });
    expect(await row(id)).toMatchObject({ day_note: 'Before.', duration_estimate_minutes: 45 });
    await autosave.applyUndo(id, { userId: K }, { to_revision_index: index + 1 });
    expect(await row(id)).toMatchObject({ day_note: 'After.', duration_estimate_minutes: 20 });
  });

  only('an AI change between two notes: undo to each version puts the note of that version back', async () => {
    const [A, id] = [await person(K), await workout()];
    await builder.assignPlan(K, id, { client_id: A, scheduled_for: when });
    await write(id, { day_note: 'One.' });
    const { at, index } = await head(id);
    const [{ client_ref }] = snapshotFromRevisionJson(at.exercises_json, at.plan_meta_json).exercises;
    const capability = 'draft.edit_workout_plan';
    const payload = { capability, target_plan_id: id, base_revision_index: index, diff: [{ kind: 'update_exercise', client_ref, sets: 5 }] };
    const draft = await prisma.aiActionDraft.create({ data: { capability, requester_id: K, tenant_coach_id: K, payload } });
    await new EditWorkoutPlanMaterializer(prisma, scope, quiet).materialize(draft);
    const ai = (await head(id)).index;
    await write(id, { day_note: 'Two.' });
    const two = (await head(id)).index;
    const got: unknown[] = [];
    for (const to of [ai, two, index, 1, two, 1, ai]) {
      await autosave.applyUndo(id, { userId: K }, { to_revision_index: to });
      const [r, h] = [await row(id), await head(id)];
      expect(h.meta.day_note).toBe(r.day_note);
      got.push(r.day_note);
    }
    expect(got).toEqual(['One.', 'Two.', 'One.', null, 'Two.', null, 'One.']);
    expect((await daysOf(A)).map((d) => d.client_note)).toEqual([null]);
  });

  only('a delivery that runs twice with one key gives one day and one text, whatever the note says by then', async () => {
    const [A, B, master, id] = [await person(K), await person(K), await program(1), await workout()];
    const first = await dayAt(master, 0, 0);
    await write(first, { day_note: 'First.' });
    await write(id, { day_note: 'First.' });
    const key = randomUUID();
    const go = () => library.bulkAssign(K, master, { client_ids: [A], start_date: '2026-10-12' }, key);
    const one = () => builder.assignPlan(K, id, { client_id: B, scheduled_for: when }, key);
    await go();
    const { id: day } = await one();
    await write(first, { day_note: 'Second.' });
    await write(id, { day_note: 'Second.' });
    await go();
    expect((await one()).id).toBe(day);
    expect((await daysOf(A)).map((d) => d.client_note)).toEqual(['First.', null, null]);
    expect((await daysOf(B)).map((d) => d.client_note)).toEqual(['First.']);
  });

  only('a copy of a copy of a copy, a day copied onto itself, a day cleared and copied again', async () => {
    const [A, master] = [await person(K), await program(2)];
    await write(await dayAt(master, 0, 2), { day_note: 'Mine.' });
    const second = (await library.duplicateProgram(K, master, {}, randomUUID())).id;
    const third = (await library.duplicateProgram(K, second, {}, randomUUID())).id;
    const fourth = (await builder.forkTemplate(third, K)).program.id;
    const { results } = await library.bulkAssign(K, fourth, { client_ids: [A], start_date: '2026-10-12' }, randomUUID());
    const last = String(results[0].program_id);
    expect((await row(await dayAt(last, 0, 2))).day_note).toBe('Mine.');
    expect((await daysOf(A)).map((d) => d.client_note)).toEqual([null, 'Mine.', null, null, null, null]);
    const from = { source: 'copy_day', from_week_index: 0, from_day_index: 2 };
    await expect(library.setDay(K, master, 0, 2, from, randomUUID())).rejects.toMatchObject({ status: 409 });
    await library.clearDay(K, master, 1, 2);
    await library.setDay(K, master, 1, 2, from, randomUUID());
    await write(await dayAt(master, 0, 2), { day_note: 'Changed.' });
    expect((await row(await dayAt(master, 1, 2))).day_note).toBe('Mine.');
    // Undo in a copy stops at the copy's own first version, which has the note.
    const copied = await dayAt(second, 0, 2);
    await write(copied, { day_note: null });
    await autosave.applyUndo(copied, { userId: K }, { to_revision_index: 0 });
    expect((await row(copied)).day_note).toBe('Mine.');
  });

  only('letters that phones and servers count differently, and letters a database does not take', async () => {
    const id = await workout();
    const e = 'e\u0301';
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const tries: Array<[string, string]> = [
      ['140 letters with an accent of their own (280 long)', e.repeat(140)],
      ['the same and one more accent (281 long)', `${e.repeat(140)}\u0301`],
      ['35 families of 8 (280 long)', family.repeat(35)],
      ['35 families and a letter (281 long)', `${family.repeat(35)}a`],
      ['only a zero-width space', '\u200B'],
      ['only no-break spaces', '\u00A0\u00A0'],
      ['half an emoji', 'a\uD83D'],
      ['a zero letter', 'a\u0000b'],
    ];
    const out: string[] = [];
    for (const key of ['day_note', 'name']) {
      for (const [what, text] of tries) {
        const said = await write(id, { [key]: text }).then(
          async () => `saved ${JSON.stringify((await row(id))[key]).slice(0, 14)} (${String((await row(id))[key] ?? '').length})`,
          (x: Any) => `${x.status ?? 'not an HTTP answer'} ${String(x.message).replace(/\s+/g, ' ').slice(-90)}`,
        );
        out.push(`${key} | ${what} | ${said}`);
      }
    }
    console.warn(`LS-1386 LETTERS\n${out.join('\n')}`);
    expect(out.slice(0, 5).map((l) => l.split('| ')[2].split(' ')[0])).toEqual(['saved', '400', 'saved', '400', 'saved']);
  });

  only('what the coach and the client are sent', async () => {
    const [A, id] = [await person(K), await workout()];
    await write(id, { day_note: 'SECRET-OF-THE-WORKOUT' });
    const { id: day } = await builder.assignPlan(K, id, { client_id: A, scheduled_for: when });
    await prisma.clientWorkoutAssignment.update({ where: { id: day }, data: { client_note: 'for the day' } });
    const done = await builder.completeAssignment(A, day, { idempotency_key: randomUUID() });
    const sent = [await builder.listMyAssignments(A), await builder.getMyAssignment(A, day), done];
    for (const s of sent) expect(JSON.stringify(s)).not.toMatch(/day_note|SECRET/);
    const list = await builder.listPlans(K);
    expect(list.items.every((p: Any) => 'day_note' in p)).toBe(true);
  });
});
