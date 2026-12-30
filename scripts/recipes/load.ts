/**
 * RECIPES-LOAD-BE: puts the recipes of the app (prisma/data/library-recipes.json) into the table "Recipe".
 *
 * In production only .github/workflows/recipes-load.yml runs it, inside the live server, and the owner approves each
 * run (docs/library-recipes.md). By hand, on a database of your own:
 *   npx ts-node --transpile-only scripts/recipes/load.ts --database-url <url>             looks, writes nothing
 *   npx ts-node --transpile-only scripts/recipes/load.ts --database-url <url> --confirm   writes
 *
 * The files are checked first, twice over (check.ts); one recipe that is not right stops the run before a connection
 * is made. Then it says the name of the database and each recipe that is new, changed or withdrawn, and only after
 * that it writes, all in one transaction under a lock. A recipe is known by its library_key, and a present one is
 * changed only where the file differs, so a second run changes nothing. A recipe that left the file is withdrawn:
 * the app offers it no longer, and it stays where a bookmark, a day or a plan points at it. A new key on an old title
 * is the same recipe: its row goes on under the new key.
 *
 * Only rows with a library_key are ever read or written: a recipe that a person wrote has none. The address of the
 * database comes from --database-url, or with --server-database from the server this runs in; without one of the two
 * flags nothing is connected. It is never printed, and of an error of the database only its kind and code are.
 *
 * Exit codes: 0 done, 1 refused or failed (nothing written), 2 a missing or unknown flag (no connection made).
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { describeFailure } from '../../src/observability/log-pii';
import { canonicalAllergens } from '../../src/recipes/allergens';
import { faultsOfLibrary } from './check';
import { BrokenFile, readLibrary, type LibraryRecipe } from './file';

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
    // Offered to everyone; false on a recipe that was withdrawn (src/recipes/recipe-access.ts).
    is_public: true,
    source_name: r.source_name,
  };
}
type Row = ReturnType<typeof rowOf>;

/** The two rules of migration 20270502014000 that keep a library recipe apart and its allergens whole. */
const RULES = ['Recipe_creator_or_library', 'Recipe_library_allergens'];

/** What a load does to the table, worked out before anything is written. */
async function compare(db: Prisma.TransactionClient, rows: Row[]) {
  const columns = Object.keys(rows[0]) as (keyof Row)[];
  const select = Object.fromEntries(columns.map((c) => [c, true])) as Record<keyof Row, true>;
  const [{ name, held }] = await db.$queryRaw<{ name: string; held: number }[]>`
    SELECT current_database()::text AS name, count(*)::int AS held FROM pg_constraint
     WHERE conrelid = to_regclass('"Recipe"') AND conname = ANY(${RULES}::text[]) AND convalidated`;
  if (held !== RULES.length)
    throw new Stop('the migration 20270502014000_recipe_library is missing in this database');
  const there = (
    await db.recipe.findMany({
      where: { library_key: { not: null } },
      orderBy: { library_key: 'asc' },
      select,
    })
  ).map((row) => ({ ...row, library_key: row.library_key ?? '' }));
  const inFile = new Set(rows.map((row) => row.library_key));
  const byKey = new Map(there.map((row) => [row.library_key, row]));
  const left = new Map(
    there.filter((r) => !inFile.has(r.library_key)).map((r) => [r.title.toLowerCase(), r]),
  );

  const added: Row[] = [];
  const changed: { from: string; row: Row; what: string[] }[] = [];
  for (const row of rows) {
    // The same title under a key that is no longer in the file: the same recipe with a new key.
    const old = byKey.get(row.library_key) ?? left.get(row.title.toLowerCase());
    if (old === undefined) {
      added.push(row);
      continue;
    }
    const what = columns.filter((c) => JSON.stringify(row[c]) !== JSON.stringify(old[c]));
    if (what.length > 0) changed.push({ from: old.library_key, row, what });
  }
  const goesOn = new Set(changed.map(({ from }) => from));
  const gone = there.filter((r) => !inFile.has(r.library_key) && !goesOn.has(r.library_key));
  return {
    database: name,
    there: there.length,
    added,
    changed,
    withdrawn: gone.filter((r) => r.is_public),
    before: gone.filter((r) => !r.is_public).length,
    same: rows.length - added.length - changed.length,
  };
}
type Plan = Awaited<ReturnType<typeof compare>>;

