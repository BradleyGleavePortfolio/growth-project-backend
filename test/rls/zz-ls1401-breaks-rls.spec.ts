import { execFileSync, spawnSync } from 'child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';

type Break = { name: string; file: string; old: string; new: string; tests: string[][] };
const breaks: Break[] = JSON.parse(readFileSync('test/rls/zz-ls1401-breaks.json', 'utf8'));
const base = new URL(process.env.TEST_DATABASE_URL!);
const admin = new URL(base);
admin.pathname = '/postgres';
admin.search = '';
const psql = (sql: string) => execFileSync('psql', [admin.toString(), '-XAtq', '-c', sql]);

function run([spec, name]: string[], n: number) {
  const db = `ls1401_break_${n}`;
  const url = new URL(base);
  url.pathname = `/${db}`;
  const live = spec.startsWith('test/rls/');
  if (live) {
    psql(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    psql(`CREATE DATABASE ${db} TEMPLATE rls_replay`);
  }
  const out = `/tmp/ls1401-${n}.json`;
  if (existsSync(out)) rmSync(out);
  const args = ['jest', '--config', live ? 'jest.rls.config.js' : 'jest.config.js', spec];
  args.push('--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`);
  if (name) args.push('-t', name);
  const { TEST_DATABASE_URL: _, ...env } = process.env;
  spawnSync('npx', args, {
    env: { ...env, ...(live ? { TEST_DATABASE_URL: url.toString() } : {}) } as NodeJS.ProcessEnv,
    stdio: 'ignore',
    timeout: 240_000,
  });
  if (live) psql(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  if (!existsSync(out)) return ['no report'];
  const r = JSON.parse(readFileSync(out, 'utf8'));
  const red: string[] = r.testResults.flatMap((t: { assertionResults: Array<{ status: string; title: string }> }) =>
    t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title),
  );
  return r.numRuntimeErrorTestSuites ? ['the file does not run: ' + r.testResults[0].message.slice(0, 200)] : red;
}

describe('each changed line undone once', () => {
  let n = Number(process.pid) % 1000 * 1000;
  it.each(breaks.map((b) => [b.name, b] as const))('%s', (_name, b) => {
    const text = readFileSync(b.file, 'utf8');
    expect(text.split(b.old)).toHaveLength(2);
    writeFileSync(b.file, text.replace(b.old, () => b.new));
    let red: string[];
    try {
      // The next file runs only while no earlier one is red.
      red = [];
      for (const t of b.tests) if (red.length === 0) red = run(t, (n += 1));
    } finally {
      writeFileSync(b.file, text);
    }
    process.stdout.write(`\nBREAK|${b.name}|${red.length}|${red.slice(0, 4).join(' ## ')}\n`);
    expect(red.filter((r) => r !== 'no report' && !r.startsWith('the file does not run'))).not.toEqual([]);
  }, 900_000);
});
