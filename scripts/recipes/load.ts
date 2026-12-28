/**
 * RECIPES-LOAD-BE: puts the recipes of the app (prisma/data/library-recipes.json) into the table "Recipe".
 *
 * Run by hand only; no deploy and no workflow names this file:
 *   npx ts-node --transpile-only scripts/recipes/load.ts --database-url <url>             counts, writes nothing
 *   npx ts-node --transpile-only scripts/recipes/load.ts --database-url <url> --confirm   writes
 *
 * The file is checked first, twice over (check.ts); one recipe that is not right stops the run before a connection is
 * made. A recipe is known by its library_key: a new key is added, a present one is changed only where the file
 * differs, so a second run changes nothing. All of it is one transaction under a lock. A recipe that is in the table
 * and no longer in the file is named, never removed. Only rows with a library_key are ever read or written: a
 * recipe that a person wrote has none. The URL is read from the flag only (never DATABASE_URL) and never printed, and
 * of an error of the database only its kind and code are.
 *
 * Exit codes: 0 done, 1 refused or failed (nothing written), 2 a missing or unknown flag (no connection made).
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { describeFailure } from '../../src/observability/log-pii';
import { canonicalAllergens } from '../../src/recipes/allergens';
import { faultsOfLibrary } from './check';
import { readLibrary, type LibraryRecipe } from './file';

/** A reason to stop whose words are ours and may be printed. */
class Stop extends Error {}

/** What the loader writes; every other column of a row stays as it is. */
export function rowOf(r: LibraryRecipe) {
  return {
    library_key: r.library_key,
    title: r.title,
    description: r.description,
    prep_time_min: r.prep_time_min,
    cook_time_min: r.cook_time_min,
    servings: r.servings,
    calories: r.calories,
    protein: r.protein,
    carbs: r.carbs,
    fat: r.fat,
    fiber: r.fiber,
    ingredients: r.ingredients,
    instructions: r.instructions,
    tags: r.tags,
    // The app hides a recipe by this one list, so it holds what a store brand may hold too.
    allergens: canonicalAllergens([...r.contains, ...r.may_contain]) as string[],
    allergens_declared: true,
    allergens_may_contain: r.may_contain as string[],
    is_public: false,
    source_name: r.source_name,
  };
}
type Row = ReturnType<typeof rowOf>;

/** The two rules of migration 20270502014000 that keep a library recipe apart and its allergens whole. */
const RULES = ['Recipe_creator_or_library', 'Recipe_library_allergens'];

async function compare(db: Prisma.TransactionClient, rows: Row[]) {
  const columns = Object.keys(rows[0]) as (keyof Row)[];
  const select = Object.fromEntries(columns.map((c) => [c, true])) as Record<keyof Row, true>;
  const held = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_constraint
     WHERE conrelid = to_regclass('"Recipe"') AND conname = ANY(${RULES}::text[]) AND convalidated`;
  if (held[0].n !== RULES.length)
    throw new Stop('the migration 20270502014000_recipe_library is missing in this database');
  const there = await db.recipe.findMany({ where: { library_key: { not: null } }, select });
  const byKey = new Map(there.map((row) => [row.library_key, row]));
  const same = (row: Row, old: Record<keyof Row, unknown>) =>
    columns.every((c) => JSON.stringify(row[c]) === JSON.stringify(old[c]));
  const added = rows.filter((row) => !byKey.has(row.library_key));
  const changed = rows.filter((row) => {
    const old = byKey.get(row.library_key);
    return old !== undefined && !same(row, old);
  });
  const inFile = new Set<string | null>(rows.map((row) => row.library_key));
  const gone = [...byKey.keys()].filter((key) => !inFile.has(key)).sort();
  return { added, changed, gone, same: rows.length - added.length - changed.length };
}

async function write(db: PrismaClient, rows: Row[]) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('recipes-load-be:library'))`;
      const plan = await compare(tx, rows);
      await tx.recipe.createMany({ data: plan.added });
      for (const { library_key, ...data } of plan.changed)
        await tx.recipe.update({ where: { library_key }, data });
      // Read back before anything is kept: a login that cannot see what it wrote ends here.
      if ((await compare(tx, rows)).same !== rows.length)
        throw new Stop('the table does not hold what was written, so nothing was kept');
      return plan;
    },
    { maxWait: 60_000, timeout: 120_000 },
  );
}

function flagsOf(args: string[]): { url: string; confirm: boolean } | string {
  let url = '';
  let confirm = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--confirm') confirm = true;
    else if (args[i] === '--database-url') url = args[(i += 1)] ?? '';
    // What was typed may hold a password, so it is not repeated.
    else return 'only --database-url <url> and --confirm are known';
  }
  return /^postgres(ql)?:\/\//.test(url) ? { url, confirm } : 'missing --database-url <url>';
}

export async function main(
  args: string[],
  {
    log = (line: string): void => void process.stdout.write(`${line}\n`),
    read = readLibrary,
    connect = (url: string): PrismaClient => new PrismaClient({ datasourceUrl: url, log: [] }),
    // Not read yet: --server-database comes with the next commit.
    env = process.env,
  } = {},
): Promise<0 | 1 | 2> {
  const say = (line: string) => log(`[recipes] ${line}`);
  void env;
  const flags = flagsOf(args);
  if (typeof flags === 'string') {
    say(`usage: ${flags}`);
    return 2;
  }
  let db: PrismaClient | undefined;
  try {
    const recipes = read();
    const faults = faultsOfLibrary(recipes);
    faults.forEach((fault) => say(fault));
    if (faults.length > 0) throw new Stop('the file is not right');
    db = connect(flags.url);
    const rows = recipes.map(rowOf);
    const done = flags.confirm ? await write(db, rows) : await compare(db, rows);
    const counts = [
      `${rows.length} recipes in the file`,
      `${done.added.length} new`,
      `${done.changed.length} changed`,
      `${done.same} the same`,
      `${done.gone.length} in the table and no longer in the file`,
    ].join(', ');
    say(`${flags.confirm ? 'loaded' : 'dry run, nothing written'}: ${counts}`);
    if (flags.confirm)
      done.gone.forEach((key) => say(`no longer in the file, left as it is: ${key}`));
    return 0;
  } catch (err) {
    // Of a lost connection nobody here knows whether the last word arrived, so nothing is claimed.
    say(
      err instanceof Stop
        ? `stopped, nothing written: ${err.message}`
        : `stopped, the database did not answer as it should (${describeFailure(err)}); running it again is safe`,
    );
    return 1;
  } finally {
    await db?.$disconnect();
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => (process.exitCode = code));
}
