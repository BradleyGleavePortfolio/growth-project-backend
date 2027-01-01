/**
 * BRAND-TABLE-BE (#ALM-E94 d90 op 3): fills brand_foods from the brand list file in one checked, repeatable run.
 *
 * Run by hand only, never by a deploy (no tsconfig the image builds names this file; release.sh never runs it). On the
 * live server the button of LIST-LOAD-BE does the same writes (scripts/brand-foods/button.ts). By hand:
 *   npx ts-node --transpile-only scripts/load-brand-foods.ts <brand list .jsonl.gz> --database-url <url> --confirm
 * --dry-run in place of --confirm checks the file and counts, and writes nothing. The URL is read from the flag only
 * (never DATABASE_URL), and never printed: only the database's name is.
 *
 * The file (BRAND-LIST-BUILDER-BE writes it): a gzip of JSON lines, line 1 the build's description (a JSON object,
 * never a row), then one food a line. Every row is checked before anything is written; a bad row fails the run with
 * its line number. Read from the row and stored: source_key, barcode, name, brand, category, the per-100 g figures,
 * serving_description and serving_size_grams (both null = 100 g, as load-usda-foods.ts stores them) and
 * source_file_date (source_date is read when the row has no source_file_date). energy_from is checked, not stored.
 *
 * Writes go in one transaction under an advisory lock (a second load at once waits, then finds the rows present), in
 * batches of BATCH_SIZE rows, each an INSERT keyed on source_key: a new key is added; a present key is updated only
 * when a field differs from the file; a key the file does not list is never touched. So a second run of the same file
 * changes 0 rows. Exit codes: 0 done, 1 a bad row or a refused write (nothing written), 2 a missing or unknown flag
 * (no connection made).
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { readFileSync } from 'fs';
import { createGunzip, gunzipSync } from 'zlib';
import { ENERGY_GAP_KCAL, MAX_KCAL_PER_100G } from '../src/food/food-truth';

export const BATCH_SIZE = 500;
/** FoodService's HUNDRED_GRAMS and load-usda-foods.ts's: a food with no serving is 100 g. */
export const HUNDRED_GRAMS = '100\u00a0g';
/**
 * Calories: src/food/food-truth.ts's own cap, imported, never copied (OR-1210-17): withinHardCaps refuses a food over
 * MAX_KCAL_PER_100G + ENERGY_GAP_KCAL kcal per 100 g. The two bounds below stay the loader's own: 100 g a figure
 * (food-truth.ts caps protein, carbs and fat there too, but not saturated fat, fibre or sugar) and the sodium bound.
 */
const KCAL_CAP = MAX_KCAL_PER_100G + ENERGY_GAP_KCAL;
const MAX_G_PER_100G = 100;
const MAX_SODIUM_MG_PER_100G = 100_000;
/**
 * Bytes a row takes with its three indexes, used by --dry-run while brand_foods holds fewer than 1,000 rows (then the
 * table's own figure is used): Z1's measure, 37,609,472 bytes over 100,000 generated rows, in rls-live-tests job
 * 149490388254 at fed7b0c2 (PR body, Size).
 */
export const CI_BYTES_PER_ROW = 376;

/** brand_foods's columns in the migration's order, each with the type its bound value is cast to. */
const TYPES = {
  source_key: 'text',
  barcode: 'text',
  name: 'text',
  brand: 'text',
  category: 'text',
  calories: 'double precision',
  protein_g: 'double precision',
  carbs_g: 'double precision',
  fat_g: 'double precision',
  saturated_fat_g: 'double precision',
  fiber_g: 'double precision',
  sugar_g: 'double precision',
  sodium_mg: 'double precision',
  serving_description: 'text',
  serving_size_grams: 'double precision',
  source_file_date: 'date',
} as const;
const COLUMNS = Object.keys(TYPES) as (keyof typeof TYPES)[];

export interface BrandFoodRow {
  source_key: string;
  barcode: string | null;
  name: string;
  brand: string | null;
  category: string | null;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  saturated_fat_g: number | null;
  fiber_g: number | null;
  sugar_g: number | null;
  sodium_mg: number | null;
  serving_description: string;
  serving_size_grams: number;
  source_file_date: string;
}

export class BadRow extends Error {
  constructor(
    readonly line: number,
    why: string,
  ) {
    super(`line ${line}: ${why}`);
  }
}

