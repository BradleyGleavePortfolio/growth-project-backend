/**
 * BRAND-TABLE-BE S4, without Postgres: the word search's built statement matches on a document of the name and the
 * brand (the same expression as the migration's GIN index), and the typed text reaches SQL only as bound values.
 * The read is loaded by a path resolved at run time, so this file compiles before it exists.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');

interface Statement {
  sql: string;
  values: unknown[];
}
interface ReadModule {
  brandSearchWords(text: string): string[];
  brandWordSearchStatement(text: string, limit?: number): Statement | null;
  brandBarcodeCandidates(code: string): string[];
}
const read = (): ReadModule =>
  require(join(ROOT, 'src/brand-foods/brand-foods.read')) as ReadModule;

/** The index expression in the migration, with its whitespace made single. */
const indexDocument = () => {
  const sql = readFileSync(
    join(ROOT, 'prisma/migrations/20270502012700_brand_foods/migration.sql'),
    'utf8',
  );
  const m = /USING GIN \((to_tsvector\([^;]*\))\);/i.exec(sql.replace(/--[^\n]*/g, ''));
  return (m?.[1] ?? '').replace(/\s+/g, ' ');
};

describe('BRAND-TABLE-BE S4: the built word query', () => {
  it('S4 matches on the name and the brand, as the GIN index does', () => {
    const s = read().brandWordSearchStatement('Brightfield greek yogurt', 25);
    expect(s).not.toBeNull();
    const sql = (s?.sql ?? '').replace(/\s+/g, ' ');
    const doc = /WHERE (to_tsvector\('english'::regconfig, [^@]*?) @@/.exec(sql)?.[1] ?? '';
    expect(doc).toMatch(/"name"/);
    expect(doc).toMatch(/coalesce\(b\."brand", ''\)/);
    // The planner uses the index only for the index's own expression (the table alias aside).
    expect(doc.replace(/\bb\./g, '')).toBe(indexDocument());
  });

  it('S4 the typed text is only bound values; quotes, colons and emoji are only word breaks', () => {
    const typed = `'; DROP TABLE "brand_foods"; -- "Brightfield": greek & yogurt:* 🥛`;
    const s = read().brandWordSearchStatement(typed, 25);
    const sql = s?.sql ?? '';
    for (const bit of ['DROP', 'Brightfield', 'brightfield', 'greek', 'yogurt', '🥛', ':*']) {
      expect([bit, sql.includes(bit)]).toEqual([bit, false]);
    }
    expect(read().brandSearchWords(typed)).toEqual([
      'drop',
      'table',
      'brand',
      'foods',
      'brightfield',
      'greek',
      'yogurt',
    ]);
    expect(s?.values).toEqual(
      expect.arrayContaining([expect.stringContaining('brightfield & greek & yogurt:*')]),
    );
  });

  it('S4 nothing to search for builds no statement; the row count is bounded', () => {
    for (const typed of ['', '   ', '🥛🍓', '%_%', '"":*&|!()'])
      expect(read().brandWordSearchStatement(typed, 25)).toBeNull();
    const s = read().brandWordSearchStatement('yogurt', 10_000);
    expect(s?.values).toContain(50);
    expect(read().brandWordSearchStatement('yogurt', 0)?.values).toContain(1);
  });

  it('S4 barcode candidates: digits only, every zero-padded form of the same code up to 14 digits', () => {
    const c = read().brandBarcodeCandidates(' 041234500031 ');
    expect(c).toEqual(
      expect.arrayContaining(['041234500031', '0041234500031', '00041234500031', '41234500031']),
    );
    expect(c.every((x) => /^\d{1,14}$/.test(x))).toBe(true);
    for (const bad of ['', 'abc', '0412-3450', '000000', '123456789012345'])
      expect(read().brandBarcodeCandidates(bad)).toEqual([]);
  });
});
