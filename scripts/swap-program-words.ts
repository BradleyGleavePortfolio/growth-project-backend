/**
 * scripts/swap-program-words.ts (PROGRAM-WORDS-LIVE)
 *
 * The ready programs speak plain words since clinic-programs.v2. A deploy does not change what is already in the
 * database; this swaps the words there and nothing else. It makes no second set, as the seed would.
 *
 * Which programs: every set seeded from the v1 file (its version and hash), its masters and the copies made of them.
 * A text is changed only when it is, letter for letter, one of the old texts of seed/clinic-programs.words.json, also
 * with the extra-care words behind it. What a coach wrote or changed does not match and stays.
 *
 *   sets      the stored words new clients get; the set is then marked as v2, so the seed says "already seeded"
 *   programs  the description of a master or a copy
 *   notes     the notes of its days, in every stored version of a day too, so that an undo does not bring them back
 *   days      a client's planned days. A day that is started, done or has a logged set stays as it was read. So does
 *             one the coach changed and one with a suggestion of Roman that can still be answered or taken back: both
 *             are held by the text that stands ("days kept").
 *
 * Counts by default and writes nothing. --apply counts, writes in one transaction and stops, with nothing written,
 * when a write does not meet its count. --undo is the same the other way round, for the sets seeded from the v1 file
 * only. Safe to run twice. It prints one line of counts, never a name or an id.
 *
 *   swap-program-words [--undo] [--apply]
 *
 * Production needs the same approval as the seed (assertSeedAllowed). Nothing runs this on a merge, a deploy or a
 * boot: only .github/workflows/house-words.yml does, and the owner approves each run.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import { describeFailure } from '../src/observability/log-pii';
import {
  extraCareNote,
  parseFixture,
  type ParsedFixture,
} from '../src/onboarding/consultation-programs';
import { programIdsInConsultationSet } from '../src/workout-builder/program-guards';
import { assertSeedAllowed, type SeedEnv, workspaceSlug } from './seed-clinic-programs';

const TAG = '[house-words]';

export interface WordsFile {
  from: { fixture_version: string; sha256: string };
  to_version: string;
  /** Old and new, each once. */
  texts: [string, string][];
}

export interface SwapCounts {
  sets: number;
  programs: number;
  notes: number;
  versions: number;
  days: number;
  days_kept: number;
}

/** Old to new: the file's texts, and each note of a main exercise as an extra-care client has it. */
export function swapTable(words: WordsFile, fx: ParsedFixture): Map<string, string> {
  const table = new Map(words.texts);
  const now = fx.materialisation.overlays['extra-care'];
  const before = words.texts.find(([, text]) => text === now.notes_suffix)?.[0];
  if (words.to_version !== fx.fixture_version || !before)
    throw new Error('seed/clinic-programs.words.json does not belong to the programs file.');
  for (const [old, text] of words.texts) {
    const careful = extraCareNote(old, { ...now, notes_suffix: before });
    const plain = extraCareNote(text, now);
    if (careful && plain) table.set(careful, plain);
  }
  return table;
}

/** The same JSON with each text of the table swapped. */
function swapped(value: unknown, table: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return table.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => swapped(v, table));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swapped(v, table)]));
}

