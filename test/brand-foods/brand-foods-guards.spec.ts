/**
 * BRAND-TABLE-BE, read from the files (no Postgres):
 *   G1 no deploy path reaches the loader: no deploy file names load-brand-foods, no tsconfig*.json but tsconfig.json
 *      takes scripts/ whole, and the runtime image copies from scripts/ only release.sh and its verifier list;
 *   G2 the migration turns row security on and forces it, revokes anon and authenticated, and adds no extension,
 *      no grant to them, no policy for anon, authenticated or public, and no view or function.
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const MIGRATION = 'prisma/migrations/20270502012700_brand_foods';
/** The SQL with its comments taken out, so a word in a comment never passes or fails a check. */
const sqlOf = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
const statementsOf = (sql: string) =>
  sql
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s !== '');

describe('BRAND-TABLE-BE G1: no deploy path reaches the loader', () => {
  const workflows = readdirSync(join(ROOT, '.github/workflows')).map(
    (f) => `.github/workflows/${f}`,
  );
  const tsconfigs = readdirSync(ROOT).filter((f) => /^tsconfig.*\.json$/.test(f));
  const deployFiles = ['scripts/release.sh', 'Dockerfile', 'fly.toml', ...workflows, ...tsconfigs];

  it.each(deployFiles)('G1 %s does not name load-brand-foods', (file) => {
    expect(read(file)).not.toMatch(/load-brand-foods/);
  });

  it('G1 no tsconfig*.json but tsconfig.json takes scripts/ whole', () => {
    expect(tsconfigs).toContain('tsconfig.json');
    // A whole folder, or a wildcard whose fixed start is the root or inside scripts/, can take the loader unnamed.
    const takesScriptsWhole = (pattern: string) => {
      const p = pattern.trim().replace(/^\.\//, '');
      if (/^scripts\/?$/.test(p)) return true;
      const fixed = p.split(/[*?[{]/)[0];
      return fixed !== p && (fixed === '' || fixed.startsWith('scripts/'));
    };
    const wide: string[] = [];
    for (const file of tsconfigs.filter((f) => f !== 'tsconfig.json')) {
      const json = JSON.parse(read(file).replace(/^\s*\/\/[^\n]*$/gm, '')) as {
        include?: string[];
        files?: string[];
      };
      expect([file, Array.isArray(json.include) || Array.isArray(json.files)]).toEqual([
        file,
        true,
      ]);
      for (const p of [...(json.include ?? []), ...(json.files ?? [])])
        if (takesScriptsWhole(p)) wide.push(`${file}: ${p}`);
    }
    expect(wide).toEqual([]);
  });

  it('G1 the runtime image copies from scripts/ only release.sh and release-required-verifiers.txt', () => {
    const dockerfile = read('Dockerfile');
    const stages = dockerfile.split(/^FROM /m);
    const runtime = stages[stages.length - 1];
    expect(runtime).toMatch(/^\S+ AS runtime/);
    const copies = runtime
      .split('\n')
      .filter((l) => /^COPY /.test(l) && !/--from=/.test(l))
      .map((l) =>
        l
          .replace(/^COPY\s+/, '')
          .trim()
          .split(/\s+/)
          .slice(0, -1),
      )
      .flat();
    const fromScripts = copies.filter((src) => /^(\.\/)?scripts(\/|$)|^\.$|^\.\/$|^\*/.test(src));
    expect(fromScripts.sort()).toEqual([
      'scripts/release-required-verifiers.txt',
      'scripts/release.sh',
    ]);
  });
});

describe('BRAND-TABLE-BE G2: the migration keeps brand_foods server-only', () => {
  const file = `${MIGRATION}/migration.sql`;

  it('G2 the migration and its down.sql exist', () => {
    expect([existsSync(join(ROOT, file)), existsSync(join(ROOT, `${MIGRATION}/down.sql`))]).toEqual(
      [true, true],
    );
  });

  it('G2 row security on and forced; anon and authenticated revoked', () => {
    const statements = statementsOf(sqlOf(file));
    expect(statements).toContain('ALTER TABLE "brand_foods" ENABLE ROW LEVEL SECURITY');
    expect(statements).toContain('ALTER TABLE "brand_foods" FORCE ROW LEVEL SECURITY');
    const revoke =
      statements.find((s) => /^REVOKE ALL ON TABLE "brand_foods" FROM /i.test(s)) ?? '';
    const from = revoke
      .replace(/^REVOKE ALL ON TABLE "brand_foods" FROM /i, '')
      .split(/\s*,\s*/)
      .map((r) => r.toLowerCase());
    expect(from).toEqual(expect.arrayContaining(['anon', 'authenticated', 'public']));
    expect(
      statements.filter((s) => /^CREATE TABLE /i.test(s)).map((s) => s.split('(')[0].trim()),
    ).toEqual(['CREATE TABLE "brand_foods"']);
  });

  it('G2 no extension, no grant to anon, authenticated or public, no policy for them, no view or function', () => {
    const statements = statementsOf(sqlOf(file));
    const problems = statements.filter(
      (s) =>
        /\bCREATE\s+EXTENSION\b/i.test(s) ||
        /\bALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(s) ||
        (/^GRANT\b/i.test(s) && /\bTO\b[\s\S]*\b(anon|authenticated|public)\b/i.test(s)) ||
        (/^CREATE\s+POLICY\b/i.test(s) &&
          (!/\sTO\s/i.test(s) || /\sTO\s[\s\S]*\b(anon|authenticated|public)\b/i.test(s))) ||
        /^CREATE\s+(OR\s+REPLACE\s+)?((MATERIALIZED|TEMP|TEMPORARY)\s+)?VIEW\b/i.test(s) ||
        /^CREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE|RULE|TRIGGER)\b/i.test(s),
    );
    expect(problems).toEqual([]);
  });
});