async function write(db: PrismaClient, rows: Row[], tell: (plan: Plan) => void) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('recipes-load-be:library'))`;
      const plan = await compare(tx, rows);
      tell(plan);
      await tx.recipe.createMany({ data: plan.added });
      for (const { from, row } of plan.changed)
        await tx.recipe.update({ where: { library_key: from }, data: row });
      for (const { library_key } of plan.withdrawn)
        await tx.recipe.update({ where: { library_key }, data: { is_public: false } });
      // Read back before anything is kept: a login that cannot see what it wrote ends here.
      const after = await compare(tx, rows);
      if (after.same !== rows.length || after.withdrawn.length > 0)
        throw new Stop('the table does not hold what was written, so nothing was kept');
      return plan;
    },
    { maxWait: 60_000, timeout: 120_000 },
  );
}

/** The name of the database and every recipe a load touches, by its key and title. */
function linesOf({ database, there, added, changed, withdrawn }: Plan): string[] {
  return [
    `database "${database}", ${there} recipes of the app in it`,
    ...added.map((r) => `new: ${r.library_key}, ${r.title}`),
    ...changed.map(({ from, row, what }) => {
      const before = from === row.library_key ? '' : `, before ${from}`;
      return `changed: ${row.library_key}, ${row.title}${before} (${what.join(', ')})`;
    }),
    ...withdrawn.map((r) => `withdrawn: ${r.library_key}, ${r.title}`),
  ];
}

function flagsOf(
  args: string[],
  env: NodeJS.ProcessEnv,
): { url: string; confirm: boolean } | string {
  let url = '';
  let confirm = false;
  let server = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--confirm') confirm = true;
    else if (args[i] === '--server-database') server = true;
    else if (args[i] === '--database-url') url = args[(i += 1)] ?? '';
    // What was typed may hold a password, so it is not repeated.
    else return 'only --database-url <url>, --server-database and --confirm are known';
  }
  if (server && url !== '') return '--database-url <url> or --server-database, not both';
  // The connection the migrations of a release use (scripts/release.sh).
  if (server) url = env.DIRECT_URL || env.DATABASE_URL || '';
  if (/^postgres(ql)?:\/\//.test(url)) return { url, confirm };
  return server ? 'DIRECT_URL and DATABASE_URL are not set here' : 'missing --database-url <url>';
}

export async function main(
  args: string[],
  {
    log = (line: string): void => void process.stdout.write(`${line}\n`),
    read = readLibrary,
    connect = (url: string): PrismaClient => new PrismaClient({ datasourceUrl: url, log: [] }),
    env = process.env,
  } = {},
): Promise<0 | 1 | 2> {
  const say = (line: string) => log(`[recipes] ${line}`);
  const tell = (plan: Plan) => linesOf(plan).forEach(say);
  const flags = flagsOf(args, env);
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
    const plan = flags.confirm ? await write(db, rows, tell) : await compare(db, rows);
    if (!flags.confirm) tell(plan);
    const counts = [
      `${rows.length} recipes in the file`,
      `${plan.added.length} new`,
      `${plan.changed.length} changed`,
      `${plan.same} the same`,
      `${plan.withdrawn.length} withdrawn, ${plan.before} withdrawn before`,
    ].join(', ');
    say(`${flags.confirm ? 'loaded' : 'look, nothing written'}: ${counts}`);
    return 0;
  } catch (err) {
    const known = err instanceof Stop || err instanceof BrokenFile;
    const why = known ? err.message : `the recipes could not be checked (${describeFailure(err)})`;
    // Of a lost connection nobody here knows whether the last word arrived, so nothing is claimed.
    say(
      known || db === undefined
        ? `stopped, nothing written: ${why}`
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
