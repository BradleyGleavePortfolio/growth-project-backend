/** Throwaway (LS lens, round 1): the one CHECK that closes B1, tried on a copy of the chain. Never merge. */
import { spawnSync, execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
const CHECK = `ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_library_allergens" CHECK ("library_key" IS NULL OR (
  "allergens" IS NOT NULL AND "allergens_declared" AND "allergens_may_contain" <@ "allergens"
  AND "allergens" <@ ARRAY['peanuts','tree_nuts','dairy','eggs','fish','shellfish','soy','sesame','gluten']::text[]))`;
const base = new URL(process.env.TEST_DATABASE_URL ?? 'postgresql://localhost/none');
const at = (db: string, limit = false) => {
  const u = new URL(base.toString());
  u.pathname = `/${db}`;
  u.search = limit ? 'connection_limit=1' : '';
  return u.toString();
};
const psql = (db: string, ...args: string[]) =>
  execFileSync('psql', [at(db), '-XAtq', '-v', 'ON_ERROR_STOP=1', ...args], { encoding: 'utf8' });

it.each([
  ['test/rls/ls-1425-library-allergens-rls.spec.ts', false, 2],
  ['test/rls/ls-1425-library-allergens-rls.spec.ts', true, 0],
  ['test/rls/recipe-library-rls.spec.ts', true, 0],
] as const)('%s, with the CHECK: %s', (spec, fixed, wanted) => {
  psql('postgres', '-c', 'DROP DATABASE IF EXISTS ls1425_fix WITH (FORCE)');
  psql('postgres', '-c', 'CREATE DATABASE ls1425_fix TEMPLATE rls_replay');
  if (fixed) psql('ls1425_fix', '-c', CHECK);
  const out = '/tmp/ls1425-fix.json';
  spawnSync('npx', ['jest', '--config', 'jest.rls.config.js', '--ci', '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`, spec], {
    cwd: ROOT,
    env: { ...process.env, CI: 'true', TEST_DATABASE_URL: at('ls1425_fix', true) },
  });
  const r = JSON.parse(readFileSync(out, 'utf8'));
  const said = r.testResults.flatMap((f: { assertionResults: Array<{ status: string; title: string; failureMessages: string[] }> }) =>
    f.assertionResults.filter((a) => a.status === 'failed').map((a) => `${a.title.slice(0, 90)} => ${a.failureMessages.join(' ').replace(/\s+/g, ' ').slice(0, 420)}`),
  );
  process.stdout.write(`\n\u25cf FIX ${spec} CHECK=${fixed}: ${r.numPassedTests} green, ${r.numFailedTests} red ${said.join(' || ')}\n`);
  if (fixed) {
    psql('ls1425_fix', '-f', join(ROOT, 'prisma/migrations/20270502014000_recipe_library/down.sql'));
    process.stdout.write('\n\u25cf FIX down.sql runs with the CHECK in place\n');
  }
  expect(r.numTotalTests).toBeGreaterThan(0);
  expect(r.numFailedTests).toBe(wanted);
}, 120000);
