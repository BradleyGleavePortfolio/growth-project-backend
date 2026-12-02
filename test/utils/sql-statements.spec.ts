/**
 * MIGRATION-SPLIT-BE: sqlStatements (test/utils/sql-statements.ts) splits a Postgres script into
 * the statements Prisma's $executeRawUnsafe runs one at a time, and cuts only on a top-level ";".
 *
 * The reader it replaces in test/rls/timed-sets-unit-migration-rls.spec.ts split on every ";", so
 * a later migration holding a function body in dollar quotes was cut at the body's first inner ";"
 * (Postgres 42601 "unterminated dollar-quoted string", rls-live-tests on b#1272), and a ";" inside a
 * COMMENT string (b#1271) was cut the same way.
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { sqlStatements } from './sql-statements';

const FN_BODY = `$fn$
DECLARE
  r record;
BEGIN
  -- After the lock: a fresh read; then the checks.
  SELECT 1 INTO r;
  RETURN NULL;
END
$fn$`;

const cases: Array<[string, string, string[]]> = [
  [
    'a plain two-statement file',
    'CREATE TABLE "a" ("id" INT);\nDROP TABLE "a";\n',
    ['CREATE TABLE "a" ("id" INT)', 'DROP TABLE "a"'],
  ],
  [
    'a $fn$ function body holding ";" stays whole, with the comment inside it',
    `CREATE FUNCTION app.f() RETURNS trigger LANGUAGE plpgsql AS ${FN_BODY};\nALTER FUNCTION app.f() OWNER TO postgres;`,
    [
      `CREATE FUNCTION app.f() RETURNS trigger LANGUAGE plpgsql AS ${FN_BODY}`,
      'ALTER FUNCTION app.f() OWNER TO postgres',
    ],
  ],
  [
    'a $$ DO block',
    "DO $$ BEGIN IF NOT EXISTS (SELECT 1) THEN RAISE NOTICE 'x'; END IF; END $$;\nSELECT 1;",
    ["DO $$ BEGIN IF NOT EXISTS (SELECT 1) THEN RAISE NOTICE 'x'; END IF; END $$", 'SELECT 1'],
  ],
  [
    "a ';' inside a single-quoted string, with '' escapes",
    "COMMENT ON TABLE \"t\" IS 'the space''s link; the server alone writes it.';\nSELECT 2;",
    ["COMMENT ON TABLE \"t\" IS 'the space''s link; the server alone writes it.'", 'SELECT 2'],
  ],
  [
    'a "--" comment holding ";", a quote and $$ (top-level comments are dropped)',
    "-- the coach's note; $$ is not a body here\nBEGIN;\nSELECT 1; -- trailing; note\nCOMMIT;\n-- the end;\n",
    ['BEGIN', 'SELECT 1', 'COMMIT'],
  ],
  [
    'a "--" inside a string is not a comment',
    'COMMENT ON COLUMN "t"."c" IS \'a -- b; c\';\nSELECT 7;',
    ['COMMENT ON COLUMN "t"."c" IS \'a -- b; c\'', 'SELECT 7'],
  ],
  [
    'a block comment holding ";", nested as Postgres nests them',
    'SELECT /* one; /* two; */ still; */ 1;\nSELECT 2;',
    ['SELECT   1', 'SELECT 2'],
  ],
  [
    'a double-quoted identifier holding ";" and ""',
    'CREATE INDEX "odd;""name" ON "t" ("id");\nSELECT 3;',
    ['CREATE INDEX "odd;""name" ON "t" ("id")', 'SELECT 3'],
  ],
  [
    "an E'' string with a backslash-escaped quote and ';'",
    "SELECT E'it\\'s; fine';\nSELECT 4;",
    ["SELECT E'it\\'s; fine'", 'SELECT 4'],
  ],
  [
    'a $$ body inside a $fn$ body: only the same tag closes it',
    'CREATE FUNCTION g() RETURNS void LANGUAGE plpgsql AS $fn$ BEGIN EXECUTE $$SELECT 1; SELECT 2$$; END $fn$;\nSELECT 5;',
    [
      'CREATE FUNCTION g() RETURNS void LANGUAGE plpgsql AS $fn$ BEGIN EXECUTE $$SELECT 1; SELECT 2$$; END $fn$',
      'SELECT 5',
    ],
  ],
  [
    'a parameter $1 and an identifier holding $ are not dollar quotes',
    'SELECT $1;SELECT col$x$ FROM t;SELECT 6',
    ['SELECT $1', 'SELECT col$x$ FROM t', 'SELECT 6'],
  ],
];

describe('MIGRATION-SPLIT-BE: sqlStatements reads dollar-quoted bodies, strings and comments whole', () => {
  it.each(cases)('%s', (_name, sql, expected) => {
    expect(sqlStatements(sql)).toEqual(expected);
  });

  it.each([
    ['dollar-quoted body', 'DO $$ BEGIN; SELECT 1;'],
    ['single-quoted string', "SELECT 'a; b"],
    ['double-quoted identifier', 'SELECT "a; b'],
    ['block comment', 'SELECT 1 /* a; /* b */;'],
  ])('refuses an unterminated %s instead of guessing', (_name, sql) => {
    expect(() => sqlStatements(sql)).toThrow(/unterminated/);
  });

  it('reads every migration.sql and down.sql under prisma/migrations', () => {
    const root = join(__dirname, '..', '..', 'prisma', 'migrations');
    const files = readdirSync(root)
      .filter((d) => /^\d{14}_/.test(d))
      .flatMap((d) => ['migration.sql', 'down.sql'].map((f) => join(root, d, f)))
      .filter((f) => existsSync(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      for (const s of sqlStatements(readFileSync(f, 'utf8'))) expect(s.length).toBeGreaterThan(0);
    }
  });
});