const KEY = /^(usda-branded:[1-9]\d{0,9}|off:\d{1,40})$/;
/** Text Postgres can store (no NUL) with at least one mark a person can see (not only spaces, controls or format marks). */
const text = (v: unknown, max: number) =>
  typeof v === 'string' &&
  v.trim() !== '' &&
  v.length <= max &&
  !v.includes('\u0000') &&
  /[^\s\p{Cc}\p{Cf}\p{Z}]/u.test(v);
const figure = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
const isDay = (v: unknown): v is string => {
  const d =
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !v.startsWith('0000')
      ? new Date(`${v}T00:00:00Z`)
      : null;
  return !!d && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

/** One row of the file, checked, as brand_foods stores it; throws why it is bad. */
function rowOf(raw: Record<string, unknown>): BrandFoodRow {
  const fail = (why: string): never => {
    throw new Error(why);
  };
  const key = raw.source_key;
  if (typeof key !== 'string' || !KEY.test(key))
    fail('source_key is not "usda-branded:<fdcId>" or "off:<code>"');
  if (
    !(raw.barcode === null || (typeof raw.barcode === 'string' && /^\d{1,14}$/.test(raw.barcode)))
  ) {
    fail('barcode is not null or 1 to 14 digits');
  }
  if (!text(raw.name, 500)) fail('name is empty or not text');
  for (const k of ['brand', 'category'] as const)
    if (!(raw[k] === null || text(raw[k], 500))) fail(`${k} is not null or text`);
  if (!figure(raw.calories, KCAL_CAP)) fail(`calories is not a number from 0 to ${KCAL_CAP}`);
  for (const k of ['protein_g', 'carbs_g', 'fat_g'] as const) {
    if (!figure(raw[k], MAX_G_PER_100G)) fail(`${k} is not a number from 0 to ${MAX_G_PER_100G}`);
  }
  for (const k of ['saturated_fat_g', 'fiber_g', 'sugar_g'] as const) {
    if (!(raw[k] === null || figure(raw[k], MAX_G_PER_100G)))
      fail(`${k} is not null or a number from 0 to 100`);
  }
  if (!(raw.sodium_mg === null || figure(raw.sodium_mg, MAX_SODIUM_MG_PER_100G)))
    fail('sodium_mg is not null or a number from 0 to 100000');
  const noServing = raw.serving_description === null && raw.serving_size_grams === null;
  const serving =
    text(raw.serving_description, 200) &&
    figure(raw.serving_size_grams, 100_000) &&
    raw.serving_size_grams > 0;
  if (!noServing && !serving)
    fail('serving_description and serving_size_grams are not both null or a serving and its grams');
  if (!text(raw.energy_from, 100)) fail('energy_from is empty');
  const day = raw.source_file_date ?? raw.source_date;
  if (!isDay(day)) fail('source_file_date is not a day (YYYY-MM-DD)');
  const pick = <T>(k: string) => raw[k] as T;
  return {
    source_key: pick('source_key'),
    barcode: pick('barcode'),
    name: pick('name'),
    brand: pick('brand'),
    category: pick('category'),
    calories: pick('calories'),
    protein_g: pick('protein_g'),
    carbs_g: pick('carbs_g'),
    fat_g: pick('fat_g'),
    saturated_fat_g: pick('saturated_fat_g'),
    fiber_g: pick('fiber_g'),
    sugar_g: pick('sugar_g'),
    sodium_mg: pick('sodium_mg'),
    serving_description: noServing ? HUNDRED_GRAMS : pick('serving_description'),
    serving_size_grams: noServing ? 100 : pick('serving_size_grams'),
    source_file_date: day as string,
  };
}

/**
 * Reads the file's lines in their order: `next` checks one and gives its row (line 1 describes the build and gives none),
 * `end` checks that there were rows. Both throw BadRow with the file's line number (line 1 = 1).
 */
function lineReader() {
  const parse = (line: string, n: number): Record<string, unknown> => {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      throw new BadRow(n, 'not JSON');
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v))
      throw new BadRow(n, 'not a JSON object');
    return v as Record<string, unknown>;
  };
  const seen = new Map<string, number>();
  let n = 0;
  const next = (line: string): BrandFoodRow | null => {
    n += 1;
    if (n === 1) {
      if ('source_key' in parse(line, 1))
        throw new BadRow(1, 'line 1 must describe the build, not be a row');
      return null;
    }
    let row: BrandFoodRow;
    try {
      row = rowOf(parse(line, n));
    } catch (e) {
      throw e instanceof BadRow ? e : new BadRow(n, e instanceof Error ? e.message : String(e));
    }
    const first = seen.get(row.source_key);
    if (first) throw new BadRow(n, `source_key ${row.source_key} is already on line ${first}`);
    seen.set(row.source_key, n);
    return row;
  };
  const end = () => {
    if (n === 0) throw new BadRow(1, 'line 1 must describe the build, not be a row');
    if (seen.size === 0) throw new BadRow(1, 'the file holds no rows');
  };
  return { next, end };
}

