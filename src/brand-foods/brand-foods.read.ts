/**
 * BRAND-TABLE-BE (#ALM-E94 d90 op 3): the read over brand_foods. BRAND-FOODS-BE: food search and food logging use it
 * (src/food/food.service.ts), GET /foods/barcode/:upc does not.
 *
 * searchBrandFoods: a ranked word search. A row matches when every typed word is among the words of its name and
 * brand together (Postgres's 'english' text search, so "yogurts" finds "Yogurt"), the last word also as the start of
 * a word ("chick" finds "Chicken") when it has BRAND_MIN_PREFIX letters or more; a search with no word of two letters
 * or digits asks nothing. The match runs on brand_foods_words_idx: this file's document expression is the index's own.
 * At most BRAND_RANKED_ROWS matching rows of each source (USDA Branded, Open Food Facts) are ranked, so a word thousands
 * of foods hold ("protein") stays quick and neither source hides the other. Ranked: rows whose brand and name both hold a
 * typed word, or whose name holds them all, first; then rows holding every word whole (not only as a start); among equals
 * the two sources take turns, shorter names first, then source_key. At most BRAND_SEARCH_MAX_ROWS rows.
 *
 * findBrandFoodByKey: the row with one source key ("usda-branded:<fdcId>", "off:<code>"), for logging.
 *
 * findBrandFoodByBarcode: the row for a scanned code. A GTIN is the same code whatever leading zeros it carries (a
 * 12-digit UPC-A and its 13-digit EAN form), so every zero-padded form up to 14 digits is looked up on
 * brand_foods_barcode_idx; the code as typed comes first, then a USDA row, then source_key.
 *
 * Typed text reaches SQL only as bound values: words are runs of letters and digits, so quotes, colons, emoji and
 * text-search operators are only word breaks.
 */
import { Prisma, PrismaClient } from '@prisma/client';

export interface BrandFood {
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
  /** The brand list file's date, YYYY-MM-DD. */
  source_file_date: string;
}

/** Anything that runs a raw query: PrismaClient, PrismaService or a transaction. */
export type BrandFoodsReader = Pick<PrismaClient, '$queryRaw'>;

export const BRAND_SEARCH_MAX_ROWS = 50;
/** A last word shorter than this matches only as a whole word: "c" or "ch" starts a word in most of the list. */
export const BRAND_MIN_PREFIX = 3;
/** Rows ranked at most, of each source: the ranking reads each matching row's words again (measured in the PR body). */
export const BRAND_RANKED_ROWS = 1000;
const DEFAULT_ROWS = 25;
const MAX_TYPED = 200;
/** The words of a typed text that the list is read for. */
export const MAX_WORDS = 8;

const COLUMNS = Prisma.sql`b."source_key", b."barcode", b."name", b."brand", b."category", b."calories",
  b."protein_g", b."carbs_g", b."fat_g", b."saturated_fat_g", b."fiber_g", b."sugar_g", b."sodium_mg",
  b."serving_description", b."serving_size_grams", to_char(b."source_file_date", 'YYYY-MM-DD') AS "source_file_date"`;
/** brand_foods_words_idx's expression (migration 20270502012700), so the planner uses the index. */
const DOCUMENT = Prisma.sql`to_tsvector('english'::regconfig, b."name" || ' ' || coalesce(b."brand", ''))`;

/** The typed words, lower case: runs of letters and digits, at most MAX_WORDS of the first MAX_TYPED characters. */
export function brandSearchWords(text: string): string[] {
  return (
    String(text ?? '')
      .slice(0, MAX_TYPED)
      .toLowerCase()
      .match(/[\p{L}\p{Nd}]+/gu) ?? []
  ).slice(0, MAX_WORDS);
}

const rowLimit = (limit: number) =>
  Math.min(
    Math.max(Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_ROWS, 1),
    BRAND_SEARCH_MAX_ROWS,
  );

/**
 * The word search's statement, or null when nothing typed is a word of two letters or digits. PROTEIN-SEARCH-BE: with
 * `protein`, the rows whose one serving has about so many grams of it come first.
 */
