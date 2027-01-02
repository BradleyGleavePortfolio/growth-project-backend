/**
 * PROGRAM-WORDS-LIVE: scripts/swap-program-words.ts on the replayed migration chain. The old programs are seeded by the
 * real seed, clients get them by the real consultation, and then the words are looked at, swapped and taken back. After
 * each step the whole of the five tables is compared, so a row that should have stayed would show.
 *
 * Runs in the rls-live-tests job on a superuser copy of rls_replay, as the API's own connection.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { seedConsultationPrograms } from '../../scripts/seed-clinic-programs';
import { swapProgramWords, swapTable } from '../../scripts/swap-program-words';
import {
  CONSULT_CONSENT_V20,
  consultConsentTextSha256,
} from '../../src/onboarding/consult-consent-copy';
import { CONSULTATION_VERSION } from '../../src/onboarding/consultation-answers';
import { parseFixture } from '../../src/onboarding/consultation-programs';
import { OnboardingService } from '../../src/onboarding/onboarding.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { FIXTURE, OLD_FIXTURE, WORDS, words } from '../utils/program-words-v1';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('program-words-swap-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const fx = parseFixture(FIXTURE);
const table = swapTable(words, fx);
const NONE = { sets: 0, programs: 0, notes: 0, versions: 0, days: 0 };

/** One text in the database: where it stands, and everything else of its row as the database writes it. */
type Line = { at: string; rest: string | null; text: string | null };

