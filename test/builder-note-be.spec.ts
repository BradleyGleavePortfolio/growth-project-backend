/**
 * BUILDER-NOTE-BE: what the autosave takes for a workout's note and minutes, the note in the copy sign-up makes for a
 * new client, and a walk over the source: every place that writes a version of a workout, or a client's day, says what
 * happens to the note. The rest runs on a live database: test/rls/builder-note-be.spec.ts.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException } from '@nestjs/common';
import { parseFixture } from '../src/onboarding/consultation-programs';
import { OnboardingService } from '../src/onboarding/onboarding.service';
import { PlanMetaOpSchema } from '../src/workout-builder/workout-builder-autosave.dto';
import { WorkoutBuilderAutosaveService } from '../src/workout-builder/workout-builder-autosave.service';
import { stub } from './utils/trial-fakes';

type Row = Record<string, unknown>;

describe('BUILDER-NOTE: what a plan_meta change takes', () => {
  const read = (meta: Row) => {
    const { success, data } = PlanMetaOpSchema.safeParse({ op: 'plan_meta', meta });
    return success ? data.meta : 'refused';
  };
  // One emoji counts as two, as the phone's own counter has it (the length of a string).
  const STRONG = '\u{1F4AA}';

  it.each([
    ['a note, without the spaces around it', '  Move the bar fast.\n', 'Move the bar fast.'],
    ['280 letters', 'a'.repeat(280), 'a'.repeat(280)],
    ['280 letters and spaces around them', ` ${'a'.repeat(280)} `, 'a'.repeat(280)],
    ['140 emoji, two each', STRONG.repeat(140), STRONG.repeat(140)],
    ['a line break inside, as one letter', `a\n${'b'.repeat(278)}`, `a\n${'b'.repeat(278)}`],
    ['text that looks like code', "<b>${1}</b> '; --", "<b>${1}</b> '; --"],
    ['only spaces, as no note', '   \n ', null],
    ['nothing, as no note', '', null],
    ['null, as no note', null, null],
  ])('takes %s', (_name, day_note, kept) => {
    expect(read({ day_note })).toEqual({ day_note: kept });
  });

  it.each([
    ['281 letters', { day_note: 'a'.repeat(281) }],
    ['140 emoji and a letter', { day_note: `${STRONG.repeat(140)}a` }],
    ['a number', { day_note: 7 }],
    ['an unknown key beside it', { day_note: 'Slow.', client_note: 'x' }],
    ['0 minutes', { duration_estimate_minutes: 0 }],
    ['601 minutes', { duration_estimate_minutes: 601 }],
    ['half a minute', { duration_estimate_minutes: 45.5 }],
    ['minutes as text', { duration_estimate_minutes: '45' }],
    ['no field at all', {}],
  ])('refuses %s', (_name, meta) => {
    expect(read(meta)).toBe('refused');
  });

  it('takes minutes from 1 to 600, and null for none; the other fields are as they were', () => {
    for (const duration_estimate_minutes of [1, 600, null]) {
      expect(read({ duration_estimate_minutes })).toEqual({ duration_estimate_minutes });
    }
    const today = { name: 'A', type: 'cardio', duration_weeks: 4, week_index: 0, day_index: 6 };
    expect(read(today)).toEqual(today);
  });

  it('281 letters and an empty batch are the 400 that a name too long gets', async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    const none = stub<never>({});
    const service = new WorkoutBuilderAutosaveService(none, none, none, none);
    const batch = (...ops: Row[]) => ({
      ...{ base_revision_index: 0, lock_token: '0'.repeat(16), cause: 'autosave' },
      ops,
    });
    const said = (body: Row) =>
      service.applyAutosave('p', { userId: 'k' }, body).catch((e: BadRequestException) => {
        expect(e).toBeInstanceOf(BadRequestException);
        return JSON.stringify(e.getResponse());
      });
    const meta = (key: string, length: number) =>
      batch({ op: 'plan_meta', meta: { [key]: 'a'.repeat(length) } });
    const tooLong = String(await said(meta('name', 281)));
    const asName = String(await said(meta('day_note', 281))).replace('day_note', 'name');
    expect(asName.replaceAll('280', '120')).toBe(tooLong);
    expect(await said(batch())).toContain('ops');
  });
});

describe('BUILDER-NOTE: the copy sign-up makes of a starter program', () => {
  it('has the note of each master day on the same day, on the row and in its first version', async () => {
    const seed = join(__dirname, '..', 'seed');
    const file = readdirSync(seed).find((f) => /-programs\.v1\.json$/.test(f))!;
    const fixture = parseFixture(readFileSync(join(seed, file), 'utf8'));
    const { plans } = fixture.programs.find((p) => p.fixture_key === 'considered-strength')!;
    const noteOf = (day: number) => (day % 3 === 1 ? `Note of day ${day}.` : null);
    const master = plans.map((p, i) => {
      const exercises = p.exercises.map((e) => ({
        ...e,
        alternative_external_ids: [],
        unit: 'reps',
      }));
      return { id: `day-${i}`, ...p.data, day_note: noteOf(i), exercises };
    });
    const program = { id: 'm', owner_user_id: 'K', is_template: true, archived_at: null, weeks: 4 };
    const made: Row[] = [];
    const versions: Row[] = [];
    const keep = (list: Row[]) => async (args: { data: Row }) => {
      list.push(args.data);
      return { id: `row-${list.length}` };
    };
    const saved = async () => ({ id: 'saved' });
    const tx = {
      workoutProgram: { findUnique: async () => program, create: saved, update: saved },
      workoutPlan: { findMany: async () => master, create: keep(made), update: saved },
      workoutPlanExercise: { createMany: saved },
      workoutPlanRevision: { create: keep(versions) },
      workoutProgramRevision: { create: saved },
    };
    const service = stub<Record<string, (...a: unknown[]) => Promise<unknown>>>(
      Object.assign(Object.create(OnboardingService.prototype), {
        workoutBuilder: { writeProgramAssignmentsInTx: async () => ({ assignments: [] }) },
      }),
    );
    const choice = { program_key: 'considered-strength', rule_priority: 1, requested_days: 3 };
    const sel = {
      ...choice,
      selected_days: 3,
      equipment_variant: 'gym',
      overlay: null,
      inputs: {},
    };
    await service.materialiseAndAssignInTx(
      ...[tx, { id: 'K', tenant_id: 'K' }, 'K', 'client', 'm', sel, fixture.materialisation],
      '2026-11-09',
    );
    expect(made.length).toBeGreaterThan(3);
    const from = made.map((r) => noteOf(Number(String(r.cloned_from_plan_id).slice(4))));
    expect(from.filter(Boolean).length).toBeGreaterThan(1);
    expect(made.map((r) => r.day_note)).toEqual(from);
    expect(versions.map((v) => (v.plan_meta_json as Row).day_note)).toEqual(from);
  });
});

describe('BUILDER-NOTE: every place in the source', () => {
  const src = join(__dirname, '..', 'src');
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .map((name) => ({ name, text: readFileSync(join(src, name), 'utf8') }));
  /** The text after each match, as far as one row reaches. */
  const after = (find: RegExp, length: number) =>
    files.flatMap(({ name, text }) =>
      [...text.matchAll(find)].map((m) => ({ name, row: text.slice(m.index, m.index + length) })),
    );

  it('that writes a version of a workout writes the note in it', () => {
    // A version's other fields are read with `plan_meta_json: true`, which writes nothing.
    const writers = after(/plan_meta_json: (?!true)/g, 420);
    expect(new Set(writers.map((w) => w.name)).size).toBeGreaterThanOrEqual(8);
    const silent = writers.filter((w) => !/planMetaJson\(|day_note|args\.planMeta/.test(w.row));
    expect(silent.map((w) => w.name)).toEqual([]);
  });

  it("that makes a client's day says where its text comes from", () => {
    const makers = after(/\bclientWorkoutAssignment\.create\(|assignmentRows\.push\(/g, 700);
    expect(makers.length).toBeGreaterThanOrEqual(4);
    const silent = makers.filter((w) => !/client_note/.test(w.row)).map((w) => w.name);
    // finishRemovedDay: a day the coach took away while the client did it; it has no text, as before.
    expect(silent).toEqual(['workout-builder/workout-builder.service.ts']);
    // Many days in one go: only from the rows that are looked at above.
    const inOneGo = after(/\bclientWorkoutAssignment\.(createMany\w*|upsert)\(/g, 80);
    expect(inOneGo.length).toBeGreaterThanOrEqual(1);
    const others = inOneGo.filter((w) => !/data: assignmentRows/.test(w.row));
    expect(others.map((w) => w.name)).toEqual([]);
  });

  it('that makes a workout takes the note along, except a new workout and an import', () => {
    // A day of a program and a copied week are both written from dayPlanRows, whose row is looked at itself.
    const makers = after(
      /\bworkoutPlan\.create\((?!\{ data: planRow \})|\bplanRows\.push\(|\bplanRow = \{/g,
      600,
    );
    expect(makers.length).toBeGreaterThanOrEqual(7);
    const silent = makers.filter((w) => !/day_note/.test(w.row)).map((w) => w.name);
    const [imported, blank] = ['scout/reconstruct/native/native-writers.ts', 'workout-builder'];
    expect(silent.sort()).toEqual([imported, `${blank}/workout-builder.service.ts`]);
  });
});