/**
 * Every row of the file, checked before any is written. The unzipped file is cut at each newline byte and read a line at a
 * time, never as one string, so a list of a million rows (larger than the longest string Node holds) still loads.
 */
export function checkBrandList(gz: Buffer): BrandFoodRow[] {
  const all = gunzipSync(gz);
  const lines = lineReader();
  const rows: BrandFoodRow[] = [];
  for (let start = 0; start < all.length; ) {
    const newline = all.indexOf(0x0a, start);
    const end = newline === -1 ? all.length : newline;
    const row = lines.next(all.toString('utf8', start, end));
    start = end + 1;
    if (row) rows.push(row);
  }
  lines.end();
  return rows;
}

/**
 * LIST-LOAD-BE: the same rows, checked the same way, BATCH_SIZE at a time and with no more of the file in memory: the live
 * server has 2 GB for the app and this.
 */
export async function* brandListBatches(gz: Buffer): AsyncGenerator<BrandFoodRow[]> {
  const unzip = createGunzip();
  unzip.end(gz);
  const lines = lineReader();
  let rows: BrandFoodRow[] = [];
  let rest: Buffer = Buffer.alloc(0);
  for await (const piece of unzip) {
    const all: Buffer = Buffer.concat([rest, piece as Buffer]);
    let start = 0;
    for (let end = all.indexOf(0x0a); end !== -1; end = all.indexOf(0x0a, start)) {
      const row = lines.next(all.toString('utf8', start, end));
      start = end + 1;
      if (row && rows.push(row) === BATCH_SIZE) {
        yield rows;
        rows = [];
      }
    }
    rest = all.subarray(start);
  }
  const last = rest.length > 0 ? lines.next(rest.toString('utf8')) : null;
  if (last) rows.push(last);
  lines.end();
  if (rows.length > 0) yield rows;
}

const ident = (c: string) => Prisma.raw(`"${c}"`);

/**
 * One batch's write: an INSERT keyed on source_key that changes a present row only where the file differs, and only reads
 * one that is the same.
 *
 * LIST-LOAD-GENTLE-BE: the rows are one value. As a value for every field, each batch was a new statement for Prisma
 * (null, whole and broken numbers are different types), and the database kept the plan of a hundred of them, 4.3 MB each:
 * more than half a gigabyte for the one connection, and more than a small database has.
 */
export function batchStatement(rows: BrandFoodRow[]): Prisma.Sql {
  const list = (of: string, columns = COLUMNS) =>
    Prisma.join(columns.map((c) => Prisma.raw(`${of}"${c}"`)));
  const rest = COLUMNS.filter((c) => c !== 'source_key');
  return Prisma.sql`WITH written AS (
    INSERT INTO "brand_foods" (${list('')})
    SELECT ${list('r.')}
    FROM json_to_recordset(${JSON.stringify(rows)}::text::json)
      AS r(${Prisma.join(COLUMNS.map((c) => Prisma.raw(`"${c}" ${TYPES[c]}`)))})
    WHERE (SELECT (${list('b.', rest)}) IS DISTINCT FROM (${list('r.', rest)})
           FROM "brand_foods" b WHERE b."source_key" = r."source_key") IS NOT FALSE
    ON CONFLICT ("source_key") DO UPDATE SET ${Prisma.join(rest.map((c) => Prisma.sql`${ident(c)} = EXCLUDED.${ident(c)}`))}
    RETURNING (xmax = 0) AS inserted
  )
  SELECT (count(*) FILTER (WHERE inserted))::int AS inserted, (count(*) FILTER (WHERE NOT inserted))::int AS updated
  FROM written`;
}