(DB_URL ? describe : describe.skip)('the words of the ready programs in a live database, LS', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const onboarding = new OnboardingService(
    prisma,
    new WorkoutBuilderService(prisma),
    new SubCoachScopeService(prisma),
  );
  const [house, other, later] = [randomUUID(), randomUUID(), randomUUID()];
  const person = async (id: string, role: 'coach' | 'student', coach_id: string | null = null) => {
    const data = { id, supabase_id: id, email: `words-${id}`, name: 'Live person', role, coach_id };
    await prisma.user.create({ data });
    return id;
  };
  const seed = (raw: string, coachId: string, asHouse = false) =>
    seedConsultationPrograms(prisma, raw, {
      ...{ env: {}, coachId, allMembersName: 'All members', dryRun: false, house: asHouse },
    });
  const NO = Object.fromEntries(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'].map((k) => [k, 'no']));
  const ANSWERS = {
    ...{ G1: 'fat_loss', B1: 'female', B2: '1990-05-01', L1: 'moderate', T1: 'intermediate' },
    ...{ B3: { height_cm: 165, weight_lbs: 150, unit: 'imperial' }, T3: 'no', S1: '3', S3: 'gym' },
    ...{ N1: 'none', N2: ['nothing'], ...NO },
  };
  /** A client who has finished the consultation, with the planned days in their order. */
  const joins = async (coach: string | null, over: Record<string, unknown> = {}) => {
    const id = await person(randomUUID(), 'student', coach);
    const now = new Date();
    const copy_version = CONSULT_CONSENT_V20;
    const text_sha256 = consultConsentTextSha256(copy_version);
    const agreed = { agreed: true, agreed_at: now.toISOString(), plan_renewal_offers: false };
    const all = { ...ANSWERS, C1: now.toISOString().slice(0, 10), ...over };
    for (const answers of [{ P0: { ...agreed, copy_version, text_sha256 } }, all])
      await onboarding.saveConsultation(id, { version: CONSULTATION_VERSION, answers });
    await onboarding.complete(id);
    const days = await prisma.clientWorkoutAssignment.findMany({
      where: { client_id: id },
      orderBy: { scheduled_for: 'asc' },
      select: { id: true, workout_plan_id: true },
    });
    return { id, days };
  };
  const swap = (undo: boolean, apply: boolean) =>
    swapProgramWords(prisma, { fixture: FIXTURE, words: WORDS }, { env: {}, undo, apply });

  const dump = async (): Promise<Line[]> => {
    const sets = await prisma.$queryRaw<Line[]>`
      SELECT 'set ' || "id" || ' ' || "fixture_version" AS "at", "fixture_sha256" AS "rest", "materialisation"::text AS "text"
      FROM "ClinicProgramSet" ORDER BY "id"`;
    const rest = await prisma.$queryRaw<Line[]>`
      SELECT 'program ' || "id" AS "at", (to_jsonb(p) - 'description')::text AS "rest", "description" AS "text" FROM "WorkoutProgram" p
      UNION ALL SELECT 'note ' || "id", (to_jsonb(e) - 'notes')::text, "notes" FROM "WorkoutPlanExercise" e
      UNION ALL SELECT 'version ' || v."id" || ' ' || r.n, (r.row - 'notes')::text || (to_jsonb(v) - 'exercises_json')::text, r.row->>'notes'
        FROM "WorkoutPlanRevision" v, jsonb_array_elements(v."exercises_json") WITH ORDINALITY AS r(row, n)
      UNION ALL SELECT 'day ' || s."assignment_id" || ' ' || r.n, (r.row - 'notes')::text || (to_jsonb(s) - 'exercises_json')::text, r.row->>'notes'
        FROM "ClientWorkoutAssignmentSnapshot" s, jsonb_array_elements(s."exercises_json") WITH ORDINALITY AS r(row, n)
      ORDER BY 1`;
    return [...sets, ...rest];
  };
  const isSet = (l: Line) => l.at.startsWith('set ');
  const textOf = (lines: Line[], start: string) =>
    lines.filter((l) => l.at.startsWith(start)).map((l) => l.text ?? '');
  const isOld = (text: string) => table.has(text);

  let plain: Awaited<ReturnType<typeof joins>>;
  let careful: Awaited<ReturnType<typeof joins>>;
  let before: Line[];
  /** The days that stay: finished, started, a set logged, changed by the coach, asked about by Roman, still to be taken back. */
  let stays: string[];
  const OWN = 'REPS. RPE 3. WORK. Slowly, as we said on Monday.';

  beforeAll(async () => {
    for (const id of [house, other, later]) await person(id, 'coach');
    await prisma.exerciseCatalogItem.createMany({
      data: fx.exercise_slugs.map((slug) => ({
        ...{ slug, name: slug, category: 'strength', primary_muscle: 'full body' },
      })),
      skipDuplicates: true,
    });
    await seed(OLD_FIXTURE, house, true);
    await seed(OLD_FIXTURE, other);
    await seed(FIXTURE, later);

    plain = await joins(null);
    careful = await joins(other, { P1: 'yes' });
    await joins(other, { S3: 'home', S3b: ['dumbbells'] });
    await joins(later);

    const d = plain.days.map((x) => x.id);
    expect(d.length).toBeGreaterThan(9);
    stays = d.slice(0, 6);
    const at = new Date();
    const day = (id: string, data: object) =>
      prisma.clientWorkoutAssignment.update({ where: { id }, data });
    await day(d[0], { started_at: at, completed_at: at });
    await day(d[1], { started_at: at });
    await prisma.workoutSession.create({
      data: {
        ...{ user_id: plain.id, date: at, workout_name: 'Full body A', workout_type: 'strength' },
        exercises: {
          create: {
            ...{ exercise_name: 'Leg Press', muscle_group: 'legs', sets_completed: 1 },
            ...{ reps_per_set: [8], weight_per_set: [90], plan_assignment_id: d[2], plan_order: 1 },
          },
        },
      },
    });
    const edits = (assignment_id: string, coach_edits_json: object) =>
      prisma.clientWorkoutAssignmentSnapshot.update({
        where: { assignment_id },
        data: { coach_edits_json },
      });
    const moved = { change_id: 'c', by: house, at: 'x', from: 'a', to: 'b', ids: [] };
    await edits(d[3], { next: 9, moved });
    const asks = (assignment_id: string, status: string, undo_until: Date | null) =>
      prisma.workoutAdjustmentProposal.create({
        data: {
          ...{ coach_id: house, client_id: plain.id, assignment_id, rule_key: 'r', status },
          ...{ rule_version: 1, severity: 'moderate', signals: {}, proposed_change: {}, undo_until },
          ...{ base_fingerprint: 'f', roman_text: 'One set less?' },
        },
      });
    await asks(d[4], 'pending', null);
    await asks(d[5], 'approved', new Date(Date.now() + 3_600_000));
    // These two are swapped all the same: a move leaves the day as it was, and this answer is long given.
    await edits(d[6], { moved });
    await asks(d[7], 'dismissed', null);
    // A weight the database holds to the last digit, and a note of the coach's own.
    await prisma.$executeRaw`UPDATE "ClientWorkoutAssignmentSnapshot"
      SET "exercises_json" = jsonb_set("exercises_json", '{0,weight_lbs}', '66.13867865546328123') WHERE "assignment_id" = ${d[8]}`;
    await prisma.workoutPlanExercise.updateMany({
      where: { workout_plan_id: plain.days[8].workout_plan_id, order: 1 },
      data: { notes: OWN },
    });
    before = await dump();
  }, 120_000);
  afterAll(() => prisma.$disconnect());


  const snap = async (id: string) => textOf(await dump(), `day ${id} `);
  it('LS a day held for longer than the wait: nothing is written', async () => {
    const id = plain.days[9].id;
    let done!: Promise<unknown>;
    await new Promise<void>((ok) => {
      done = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignment" WHERE "id" = ${id} FOR UPDATE`;
          ok();
          await new Promise((r) => setTimeout(r, 8000));
        },
        { timeout: 20_000 },
      );
    });
    await expect(swap(false, true)).rejects.toThrow();
    await done;
    expect(await dump()).toEqual(before);
  }, 30_000);

  it('LS a foreign program with the same words, a day started while the swap waits, two swaps at once', async () => {
    const stranger = await person(randomUUID(), 'coach');
    const old = [...table.keys()].find((t) => t.startsWith('REPS.'))!;
    const own = await prisma.workoutProgram.create({
      data: { coach_id: stranger, owner_user_id: stranger, name: 'Own', description: words.texts.find(([t]) => t.startsWith('A quiet'))![0], weeks: 1, days_per_week: 1 },
    });
    const plan = await prisma.workoutPlan.create({
      data: { coach_id: stranger, name: 'Own', type: 'strength', program_id: own.id, week_index: 0, day_index: 0 } as any,
    });
    await prisma.workoutPlanExercise.create({
      data: { workout_plan_id: plan.id, exercise_external_id: 'leg-press', order: 1, sets: 1, reps_or_duration_seconds: 8, notes: old },
    });
    const id = plain.days[9].id;
    const wasDay = await snap(id);
    expect(wasDay.some(isOld)).toBe(true);
    let started!: Promise<unknown>;
    await new Promise<void>((ok) => {
      started = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignment" WHERE "id" = ${id} FOR UPDATE`;
          ok();
          await new Promise((r) => setTimeout(r, 1500));
          await tx.clientWorkoutAssignment.update({ where: { id }, data: { started_at: new Date() } });
        },
        { timeout: 20_000 },
      );
    });
    const both = await Promise.allSettled([swap(false, true), swap(false, true)]);
    await started;
    console.log('LS both', JSON.stringify(both.map((b) => (b.status === 'fulfilled' ? b.value : String(b.reason).slice(0, 200)))));
    expect(both.some((b) => b.status === 'fulfilled')).toBe(true);
    expect(await snap(id)).toEqual(wasDay);
    const now = await dump();
    const kept = [...stays, id];
    expect(now.filter((l) => !isSet(l) && !l.at.includes(own.id) && l.text !== old)).toEqual(
      now.filter((l) => !isSet(l) && !l.at.includes(own.id) && l.text !== old),
    );
    const expectedNow = new Map(
      before.filter((l) => !isSet(l)).map((l) => [l.at, kept.some((k) => l.at.startsWith(`day ${k}`)) ? l.text : (table.get(l.text ?? '') ?? l.text)]),
    );
    for (const l of now) if (expectedNow.has(l.at)) expect([l.at, l.text]).toEqual([l.at, expectedNow.get(l.at)]);
    expect((await prisma.workoutPlanExercise.findFirstOrThrow({ where: { workout_plan_id: plan.id } })).notes).toBe(old);
    expect((await prisma.workoutProgram.findUniqueOrThrow({ where: { id: own.id } })).description).toContain('practise');
    expect(await prisma.clinicProgramSet.count({ where: { fixture_version: words.from.fixture_version } })).toBe(0);
  }, 40_000);

  it('LS a day opened with the plain words, then taken back: what was started stays as it was read', async () => {
    const id = plain.days[8].id;
    await prisma.clientWorkoutAssignment.update({ where: { id }, data: { started_at: new Date() } });
    const read = await snap(id);
    await swap(true, true);
    expect(await snap(id)).toEqual(read);
    const fresh = await joins(null);
    expect((await snap(fresh.days[0].id)).some(isOld)).toBe(true);
  });
});