export async function swapProgramWords(
  prisma: Pick<PrismaClient, '$transaction'>,
  files: { fixture: string; words: string },
  opts: { env: SeedEnv; undo: boolean; apply: boolean },
): Promise<SwapCounts> {
  const fx = parseFixture(files.fixture);
  assertSeedAllowed(opts.env, fx);
  const words: WordsFile = JSON.parse(files.words);
  const forward = swapTable(words, fx);
  const table = opts.undo ? new Map([...forward].map(([old, text]) => [text, old])) : forward;
  const v1 = { fixture_version: words.from.fixture_version, fixture_sha256: words.from.sha256 };
  const v2 = { fixture_version: fx.fixture_version, fixture_sha256: fx.sha256 };
  const target = opts.undo ? v1 : v2;

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;

      // Seeded from the v1 file: by its version and hash, or by ours with the community the v1 seed made for it.
      const known = await tx.clinicProgramSet.findMany({ where: { OR: [v1, v2] } });
      const spaces = await tx.communityWorkspace.findMany({
        where: { id: { in: known.map((s) => s.workspace_id) } },
        select: { id: true, slug: true },
      });
      const slugs = new Map(spaces.map((s) => [s.id, s.slug]));
      const sets = known.filter(
        (s) => slugs.get(s.workspace_id) === workspaceSlug(s.coach_id, v1.fixture_version),
      );
      const stale = sets.filter((s) => s.fixture_version !== target.fixture_version);
      if (stale.some((s) => known.some((o) => o.id !== s.id && o.coach_id === s.coach_id)))
        throw new Error('A coach has a set of both versions, so nothing was written.');

      const masters = sets.flatMap((s) => programIdsInConsultationSet(s.programs));
      const programs = await tx.workoutProgram.findMany({
        where: { OR: [{ id: { in: masters } }, { cloned_from_id: { in: masters } }] },
        select: { id: true },
      });
      const ids = programs.map((p) => p.id);

      const list = JSON.stringify([...table].map(([old, text]) => ({ old, text })));
      const pairs = Prisma.sql`jsonb_to_recordset(${list}::jsonb) AS w("old" text, "text" text)`;
      const inPlan = Prisma.sql`t."workout_plan_id" IN (SELECT "id" FROM "WorkoutPlan" WHERE "program_id" = ANY(${ids}::text[]))`;
      const rows = Prisma.sql`jsonb_array_elements(CASE jsonb_typeof(t."exercises_json") WHEN 'array' THEN t."exercises_json" ELSE '[]' END)`;
      const holdsOld = Prisma.sql`EXISTS (SELECT 1 FROM ${rows} AS r JOIN ${pairs} ON w."old" = r->>'notes')`;
      const newRows = Prisma.sql`(
        SELECT jsonb_agg(CASE WHEN w."text" IS NULL THEN r.row ELSE jsonb_set(r.row, '{notes}', to_jsonb(w."text")) END ORDER BY r.n)
        FROM ${rows} WITH ORDINALITY AS r(row, n) LEFT JOIN ${pairs} ON w."old" = r.row->>'notes')`;
      const count = async (from: Prisma.Sql): Promise<number> =>
        (await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ${from}`)[0].n;

      // The days first, in the order of their ids, as every writer of a day takes them: one that is started or changed
      // meanwhile waits for this, or this for it.
      const days = await tx.$queryRaw<{ id: string; kept: boolean }[]>`
        SELECT a."id",
          (CASE jsonb_typeof(t."coach_edits_json") WHEN 'object' THEN t."coach_edits_json" - 'moved' <> '{}' ELSE false END
            OR EXISTS (SELECT 1 FROM "WorkoutAdjustmentProposal" p
              WHERE p."assignment_id" = a."id" AND (p."status" = 'pending' OR p."undo_until" > now() AT TIME ZONE 'UTC'))) AS "kept"
        FROM "ClientWorkoutAssignment" a
        JOIN "ClientWorkoutAssignmentSnapshot" t ON t."assignment_id" = a."id"
        JOIN "WorkoutPlan" d ON d."id" = a."workout_plan_id"
        WHERE d."program_id" = ANY(${ids}::text[]) AND a."started_at" IS NULL AND a."completed_at" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "ExerciseSet" e WHERE e."plan_assignment_id" = a."id")
          AND ${holdsOld}
        ORDER BY a."id" ${opts.apply ? Prisma.sql`FOR UPDATE OF a` : Prisma.empty}`;
      const open = days.filter((d) => !d.kept).map((d) => d.id);

      const inScope = Prisma.sql`t."id" = ANY(${ids}::text[])`;
      const found: SwapCounts = {
        sets: stale.length,
        programs: await count(
          Prisma.sql`"WorkoutProgram" t JOIN ${pairs} ON w."old" = t."description" WHERE ${inScope}`,
        ),
        notes: await count(
          Prisma.sql`"WorkoutPlanExercise" t JOIN ${pairs} ON w."old" = t."notes" WHERE ${inPlan}`,
        ),
        versions: await count(Prisma.sql`"WorkoutPlanRevision" t WHERE ${inPlan} AND ${holdsOld}`),
        days: open.length,
        days_kept: days.length - open.length,
      };
      if (!opts.apply) return found;

      for (const s of stale) {
        const materialisation = JSON.parse(JSON.stringify(swapped(s.materialisation, table)));
        await tx.clinicProgramSet.update({
          where: { id: s.id },
          data: { ...target, materialisation },
        });
      }
      const written = {
        programs: await tx.$executeRaw`
          UPDATE "WorkoutProgram" t SET "description" = w."text" FROM ${pairs}
          WHERE w."old" = t."description" AND ${inScope}`,
        notes: await tx.$executeRaw`
          UPDATE "WorkoutPlanExercise" t SET "notes" = w."text" FROM ${pairs}
          WHERE w."old" = t."notes" AND ${inPlan}`,
        versions: await tx.$executeRaw`
          UPDATE "WorkoutPlanRevision" t SET "exercises_json" = ${newRows} WHERE ${inPlan} AND ${holdsOld}`,
        days: await tx.$executeRaw`
          UPDATE "ClientWorkoutAssignmentSnapshot" t SET "exercises_json" = ${newRows}
          WHERE t."assignment_id" = ANY(${open}::text[]) AND ${holdsOld}`,
      };
      for (const place of ['programs', 'notes', 'versions', 'days'] as const) {
        if (written[place] !== found[place])
          throw new Error(
            `The ${place} changed while this ran, so nothing was written. Run it again.`,
          );
      }
      return found;
    },
    { maxWait: 10_000, timeout: 120_000 },
  );
}

/** The exit code: 0 only when the run finished. */
export async function runCli(
  argv: string[],
  env: SeedEnv,
  open: () => Pick<PrismaClient, '$transaction' | '$disconnect'>,
  print: (line: string) => void,
): Promise<number> {
  const [undo, apply] = [argv.includes('--undo'), argv.includes('--apply')];
  if (argv.some((a) => a !== '--undo' && a !== '--apply')) {
    print(`${TAG} stopped, nothing written: unknown flag`);
    return 1;
  }
  const seed = (name: string) => readFileSync(join(__dirname, '..', 'seed', name), 'utf8');
  const prisma = open();
  try {
    const files = {
      fixture: seed('clinic-programs.v1.json'),
      words: seed('clinic-programs.words.json'),
    };
    const n = await swapProgramWords(prisma, files, { env, undo, apply });
    const did = apply ? (undo ? 'taken back' : 'written') : 'looked, nothing written';
    print(
      `${TAG} ${did}: sets ${n.sets}, programs ${n.programs}, notes ${n.notes}, versions ${n.versions}, days ${n.days}, days kept ${n.days_kept}`,
    );
    return 0;
  } catch (err) {
    // Our own refusals are plain errors and say why; of any other only the log-safe label is shown.
    const ours = err instanceof Error && err.constructor === Error;
    print(`${TAG} stopped, nothing written: ${ours ? err.message : describeFailure(err)}`);
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void runCli(
    process.argv.slice(2),
    process.env,
    () => new PrismaClient({ log: [] }),
    (line) => process.stdout.write(`${line}\n`),
  ).then((code) => {
    process.exitCode = code;
  });
}