export interface BrandFoodWriter {
  write(statement: Prisma.Sql): Promise<{ inserted: number; updated: number }>;
}
export interface TableSize {
  rows: number;
  tableBytes: number;
  indexBytes: number;
}
/** What the loader needs from a database; main() takes another for tests. */
export interface BrandFoodsSession {
  databaseName(): Promise<string>;
  tableSize(): Promise<TableSize>;
  presentKeys(keys: string[]): Promise<number>;
  inTransaction<T>(fn: (writer: BrandFoodWriter) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** The real session: one Prisma client on --database-url; writes in one transaction under an advisory lock. */
export function prismaSession(url: string): BrandFoodsSession {
  const prisma = new PrismaClient({ datasourceUrl: url });
  return {
    databaseName: async () =>
      (await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`)[0].name,
    tableSize: async () =>
      (
        await prisma.$queryRaw<TableSize[]>`
          SELECT (SELECT count(*) FROM "brand_foods")::float8 AS "rows",
                 pg_table_size('brand_foods')::float8 AS "tableBytes",
                 pg_indexes_size('brand_foods')::float8 AS "indexBytes"`
      )[0],
    presentKeys: async (keys) => {
      let n = 0;
      for (let i = 0; i < keys.length; i += 10_000) {
        const chunk = keys.slice(i, i + 10_000);
        n += (
          await prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM "brand_foods" WHERE "source_key" = ANY(${chunk}::text[])`
        )[0].n;
      }
      return n;
    },
    inTransaction: (fn) =>
      prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('brand-table-be:brand-foods'))`;
          return fn({
            write: async (s) => (await tx.$queryRaw<{ inserted: number; updated: number }[]>(s))[0],
          });
        },
        { maxWait: 60_000, timeout: 3_600_000 },
      ),
    close: () => prisma.$disconnect(),
  };
}

/**
 * W3, for usage and FAILED lines only (an error can quote what was typed): the user and password typed in any URL on
 * the command line, raw and percent-decoded, become "[redacted]", and any URL's user and password "://[redacted]@".
 * A password may hold a raw "@", ":" or "/", so each URL is read twice: up to the last "@" before the host's "/", and
 * up to the last "@" of the word; a reading inside a longer one of the same part is left to the longer one. A user is
 * redacted only where it stands as a word, so a user named "postgres" never turns "postgresql://" into noise.
 */
export function redact(line: string, argv: string[]): string {
  const users: string[] = [];
  const passwords: string[] = [];
  const upToLastAt = (s: string) => (s.lastIndexOf('@') > 0 ? s.slice(0, s.lastIndexOf('@')) : '');
  for (const word of argv) {
    const value = word.startsWith('-') ? word.slice(word.indexOf('=') + 1) : word;
    if (!value.includes('://')) continue;
    const rest = value.slice(value.indexOf('://') + 3);
    for (const info of [upToLastAt(rest.split(/[/?#]/)[0]), upToLastAt(rest)]) {
      const colon = info.indexOf(':');
      users.push(colon < 0 ? info : info.slice(0, colon));
      passwords.push(colon < 0 ? '' : info.slice(colon + 1));
    }
    for (const [, key, v] of rest.matchAll(/[?&](user|password)=([^&#]*)/g))
      (key === 'user' ? users : passwords).push(v);
  }
  const anyOf = (part: string[]) => {
    const forms = new Set<string>();
    for (const v of part.filter(
      (v) => v && !part.some((w) => w.length > v.length && w.includes(v)),
    )) {
      forms.add(v);
      try {
        forms.add(decodeURIComponent(v));
      } catch {
        // A "%" that starts no escape: the raw form is the only form.
      }
    }
    const sorted = [...forms].sort((a, b) => b.length - a.length);
    return sorted.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  };
  let out = line;
  const password = anyOf(passwords);
  if (password) out = out.replace(new RegExp(password, 'g'), '[redacted]');
  const user = anyOf(users);
  if (user) out = out.replace(new RegExp(`(?<!\\w)(?:${user})(?!\\w)`, 'g'), '[redacted]');
  return out.replace(/:\/\/\S*@/g, '://[redacted]@');
}

/**
 * Reads the flags. A missing or unknown one is a usage error (exit 2) before any file is read or connection made; the
 * line names only that flag (the full usage is this file's docstring).
 */
function flagsOf(args: string[]): { file: string; url: string; dryRun: boolean } | string {
  let file = '';
  let url = '';
  let confirm = false;
  let dryRun = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--database-url') {
      const next = args[i + 1] ?? '';
      if (next === '' || next.startsWith('--')) return 'missing --database-url <url>';
      url = next;
      i += 1;
    } else if (a === '--confirm') confirm = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a.startsWith('-')) return `unknown flag ${a.split('=')[0]}`;
    else if (a.includes('://'))
      return 'the first argument is the brand list file; the database URL goes after --database-url';
    else if (file) return 'a second file (one brand list file a run)';
    else file = a;
  }
  if (!file) return 'missing the brand list file (the first argument)';
  if (!url) return 'missing --database-url <url>';
  if (!confirm && !dryRun) return 'missing --confirm (or --dry-run, which writes nothing)';
  return { file, url, dryRun };
}

const sizeLine = (when: string, s: TableSize) =>
  `brand_foods ${when}: ${s.rows} rows, ${s.tableBytes} table bytes, ${s.indexBytes} index bytes`;

export async function main(
  argv: string[],
  connect: (url: string) => BrandFoodsSession = prismaSession,
  log: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
): Promise<number> {
  const say = (l: string) =>
    log(`[brand-foods] ${/^(usage|FAILED): /.test(l) ? redact(l, argv) : l}`);
  const flags = flagsOf(argv.slice(2));
  if (typeof flags === 'string') {
    say(`usage: ${flags}`);
    return 2;
  }
  let rows: BrandFoodRow[];
  try {
    rows = checkBrandList(readFileSync(flags.file));
  } catch (e) {
    say(`FAILED: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const usda = rows.filter((r) => r.source_key.startsWith('usda-branded:')).length;
  say(`file: ${rows.length} rows checked (${usda} usda-branded, ${rows.length - usda} off)`);
  let session: BrandFoodsSession | undefined;
  try {
    session = connect(flags.url);
    say(`database: ${await session.databaseName()}`);
    const before = await session.tableSize();
    say(sizeLine('before', before));
    if (flags.dryRun) {
      const present = await session.presentKeys(rows.map((r) => r.source_key));
      const fresh = rows.length - present;
      const own = before.rows >= 1000;
      const perRow = own
        ? Math.round((before.tableBytes + before.indexBytes) / before.rows)
        : CI_BYTES_PER_ROW;
      const how = own ? "brand_foods's own bytes a row" : "CI's measured bytes a row";
      say(
        `dry run: ${fresh} new, ${present} already in brand_foods; would add about ${fresh * perRow} bytes (${perRow} bytes a row, ${how}); nothing written`,
      );
      return 0;
    }
    const started = Date.now();
    const done = await session.inTransaction(async (writer) => {
      const n = { inserted: 0, updated: 0, batches: 0 };
      for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        const r = await writer.write(batchStatement(rows.slice(i, i + BATCH_SIZE)));
        n.inserted += r.inserted;
        n.updated += r.updated;
        n.batches += 1;
      }
      return n;
    });
    const unchanged = rows.length - done.inserted - done.updated;
    say(
      `loaded: ${done.inserted} inserted, ${done.updated} updated, ${unchanged} unchanged (${done.batches} batches of at most ${BATCH_SIZE} rows, ${Date.now() - started} ms)`,
    );
    say(sizeLine('after', await session.tableSize()));
    return 0;
  } catch (e) {
    say(
      `FAILED: ${
        (e instanceof Error ? e.message : String(e))
          .split('\n')
          .filter((l) => l.trim() !== '')
          .slice(-1)[0] ?? 'unknown'
      }`,
    );
    return 1;
  } finally {
    try {
      await session?.close();
    } catch {
      // The run's own line (its result or its FAILED line) stands; a failed disconnect never replaces it.
    }
  }
}

if (require.main === module) {
  main(process.argv).then(
    (code) => process.exit(code),
    (e: unknown) => {
      const why = e instanceof Error ? e.message : String(e);
      process.stdout.write(`[brand-foods] FAILED: ${redact(why, process.argv)}\n`);
      process.exit(1);
    },
  );
}