export function brandWordSearchStatement(
  text: string,
  limit = DEFAULT_ROWS,
  protein?: number,
): Prisma.Sql | null {
  const words = brandSearchWords(text);
  if (!words.some((w) => w.length >= 2)) return null;
  const last = words.length - 1;
  const typing = words.map((w, i) => (i === last && w.length >= BRAND_MIN_PREFIX ? `${w}:*` : w));
  const all = typing.join(' & ');
  const any = typing.join(' | ');
  const whole = words.join(' & ');
  // MATERIALIZED: planned as if every match were read, so a LIMIT never turns the index scan into a table scan;
  // Postgres still stops when both LIMITs are full. The table is stored by source_key, so one LIMIT over both sources
  // would read Open Food Facts' rows only.
  const other =
    protein === undefined
      ? Prisma.sql`0`
      : Prisma.sql`CASE WHEN m."serving_size_grams" <> 100
          AND abs(m."protein_g" * m."serving_size_grams" / 100 - ${protein}) <= 1.5 THEN 0 ELSE 1 END`;
  const nearFirst = protein === undefined ? Prisma.empty : Prisma.sql`ORDER BY other`;
  const first = (source: string) => Prisma.sql`SELECT m.*, ${other} AS other,
        to_tsvector('english'::regconfig, m."name") AS name_words,
        to_tsvector('english'::regconfig, coalesce(m."brand", '')) AS brand_words
      FROM matches m WHERE m."source_key" LIKE ${source} ${nearFirst} LIMIT ${BRAND_RANKED_ROWS}`;
  return Prisma.sql`WITH matches AS MATERIALIZED (
      SELECT b.* FROM "brand_foods" b
      WHERE ${DOCUMENT} @@ to_tsquery('english', ${all}) AND numnode(to_tsquery('english', ${all})) > 0
    ),
    hits AS ((${first('off:%')}) UNION ALL (${first('usda-branded:%')})),
    fit AS (
      SELECT h.*, h."source_key" LIKE 'off:%' AS off,
        CASE WHEN (brand_words @@ to_tsquery('english', ${any}) AND name_words @@ to_tsquery('english', ${any}))
               OR name_words @@ to_tsquery('english', ${all}) THEN 0 ELSE 1 END AS part,
        CASE WHEN (name_words || brand_words) @@ to_tsquery('english', ${whole}) THEN 0 ELSE 1 END AS unfinished
      FROM hits h
    )
    SELECT ${COLUMNS}
    FROM (SELECT f.*, row_number() OVER (PARTITION BY other, part, unfinished, off ORDER BY length("name"), "source_key") AS turn
          FROM fit f) b
    ORDER BY other, part, unfinished, turn, length("name"), "source_key"
    LIMIT ${rowLimit(limit)}`;
}

export async function searchBrandFoods(
  db: BrandFoodsReader,
  text: string,
  limit = DEFAULT_ROWS,
  protein?: number,
): Promise<BrandFood[]> {
  const statement = brandWordSearchStatement(text, limit, protein);
  return statement ? db.$queryRaw<BrandFood[]>`${statement}` : [];
}

/** The row with this source key, or null. */
export async function findBrandFoodByKey(
  db: BrandFoodsReader,
  sourceKey: string,
): Promise<BrandFood | null> {
  const rows = await db.$queryRaw<
    BrandFood[]
  >`SELECT ${COLUMNS} FROM "brand_foods" b WHERE b."source_key" = ${sourceKey} LIMIT 1`;
  return rows[0] ?? null;
}

/** Every zero-padded form, up to 14 digits, of a scanned code; none for anything but 1 to 14 digits. */
export function brandBarcodeCandidates(code: string): string[] {
  const typed = String(code ?? '').trim();
  if (!/^\d{1,14}$/.test(typed)) return [];
  const digits = typed.replace(/^0+/, '');
  if (digits === '') return [];
  const forms = new Set([typed]);
  for (let n = digits.length; n <= 14; n += 1) forms.add(digits.padStart(n, '0'));
  return [...forms];
}

/** The barcode lookup's statement, or null when the code cannot be a barcode. */
export function brandBarcodeStatement(code: string): Prisma.Sql | null {
  const forms = brandBarcodeCandidates(code);
  if (forms.length === 0) return null;
  return Prisma.sql`SELECT ${COLUMNS}
    FROM "brand_foods" b
    WHERE b."barcode" = ANY(${forms}::text[])
    ORDER BY (b."barcode" = ${forms[0]}) DESC, (b."source_key" LIKE 'usda-branded:%') DESC, b."source_key"
    LIMIT 1`;
}

export async function findBrandFoodByBarcode(
  db: BrandFoodsReader,
  code: string,
): Promise<BrandFood | null> {
  const statement = brandBarcodeStatement(code);
  if (!statement) return null;
  const rows = await db.$queryRaw<BrandFood[]>(statement);
  return rows[0] ?? null;
}
